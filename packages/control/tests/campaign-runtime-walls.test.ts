import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type { ControlState, JobStepResult } from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import {
  buildZoneTools,
  createCampaignEngine,
  createControlServer,
  createJudgeSnapshot,
  createWallToolsPlugin,
  createWorktreeManager,
  type HarnessModelConfig,
  type JobDispatchPayload,
  MAX_SNAPSHOT_DOCKERFILE_BYTES,
  parseCampaignYaml,
  parsePrepareRuntimeLine,
  registerDefaultJudge,
  renderBootstrappedCampaignYaml,
  runTeacherBootstrap,
  validateAndDiffWorktree,
} from "../src/index.ts";
import { buildWorkerPrompts } from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const TEST_MODEL_CFG: HarnessModelConfig = {
  model: { id: "mock-model" },
  provider: { id: "mock-prov", authKind: "api_key", apiShape: "openai_chat" },
  credentials: async () => ({}),
};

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
  const mirrored = await worktrees.ensureBareMirror("rt-repo", srcDir);
  return { srcDir, worktrees, repoId: mirrored.repoId, mirrorDir: mirrored.mirrorDir };
}

async function setupServerWithOwner() {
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
  });
  const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "runtime-test-password" }),
  });
  assert.equal(bootRes.status, 201);
  const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
  const viewerTok = await ownerClient.call("tokens.create", {
    label: "viewer-tok",
    principalKind: "operator_token",
    profile: "viewer",
  });
  const operatorTok = await ownerClient.call("tokens.create", {
    label: "operator-tok",
    principalKind: "operator_token",
    profile: "operator",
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
    bus,
    dispatched,
    pluginHost,
    ctl,
    cookie,
    ownerClient,
    viewerClient: createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token }),
    operatorClient: createThermiteClient({ baseUrl: ctl.url, token: operatorTok.token }),
    delegateClient: createThermiteClient({ baseUrl: ctl.url, token: delegateTok.token }),
    ownerToken: ownerTok.token,
    async close() {
      await ctl.close();
      await sql.end();
    },
  };
}

async function seedMachine(
  env: Awaited<ReturnType<typeof setupServerWithOwner>>,
  opts: {
    machineId: string;
    name: string;
    status?: "online" | "offline" | "retired";
    devices: Array<{ id: string; kind: string; name: string; memoryBytes?: number }>;
    deviceProbes?: Array<{
      ok: boolean;
      devicePluginId: string;
      probes: Record<string, string>;
      detail?: string;
    }>;
    runtimeCapabilities?: {
      containerEngine?: "podman" | "docker" | "none";
      cdiReady?: boolean;
      allowDockerfileBuild?: boolean;
      imagePolicyMode?: "any" | "allowlist";
      requireDigestPin?: boolean;
      cacheUsedBytes?: number;
      cacheLimitBytes?: number;
      defaultImage?: string;
      notebooksSupported?: boolean;
      allowNotebookEgress?: boolean;
    };
    artifacts?: Array<{
      name: string;
      kind: "file" | "dir";
      sizeBytes?: number;
      available: boolean;
    }>;
  },
) {
  await env.sql`
    INSERT INTO thermite_machines (machine_id, name, public_key, status, wall_plugin, wall_version, wall_passed, devices)
    VALUES (${opts.machineId}, ${opts.name}, ${`UKEY_${opts.machineId}`}, ${opts.status ?? "online"}, 'wall-container', '1.0.0', TRUE, ${JSON.stringify(opts.devices)}::jsonb)
  `;
  await env.ctl.record.dispatch({
    type: "machine.enrolled",
    machineId: opts.machineId,
    devices: opts.devices,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    ...(opts.deviceProbes ? { deviceProbes: opts.deviceProbes } : {}),
    ...(opts.runtimeCapabilities ? { runtimeCapabilities: opts.runtimeCapabilities } : {}),
    ...(opts.artifacts ? { artifacts: opts.artifacts } : {}),
  });
  await env.ctl.record.dispatch({
    type: "machine.wall_checked",
    machineId: opts.machineId,
    passed: true,
    proofDigest: "a".repeat(64),
    detail: "ok",
    ...(opts.deviceProbes ? { deviceProbes: opts.deviceProbes } : {}),
    ...(opts.runtimeCapabilities ? { runtimeCapabilities: opts.runtimeCapabilities } : {}),
    ...(opts.artifacts ? { artifacts: opts.artifacts } : {}),
  });
  if (opts.status && opts.status !== "online") {
    await env.ctl.record.dispatch({
      type: "machine.status_changed",
      machineId: opts.machineId,
      status: opts.status,
    });
  }
}

