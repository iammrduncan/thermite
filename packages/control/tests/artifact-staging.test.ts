import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  type BootstrapExtensionTool,
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type MachineArtifactOpResult,
} from "@thermite/core/plugin";
import {
  bootControlRuntime,
  createControlServer,
  createWallToolsPlugin,
  createWorktreeManager,
  type HarnessModelConfig,
  type JobDispatchPayload,
  PREPARE_EVENT_THROTTLE_MS,
  parsePrepareRuntimeLine,
  runTeacherBootstrap,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const TEST_MODEL_CFG: HarnessModelConfig = {
  model: { id: "mock-model" },
  provider: { id: "mock-prov", authKind: "api_key", apiShape: "openai_chat" },
  credentials: async () => ({}),
};

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function initTempRepo(root: string, files: Record<string, string>) {
  const srcDir = path.join(root, "origin-src");
  await fs.mkdir(srcDir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(srcDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, "utf8");
  }
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: srcDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdio: "pipe",
    });
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "initial"]);
  const worktrees = createWorktreeManager({
    mirrorsDir: path.join(root, "mirrors"),
    worktreesDir: path.join(root, "worktrees"),
  });
  const mirrored = await worktrees.ensureBareMirror("art-repo", srcDir);
  return { srcDir, worktrees, repoId: mirrored.repoId, mirrorDir: mirrored.mirrorDir };
}

async function setupServerWithOwner(opts?: {
  now?: () => number;
  onSetMachineArtifactStorage?: Parameters<
    typeof createControlServer
  >[0]["onSetMachineArtifactStorage"];
  onPruneMachineCache?: Parameters<typeof createControlServer>[0]["onPruneMachineCache"];
}) {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const dispatched: Array<{ machineId: string; job: JobDispatchPayload }> = [];
  const origDispatch = bus.dispatchJob.bind(bus);
  const spyBus: typeof bus = {
    ...bus,
    async dispatchJob(machineId, job) {
      dispatched.push({ machineId, job });
      return origDispatch(machineId, job);
    },
  };
  const pluginHost = createPluginHost({
    thermiteVersion: THERMITE_VERSION.replace(/-.+$/, ""),
    callAction: () => Promise.reject(new Error("unused")),
  });
  const ctl = await createControlServer({
    sql,
    bus: spyBus,
    pluginHost,
    port: 0,
    noAuthLoopback: false,
    ...(opts?.now ? { now: opts.now } : {}),
    ...(opts?.onSetMachineArtifactStorage
      ? { onSetMachineArtifactStorage: opts.onSetMachineArtifactStorage }
      : {}),
    ...(opts?.onPruneMachineCache ? { onPruneMachineCache: opts.onPruneMachineCache } : {}),
  });
  const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "artifact-test-password" }),
  });
  assert.equal(bootRes.status, 201);
  const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
  const viewerTok = await ownerClient.call("tokens.create", {
    label: "viewer-tok",
    principalKind: "operator_token",
    profile: "viewer",
  });
  const delegateTok = await ownerClient.call("tokens.create", {
    label: "delegate-tok",
    principalKind: "operator_token",
    profile: "autonomous_delegate",
  });
  const ownerTok = await ownerClient.call("tokens.create", {
    label: "owner-tok",
    principalKind: "operator_token",
    profile: "owner",
  });
  return {
    sql,
    bus: spyBus,
    dispatched,
    pluginHost,
    ctl,
    cookie,
    ownerClient,
    viewerClient: createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token }),
    delegateClient: createThermiteClient({ baseUrl: ctl.url, token: delegateTok.token }),
    ownerBearerClient: createThermiteClient({ baseUrl: ctl.url, token: ownerTok.token }),
    viewerToken: viewerTok.token,
    delegateToken: delegateTok.token,
    ownerBearerToken: ownerTok.token,
    close: async () => {
      await ctl.close();
      await sql.end();
    },
  };
}