test.describe("Campaign Runtime Environments, Device Walls & Shared-Workspace Goals (Control M2)", () => {
  test("machines.prune_runtime_cache parity (REST 202 + MCP + audit + 403 internal/viewer) & machines metadata readout", async () => {
    const env = await setupServerWithOwner();
    try {
      await seedMachine(env, {
        machineId: "m-gpu-1",
        name: "gpu-node-01",
        devices: [
          { id: "cpu-0", kind: "cpu", name: "CPU (16 cores)", memoryBytes: 32 * 1024 ** 3 },
          { id: "cuda-0", kind: "cuda", name: "RTX 4090", memoryBytes: 24 * 1024 ** 3 },
        ],
        deviceProbes: [
          { ok: true, devicePluginId: "device-cuda", probes: { cdi: "ok", driver: "580.178" } },
        ],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          allowDockerfileBuild: true,
          imagePolicyMode: "any",
          cacheUsedBytes: 4_200_000_000,
          cacheLimitBytes: 40_000_000_000,
          notebooksSupported: true,
          allowNotebookEgress: false,
        },
        artifacts: [
          { name: "models/llama-3", kind: "dir", sizeBytes: 8_000_000_000, available: true },
        ],
      });
      await seedMachine(env, {
        machineId: "m-off",
        name: "offline-node",
        status: "offline",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)" }],
      });

      // 1. machines.list / machines.get expose deviceProbes, runtimeCapabilities, logical artifacts (no host paths)
      const listed = await env.ownerClient.call("machines.list", {});
      const m1 = listed.machines.find((m) => m.machineId === "m-gpu-1");
      assert.ok(m1);
      assert.equal(m1.deviceProbes?.[0]?.devicePluginId, "device-cuda");
      assert.equal(m1.runtimeCapabilities?.cdiReady, true);
      assert.equal(m1.runtimeCapabilities?.containerEngine, "podman");
      assert.equal(m1.runtimeCapabilities?.notebooksSupported, true);
      assert.equal(m1.runtimeCapabilities?.allowNotebookEgress, false);
      const got = await env.ownerClient.call("machines.get", { machineId: "m-gpu-1" });
      assert.equal(got.runtimeCapabilities?.notebooksSupported, true);
      assert.equal(got.runtimeCapabilities?.allowNotebookEgress, false);
      assert.deepEqual(m1.artifacts, [
        { name: "models/llama-3", kind: "dir", sizeBytes: 8_000_000_000, available: true },
      ]);

      // 2. REST POST /v1/machines/:id/runtime-cache/prune -> 202 + cache-control: no-store + NATS prune_cache dispatch
      const restRes = await fetch(`${env.ctl.url}/v1/machines/m-gpu-1/runtime-cache/prune`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ all: true, maxCacheGb: 10 }),
      });
      assert.equal(restRes.status, 202);
      assert.equal(restRes.headers.get("cache-control"), "no-store");
      const restJson = (await restRes.json()) as {
        queued: boolean;
        machineId: string;
        jobId?: string;
      };
      assert.equal(restJson.queued, true);
      assert.equal(restJson.machineId, "m-gpu-1");
      assert.ok(restJson.jobId?.startsWith("prune_cache:m-gpu-1:"));
      assert.equal(env.dispatched.at(-1)?.job.kind, "prune_cache");
      assert.equal(env.dispatched.at(-1)?.job.env?.THERMITE_PRUNE_ALL, "1");
      assert.equal(env.dispatched.at(-1)?.job.env?.THERMITE_PRUNE_MAX_CACHE_GB, "10");

      // 3. MCP parity (machines_prune_runtime_cache)
      const mcpRes = await fetch(`${env.ctl.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "machines_prune_runtime_cache", arguments: { machineId: "m-gpu-1" } },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpBody = (await mcpRes.json()) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      assert.notEqual(mcpBody.result?.isError, true);
      assert.match(mcpBody.result?.content?.[0]?.text ?? "", /"queued":\s*true/);

      // 4. Rejects offline machine (409 CONFLICT)
      await assert.rejects(
        () => env.ownerClient.call("machines.prune_runtime_cache", { machineId: "m-off" }),
        (err) => isThermiteError(err) && err.code === "CONFLICT",
      );

      // 5. PolicyGrant enforcement: viewer lacks compute:manage (403); run_worker & run_advisor always 403
      await assert.rejects(
        () => env.viewerClient.call("machines.prune_runtime_cache", { machineId: "m-gpu-1" }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      for (const role of ["run_worker", "run_advisor"] as const) {
        const res = await fetch(`${env.ctl.url}/v1/machines/m-gpu-1/runtime-cache/prune`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.ownerToken}`,
            "x-thermite-internal-role": role,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 403, `Internal caller ${role} must be denied`);
      }

      // 6. Audit row emitted for machines.prune_runtime_cache
      const audits = await env.sql<{ action: string; capability: string }>`
        SELECT action, capability FROM thermite_audit WHERE action = 'machines.prune_runtime_cache'
      `;
      assert.ok(audits.length >= 2);
      assert.equal(audits[0]?.capability, "compute:manage");
    } finally {
      await env.close();
    }
  });

  test("campaigns.validate & campaigns.dry_run return modeRequirements, unpinned tag warnings, and CDI/artifact/policy readiness", async () => {
    const env = await setupServerWithOwner();
    try {
      // 1. Research mode: devicePolicy "none", zero machine warning even with 0 machines, rejects runtime:
      const resDry = await env.ownerClient.call("campaigns.dry_run", {
        yaml: "name: lit-check\nmode: research\ntopic: CUDA graphs\n",
      });
      assert.equal(resDry.valid, true);
      assert.equal(resDry.modeRequirements?.devicePolicy, "none");
      assert.equal(resDry.modeRequirements?.wallPolicy, "none");
      assert.equal(resDry.modeRequirements?.supportsRuntimeConfig, false);
      assert.equal(resDry.modeRequirements?.supportsBootstrapRuntime, false);
      assert.equal(
        resDry.warnings.some((w) => /No online machines match/i.test(w)),
        false,
      );
      const resWithRt = await env.ownerClient.call("campaigns.validate", {
        yaml: "name: bad-res\nmode: research\ntopic: x\nruntime:\n  image: alpine:3.20\n",
      });
      assert.equal(resWithRt.valid, false);
      assert.match(resWithRt.errors.join(" "), /does not support runtime configuration/i);

      // 2. Seed degraded-CDI / missing-artifact GPU machine + ready GPU machine
      await seedMachine(env, {
        machineId: "m-bad-gpu",
        name: "gpu-unready",
        devices: [
          { id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", memoryBytes: 16 * 1024 ** 3 },
          { id: "cuda-0", kind: "cuda", name: "V100", memoryBytes: 16 * 1024 ** 3 },
        ],
        deviceProbes: [
          {
            ok: false,
            devicePluginId: "device-cuda",
            probes: { cdi: "missing" },
            detail: "CDI spec /etc/cdi/nvidia.yaml not found",
          },
        ],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: false,
          allowDockerfileBuild: false,
          requireDigestPin: true,
        },
        artifacts: [],
      });

      const yamlUnpinned = [
        "name: gpu-bench",
        "mode: goal",
        "device: cuda",
        "runtime:",
        "  image: docker.io/acme/cuda-zig:latest",
        "  mounts:",
        "    - { artifact: models/llama-3, target: /models/llama-3, env: MODEL_PATH }",
        "goals:",
        '  - { id: smoke, run: "echo ok" }',
      ].join("\n");

      const val = await env.ownerClient.call("campaigns.validate", { yaml: yamlUnpinned });
      assert.equal(val.valid, true);
      assert.equal(val.modeRequirements?.supportsRuntimeConfig, true);
      assert.equal(val.modeRequirements?.supportsBootstrapRuntime, true);
      assert.ok(val.runtimeWarnings?.some((w) => /not pinned by @sha256/i.test(w)));

      const dryBad = await env.ownerClient.call("campaigns.dry_run", {
        yaml: yamlUnpinned,
        machineIds: ["m-bad-gpu"],
      });
      assert.equal(dryBad.readiness?.ready, false);
      assert.equal(dryBad.readiness?.machines?.[0]?.deviceReady, false);
      assert.equal(dryBad.readiness?.machines?.[0]?.artifactsReady, false);
      assert.deepEqual(dryBad.readiness?.machines?.[0]?.missingArtifacts, ["models/llama-3"]);
      assert.ok(
        dryBad.readiness?.issues?.some((i) => /CDI spec|cdi/i.test(i)),
        `expected CDI issue in ${JSON.stringify(dryBad.readiness)}`,
      );
      assert.ok(
        dryBad.readiness?.issues?.some((i) => /models\/llama-3/i.test(i)),
        `expected missing artifact issue`,
      );
      assert.ok(
        dryBad.readiness?.issues?.some((i) => /requireDigestPin/i.test(i)),
        `expected digest pin issue`,
      );

      // 3. Seed ready GPU machine -> readiness.ready === true
      await seedMachine(env, {
        machineId: "m-good-gpu",
        name: "gpu-ready",
        devices: [
          { id: "cpu-0", kind: "cpu", name: "CPU (16 cores)", memoryBytes: 32 * 1024 ** 3 },
          { id: "cuda-0", kind: "cuda", name: "RTX 4090", memoryBytes: 24 * 1024 ** 3 },
        ],
        deviceProbes: [{ ok: true, devicePluginId: "device-cuda", probes: { cdi: "ok" } }],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          allowDockerfileBuild: true,
          requireDigestPin: false,
        },
        artifacts: [{ name: "models/llama-3", kind: "dir", available: true }],
      });
      const dryGood = await env.ownerClient.call("campaigns.dry_run", {
        yaml: yamlUnpinned,
        machineIds: ["m-good-gpu"],
      });
      assert.equal(dryGood.readiness?.ready, true);
      assert.equal(dryGood.readiness?.machines?.[0]?.ready, true);
    } finally {
      await env.close();
    }
  });

  test("runs.confirm_bootstrap edits runtime.dockerfile_inline / clears to Default & Tier 3 runs.update_campaign enforces runs:edit_judge + epoch bump", async () => {
    const env = await setupServerWithOwner();
    try {
      await seedMachine(env, {
        machineId: "m-cpu-1",
        name: "cpu-node",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", memoryBytes: 16 * 1024 ** 3 }],
      });

      // 1. Create bootstrap-enabled campaign
      const bootYaml = [
        "name: zig-cuda-boot",
        "mode: goal",
        "device: cpu",
        "objective: Make all tests pass fast",
        "runtime:",
        "  bootstrap: true",
        '  guidance: "Zig 0.14 + Python 3.12"',
      ].join("\n");
      const cmp = await env.ownerClient.call("campaigns.create", {
        name: "zig-cuda-boot",
        yaml: bootYaml,
      });
      const started = await env.ownerClient.call("runs.start", { campaignId: cmp.campaignId });
      assert.equal(started.status, "bootstrapping");

      // Simulate Teacher proposing a runtime.dockerfile_inline
      const proposedYaml = [
        "name: zig-cuda-boot",
        "mode: goal",
        "device: cpu",
        "runtime:",
        "  dockerfile_inline: |",
        "    FROM python:3.12-slim",
        "    RUN echo proposed",
        "objective: Make all tests pass fast",
        "goals:",
        '  - { id: tests, run: "pytest -q" }',
        "",
      ].join("\n");
      const parsedProposed = parseCampaignYaml(proposedYaml, { strict: true });
      assert.ok(parsedProposed.manifest?.runtime);
      await env.ctl.record.dispatch({
        type: "run.bootstrap_proposed",
        runId: started.runId,
        proposal: {
          yaml: proposedYaml,
          summary: "Proposed Python 3.12 runtime + pytest goal",
          goals: [{ id: "tests", run: "pytest -q" }],
          device: "cpu",
          runtime: parsedProposed.manifest.runtime,
        },
      });

      // Verify runs.get surfaces proposed runtime.dockerfileInline & modeRequirements
      const awaiting = await env.ownerClient.call("runs.get", { runId: started.runId });
      assert.equal(awaiting.status, "awaiting_confirmation");
      assert.match(
        awaiting.bootstrap?.proposal?.runtime?.dockerfileInline ?? "",
        /RUN echo proposed/,
      );
      assert.equal(awaiting.modeRequirements?.supportsRuntimeConfig, true);

      // Confirm with unresolved bootstrap: true must fail validation
      await assert.rejects(
        () =>
          env.ownerClient.call("runs.confirm_bootstrap", {
            runId: started.runId,
            runtime: { bootstrap: true },
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Confirm with owner-edited dockerfile_inline
      const editedDf = "FROM python:3.12-slim\nRUN echo owner-edited\n";
      const confirmed = await env.ownerClient.call("runs.confirm_bootstrap", {
        runId: started.runId,
        runtime: { dockerfile_inline: editedDf, tmpfs_mb: 1024 },
      });
      assert.equal(confirmed.status, "running");
      assert.match(confirmed.yaml ?? "", /RUN echo owner-edited/);
      assert.match(confirmed.yaml ?? "", /tmpfs_mb: 1024/);

      const afterConfirm = await env.ownerClient.call("runs.get_campaign", {
        runId: started.runId,
      });
      assert.equal(afterConfirm.runtime?.dockerfileInline, editedDf);
      assert.equal(afterConfirm.runtime?.tmpfsMb, 1024);
      assert.equal(afterConfirm.modeRequirements?.supportsRuntimeConfig, true);
      assert.ok(afterConfirm.mutability.judgeFields.includes("runtime"));

      // 2. Seed an attempt in Epoch 1 with runtimeImageDigest so Tier 3 edit requires confirmation
      const digest1 = `sha256:${"b".repeat(64)}`;
      await env.ctl.record.dispatch({
        type: "attempt.submitted",
        runId: started.runId,
        laneId: "lane-1",
        attemptId: "att-rt-1",
        commitRef: "abc1234",
        summary: "first attempt",
      });
      await env.ctl.record.dispatch({
        type: "attempt.judged",
        runId: started.runId,
        attemptId: "att-rt-1",
        verdict: { outcome: "pass", summary: "ok" },
        judgePlugin: "thermite-stat-judge",
        judgeVersion: "1.0.0",
        runtimeImageDigest: digest1,
        runtimeCacheHit: false,
      });

      const attList = await env.ownerClient.call("attempts.list", { runId: started.runId });
      assert.equal(attList.attempts[0]?.runtimeImageDigest, digest1);
      const runAfterAtt = await env.ownerClient.call("runs.get", { runId: started.runId });
      assert.equal(runAfterAtt.runtimeImageDigest, digest1);

      // Operator (lacking runs:edit_judge) gets 403 FORBIDDEN on Tier 3 runtime patch
      await assert.rejects(
        () =>
          env.operatorClient.call("runs.update_campaign", {
            runId: started.runId,
            patch: { runtime: { image: `docker.io/library/python@sha256:${"c".repeat(64)}` } },
            confirmComparabilityBreak: true,
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Delegated agent WITHOUT confirmComparabilityBreak gets 409 CONFLICT
      await assert.rejects(
        () =>
          env.delegateClient.call("runs.update_campaign", {
            runId: started.runId,
            patch: { runtime: { image: `docker.io/library/python@sha256:${"c".repeat(64)}` } },
          }),
        (err) => isThermiteError(err) && err.code === "CONFLICT",
      );

      // Delegated agent WITH confirmComparabilityBreak succeeds -> Tier 3 judge epoch bump + rebaseline
      const upd = await env.delegateClient.call("runs.update_campaign", {
        runId: started.runId,
        patch: { runtime: { image: `docker.io/library/python@sha256:${"c".repeat(64)}` } },
        confirmComparabilityBreak: true,
        reason: "Switch to pinned python image",
      });
      assert.equal(upd.appliedTier, "judge");
      assert.equal(upd.epochBumped, true);
      assert.equal(upd.judgeEpoch, 2);
      assert.equal(upd.requiresRebaseline, true);
      assert.ok(upd.changedFields.includes("runtime"));

      // 3. Clearing runtime with runtime: null on confirm_bootstrap restores Default
      const started2 = await env.ownerClient.call("runs.start", { campaignId: cmp.campaignId });
      await env.ctl.record.dispatch({
        type: "run.bootstrap_proposed",
        runId: started2.runId,
        proposal: {
          yaml: proposedYaml,
          summary: "Proposed runtime",
          goals: [{ id: "tests", run: "pytest -q" }],
          runtime: parsedProposed.manifest.runtime,
        },
      });
      const cleared = await env.ownerClient.call("runs.confirm_bootstrap", {
        runId: started2.runId,
        runtime: null,
      });
      assert.equal(cleared.status, "running");
      const clearedCamp = await env.ownerClient.call("runs.get_campaign", {
        runId: started2.runId,
      });
      assert.equal(clearedCamp.runtime, undefined);
    } finally {
      await env.close();
    }
  });

  test("createJudgeSnapshot snapshots repo/inline Dockerfile 0444 (<64 KiB) & worker tools/worktree block runtime.dockerfile edits", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-snap-"));
    try {
      const dfBody = "FROM docker.io/library/python:3.12-slim\nRUN echo repo-df\n";
      const repo = await initTempRepo(root, {
        "Dockerfile.gpu": dfBody,
        "src/app.py": "print('hi')\n",
      });

      const parsedRepo = parseCampaignYaml(
        [
          "name: snap-repo-df",
          "mode: goal",
          "runtime:",
          "  dockerfile: Dockerfile.gpu",
          "goals:",
          '  - { id: test, run: "python3 src/app.py" }',
        ].join("\n"),
        { strict: true },
      );
      assert.ok(parsedRepo.manifest);

      // 1. Snapshot reads Dockerfile.gpu from bare git repo commit & writes read-only 0444
      const snap = await createJudgeSnapshot(parsedRepo.manifest, {
        snapshotRoot: path.join(root, "snaps"),
        repoBarePath: repo.mirrorDir,
        repoRef: "HEAD",
      });
      try {
        assert.equal(snap.dockerfileBytes, dfBody);
        const snapDfPath = path.join(snap.dir, "runtime.Dockerfile");
        assert.equal(await fs.readFile(snapDfPath, "utf8"), dfBody);
        const st = await fs.stat(snapDfPath);
        assert.equal(st.mode & 0o777, 0o444);
      } finally {
        await snap.cleanup();
      }

      // 2. Rejects Dockerfile >= 64 KiB
      const repoManifest = parsedRepo.manifest;
      await assert.rejects(
        () =>
          createJudgeSnapshot(repoManifest, {
            snapshotRoot: path.join(root, "snaps"),
            dockerfileBytes: `FROM alpine:3.20\n#${"x".repeat(MAX_SNAPSHOT_DOCKERFILE_BYTES)}\n`,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 3. Worker tools (buildZoneTools) AND validateAndDiffWorktree block editing runtime.dockerfile even under editable_paths: ["**"]
      const wt = await repo.worktrees.createTrialWorktree({
        repoId: repo.repoId,
        trialId: "trial-df-block",
      });
      const wall = createWallToolsPlugin();
      const zone = await wall.createZone({
        runId: "r1",
        laneId: "l1",
        workspaceDir: wt.worktreeDir,
        scratchDir: path.join(root, "scratch"),
        limits: { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 },
      });
      try {
        const tools = buildZoneTools(zone, ["**"], parsedRepo.manifest);
        const writeTool = tools.find((t) => t.name === "write_file");
        const editTool = tools.find((t) => t.name === "edit_file");
        assert.ok(writeTool && editTool);
        const toolCtx = { signal: new AbortController().signal, callId: "c1" };
        await assert.rejects(
          () => writeTool.execute({ path: "Dockerfile.gpu", content: "FROM evil\n" }, toolCtx),
          (err) => isThermiteError(err) && /runtime\.dockerfile/i.test(err.message),
        );
        await assert.rejects(
          () =>
            editTool.execute(
              { path: "./Dockerfile.gpu", old_text: "repo-df", new_text: "pwned" },
              toolCtx,
            ),
          (err) => isThermiteError(err) && /runtime\.dockerfile/i.test(err.message),
        );
        // Normal editable file still succeeds
        await writeTool.execute({ path: "src/app.py", content: "print('ok')\n" }, toolCtx);

        // Even if a worker tampered with Dockerfile.gpu on disk directly, validateAndDiffWorktree blocks commit!
        await fs.writeFile(path.join(wt.worktreeDir, "Dockerfile.gpu"), "FROM evil\n", "utf8");
        await assert.rejects(
          () => validateAndDiffWorktree(wt.worktreeDir, ["**"], { manifest: parsedRepo.manifest }),
          (err) => isThermiteError(err) && /runtime\.dockerfile/i.test(err.message),
        );
      } finally {
        await zone.destroy();
        await wt.destroy();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("single-build shared-workspace runGoalAttempt (1x build, 1x check, stepResults[], skipped on build fail, crash_infra short-circuit, prepare_runtime live updates)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-goals-"));
    const env = await setupServerWithOwner();
    try {
      const cal = await registerDefaultJudge(env.pluginHost, {
        aaBlocks: [
          { a1: [10.0, 10.1, 9.9, 10.05], a2: [10.02, 9.98, 10.04, 9.96] },
          { a1: [9.95, 10.05, 10.0, 10.02], a2: [10.01, 9.97, 10.03, 9.99] },
          { a1: [10.03, 9.96, 10.01, 9.98], a2: [9.99, 10.02, 9.97, 10.04] },
        ],
      });
      assert.equal(cal.ok, true);
      const repo = await initTempRepo(root, { "src/main.c": "int main(){return 0;}\n" });
      await seedMachine(env, {
        machineId: "m-1",
        name: "node-1",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)" }],
      });

      // Verify parsePrepareRuntimeLine + live bus forwarding -> run.runtime_prepare_updated
      const p1 = parsePrepareRuntimeLine(
        "[prepare_runtime] stage=building image=localhost/thermite-rt:abc1234567890123 detail=Building layer 2/4",
      );
      assert.deepEqual(p1, {
        status: "preparing",
        stage: "prepare_image",
        image: "localhost/thermite-rt:abc1234567890123",
        detail: "Building layer 2/4",
      });
      const p2 = parsePrepareRuntimeLine(
        `[prepare_runtime] stage=cached digest=sha256:${"e".repeat(64)}`,
      );
      assert.equal(p2?.status, "ready");
      assert.equal(p2?.stage, "ready");
      assert.equal(p2?.cacheHit, true);
      assert.equal(p2?.imageDigest, `sha256:${"e".repeat(64)}`);

      const digest = `sha256:${"d".repeat(64)}`;
      await env.ctl.record.dispatch({
        type: "run.created",
        runId: "run-steps",
        campaignId: "cmp-steps",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      // Startup epoch-baseline live [prepare_runtime] lines populate run.runtimePrepare
      await env.ctl.record.dispatch({
        type: "job.dispatched",
        jobId: "job:run-steps:eb_1",
        runId: "run-steps",
        laneId: "epoch-baseline",
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        executionRole: "baseline",
        deadlineAt: Date.now() + 60_000,
      });
      await env.bus.publishLive("t.machine.m-1.job.job:run-steps:eb_1.live", {
        jobId: "job:run-steps:eb_1",
        machineId: "m-1",
        stream: "stderr",
        data: `[prepare_runtime] stage=building image=localhost/thermite-rt:demo\n[prepare_runtime] stage=ready digest=${digest} cached=false\n`,
        atMs: Date.now(),
        seq: 1,
      });
      await env.ctl.record.dispatch({
        type: "job.finished",
        jobId: "job:run-steps:eb_1",
        machineId: "m-1",
        outcome: "ok",
        runtimeImageDigest: digest,
        runtimeCacheHit: false,
      });
      await env.ctl.record.dispatch({
        type: "run.startup_updated",
        runId: "run-steps",
        stage: "ready",
        epoch: 1,
      });

      let editCounter = 0;
      const makeWorkerHarness = (): HarnessPlugin => ({
        id: "mock-worker",
        name: "Mock Worker",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn",
          steering: "live",
          durableResume: false,
          interactiveTerminal: false,
          supportsResearch: false,
          compactionControl: "host",
        },
        supportsAuth: () => true,
        openSession: async (spec) => ({
          sessionId: spec.sessionId,
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            editCounter += 1;
            const wr = spec.tools.find((t) => t.name === "write_file");
            await wr?.execute(
              { path: "src/main.c", content: `int main(){return ${editCounter};}\n` },
              { signal: new AbortController().signal, callId: `w-${editCounter}` },
            );
            await submitWorkerTools(spec.tools, {
              goalId: "smoke",
              summary: `edit ${editCounter}`,
              callIdPrefix: `steps-${editCounter}`,
            });
            yield { type: "text_delta", delta: `edit ${editCounter}` };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          steer: async () => ({ id: "st-1", mode: "queued" }),
          cancel: async () => {},
          close: async () => {},
        }),
      });

      const seenSteps: Array<readonly string[]> = [];
      let modeScenario: "pass" | "build_fail" | "crash_infra" = "pass";
      let reviewerCalls = 0;

      const engine = createCampaignEngine({
        record: env.ctl.record,
        pluginHost: env.pluginHost,
        harness: makeWorkerHarness(),
        wall: createWallToolsPlugin(),
        worktrees: repo.worktrees,
        modelConfig: TEST_MODEL_CFG,
        scratchRoot: path.join(root, "scratch"),
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") reviewerCalls += 1;
          return { finding: { kind: "clean", summary: "ok" } };
        },
        runJob: async (job, ctx) => {
          seenSteps.push((ctx.steps ?? []).map((s) => `${s.kind}:${s.id}`));
          // Mid-run Judge [prepare_runtime] lines must NOT hijack runtimePrepare back to "preparing"
          await env.bus.publishLive(
            `t.machine.${job.deviceIds[0] ? "m-1" : "m-1"}.job.${job.jobId}.live`,
            {
              jobId: job.jobId,
              machineId: "m-1",
              stream: "stderr",
              data: `[prepare_runtime] stage=preparing image=localhost/thermite-rt:demo\n`,
              atMs: Date.now(),
              seq: 1,
            },
          );
          if (modeScenario === "pass") {
            const stepResults: JobStepResult[] = [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 120 },
              { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 40 },
              { id: "smoke", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 30 },
              {
                id: "bench",
                kind: "goal",
                outcome: "ok",
                exitCode: 0,
                metrics: { primary: 145, extra: { tok_s: 145 } },
              },
              { id: "verify", kind: "goal", outcome: "ok", exitCode: 0 },
            ];
            return {
              outcome: "ok",
              passed: true,
              runtimeImageDigest: digest,
              runtimeCacheHit: false,
              stepResults,
            };
          }
          if (modeScenario === "build_fail") {
            return {
              outcome: "invalid",
              passed: false,
              error: "gcc compile error",
              runtimeImageDigest: digest,
              runtimeCacheHit: true,
              stepResults: [
                {
                  id: "build",
                  kind: "build",
                  outcome: "invalid",
                  exitCode: 1,
                  error: "gcc compile error",
                },
                {
                  id: "check",
                  kind: "check",
                  outcome: "skipped",
                  detail: "Skipped: build/check failed",
                },
                {
                  id: "smoke",
                  kind: "goal",
                  outcome: "skipped",
                  detail: "Skipped: build/check failed",
                },
                {
                  id: "bench",
                  kind: "goal",
                  outcome: "skipped",
                  detail: "Skipped: build/check failed",
                },
                {
                  id: "verify",
                  kind: "goal",
                  outcome: "skipped",
                  detail: "Skipped: build/check failed",
                },
              ],
            };
          }
          return {
            outcome: "crash_infra",
            passed: false,
            error: "podman image pull failed",
            stepResults: [
              {
                id: "build",
                kind: "build",
                outcome: "crash_infra",
                error: "podman image pull failed",
              },
            ],
          };
        },
      });

      const goals = [
        { id: "smoke", run: "./app smoke" },
        { id: "bench", run: "./app bench", metric: "tok_s", op: ">=" as const, value: 120 },
        { id: "verify", run: "./app verify", review: true },
      ];
      const baseGoalReq = {
        runId: "run-steps",
        laneId: "lane-1",
        repoId: repo.repoId,
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        build: "gcc src/main.c -o app",
        check: "./app --self-check",
        goalValidation: "all" as const,
        goals,
        instructions: "Optimize app",
        prompt: "Improve app",
      };

      // A. Passing attempt: warm judge job + mandatory uncached clean-room confirmation job
      //    (both carrying [build, check, smoke, bench, verify]) + runtimeImageDigest stamped
      modeScenario = "pass";
      const passRes = await engine.runGoalAttempt({ ...baseGoalReq, attemptId: "att-step-pass" });
      assert.equal(seenSteps.length, 2);
      assert.deepEqual(seenSteps[0], [
        "build:build",
        "check:check",
        "goal:smoke",
        "goal:bench",
        "goal:verify",
      ]);
      assert.deepEqual(seenSteps[1], [
        "build:build",
        "check:check",
        "goal:smoke",
        "goal:bench",
        "goal:verify",
      ]);
      assert.equal(passRes.abortedBySwitch, false);
      assert.equal(passRes.verdict?.outcome, "pass");
      assert.equal(passRes.promoted, true);
      assert.equal("goalChecks" in passRes && passRes.goalChecks?.length, 3);
      assert.equal("goalChecks" in passRes && passRes.goalChecks?.every((g) => g.passed), true);
      const stAfterPass: ControlState = env.ctl.record.getState();
      assert.equal(stAfterPass.attempts["att-step-pass"]?.runtimeImageDigest, digest);
      assert.equal(stAfterPass.runs["run-steps"]?.latestRuntimeImageDigest, digest);
      assert.equal(stAfterPass.runs["run-steps"]?.runtimePrepare?.status, "ready");
      assert.equal(stAfterPass.runs["run-steps"]?.runtimePrepare?.imageDigest, digest);

      // B. Build failure marks all downstream goals skipped cleanly, preserves the build error,
      // and must NOT invoke the LLM reviewer panel, clean-room sweep, or open spurious audit_hold needs.
      const revBeforeBuildFail = reviewerCalls;
      modeScenario = "build_fail";
      const failRes = await engine.runGoalAttempt({
        ...baseGoalReq,
        attemptId: "att-step-bfail",
        baseRef: passRes.commitRef,
        parentId: "att-step-pass",
      });
      assert.equal(seenSteps.length, 3);
      assert.equal(failRes.abortedBySwitch, false);
      assert.equal(failRes.verdict?.outcome, "fail");
      assert.equal(failRes.promoted, false);
      assert.equal(reviewerCalls, revBeforeBuildFail, "build_fail must not invoke reviewer panel");
      assert.equal(
        Object.values(env.ctl.record.getState().needs).filter((n) => n.kind === "audit_hold")
          .length,
        0,
        "build_fail must not open audit_hold needs",
      );
      assert.equal("goalChecks" in failRes && failRes.goalChecks?.length, 3);
      assert.equal(
        "goalChecks" in failRes &&
          failRes.goalChecks?.every(
            (g) =>
              !g.passed &&
              /Skipped/i.test(g.detail ?? "") &&
              /gcc compile error/i.test(g.detail ?? ""),
          ),
        true,
        "skipped goals must preserve the failing build/check error detail",
      );

      // C. crash_infra short-circuits with zero reviewer invocation and zero audit_hold
      const revBefore = reviewerCalls;
      modeScenario = "crash_infra";
      const crashRes = await engine.runGoalAttempt({
        ...baseGoalReq,
        attemptId: "att-step-crash",
        baseRef: passRes.commitRef,
        parentId: "att-step-pass",
      });
      assert.equal(seenSteps.length, 4);
      assert.equal(crashRes.verdict, undefined);
      assert.equal("jobOutcome" in crashRes ? crashRes.jobOutcome : undefined, "crash_infra");
      assert.equal(reviewerCalls, revBefore, "crash_infra must not invoke reviewer");
      assert.equal(
        Object.values(env.ctl.record.getState().needs).filter((n) => n.kind === "audit_hold")
          .length,
        0,
      );
    } finally {
      await env.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("Teacher bootstrap receives machine capabilities/artifacts/guidance, proposes runtime.dockerfile_inline, and preserves manual runtime when bootstrap: false", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-boot-"));
    const env = await setupServerWithOwner();
    try {
      const repo = await initTempRepo(root, {
        "build.zig": "pub fn build() void {}\n",
        "pyproject.toml": '[project]\nname = "bench"\n',
      });
      await seedMachine(env, {
        machineId: "m-gpu-boot",
        name: "gpu-lab-1",
        devices: [
          { id: "cpu-0", kind: "cpu", name: "CPU (16 cores)" },
          { id: "cuda-0", kind: "cuda", name: "V100" },
        ],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          allowDockerfileBuild: true,
          imagePolicyMode: "any",
        },
        artifacts: [{ name: "models/llama-3", kind: "dir", available: true }],
      });

      const bootYaml = [
        "name: cuda-zig-bench",
        "mode: goal",
        "device: cuda",
        "objective: Build Zig CUDA kernel and verify throughput",
        "runtime:",
        "  bootstrap: true",
        '  guidance: "CUDA 12.9 sm_70 + Zig 0.14 + Python 3.12"',
      ].join("\n");
      const cmp = await env.ownerClient.call("campaigns.create", {
        name: "cuda-zig-bench",
        yaml: bootYaml,
      });
      const started = await env.ownerClient.call("runs.start", { campaignId: cmp.campaignId });
      assert.equal(started.status, "bootstrapping");

      let observedPrompt = "";
      let proposeSchemaProps: Record<string, unknown> = {};
      const teacherHarness: HarnessPlugin = {
        id: "mock-teacher",
        name: "Mock Teacher",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn",
          steering: "live",
          durableResume: false,
          interactiveTerminal: false,
          supportsResearch: false,
          compactionControl: "host",
        },
        supportsAuth: () => true,
        openSession: async (spec) => ({
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncGenerator<HarnessEvent> {
            observedPrompt = prompt;
            const propTool = spec.tools.find((t) => t.name === "propose_campaign_config");
            assert.ok(propTool);
            proposeSchemaProps = (propTool.inputSchema.properties ?? {}) as Record<string, unknown>;
            await propTool.execute(
              {
                build: "zig build -Doptimize=ReleaseFast",
                check: "zig build test",
                goals: [{ id: "smoke", run: "python3 bench.py smoke" }],
                editable_paths: ["src/**"],
                runtime: {
                  dockerfile_inline:
                    "FROM nvidia/cuda:12.9.0-devel-ubuntu22.04\nRUN apt-get update && apt-get install -y python3\n",
                  tmpfs_mb: 1024,
                  max_procs: 2048,
                  mounts: [
                    { artifact: "models/llama-3", target: "/models/llama-3", env: "MODEL_PATH" },
                  ],
                },
                rationale: "Repo combines Zig + CUDA + Python without a repo Dockerfile.",
              },
              { signal: new AbortController().signal, callId: "boot-1" },
            );
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          steer: async () => ({ id: "st-1", mode: "queued" }),
          cancel: async () => {},
          close: async () => {},
        }),
      };

      const res = await runTeacherBootstrap(
        {
          record: env.ctl.record,
          pluginHost: env.pluginHost,
          harness: teacherHarness,
          wall: createWallToolsPlugin(),
          worktrees: repo.worktrees,
          resolveModel: () => ({
            config: TEST_MODEL_CFG,
            provenance: { modelId: "mock-teacher", harness: "mock-teacher" },
          }),
          scratchRoot: path.join(root, "scratch"),
          getCampaignYaml: async () => ({ yaml: bootYaml }),
          resolveRepoSource: async () => ({ repoId: repo.repoId }),
        },
        started.runId,
      );
      assert.equal(res.ok, true, res.ok ? "" : res.error);
      assert.ok("runtime" in proposeSchemaProps, "propose_campaign_config must expose runtime");
      assert.match(observedPrompt, /CUDA 12\.9 sm_70 \+ Zig 0\.14 \+ Python 3\.12/);
      assert.match(observedPrompt, /models\/llama-3 \(dir\)/);
      assert.match(observedPrompt, /cdiReady=true/);
      assert.ok(res.proposal.runtime?.dockerfileInline?.includes("nvidia/cuda:12.9.0"));
      assert.equal(res.proposal.runtime?.tmpfsMb, 1024);
      assert.equal(res.proposal.runtime?.maxProcs, 2048);
      assert.equal(res.proposal.runtime?.mounts?.[0]?.artifact, "models/llama-3");
      // Generated YAML must not leave bootstrap: true and must parse strictly
      const reparsed = parseCampaignYaml(res.proposal.yaml, { strict: true });
      assert.equal(reparsed.valid, true, reparsed.errors.join("; "));
      assert.equal(reparsed.manifest?.runtime?.bootstrap, undefined);
      assert.equal(reparsed.manifest?.runtime?.tmpfsMb, 1024);

      // Manual runtime preservation when runtime.bootstrap: false
      const parsedManualOrig = parseCampaignYaml(
        [
          "name: manual-rt",
          "mode: goal",
          "device: cpu",
          "runtime:",
          "  bootstrap: false",
          "  image: docker.io/library/rust:1.85-slim",
          "objective: Make tests pass",
        ].join("\n"),
      );
      assert.ok(parsedManualOrig.manifest);
      const renderedManual = renderBootstrappedCampaignYaml(parsedManualOrig.manifest, {
        goals: [{ id: "tests", run: "cargo test" }],
        runtime: {
          dockerfileInline: "FROM alpine:3.20\n",
          tmpfsMb: 512,
          tmpfsExec: false,
          maxProcs: 1024,
          prepareTimeoutMs: 600_000,
        },
        summary: "Cargo tests",
        rationale: "Run cargo test",
      });
      const parsedManual = parseCampaignYaml(renderedManual, { strict: true });
      assert.equal(parsedManual.valid, true);
      assert.equal(parsedManual.manifest?.runtime?.image, "docker.io/library/rust:1.85-slim");
      assert.equal(parsedManual.manifest?.runtime?.dockerfileInline, undefined);
    } finally {
      await env.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("buildWorkerPrompts explains remote runner execution and feeds recent runner step errors back to the worker", () => {
    const parsed = parseCampaignYaml(
      [
        "name: sm70-cuda",
        "mode: goal",
        "device: cuda",
        "objective: Port SM80 kernels to V100 SM70",
        "build: zig build native -Dsm=70",
        "check: zig build test-host",
        "goals:",
        "  - { id: build-ok, run: ./zig-out/bin/app --version }",
        "runtime:",
        "  image: docker.io/nvidia/cuda:12.9.2-devel-ubuntu24.04",
        "  mounts:",
        "    - { artifact: ml/demo, target: /models/demo, env: DEMO_MODEL_DIR }",
        "  env:",
        "    DEMO_MANIFEST: /models/demo/manifest.json",
      ].join("\n"),
      { strict: true },
    );
    assert.ok(parsed.manifest);
    const run: ControlState["runs"][string] = {
      runId: "run_sm70",
      campaignId: "cmp_sm70",
      mode: "goal",
      status: "running",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      infraCrashStreak: 0,
      advisorsPaused: false,
      advisorLastAt: {},
      activeDirectives: [],
      pendingAudits: {},
      pendingRejudges: [],
      lanes: {},
      hypotheses: {},
      judgeEpoch: 2,
    };
    const state: ControlState = {
      seq: 10,
      lastNow: 1000,
      runs: { run_sm70: run },
      machines: {},
      needs: {},
      ideas: {},
      attempts: {
        att_old: {
          attemptId: "att_old",
          runId: "run_sm70",
          laneId: "lane-1",
          commitRef: "aaa",
          summary: "old epoch attempt",
          status: "declined",
          judgeEpoch: 1,
          verdicts: [],
          rejudges: [],
          verdict: { outcome: "fail", summary: "old epoch failure" },
        },
        att_e2: {
          attemptId: "att_e2",
          runId: "run_sm70",
          laneId: "lane-1",
          commitRef: "bbb",
          summary: "tried edit",
          status: "declined",
          judgeEpoch: 2,
          verdicts: [],
          rejudges: [],
          verdict: { outcome: "fail", summary: "Goal checks failed: verifiers" },
        },
      },
      jobs: {
        job_e2: {
          jobId: "job_e2",
          runId: "run_sm70",
          attemptId: "att_e2",
          laneId: "lane-1",
          machineId: "m-1",
          deviceIds: ["cuda-0"],
          kind: "experiment",
          deadlineAt: 2000,
          status: "finished",
          outcome: "invalid",
          error: "ptxas fp8_experts.ptx: Feature '.bf16' requires .target sm_80 or higher",
          stepResults: [
            {
              id: "build",
              kind: "build",
              outcome: "invalid",
              exitCode: 1,
              error: "ptxas fp8_experts.ptx: Feature '.bf16' requires .target sm_80 or higher",
            },
            { id: "build-ok", kind: "goal", outcome: "skipped", detail: "Skipped" },
          ],
        },
      },
    };
    const { instructions, prompt } = buildWorkerPrompts(parsed.manifest, run, 3, state);
    assert.match(instructions, /remotely inside the provisioned runner container/i);
    assert.match(instructions, /Never stop or submit blocker documents/i);
    assert.match(prompt, /Runner build command: `zig build native -Dsm=70`/);
    assert.match(prompt, /Runner check command: `zig build test-host`/);
    assert.match(prompt, /DEMO_MODEL_DIR=\/models\/demo/);
    assert.match(prompt, /DEMO_MANIFEST=\/models\/demo\/manifest\.json/);
    assert.match(prompt, /Recent runner feedback \(Epoch 2\):/);
    assert.match(prompt, /Feature '\.bf16' requires \.target sm_80 or higher/);
    assert.doesNotMatch(prompt, /old epoch failure/);

    // Anti-refusal + virtual-bash run_experiment guidance when enableWorkerPreview is active
    assert.match(instructions, /refusal stubs?/i);
    assert.match(instructions, /implement.*missing.*(?:runtime|CLI|telemetry|features|hooks)/i);
    const { instructions: previewInstr } = buildWorkerPrompts(parsed.manifest, run, 3, state, {
      enableWorkerPreview: true,
    });
    assert.match(previewInstr, /virtual shell/i);
    assert.match(previewInstr, /run_experiment/);
    assert.match(previewInstr, /goalId.*build.*check|build.*check/i);
  });

  test("HIGH-12: failed Epoch 2 epochBaseline retries on runs.resume before any worker trial runs", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-high12-base-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const { bootControlRuntime, MATMUL_CPU_OPTIMIZED_KERNEL, MATMUL_CPU_SAMPLE_YAML } =
      await import("../src/index.ts");
    const { createUser } = await import("@nats-io/nkeys");
    const { createGrantFromProfile } = await import("@thermite/core/policy");
    const auth = {
      principalId: "owner-high12",
      grant: createGrantFromProfile({
        id: "gr-high12",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      }),
      nowMs: Date.now(),
    };

    const waitFor = async (fn: () => boolean, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    let workerStartedWhenBaselineNotMeasured = false;
    let workerTurns = 0;
    let targetRunId = "";
    let rtRef: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    const harness: HarnessPlugin = {
      id: "mock-high12",
      name: "mock-high12",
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
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            workerTurns += 1;
            const run = targetRunId ? rtRef?.server.record.getState().runs[targetRunId] : undefined;
            if (run?.epochBaseline && run.epochBaseline.status !== "measured") {
              workerStartedWhenBaselineNotMeasured = true;
            }
            const wr = spec.tools.find((t) => t.name === "write_file");
            if (wr) {
              await wr.execute(
                {
                  path: "src/matmul.mjs",
                  content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// h12-${workerTurns}\n`,
                },
                { callId: `w-${workerTurns}`, signal: new AbortController().signal },
              );
            }
            if (spec.role === "worker") {
              await submitWorkerTools(spec.tools, {
                summary: `h12-${workerTurns}`,
                prompt,
                instructions: spec.instructions,
                callIdPrefix: `h12-${workerTurns}`,
              });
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
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      hillClimbBlocks: 1,
      trialPollMs: 25,
    });
    rtRef = rt;
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_high12",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await rt.server.door.execute("machines.token_create", { label: "cpu-h12" }, auth);
      const kp = createUser();
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: kp.getPublicKey(),
          name: "cpu-h12",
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
      const port = bus.createRunnerPort(enrolled.machineId);
      let failNextEpochBaseline = true;
      let baselineJobsSeen = 0;
      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const { createHash } = await import("node:crypto");
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        const isBaseline = payload.laneId === "epoch-baseline";
        if (isBaseline) baselineJobsSeen += 1;
        setTimeout(() => {
          if (isBaseline && failNextEpochBaseline) {
            void port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId: mid,
              outcome: "invalid",
              error: "transient baseline failure",
            });
            return;
          }
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 5.0 },
          });
        }, 5);
        return res;
      };
      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(
        () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
      );

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const run = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 3 } } },
        auth,
      );
      targetRunId = run.runId;
      await waitFor(() =>
        Object.values(rt.server.record.getState().attempts).some((a) => a.runId === run.runId),
      );
      await rt.server.door.execute("runs.pause", { runId: run.runId, reason: "prep_t3" }, auth);
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          expectedRevision: 0,
          patch: { run: "node bench.mjs --size 72" },
          confirmComparabilityBreak: true,
          resume: true,
        },
        auth,
      );

      // Wait until Epoch 2 baseline fails and pauses the run!
      await waitFor(() => {
        const r = rt.server.record.getState().runs[run.runId];
        return (
          r?.status === "paused" &&
          r.epochBaseline?.judgeEpoch === 2 &&
          r.epochBaseline.status === "failed"
        );
      });
      const failedBaselineJobs = baselineJobsSeen;
      assert.ok(failedBaselineJobs >= 1, "Epoch 2 baseline should have attempted once and failed");

      // Now allow baseline to succeed and resume the run!
      failNextEpochBaseline = false;
      await rt.server.door.execute(
        "runs.resume",
        { runId: run.runId, reason: "retry_baseline" },
        auth,
      );

      await waitFor(() => rt.server.record.getState().runs[run.runId]?.status === "completed");
      assert.equal(
        rt.server.record.getState().runs[run.runId]?.epochBaseline?.status,
        "measured",
        "resuming after failed epochBaseline MUST retry baseline until measured",
      );
      assert.ok(
        baselineJobsSeen > failedBaselineJobs,
        "Epoch 2 baseline must actually re-run on resume",
      );
      assert.equal(
        workerStartedWhenBaselineNotMeasured,
        false,
        "no worker trial may start while epochBaseline is still failed",
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("HIGH-12: multi-machine pendingArtifactSync populates requiredMachineIds and ignores stale-epoch or single-machine ready until all machines finish", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-high12-sync-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const { bootControlRuntime, MATMUL_CPU_OPTIMIZED_KERNEL, MATMUL_CPU_SAMPLE_YAML } =
      await import("../src/index.ts");
    const { createUser } = await import("@nats-io/nkeys");
    const { createGrantFromProfile } = await import("@thermite/core/policy");
    const { createHash } = await import("node:crypto");
    const auth = {
      principalId: "owner-high12-sync",
      grant: createGrantFromProfile({
        id: "gr-high12-sync",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      }),
      nowMs: Date.now(),
    };
    const waitFor = async (fn: () => boolean, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    const harness: HarnessPlugin = {
      id: "mock-high12-sync",
      name: "mock-high12-sync",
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
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            const wr = spec.tools.find((t) => t.name === "write_file");
            if (wr) {
              await wr.execute(
                { path: "src/matmul.mjs", content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// sync\n` },
                { callId: "w-sync", signal: new AbortController().signal },
              );
            }
            if (spec.role === "worker") {
              await submitWorkerTools(spec.tools, {
                summary: "sync edit",
                prompt,
                instructions: spec.instructions,
                callIdPrefix: "h12sync",
              });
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
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      hillClimbBlocks: 1,
      trialPollMs: 25,
    });
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_h12s",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const ports = new Map<string, ReturnType<typeof bus.createRunnerPort>>();
      let m2PrepGateResolve!: () => void;
      const m2PrepGate = new Promise<void>((r) => {
        m2PrepGateResolve = r;
      });
      let m1PrepDoneResolve!: () => void;
      const m1PrepDone = new Promise<void>((r) => {
        m1PrepDoneResolve = r;
      });
      let m1Id = "";
      let m2Id = "";
      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        const port = ports.get(mid);
        if (!port) return res;
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        if (payload.laneId === "prepare-runtime") {
          if (mid === m1Id) {
            setTimeout(() => {
              void port.publishJobResult({
                jobId: payload.jobId,
                runId: payload.runId,
                machineId: mid,
                outcome: "ok",
                runtimeImageDigest: "sha256:img-e2",
              });
              m1PrepDoneResolve();
            }, 5);
          } else if (mid === m2Id) {
            void m2PrepGate.then(() =>
              port.publishJobResult({
                jobId: payload.jobId,
                runId: payload.runId,
                machineId: mid,
                outcome: "ok",
                runtimeImageDigest: "sha256:img-e2",
              }),
            );
          }
          return res;
        }
        setTimeout(() => {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 5.0 },
          });
        }, 5);
        return res;
      };

      const enroll = async (label: string) => {
        const tok = await rt.server.door.execute("machines.token_create", { label }, auth);
        const kp = createUser();
        const enrolled = await rt.server.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            publicKey: kp.getPublicKey(),
            name: label,
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            devices: [
              {
                id: "cpu-0",
                kind: "cpu",
                name: label,
                cpuCores: 4,
                memoryBytes: 8 * 1024 ** 3,
                capabilities: ["cpu"],
              },
            ],
          },
          auth,
        );
        const port = bus.createRunnerPort(enrolled.machineId);
        ports.set(enrolled.machineId, port);
        await port.publishHeartbeat({
          devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
          activeJobs: [],
        });
        await waitFor(
          () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
        );
        return enrolled.machineId;
      };
      m1Id = await enroll("m1-h12");
      m2Id = await enroll("m2-h12");

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const run = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          resources: { machines: [{ machineId: m1Id }, { machineId: m2Id }] },
          configOverrides: { caps: { maxAttempts: 4 } },
        },
        auth,
      );
      await waitFor(() =>
        Object.values(rt.server.record.getState().attempts).some((a) => a.runId === run.runId),
      );
      await rt.server.door.execute("runs.pause", { runId: run.runId, reason: "prep_sync" }, auth);

      // Tier 3 edit adding a runtime mount across BOTH m1 and m2 (paused first so we can inspect pendingArtifactSync!)
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          expectedRevision: 0,
          patch: {
            runtime: {
              image: "docker.io/library/node:22-slim",
              mounts: [{ artifact: "ml/demo", target: "/models/demo" }],
            },
          },
          confirmComparabilityBreak: true,
        },
        auth,
      );
      const psAfterEdit = rt.server.record.getState().runs[run.runId]?.pendingArtifactSync;
      assert.ok(psAfterEdit, "pendingArtifactSync must be set");
      assert.deepEqual(
        [...(psAfterEdit.requiredMachineIds ?? [])].sort(),
        [m1Id, m2Id].sort(),
        "pendingArtifactSync must populate multi-machine requiredMachineIds",
      );

      // A stale Epoch 1 live prepare_runtime line via server.ts MUST NOT clear Epoch 2 pendingArtifactSync!
      await bus.publishLive(`t.machine.${m1Id}.job.job:${run.runId}:prep_1_${m1Id}.live`, {
        jobId: `job:${run.runId}:prep_1_${m1Id}`,
        machineId: m1Id,
        data: "[prepare_runtime] stage=ready\n",
      });
      // A live [prepare_runtime] stage=ready line from a non-:prep_ job without attemptId MUST ALSO NOT advance or clear pendingArtifactSync!
      await bus.publishLive(`t.machine.${m1Id}.job.job:${run.runId}:eb_1_0.live`, {
        jobId: `job:${run.runId}:eb_1_0`,
        machineId: m1Id,
        data: "[prepare_runtime] stage=ready\n",
      });
      await new Promise((r) => setTimeout(r, 50));
      const psAfterLive = rt.server.record.getState().runs[run.runId]?.pendingArtifactSync;
      assert.ok(
        psAfterLive,
        "live stdout prepare_runtime ready events must NOT clear Epoch 2 pendingArtifactSync",
      );
      assert.equal(
        psAfterLive.readyMachineIds?.includes(m1Id) ?? false,
        false,
        "live stdout prepare_runtime ready event from non-:prep_ job must NOT advance readyMachineIds",
      );

      // Resume run: m1 finishes prepare_runtime while m2 is still gated!
      await rt.server.door.execute("runs.resume", { runId: run.runId, reason: "run_sync" }, auth);
      await m1PrepDone;
      await new Promise((r) => setTimeout(r, 80));
      const psMid = rt.server.record.getState().runs[run.runId]?.pendingArtifactSync;
      assert.ok(
        psMid,
        "pendingArtifactSync must remain active after m1 finishes while m2 is still preparing",
      );
      assert.ok(psMid.readyMachineIds?.includes(m1Id), "m1 should be recorded in readyMachineIds");

      // Now let m2 finish -> pendingArtifactSync MUST clear!
      m2PrepGateResolve();
      await waitFor(
        () => rt.server.record.getState().runs[run.runId]?.pendingArtifactSync === undefined,
      );
      await rt.server.door.execute("runs.close", { runId: run.runId, reason: "done" }, auth);
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