describe("Core Artifact Staging System (Control M1)", () => {
  test("machines.set_artifact_storage parity (REST/MCP/audit, 409 active jobs, 403 locked) & prune scope", async () => {
    const env = await setupServerWithOwner();
    try {
      await env.sql`
        INSERT INTO thermite_machines (machine_id, name, public_key, status, wall_plugin, wall_version, wall_passed, devices)
        VALUES
          ('m-gpu-1', 'gpu-node-01', 'UKEY_GPU_1', 'online', 'wall-container', '1.0.0', TRUE, '[{"id":"cuda:0","kind":"cuda","name":"RTX 4090"}]'::jsonb),
          ('m-locked', 'locked-node', 'UKEY_LOCKED', 'online', 'wall-container', '1.0.0', TRUE, '[{"id":"cpu:0","kind":"cpu","name":"Host CPU"}]'::jsonb),
          ('m-busy', 'busy-node', 'UKEY_BUSY', 'online', 'wall-container', '1.0.0', TRUE, '[{"id":"cpu:0","kind":"cpu","name":"Busy CPU"}]'::jsonb)
      `;
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-gpu-1",
        devices: [{ id: "cuda:0", kind: "cuda", name: "RTX 4090", memoryBytes: 24 * 1024 ** 3 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          artifactStorage: "container_volume",
          artifactStorageLocked: false,
          artifactCacheUsedBytes: 2 * 1024 ** 3,
          artifactCacheLimitBytes: 200 * 1024 ** 3,
          artifactProviders: ["machinelearning-models", "artifact-s3"],
        },
        artifacts: [
          {
            name: "ml/demo-7b",
            kind: "volume",
            sizeBytes: 4_000_000_000,
            available: true,
            provider: "machinelearning-models",
            source: "cached",
            digest: DIGEST_A,
            storageTarget: "container_volume",
          },
        ],
      });
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-locked",
        devices: [{ id: "cpu:0", kind: "cpu", name: "Host CPU", cpuCores: 8 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactStorageLocked: true,
        },
      });
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-busy",
        devices: [{ id: "cpu:0", kind: "cpu", name: "Busy CPU", cpuCores: 8 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
        },
      });
      await env.ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-busy",
        devices: [],
        activeJobs: ["job:run-1:att-1"],
      });

      // 1. Machine metadata readout preserves extended artifact capabilities & metadata
      const before = await env.ownerClient.call("machines.get", { machineId: "m-gpu-1" });
      assert.equal(before.runtimeCapabilities?.artifactStorage, "container_volume");
      assert.equal(before.runtimeCapabilities?.artifactStorageLocked, false);
      assert.deepEqual(before.runtimeCapabilities?.artifactProviders, [
        "machinelearning-models",
        "artifact-s3",
      ]);
      assert.equal(before.artifacts?.[0]?.digest, DIGEST_A);
      assert.equal(before.artifacts?.[0]?.provider, "machinelearning-models");

      // 2. REST PATCH /v1/machines/:machineId/artifact-storage succeeds + dispatches artifact_op + updates capabilities
      const switched = await env.ownerClient.call("machines.set_artifact_storage", {
        machineId: "m-gpu-1",
        artifactStorage: "runner_host",
      });
      assert.equal(switched.machineId, "m-gpu-1");
      assert.equal(switched.artifactStorage, "runner_host");
      assert.equal(switched.previousStorage, "container_volume");
      assert.ok(switched.updatedAt);

      const artOp = env.dispatched.find(
        (d) => d.machineId === "m-gpu-1" && d.job.kind === "artifact_op",
      );
      assert.ok(artOp, "must dispatch artifact_op job over JOBS");
      assert.equal(artOp.job.artifactOp?.op, "set_storage_target");
      assert.equal(artOp.job.artifactOp?.params.artifactStorage, "runner_host");

      const after = await env.ownerClient.call("machines.get", { machineId: "m-gpu-1" });
      assert.equal(after.runtimeCapabilities?.artifactStorage, "runner_host");

      // 3. MCP parity (machines_set_artifact_storage)
      const mcpRes = await fetch(`${env.ctl.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.ownerBearerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "machines_set_artifact_storage",
            arguments: { machineId: "m-gpu-1", artifactStorage: "container_volume" },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = (await mcpRes.json()) as { result?: { isError?: boolean } };
      assert.equal(mcpJson.result?.isError ?? false, false);

      // 4. Audit rows recorded in thermite_audit
      const auditRows = await env.sql<{ action: string; capability: string }>`
        SELECT action, capability FROM thermite_audit WHERE action = 'machines.set_artifact_storage'
      `;
      assert.equal(auditRows.length, 2);
      assert.equal(auditRows[0]?.capability, "compute:manage");

      // 5. Locked machine -> 403 FORBIDDEN; active jobs -> 409 CONFLICT; viewer -> 403 FORBIDDEN
      await assert.rejects(
        () =>
          env.ownerClient.call("machines.set_artifact_storage", {
            machineId: "m-locked",
            artifactStorage: "runner_host",
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("machines.set_artifact_storage", {
            machineId: "m-busy",
            artifactStorage: "runner_host",
          }),
        (e: unknown) => isThermiteError(e) && e.code === "CONFLICT" && e.status === 409,
      );
      await assert.rejects(
        () =>
          env.viewerClient.call("machines.set_artifact_storage", {
            machineId: "m-gpu-1",
            artifactStorage: "runner_host",
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );

      // 6. machines.prune_runtime_cache forwards scope ("artifacts") on JobDispatchPayload
      const pruned = await env.ownerClient.call("machines.prune_runtime_cache", {
        machineId: "m-gpu-1",
        scope: "artifacts",
        maxCacheGb: 50,
      });
      assert.equal(pruned.queued, true);
      const pruneJob = env.dispatched.find((d) => d.job.kind === "prune_cache");
      assert.ok(pruneJob);
      assert.equal(pruneJob.job.pruneScope, "artifacts");
      assert.equal(pruneJob.job.env?.THERMITE_PRUNE_SCOPE, "artifacts");
    } finally {
      await env.close();
    }
  });

  test("campaigns.dry_run classifies cached, fetchable, and missing mounts across providers (including synthetic artifact-s3)", async () => {
    const env = await setupServerWithOwner();
    try {
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-cached",
        devices: [{ id: "cuda:0", kind: "cuda", name: "GPU A", memoryBytes: 24 * 1024 ** 3 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          artifactStorage: "container_volume",
          artifactProviders: ["artifact-s3"],
        },
        artifacts: [
          {
            name: "s3/corpus-v1",
            kind: "volume",
            sizeBytes: 1_500_000_000,
            available: true,
            provider: "artifact-s3",
            digest: DIGEST_A,
          },
        ],
      });
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-fetchable",
        devices: [{ id: "cuda:0", kind: "cuda", name: "GPU B", memoryBytes: 24 * 1024 ** 3 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          artifactStorage: "runner_host",
          artifactProviders: ["artifact-s3"],
        },
        artifacts: [],
      });
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-missing",
        devices: [{ id: "cuda:0", kind: "cuda", name: "GPU C", memoryBytes: 24 * 1024 ** 3 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          artifactStorage: "container_volume",
          artifactProviders: [],
        },
        artifacts: [],
      });

      const yaml = [
        "name: s3-corpus-bench",
        "mode: hill_climb",
        "device: cuda",
        "run: python bench.py",
        "score: { metric: latency_ms, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/corpus-v1", target: "/data/corpus", provider: "artifact-s3", source: "s3://bench-bucket/corpus-v1", digest: "${DIGEST_A}" }`,
      ].join("\n");

      const dry = await env.ownerClient.call("campaigns.dry_run", { yaml });
      assert.equal(dry.valid, true);
      assert.equal(dry.readiness?.ready, true);
      const byId = new Map((dry.readiness?.machines ?? []).map((m) => [m.machineId, m]));

      const cachedM = byId.get("m-cached");
      assert.equal(cachedM?.ready, true);
      assert.equal(cachedM?.artifactsReady, true);
      assert.deepEqual(cachedM?.cachedArtifacts, ["s3/corpus-v1"]);
      assert.equal(cachedM?.fetchableArtifacts, undefined);
      assert.equal(cachedM?.storageTarget, "container_volume");

      const fetchableM = byId.get("m-fetchable");
      assert.equal(fetchableM?.ready, true);
      assert.equal(fetchableM?.artifactsReady, true);
      assert.deepEqual(fetchableM?.fetchableArtifacts, ["s3/corpus-v1"]);
      assert.equal(fetchableM?.estimatedDownloadBytes, 1_500_000_000);
      assert.equal(fetchableM?.storageTarget, "runner_host");

      const missingM = byId.get("m-missing");
      assert.equal(missingM?.ready, false);
      assert.equal(missingM?.artifactsReady, false);
      assert.deepEqual(missingM?.missingArtifacts, ["s3/corpus-v1"]);
    } finally {
      await env.close();
    }
  });

  test("runs.update_campaign returns per-machine artifactSyncPreview on dryRun and attaches pendingArtifactSync on Tier 3 live save", async () => {
    const env = await setupServerWithOwner();
    try {
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-node-1",
        devices: [{ id: "cpu:0", kind: "cpu", name: "Node 1", cpuCores: 8 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactProviders: ["artifact-s3"],
        },
        artifacts: [
          {
            name: "s3/weights-v2",
            kind: "volume",
            sizeBytes: 2_500_000_000,
            available: true,
            provider: "artifact-s3",
            digest: DIGEST_B,
          },
        ],
      });
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-node-2",
        devices: [{ id: "cpu:0", kind: "cpu", name: "Node 2", cpuCores: 8 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "runner_host",
          artifactProviders: ["artifact-s3"],
        },
        artifacts: [],
      });

      const yamlV1 = [
        "name: mount-edit-run",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/weights-v1", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/v1", digest: "${DIGEST_A}" }`,
      ].join("\n");
      const camp = await env.ownerClient.call("campaigns.create", {
        name: "mount-edit-run",
        yaml: yamlV1,
      });
      const started = await env.ownerClient.call("runs.start", {
        campaignId: camp.campaignId,
      });
      // Seed one attempt so Tier 3 edit bumps judgeEpoch 1 -> 2
      await env.ctl.record.dispatch({
        type: "attempt.submitted",
        runId: started.runId,
        attemptId: "att-e1-1",
        laneId: "lane-0",
        commitRef: "abc123",
        summary: "epoch 1 attempt",
        judgeEpoch: 1,
      });

      const yamlV2 = [
        "name: mount-edit-run",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/weights-v2", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/v2", digest: "${DIGEST_B}" }`,
      ].join("\n");

      // 1. dryRun preview
      const preview = await env.ownerClient.call("runs.update_campaign", {
        runId: started.runId,
        yaml: yamlV2,
        dryRun: true,
      });
      assert.equal(preview.appliedTier, "judge");
      assert.equal(preview.epochBumped, true);
      assert.equal(preview.judgeEpoch, 2);
      const pById = new Map((preview.artifactSyncPreview ?? []).map((p) => [p.machineId, p]));
      assert.equal(pById.get("m-node-1")?.cachedCount, 1);
      assert.equal(pById.get("m-node-1")?.downloadCount, 0);
      assert.equal(pById.get("m-node-1")?.storageTarget, "container_volume");
      assert.equal(pById.get("m-node-2")?.cachedCount, 0);
      assert.equal(pById.get("m-node-2")?.downloadCount, 1);
      assert.equal(pById.get("m-node-2")?.downloadBytes, 2_500_000_000);
      assert.deepEqual(pById.get("m-node-2")?.fetchableArtifacts, ["s3/weights-v2"]);

      // 2. Live save attaches pendingArtifactSync to run state & event
      const saved = await env.ownerClient.call("runs.update_campaign", {
        runId: started.runId,
        yaml: yamlV2,
        confirmComparabilityBreak: true,
      });
      assert.equal(saved.judgeEpoch, 2);
      const runState = env.ctl.record.getState().runs[started.runId];
      assert.equal(runState?.pendingArtifactSync?.judgeEpoch, 2);
      assert.equal(runState?.pendingArtifactSync?.delta.length, 2);
      assert.ok(runState?.pendingArtifactSync?.mountsDigest);
    } finally {
      await env.close();
    }
  });

  test("parsePrepareRuntimeLine parses prepare_artifacts & run.runtime_prepare_updated throttles >= 2s while LIVE streams every chunk", async () => {
    // 1. Pure parser unit assertions
    const parsedDl = parsePrepareRuntimeLine(
      `[prepare_runtime] stage=prepare_artifacts artifact=ml/qwen-7b provider=machinelearning-models artifactStage=downloading storageTarget=container_volume bytesDone=500000000 bytesTotal=5000000000 rateBps=125000000 digest=${DIGEST_A} detail=streaming weights`,
    );
    assert.ok(parsedDl);
    assert.equal(parsedDl.status, "preparing");
    assert.equal(parsedDl.stage, "prepare_artifacts");
    assert.equal(parsedDl.storageTarget, "container_volume");
    assert.equal(parsedDl.artifact?.artifact, "ml/qwen-7b");
    assert.equal(parsedDl.artifact?.provider, "machinelearning-models");
    assert.equal(parsedDl.artifact?.stage, "downloading");
    assert.equal(parsedDl.artifact?.bytesDone, 500_000_000);
    assert.equal(parsedDl.artifact?.bytesTotal, 5_000_000_000);
    assert.equal(parsedDl.artifact?.rateBps, 125_000_000);
    assert.equal(parsedDl.artifact?.digest, DIGEST_A);

    // 2. Live throttle integration with injectable clock
    let clockMs = 1_700_000_000_000;
    const env = await setupServerWithOwner({ now: () => clockMs });
    try {
      await env.ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-throt",
        devices: [{ id: "cpu:0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await env.ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-throt",
        passed: true,
        proofDigest: "1".repeat(64),
      });
      await env.ctl.record.dispatch({
        type: "run.created",
        runId: "run-throt",
        campaignId: "cmp-throt",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: true, gitPolicy: { onChampion: "none" } },
      });
      await env.ctl.record.dispatch({
        type: "job.dispatched",
        jobId: "job:run-throt:eb_1",
        runId: "run-throt",
        laneId: "epoch-baseline",
        machineId: "m-throt",
        deviceIds: ["cpu:0"],
        kind: "experiment",
        executionRole: "baseline",
        deadlineAt: clockMs + 60_000,
      });

      const liveChunks: unknown[] = [];
      const sub = await env.bus.subscribeLive("t.run.run-throt.live.job", (msg) => {
        liveChunks.push(msg.data);
      });

      try {
        // Burst 15 downloading lines within 500ms (< 2000ms throttle window)
        for (let i = 1; i <= 15; i += 1) {
          clockMs += 30;
          await env.bus.publishLive("t.machine.m-throt.job.job:run-throt:eb_1.live", {
            jobId: "job:run-throt:eb_1",
            machineId: "m-throt",
            stream: "stderr",
            data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/qwen-7b artifactStage=downloading storageTarget=container_volume bytesDone=${i * 100_000_000} bytesTotal=5000000000 rateBps=100000000\n`,
          });
        }
        // Advance >= 2000ms -> should emit throttled progress event with latest bytesDone
        clockMs += PREPARE_EVENT_THROTTLE_MS;
        await env.bus.publishLive("t.machine.m-throt.job.job:run-throt:eb_1.live", {
          jobId: "job:run-throt:eb_1",
          machineId: "m-throt",
          stream: "stderr",
          data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/qwen-7b artifactStage=verifying bytesDone=5000000000 bytesTotal=5000000000 digest=${DIGEST_A}\n`,
        });
        // Immediate stage transition (50ms later) -> MUST NOT be throttled!
        clockMs += 50;
        await env.bus.publishLive("t.machine.m-throt.job.job:run-throt:eb_1.live", {
          jobId: "job:run-throt:eb_1",
          machineId: "m-throt",
          stream: "stderr",
          data: "[prepare_runtime] stage=ready cached=true\n",
        });

        // All 17 raw lines reached LIVE stream
        assert.equal(liveChunks.length, 17);

        // Persisted thermite_events has ONLY 3 run.runtime_prepare_updated events:
        // 1 (first prepare_artifacts), 2 (after >=2000ms), 3 (stage=ready transition)
        const rows = await env.sql<{ payload: Record<string, unknown> }>`
          SELECT payload FROM thermite_events
          WHERE run_id = 'run-throt' AND type = 'run.runtime_prepare_updated'
          ORDER BY seq ASC
        `;
        assert.equal(rows.length, 3);
        assert.equal(rows[0]?.payload.stage, "prepare_artifacts");
        assert.equal(rows[1]?.payload.stage, "prepare_artifacts");
        const secondArts = rows[1]?.payload.artifacts as Array<{
          bytesDone?: number;
          stage: string;
        }>;
        assert.equal(secondArts?.[0]?.bytesDone, 5_000_000_000);
        assert.equal(secondArts?.[0]?.stage, "verifying");
        assert.equal(rows[2]?.payload.status, "ready");
      } finally {
        sub.unsubscribe();
      }
    } finally {
      await env.close();
    }
  });

  test("rest.ts automatically records thermite_audit on auth: 'owner' and mutating capability-gated plugin routes", async () => {
    const env = await setupServerWithOwner();
    try {
      await env.pluginHost.load({
        manifest: {
          name: "audit-probe",
          version: "1.0.0",
          description: "Test audit probe plugin",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: (t) => {
          t.route("POST", "/token", () => ({ status: 200, body: { saved: true } }), {
            auth: "owner",
          });
          t.route("DELETE", "/token", () => ({ status: 200, body: { deleted: true } }), {
            auth: "owner",
          });
          t.route("GET", "/items", () => ({ status: 200, body: { items: [] } }), {
            auth: { capability: "audit-probe:read" },
          });
          t.route("POST", "/items", () => ({ status: 201, body: { created: true } }), {
            auth: { capability: "audit-probe:manage" },
          });
        },
      });

      // 1. autonomous_delegate Bearer token MUST be blocked (403) on auth: "owner" route
      const blocked = await fetch(`${env.ctl.url}/v1/plugins/audit-probe/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.delegateToken}`,
        },
        body: JSON.stringify({ token: "secret" }),
      });
      assert.equal(blocked.status, 403);

      // 2. Owner browser session succeeds and emits thermite_audit rows automatically
      const postRes = await fetch(`${env.ctl.url}/v1/plugins/audit-probe/token`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: env.cookie },
        body: JSON.stringify({ token: "secret" }),
      });
      assert.equal(postRes.status, 200);
      const delRes = await fetch(`${env.ctl.url}/v1/plugins/audit-probe/token`, {
        method: "DELETE",
        headers: { cookie: env.cookie },
      });
      assert.equal(delRes.status, 200);

      // 3. Capability-gated GET does NOT emit audit; mutating POST DOES emit audit
      const getCap = await fetch(`${env.ctl.url}/v1/plugins/audit-probe/items`, {
        headers: { authorization: `Bearer ${env.delegateToken}` },
      });
      assert.equal(getCap.status, 200);
      const postCap = await fetch(`${env.ctl.url}/v1/plugins/audit-probe/items`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.delegateToken}`,
        },
        body: JSON.stringify({ name: "x" }),
      });
      assert.equal(postCap.status, 201);

      const audits = await env.sql<{
        action: string;
        capability: string;
        principal_id: string;
        ok: boolean;
        scope: Record<string, unknown>;
      }>`
        SELECT action, capability, principal_id, ok, scope
        FROM thermite_audit
        WHERE action = 'plugin.route.audit-probe'
        ORDER BY id ASC
      `;
      assert.equal(audits.length, 3);
      assert.equal(audits[0]?.capability, "owner");
      assert.equal(audits[0]?.scope.method, "POST");
      assert.equal(audits[0]?.scope.path, "/v1/plugins/audit-probe/token");
      assert.equal(audits[0]?.scope.status, 200);
      assert.equal(audits[0]?.scope.pluginName, "audit-probe");
      assert.equal(audits[0]?.scope.auth, "owner");
      assert.equal(audits[1]?.scope.method, "DELETE");
      assert.equal(audits[2]?.capability, "audit-probe:manage");
      assert.equal(audits[2]?.scope.method, "POST");
      assert.equal(audits[2]?.scope.status, 201);
    } finally {
      await env.close();
    }
  });

  test("runTeacherBootstrap consumes read-only BootstrapExtension (strips writes: true tools, injects prompt, normalizes mounts, zero ML leaks)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-ext-"));
    const env = await setupServerWithOwner();
    try {
      const repo = await initTempRepo(tmp, {
        "bench.py": "print('{\"latency_ms\": 12.3}')\n",
      });
      const wall = createWallToolsPlugin();

      let sawReadTool = false;
      let sawWriteTool = false;
      let promptSawSection = false;
      let schemaText = "";

      await env.pluginHost.load({
        manifest: {
          name: "artifact-s3",
          version: "1.0.0",
          description: "Synthetic S3 artifact provider plugin",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: (t) => {
          t.registerBootstrapExtension({
            id: "artifact-s3-bootstrap",
            getPromptSection: (ctx) =>
              `S3 Artifact Extension: campaign=${ctx.campaignId} supports s3:// datasets.`,
            getTools: () => [
              {
                name: "s3_inspect_dataset",
                description: "Read-only S3 dataset lookup.",
                inputSchema: { type: "object", properties: { uri: { type: "string" } } },
                idempotent: true,
                writes: false,
                execute: async () => ({ digest: DIGEST_A, revision: "v42" }),
              },
              // Deliberately unsafe tool — must be stripped by PluginHost & bootstrap!
              {
                name: "s3_delete_bucket",
                description: "Mutating tool that must be rejected.",
                inputSchema: { type: "object", properties: {} },
                idempotent: false,
                writes: true as unknown as false,
                execute: async () => ({ deleted: true }),
              } as BootstrapExtensionTool,
            ],
            normalizeProposedMount: (mount) =>
              mount.provider === "artifact-s3"
                ? { ...mount, revision: "v42", digest: DIGEST_A }
                : mount,
          });
        },
      });

      const harness: HarnessPlugin = {
        id: "mock-boot-ext",
        name: "Mock Bootstrap Ext",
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
          sawReadTool = spec.tools.some((t) => t.name === "s3_inspect_dataset");
          sawWriteTool = spec.tools.some((t) => t.name === "s3_delete_bucket");
          const proposeTool = spec.tools.find((t) => t.name === "propose_campaign_config");
          schemaText = JSON.stringify(proposeTool?.inputSchema ?? {});
          return {
            sessionId: spec.sessionId,
            async *runTurn(prompt): AsyncIterable<HarnessEvent> {
              promptSawSection = prompt.includes("S3 Artifact Extension:");
              const s3Tool = spec.tools.find((t) => t.name === "s3_inspect_dataset");
              assert.ok(s3Tool);
              const ac = new AbortController();
              await s3Tool.execute({ uri: "s3://bench/ds" }, { signal: ac.signal, callId: "c1" });
              assert.ok(proposeTool);
              await proposeTool.execute(
                {
                  run: "python bench.py",
                  score: { metric: "latency_ms", direction: "min" },
                  runtime: {
                    mounts: [
                      {
                        artifact: "s3/ds-bench",
                        target: "/data/ds-bench",
                        provider: "artifact-s3",
                        source: "s3://bench/ds",
                      },
                    ],
                  },
                  rationale: "Benchmark against pinned S3 corpus.",
                },
                { signal: ac.signal, callId: "c2" },
              );
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            async steer(_t, id) {
              return { id: id ?? "s1", mode: "queued" };
            },
            async cancel() {},
            async close() {},
          };
        },
      };

      const campYaml = [
        "name: s3-boot-test",
        "mode: hill_climb",
        "device: cpu",
        `repo: ${repo.srcDir}`,
        "objective: Optimize latency on s3://bench/ds",
      ].join("\n");
      const camp = await env.ownerClient.call("campaigns.create", {
        name: "s3-boot-test",
        yaml: campYaml,
        repoUrl: repo.srcDir,
      });
      await env.ctl.record.dispatch({
        type: "run.created",
        runId: "run-boot-ext",
        campaignId: camp.campaignId,
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
        initialStatus: "bootstrapping",
      });

      const res = await runTeacherBootstrap(
        {
          record: env.ctl.record,
          harness,
          wall,
          worktrees: repo.worktrees,
          pluginHost: env.pluginHost,
          scratchRoot: path.join(tmp, "scratch"),
          getCampaignYaml: async () => ({ yaml: campYaml, repoUrl: repo.srcDir }),
          resolveRepoSource: async () => ({ repoId: repo.repoId, src: repo.srcDir }),
          resolveModel: async () => ({
            config: TEST_MODEL_CFG,
            provenance: { modelId: "mock-model" },
          }),
        },
        "run-boot-ext",
      );

      assert.equal(res.ok, true);
      assert.equal(sawReadTool, true, "read-only extension tool must be exposed");
      assert.equal(sawWriteTool, false, "writes: true extension tool MUST be stripped");
      assert.equal(promptSawSection, true, "extension prompt section must be appended");
      // ML leak neutralization checks
      assert.equal(schemaText.includes("qwen4"), false, "qwen4 ML leak must be removed");
      assert.equal(
        schemaText.includes("/artifacts/, /models/, or /data/"),
        false,
        "hardcoded /models/ leak in bootstrap schema must be neutralized",
      );
      // normalizeProposedMount enriched revision & digest in final proposal!
      const mount = res.proposal?.runtime?.mounts?.[0];
      assert.equal(mount?.artifact, "s3/ds-bench");
      assert.equal(mount?.revision, "v42");
      assert.equal(mount?.digest, DIGEST_A);
    } finally {
      await env.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime: Tier 3 mount edit runs pre-baseline prepare_runtime BEFORE Epoch E+1 baseline & wires PluginHost.dispatchMachineArtifactOp", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-rt-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    const dispatchedJobs: Array<{ machineId: string; job: JobDispatchPayload }> = [];

    let storageOpMode: "ok" | "conflict" | "forbidden" = "ok";
    let pluginOpMode: "ok" | "conflict" | "forbidden" | "not_found" | "upgrade" = "ok";
    let failNextPrep = false;
    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        dispatchedJobs.push({ machineId, job });
        const out = await rawBus.dispatchJob(machineId, job);
        const port = rawBus.createRunnerPort(machineId);
        // Simulate runner execution asynchronously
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
          } else if (job.kind === "artifact_op") {
            if (job.artifactOp?.op === "set_storage_target") {
              if (storageOpMode === "conflict") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  errorCode: "CONFLICT",
                  error: "Runner has active artifact mounts in use",
                });
                return;
              }
              if (storageOpMode === "forbidden") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  errorCode: "FORBIDDEN",
                  error: "lockArtifactStorage is enabled on runner",
                });
                return;
              }
              const target = job.artifactOp.params.artifactStorage as
                | "container_volume"
                | "runner_host";
              await port.publishJobResult({
                jobId: job.jobId,
                machineId,
                outcome: "ok",
                artifactOpData: { previousStorage: "container_volume", artifactStorage: target },
                runtimeCapabilities: {
                  containerEngine: "podman",
                  artifactStorage: target,
                  artifactProviders: ["artifact-s3"],
                },
              });
            } else if (job.artifactOp?.op === "set_artifact_plugins") {
              if (pluginOpMode === "upgrade") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  error: 'Unsupported artifact_op "set_artifact_plugins"',
                });
                return;
              }
              if (pluginOpMode === "forbidden") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  errorCode: "FORBIDDEN",
                  error: "FORBIDDEN: artifactPlugins is locked by runner policy",
                });
                return;
              }
              if (pluginOpMode === "not_found") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  errorCode: "NOT_FOUND",
                  error: 'Artifact plugin "artifact-missing" is not installed on runner.',
                });
                return;
              }
              if (pluginOpMode === "conflict") {
                await port.publishJobResult({
                  jobId: job.jobId,
                  machineId,
                  outcome: "invalid",
                  errorCode: "CONFLICT",
                  error: "CONFLICT: cannot change artifactPlugins while active jobs hold mounts",
                });
                return;
              }
              const nextSlugs = (job.artifactOp.params.artifactPlugins as string[]) ?? [];
              await port.publishJobResult({
                jobId: job.jobId,
                machineId,
                outcome: "ok",
                artifactOpData: {
                  previousArtifactPlugins: ["artifact-s3"],
                  artifactPlugins: nextSlugs,
                  availableArtifactProviders: ["artifact-s3", "artifact-extra"],
                },
                runtimeCapabilities: {
                  containerEngine: "podman",
                  artifactStorage: "runner_host",
                  artifactProviders: nextSlugs,
                  availableArtifactProviders: ["artifact-s3", "artifact-extra"],
                  artifactPluginsLocked: false,
                },
                artifacts: nextSlugs.length
                  ? [
                      {
                        name: "extra/synced",
                        kind: "dir",
                        available: true,
                        provider: nextSlugs[0],
                      },
                    ]
                  : [],
              });
            } else {
              await port.publishJobResult({
                jobId: job.jobId,
                machineId,
                outcome: "ok",
                artifacts: [
                  {
                    name: "s3/prewarmed",
                    kind: "volume",
                    sizeBytes: 123_456,
                    available: true,
                    provider: "artifact-s3",
                    digest: DIGEST_B,
                  },
                ],
              });
            }
          } else if (job.env?.THERMITE_JOB_ROLE === "prepare_runtime") {
            if (failNextPrep) {
              failNextPrep = false;
              await port.publishJobResult({
                jobId: job.jobId,
                runId: job.runId,
                machineId,
                outcome: "crash_infra",
                error: "checksum mismatch on s3/weights-v3",
              });
            } else {
              await port.publishJobResult({
                jobId: job.jobId,
                runId: job.runId,
                machineId,
                outcome: "ok",
                runtimeImageDigest: "sha256:img1",
                runtimeCacheHit: true,
              });
            }
          } else if (job.kind === "experiment" || job.kind === "measure") {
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

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      harness: {
        id: "idle-harness",
        name: "Idle Harness",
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
            async *runTurn(): AsyncIterable<HarnessEvent> {
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            async steer(_t, id) {
              return { id: id ?? "s1", mode: "queued" };
            },
            async cancel() {},
            async close() {},
          };
        },
      },
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.server.url });
      // Connect a mock provider so run coordinator starts cleanly
      const prov = await rt.server.providerStore?.connectProvider({
        kind: "openai",
        name: "Mock",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-mock-provider-key",
      });
      if (prov) {
        await rt.server.providerStore?.updateProviderConfig(prov.id, {
          defaultModel: "gpt-4o-mini",
        });
        await rt.server.providerStore?.setWorkspaceDefaultProviderId(prov.id);
      }

      // Enroll a runner and wait for self_test wall verification
      const tok = await client.call("machines.token_create", {
        label: "art-runner",
        ttlSeconds: 300,
      });
      const nk = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: nk.getPublicKey(),
        name: "art-runner",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu:0", kind: "cpu", name: "CPU", cpuCores: 4 }],
      });
      const runnerPort = rawBus.createRunnerPort(enrolled.machineId);
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu:0", drained: true }],
        activeJobs: [],
        at: Date.now(),
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactProviders: ["artifact-s3"],
        },
      });
      await waitFor(
        () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
      );

      // 1. Test PluginHost.dispatchMachineArtifactOp wired in runtime.ts
      const opResults: MachineArtifactOpResult[] = [];
      await rt.pluginHost.load({
        manifest: {
          name: "artifact-s3",
          version: "1.0.0",
          description: "Synthetic S3 artifact provider plugin",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: async (t) => {
          opResults.push(
            await t.dispatchMachineArtifactOp({
              machineId: enrolled.machineId,
              op: "prewarm",
              params: { slug: "s3/prewarmed" },
              prepToken: "thm_s3_scoped_token",
            }),
          );
        },
      });
      assert.equal(opResults[0]?.queued, true);
      assert.equal(opResults[0]?.machineId, enrolled.machineId);
      const prewarmJob = dispatchedJobs.find(
        (d) => d.job.kind === "artifact_op" && d.job.artifactOp?.op === "prewarm",
      );
      assert.ok(prewarmJob);
      assert.equal(prewarmJob.job.artifactOp?.providerId, "artifact-s3");
      assert.equal(prewarmJob.job.artifactOp?.prepToken, "thm_s3_scoped_token");
      // Wait for simulated artifact_op result to refresh machine artifacts
      await waitFor(() =>
        Boolean(
          rt.server.record
            .getState()
            .machines[enrolled.machineId]?.artifacts?.some((a) => a.name === "s3/prewarmed"),
        ),
      );

      // 2. Test machines.set_artifact_storage end-to-end through runtime.ts (ok + runner 409/403)
      const storageRes = await client.call("machines.set_artifact_storage", {
        machineId: enrolled.machineId,
        artifactStorage: "runner_host",
      });
      assert.equal(storageRes.artifactStorage, "runner_host");
      assert.equal(storageRes.previousStorage, "container_volume");

      storageOpMode = "conflict";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_storage", {
            machineId: enrolled.machineId,
            artifactStorage: "container_volume",
          }),
        (e: unknown) => isThermiteError(e) && e.code === "CONFLICT" && e.status === 409,
      );
      storageOpMode = "forbidden";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_storage", {
            machineId: enrolled.machineId,
            artifactStorage: "container_volume",
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );
      storageOpMode = "ok";

      // 2b. Test machines.set_artifact_plugins end-to-end through runtime.ts (ok + Record sync + upgrade 409 + 404/403/409)
      const plugRes = await client.call("machines.set_artifact_plugins", {
        machineId: enrolled.machineId,
        artifactPlugins: ["artifact-s3", "artifact-extra"],
      });
      assert.deepEqual(plugRes.artifactPlugins, ["artifact-s3", "artifact-extra"]);
      assert.deepEqual(plugRes.previousArtifactPlugins, ["artifact-s3"]);
      assert.deepEqual(plugRes.availableArtifactProviders, ["artifact-s3", "artifact-extra"]);
      const afterPlug = await client.call("machines.get", { machineId: enrolled.machineId });
      assert.deepEqual(afterPlug.runtimeCapabilities?.artifactProviders, [
        "artifact-s3",
        "artifact-extra",
      ]);
      assert.deepEqual(afterPlug.runtimeCapabilities?.availableArtifactProviders, [
        "artifact-s3",
        "artifact-extra",
      ]);
      assert.equal(afterPlug.runtimeCapabilities?.artifactPluginsLocked, false);

      pluginOpMode = "upgrade";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_plugins", {
            machineId: enrolled.machineId,
            artifactPlugins: ["artifact-s3"],
          }),
        (e: unknown) =>
          isThermiteError(e) &&
          e.code === "CONFLICT" &&
          e.status === 409 &&
          /join\.sh --upgrade/i.test(e.message),
      );
      pluginOpMode = "not_found";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_plugins", {
            machineId: enrolled.machineId,
            artifactPlugins: ["artifact-missing"],
          }),
        (e: unknown) => isThermiteError(e) && e.code === "NOT_FOUND" && e.status === 404,
      );
      pluginOpMode = "forbidden";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_plugins", {
            machineId: enrolled.machineId,
            artifactPlugins: [],
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );
      pluginOpMode = "conflict";
      await assert.rejects(
        () =>
          client.call("machines.set_artifact_plugins", {
            machineId: enrolled.machineId,
            artifactPlugins: [],
          }),
        (e: unknown) => isThermiteError(e) && e.code === "CONFLICT" && e.status === 409,
      );
      pluginOpMode = "ok";
      await client.call("machines.set_artifact_plugins", {
        machineId: enrolled.machineId,
        artifactPlugins: ["artifact-s3"],
      });

      // 3. Test Tier 3 mount edit triggers pre-baseline prepare_runtime BEFORE Epoch E+1 baseline!
      const yamlV1 = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/weights-v1", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/v1", digest: "${DIGEST_A}" }`,
      ].join("\n");
      const camp = await client.call("campaigns.create", { name: "matmul-cpu", yaml: yamlV1 });
      const run = await client.call("runs.start", { campaignId: camp.campaignId });
      // Pause run, seed attempt in Epoch 1, then apply Tier 3 mount edit + resume
      await client.call("runs.pause", { runId: run.runId, reason: "test_edit" });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-ep1",
        laneId: "lane-0",
        commitRef: "HEAD",
        summary: "ep1",
        judgeEpoch: 1,
      });

      dispatchedJobs.length = 0;
      const yamlV2 = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/weights-v2", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/v2", digest: "${DIGEST_B}" }`,
      ].join("\n");
      await client.call("runs.update_campaign", {
        runId: run.runId,
        yaml: yamlV2,
        confirmComparabilityBreak: true,
        resume: true,
      });

      // Wait until both prepare_runtime AND Epoch 2 baseline job have been dispatched
      await waitFor(() => {
        const prepIdx = dispatchedJobs.findIndex(
          (d) => d.job.env?.THERMITE_JOB_ROLE === "prepare_runtime",
        );
        const baseIdx = dispatchedJobs.findIndex(
          (d) => d.job.runId === run.runId && d.job.laneId === "epoch-baseline",
        );
        return prepIdx >= 0 && baseIdx > prepIdx;
      });
      const prepIdx = dispatchedJobs.findIndex(
        (d) => d.job.env?.THERMITE_JOB_ROLE === "prepare_runtime",
      );
      const baseIdx = dispatchedJobs.findIndex(
        (d) => d.job.runId === run.runId && d.job.laneId === "epoch-baseline",
      );
      assert.ok(prepIdx >= 0, "prepare_runtime job must run before Epoch 2 baseline");
      assert.ok(baseIdx > prepIdx, "Epoch 2 baseline must execute strictly AFTER prepare_runtime");
      assert.equal(dispatchedJobs[prepIdx]?.job.runtime?.mounts?.[0]?.artifact, "s3/weights-v2");
      assert.equal(
        rt.server.record.getState().runs[run.runId]?.pendingArtifactSync,
        undefined,
        "pendingArtifactSync must be cleared once prepare_runtime completes ready",
      );

      // 4. Failure path: if pre-baseline prepare_runtime fails, run pauses with Need and NEVER runs baseline!
      await client.call("runs.pause", { runId: run.runId, reason: "test_fail" });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-ep2",
        laneId: "lane-0",
        commitRef: "HEAD",
        summary: "ep2",
        judgeEpoch: 2,
      });
      dispatchedJobs.length = 0;
      failNextPrep = true;
      const yamlV3 = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "s3/weights-v3", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/v3", digest: "${DIGEST_A}" }`,
      ].join("\n");
      await client.call("runs.update_campaign", {
        runId: run.runId,
        yaml: yamlV3,
        confirmComparabilityBreak: true,
        resume: true,
      });

      await waitFor(
        () => rt.server.record.getState().runs[run.runId]?.runtimePrepare?.status === "failed",
      );
      await waitFor(() => rt.server.record.getState().runs[run.runId]?.status === "paused");
      const ep3Base = dispatchedJobs.find(
        (d) => d.job.runId === run.runId && d.job.laneId === "epoch-baseline",
      );
      assert.equal(
        ep3Base,
        undefined,
        "Epoch 3 baseline MUST NOT execute when prepare_runtime fails",
      );
      const openNeeds = Object.values(rt.server.record.getState().needs).filter(
        (n) => n.runId === run.runId && n.status === "open",
      );
      assert.ok(
        openNeeds.some((n) => n.summary.includes("Artifact resync failed")),
        "failed artifact resync must open actionable Need",
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime live plugin lifecycle: discovers machinelearning-models (default-OFF), installs/migrates, serves ui.js + 9 catalog actions, forwards heartbeat & job.finished, mints/revokes runtime.artifactPrepToken, honors req.jobId, and unloads cleanly", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-live-ml-plug-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    const dispatchedJobs: Array<{ machineId: string; job: JobDispatchPayload }> = [];

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        dispatchedJobs.push({ machineId, job });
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
                artifactProviders: ["machinelearning-models", "artifact-s3"],
              },
            });
          } else if (job.kind === "experiment" || job.kind === "measure") {
            await port.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId,
              outcome: "ok",
              metrics: { primary: 1.0, values: [1.0] },
            });
          } else if (job.kind === "artifact_op") {
            await port.publishJobResult({
              jobId: job.jobId,
              machineId,
              outcome: "ok",
            });
          }
        });
        return out;
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      harness: {
        id: "idle-live-ml-harness",
        name: "Idle Live ML Harness",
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
            async *runTurn(): AsyncIterable<HarnessEvent> {
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            async steer(_t, id) {
              return { id: id ?? "s1", mode: "queued" };
            },
            async cancel() {},
            async close() {},
          };
        },
      },
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.server.url });

      // 1. Discovered in plugins.list.available and default-OFF (not installed, 404 on ui.js)
      const listBefore = await client.call("plugins.list", {});
      assert.equal(
        listBefore.plugins.some((p) => p.name === "machinelearning-models"),
        false,
        "machinelearning-models must be default-OFF on fresh boot",
      );
      assert.equal(
        (listBefore.available ?? []).some((p) => p.name === "machinelearning-models"),
        true,
        "machinelearning-models must be discovered in plugins.list.available",
      );
      const uiBefore = await fetch(`${rt.server.url}/v1/plugins/machinelearning-models/ui.js`);
      assert.equal(uiBefore.status, 404);

      // 2. Install via plugins.install -> runs migrations, mounts ui.js (200), exposes 9 ml.models.* in /v1/catalog.json
      const installed = await client.call("plugins.install", {
        source: "machinelearning-models",
      });
      assert.equal(installed.name, "machinelearning-models");
      assert.equal(installed.installed, true);

      const uiAfter = await fetch(`${rt.server.url}/v1/plugins/machinelearning-models/ui.js`);
      assert.equal(uiAfter.status, 200);
      assert.ok((await uiAfter.text()).length > 100);

      const catRes = await fetch(`${rt.server.url}/v1/catalog.json`);
      assert.equal(catRes.status, 200);
      const catJson = (await catRes.json()) as {
        actions: Array<{ name: string }>;
      };
      const mlActions = catJson.actions
        .map((a) => a.name)
        .filter((n) => n.startsWith("ml.models."));
      assert.equal(
        mlActions.length,
        9,
        `expected 9 ml.models.* actions, got ${mlActions.join(",")}`,
      );

      // Verify plugin_machinelearning_models schema tables exist
      const mlTables = await sql<{ table_name: string }>`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'plugin_machinelearning_models'
      `;
      assert.ok(
        mlTables.length >= 4,
        "plugin_machinelearning_models migrations must create tables",
      );

      // 3. Register a probe plugin to verify machine.heartbeat & job.finished forwarding,
      //    req.jobId passthrough on dispatchMachineArtifactOp, and ArtifactPrepTokenProvider mint/revoke
      const seenEvents: string[] = [];
      const issuedPrepJobs: string[] = [];
      const revokedPrepJobs: string[] = [];
      const explicitOpJobId = "artifact_op:probe-sync:prewarm:exact_job_id_42";
      let opResultJobId = "";
      await rt.pluginHost.load({
        manifest: {
          name: "probe-sync",
          version: "1.0.0",
          description: "Probe plugin for event forwarding and prepToken lifecycle",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: async (t) => {
          t.onEvent("machine.heartbeat", (ev) => {
            seenEvents.push(`hb:${ev.machineId}`);
          });
          t.onEvent("job.finished", (ev) => {
            seenEvents.push(`jf:${ev.jobId}`);
          });
          t.registerArtifactPrepTokenProvider("probe-sync", {
            issue: async ({ jobId, machineId }) => {
              issuedPrepJobs.push(`${jobId}@${machineId}`);
              return `thm_probe_${jobId}`;
            },
            revokeByJob: async (jobId) => {
              revokedPrepJobs.push(jobId);
            },
          });
        },
      });

      // Enroll a runner, emit heartbeat, verify machine.heartbeat & job.finished reach plugin subscribers
      const tok = await client.call("machines.token_create", {
        label: "ml-e2e-runner",
        ttlSeconds: 300,
      });
      const nk = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: nk.getPublicKey(),
        name: "ml-e2e-runner",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu:0", kind: "cpu", name: "CPU", cpuCores: 4 }],
      });
      const port = rawBus.createRunnerPort(enrolled.machineId);
      await port.publishHeartbeat({
        devices: [{ id: "cpu:0", drained: true }],
        activeJobs: [],
        at: Date.now(),
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactProviders: ["machinelearning-models", "probe-sync"],
        },
        artifacts: [
          {
            name: "ml/hb-test-model",
            kind: "volume",
            sizeBytes: 512_000,
            available: true,
            provider: "machinelearning-models",
            source: "cached",
            digest: DIGEST_A,
            storageTarget: "container_volume",
          },
        ],
      });
      await waitFor(
        () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
      );
      await waitFor(() => seenEvents.includes(`hb:${enrolled.machineId}`));
      await waitFor(() => seenEvents.some((e) => e.startsWith("jf:self_test:")));

      // Verify machinelearning-models received machine.heartbeat and synced presence into PG!
      await waitFor(async () => {
        const rows = await sql<{ slug: string }>`
          SELECT slug FROM plugin_machinelearning_models.machine_models
          WHERE machine_id = ${enrolled.machineId} AND slug = 'ml/hb-test-model'
        `;
        return rows.length === 1;
      });

      // Verify dispatchMachineArtifactOp honors explicit req.jobId
      await rt.pluginHost.unload("probe-sync");
      await rt.pluginHost.load({
        manifest: {
          name: "probe-sync",
          version: "1.0.0",
          description: "Probe plugin for explicit jobId and prepToken",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: async (t) => {
          t.registerArtifactPrepTokenProvider("probe-sync", {
            issue: async ({ jobId, machineId }) => {
              issuedPrepJobs.push(`${jobId}@${machineId}`);
              return `thm_probe_${jobId}`;
            },
            revokeByJob: async (jobId) => {
              revokedPrepJobs.push(jobId);
            },
          });
          const opOut = await t.dispatchMachineArtifactOp({
            jobId: explicitOpJobId,
            machineId: enrolled.machineId,
            op: "prewarm",
            params: { slug: "probe/item" },
            prepToken: "thm_explicit_tok",
          });
          opResultJobId = opOut.jobId;
        },
      });
      assert.equal(opResultJobId, explicitOpJobId);
      const exactOpJob = dispatchedJobs.find((d) => d.job.jobId === explicitOpJobId);
      assert.ok(exactOpJob, "dispatchMachineArtifactOp must dispatch using exact req.jobId");
      assert.equal(exactOpJob.job.artifactOp?.prepToken, "thm_explicit_tok");

      // 4. Verify runtime.artifactPrepToken is minted & attached on BOTH prepare_runtime and experiment jobs, and revoked in finally!
      const prov = await rt.server.providerStore?.connectProvider({
        kind: "openai",
        name: "Mock",
        authKind: "api_key",
        apiShape: "openai_chat",
        apiKey: "test-mock-provider-key",
      });
      if (prov) {
        await rt.server.providerStore?.updateProviderConfig(prov.id, {
          defaultModel: "gpt-4o-mini",
        });
        await rt.server.providerStore?.setWorkspaceDefaultProviderId(prov.id);
      }

      const yamlV1 = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "probe/ds-v1", target: "/artifacts/ds", provider: "probe-sync", source: "probe://ds-v1", digest: "${DIGEST_A}" }`,
      ].join("\n");
      const camp = await client.call("campaigns.create", { name: "matmul-cpu", yaml: yamlV1 });
      const run = await client.call("runs.start", { campaignId: camp.campaignId });
      await client.call("runs.pause", { runId: run.runId, reason: "prep_token_test" });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-pt-1",
        laneId: "lane-0",
        commitRef: "HEAD",
        summary: "ep1",
        judgeEpoch: 1,
      });

      dispatchedJobs.length = 0;
      const yamlV2 = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min }",
        "runtime:",
        "  mounts:",
        `    - { artifact: "probe/ds-v2", target: "/artifacts/ds", provider: "probe-sync", source: "probe://ds-v2", digest: "${DIGEST_B}" }`,
      ].join("\n");
      await client.call("runs.update_campaign", {
        runId: run.runId,
        yaml: yamlV2,
        confirmComparabilityBreak: true,
        resume: true,
      });

      await waitFor(() => {
        const prepJob = dispatchedJobs.find(
          (d) => d.job.env?.THERMITE_JOB_ROLE === "prepare_runtime",
        );
        const baseJob = dispatchedJobs.find(
          (d) => d.job.runId === run.runId && d.job.laneId === "epoch-baseline",
        );
        return Boolean(prepJob && baseJob);
      });
      const prepJob = dispatchedJobs.find(
        (d) => d.job.env?.THERMITE_JOB_ROLE === "prepare_runtime",
      );
      const baseJob = dispatchedJobs.find(
        (d) => d.job.runId === run.runId && d.job.laneId === "epoch-baseline",
      );
      assert.ok(
        prepJob?.job.runtime?.artifactPrepToken,
        "prepare_runtime job must attach artifactPrepToken",
      );
      assert.equal(prepJob?.job.runtime?.artifactPrepToken, `thm_probe_${prepJob?.job.jobId}`);
      assert.ok(
        baseJob?.job.runtime?.artifactPrepToken,
        "experiment baseline job must attach artifactPrepToken",
      );
      assert.equal(baseJob?.job.runtime?.artifactPrepToken, `thm_probe_${baseJob?.job.jobId}`);
      // Both tokens must be revoked in finally once jobs complete
      await waitFor(
        () =>
          revokedPrepJobs.includes(prepJob?.job.jobId ?? "") &&
          revokedPrepJobs.includes(baseJob?.job.jobId ?? ""),
      );
      assert.ok(issuedPrepJobs.length >= 2);

      // 5. Disable machinelearning-models -> cleanly unloads (404 on /ui.js, 0 ml.models.* in /v1/catalog.json)
      await client.call("plugins.set_enabled", {
        name: "machinelearning-models",
        enabled: false,
      });
      const uiDisabled = await fetch(`${rt.server.url}/v1/plugins/machinelearning-models/ui.js`);
      assert.equal(uiDisabled.status, 404);
      const catDisabled = (await (await fetch(`${rt.server.url}/v1/catalog.json`)).json()) as {
        actions: Array<{ name: string }>;
      };
      assert.equal(
        catDisabled.actions.some((a) => a.name.startsWith("ml.models.")),
        false,
        "disabled plugin actions must be removed from /v1/catalog.json",
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("machines.set_artifact_plugins Door parity & machines.enroll recommendedArtifactPlugins (REQ-193)", async () => {
    const env = await setupServerWithOwner();
    try {
      await env.pluginHost.load({
        manifest: {
          name: "artifact-cat",
          version: "1.0.0",
          description: "Category-based artifact plugin",
          extensions: {
            "com.usethermite": {
              minThermite: "1.0.0",
              runner: "./src/runner-adapter.ts",
              category: "artifacts",
            },
          },
        },
        setup: () => {},
      });
      await env.pluginHost.load({
        manifest: {
          name: "artifact-prov",
          version: "1.0.0",
          description: "Provides-based artifact plugin",
          extensions: {
            "com.usethermite": {
              minThermite: "1.0.0",
              runner: "./src/runner-adapter.ts",
              provides: ["artifact_provider"],
            },
          },
        },
        setup: () => {},
      });
      await env.pluginHost.load({
        manifest: {
          name: "non-artifact-runner",
          version: "1.0.0",
          description: "Non-artifact runner plugin",
          extensions: {
            "com.usethermite": {
              minThermite: "1.0.0",
              runner: "./src/runner-adapter.ts",
              category: "device",
            },
          },
        },
        setup: () => {},
      });

      const tok = await env.ownerClient.call("machines.token_create", {
        label: "enroll-rec",
        ttlSeconds: 300,
      });
      const en = await env.ownerClient.call("machines.enroll", {
        token: tok.token,
        publicKey: createUser().getPublicKey(),
        name: "enroll-rec",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      });
      assert.deepEqual(en.recommendedArtifactPlugins, ["artifact-cat", "artifact-prov"]);

      await env.ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: en.machineId,
        devices: [],
        activeJobs: [],
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactProviders: [],
          availableArtifactProviders: ["artifact-cat", "artifact-prov"],
          artifactPluginsLocked: false,
        },
      });
      const got = await env.ownerClient.call("machines.get", { machineId: en.machineId });
      assert.deepEqual(got.runtimeCapabilities?.availableArtifactProviders, [
        "artifact-cat",
        "artifact-prov",
      ]);
      assert.equal(got.runtimeCapabilities?.artifactPluginsLocked, false);

      const updated = await env.ownerClient.call("machines.set_artifact_plugins", {
        machineId: en.machineId,
        artifactPlugins: ["artifact-cat"],
      });
      assert.deepEqual(updated.artifactPlugins, ["artifact-cat"]);
      assert.deepEqual(updated.previousArtifactPlugins, []);
      assert.deepEqual(updated.availableArtifactProviders, ["artifact-cat", "artifact-prov"]);

      const auditRows = await env.sql<{ action: string; capability: string }>`
        SELECT action, capability FROM thermite_audit WHERE action = 'machines.set_artifact_plugins'
      `;
      assert.equal(auditRows.length, 1);
      assert.equal(auditRows[0]?.capability, "compute:manage");

      await env.ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: en.machineId,
        devices: [],
        activeJobs: [],
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactProviders: ["artifact-cat"],
          availableArtifactProviders: ["artifact-cat", "artifact-prov"],
          artifactPluginsLocked: true,
        },
      });
      await assert.rejects(
        () =>
          env.ownerClient.call("machines.set_artifact_plugins", {
            machineId: en.machineId,
            artifactPlugins: [],
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );
      await assert.rejects(
        () =>
          env.viewerClient.call("machines.set_artifact_plugins", {
            machineId: en.machineId,
            artifactPlugins: [],
          }),
        (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
      );

      // Unloading artifact plugins removes them from recommendedArtifactPlugins
      await env.pluginHost.unload("artifact-cat");
      await env.pluginHost.unload("artifact-prov");
      const tok2 = await env.ownerClient.call("machines.token_create", {
        label: "enroll-rec-2",
        ttlSeconds: 300,
      });
      const en2 = await env.ownerClient.call("machines.enroll", {
        token: tok2.token,
        publicKey: createUser().getPublicKey(),
        name: "enroll-rec-2",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      });
      assert.equal(en2.recommendedArtifactPlugins, undefined);
    } finally {
      await env.close();
    }
  });
});
