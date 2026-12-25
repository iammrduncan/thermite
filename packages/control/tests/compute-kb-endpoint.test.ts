import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { type ControlState, createInitialState, type MachineState } from "@thermite/core/machine";
import { createKbBridge } from "../src/engine/kb-bridge.ts";
import {
  bootControlRuntime,
  computeRemainingResources,
  createControlServer,
  formatRequestedResources,
  MATMUL_CPU_SAMPLE_YAML,
  machineHasRemainingHeadroom,
  validateRunComputeAllocation,
} from "../src/index.ts";
import { resolvePluginsDir } from "../src/plugins/loader.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const GIB = 1024 * 1024 * 1024;
const ip4 = (...o: number[]) => o.join(".");
const IMDS_IP = ip4(169, 254, 169, 254);
const LAN_IP = ip4(10, 0, 0, 5);

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = "POST",
) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

function makeMachine(
  machineId: string,
  devices: MachineState["devices"],
  status: MachineState["status"] = "online",
): MachineState {
  return {
    machineId,
    status,
    degraded: false,
    wallPlugin: "wall-host",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices,
    telemetry: devices.map((d) => ({ id: d.id, drained: true })),
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1000,
  };
}

test("resources.ts: multi-machine headroom, metal/mps & vulkan aliases, formatRequestedResources, and validateRunComputeAllocation", () => {
  const mac = makeMachine("m_mac", [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "Apple M4 Max (16 cores)",
      cpuCores: 16,
      memoryBytes: 64 * GIB,
      capabilities: ["cpu"],
    },
    {
      id: "metal-0",
      kind: "metal",
      name: "Apple M4 Max GPU",
      memoryBytes: 48 * GIB,
      capabilities: ["metal", "gpu", "mlx"],
    },
  ]);
  const cudaBox = makeMachine("m_cuda", [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "EPYC (32 cores)",
      cpuCores: 32,
      memoryBytes: 128 * GIB,
      capabilities: ["cpu"],
    },
    {
      id: "cuda-0",
      kind: "cuda",
      name: "RTX 4090",
      memoryBytes: 24 * GIB,
      capabilities: ["cuda", "gpu"],
    },
    {
      id: "cuda-1",
      kind: "cuda",
      name: "RTX 4090",
      memoryBytes: 24 * GIB,
      capabilities: ["cuda", "gpu"],
    },
  ]);

  const baseState = createInitialState();
  const state: ControlState = {
    ...baseState,
    machines: { m_mac: mac, m_cuda: cudaBox },
    runs: {
      run_active: {
        runId: "run_active",
        campaignId: "cmp_1",
        mode: "hill_climb",
        status: "running",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            machines: [
              { machineId: "m_mac", cpuCores: 6, memoryMb: 16384, gpuCount: 1, gpuMemoryMb: 24576 },
              {
                machineId: "m_cuda",
                cpuCores: 8,
                memoryMb: 32768,
                gpuCount: 1,
                gpuMemoryMb: 16384,
                deviceIds: ["cuda-0"],
              },
            ],
          },
        },
        infraCrashStreak: 0,
        advisorsPaused: false,
        advisorLastAt: {},
        activeDirectives: [],
        pendingAudits: {},
        pendingRejudges: [],
        lanes: {},
        hypotheses: {},
      },
    },
  };

  // Multi-machine reservations are tracked per-machine
  const remMac = computeRemainingResources(mac, state);
  assert.equal(remMac.cpuCores, 10);
  assert.equal(remMac.memoryMb, 65536 - 16384);
  assert.equal(remMac.gpuCount, 0);
  assert.equal(remMac.reserved.runCount, 1);

  const remCuda = computeRemainingResources(cudaBox, state);
  assert.equal(remCuda.cpuCores, 24);
  assert.equal(remCuda.gpuCount, 1);
  assert.equal(remCuda.reserved.runCount, 1);

  // machineHasRemainingHeadroom handles resources.machines[]
  assert.equal(
    machineHasRemainingHeadroom(cudaBox, state, {
      machines: [{ machineId: "m_cuda", cpuCores: 16, gpuCount: 1 }],
    }).ok,
    true,
  );
  assert.equal(
    machineHasRemainingHeadroom(cudaBox, state, {
      machines: [{ machineId: "m_cuda", cpuCores: 16, gpuCount: 2 }],
    }).ok,
    false,
  );

  // formatRequestedResources renders multi-machine slices cleanly
  const fmt = formatRequestedResources({
    machines: [
      { machineId: "m_mac", cpuCores: 4, gpuCount: 1, deviceIds: ["metal-0"] },
      { machineId: "m_cuda", cpuCores: 8, memoryMb: 16384 },
    ],
  });
  assert.ok(fmt.includes("machine=m_mac"));
  assert.ok(fmt.includes("devices=metal-0"));
  assert.ok(fmt.includes("machine=m_cuda"));

  // mps/mlx alias matches metal GPU; excluding run_active frees m_mac's GPU
  const mpsOk = validateRunComputeAllocation(
    state,
    "hill_climb",
    "mps",
    { machines: [{ machineId: "m_mac", cpuCores: 4, gpuCount: 1 }] },
    "run_active",
  );
  assert.equal(mpsOk.ok, true);
  assert.deepEqual(mpsOk.matchedMachineIds, ["m_mac"]);

  // Without excluding run_active, m_mac's sole GPU has 0 free headroom -> rejected
  const mpsFull = validateRunComputeAllocation(state, "hill_climb", "mps", {
    machines: [{ machineId: "m_mac", cpuCores: 4, gpuCount: 1 }],
  });
  assert.equal(mpsFull.ok, false);
  assert.ok(mpsFull.errors.some((e) => /free|GPU/i.test(e)));

  // Wrong pool (cuda attached to metal target) -> rejected
  const mismatch = validateRunComputeAllocation(state, "hill_climb", "metal", {
    machines: [{ machineId: "m_cuda", cpuCores: 4, gpuCount: 1 }],
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => /does not match target device pool/i.test(e)));

  // gpuCount: 0 on GPU pool -> rejected
  const zeroGpu = validateRunComputeAllocation(state, "hill_climb", "cuda", {
    machines: [{ machineId: "m_cuda", cpuCores: 4, gpuCount: 0 }],
  });
  assert.equal(zeroGpu.ok, false);
  assert.ok(zeroGpu.errors.some((e) => /0 GPUs/i.test(e)));

  // Research mode skips compute pool requirement
  const researchOk = validateRunComputeAllocation(state, "research", "rocm");
  assert.equal(researchOk.ok, true);
});

test("KB singleton invalidation, campaigns.create auto-collection + grants, kb.item_get/grants, runs.start scope + verified briefing, and kb-bridge isolation", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: true });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });

    // 1. Create a shared collection & seed an authoritative note
    const shared = await client.call("kb.collection_create", {
      name: "gpu-playbook",
      kind: "shared",
      description: "Shared optimization playbook",
    });
    assert.equal(shared.itemCount, 0);
    assert.ok(shared.updatedAt);

    const writtenShared = await client.call("kb.item_write", {
      collectionId: shared.collectionId,
      title: "Tiling heuristic",
      content: "Use 32x32 tiles for L1 cache residency on AVX2 targets.",
      kind: "doc",
      tags: ["tiling", "l1"],
    });

    // 2. Create another campaign (cross-campaign isolation target)
    const otherCmp = await client.call("campaigns.create", {
      name: "secret-other-campaign",
      yaml: "name: secret-other-campaign\nmode: hill_climb\nrun: ./bench\n",
    });
    assert.ok(otherCmp.collectionId, "campaigns.create must auto-create a campaign KB collection");
    const secretItem = await client.call("kb.item_write", {
      collectionId: otherCmp.collectionId,
      title: "Other campaign private note",
      content: "TOP_SECRET_OTHER_CAMPAIGN_DATA",
      kind: "note",
    });

    // 3. Create main campaign with readableCollectionIds -> auto-collection + grant
    const cmp = await client.call("campaigns.create", {
      name: "main-matmul",
      yaml: "name: main-matmul\nmode: hill_climb\nrun: ./bench\n",
      readableCollectionIds: [shared.collectionId],
    });
    assert.ok(cmp.collectionId);
    const grantsAfterCreate = await client.call("kb.grants_list", {
      granteeCollection: cmp.collectionId,
    });
    assert.equal(grantsAfterCreate.grants.length, 1);
    assert.equal(grantsAfterCreate.grants[0]?.targetCollection, shared.collectionId);

    // 4. Singleton KB cache invalidation:
    // Prime Door's isScopeEmpty cache while campaign collection is empty, then write via ctl.kb
    const emptySearch = await client.call("kb.search", {
      query: "",
      collectionIds: [cmp.collectionId],
      include_transcripts: false,
      limit: 10,
    });
    assert.equal(emptySearch.hits.length, 0);

    // Write via the server's singleton ctl.kb (as the Engine does!); recordAttemptVerdict is retired (no-op)
    const bridge = createKbBridge(ctl.kb);
    const retiredVerdict = await bridge.recordAttemptVerdict({
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      runId: "run_prev",
      attemptId: "att_prev_1",
      laneId: "lane-1",
      commitRef: "deadbeef",
      verdict: { outcome: "improve", score: 0.42, metricDelta: -14.5, summary: "Unrolled 4x" },
      promoted: true,
      judgePlugin: "statistical-judge",
    });
    assert.equal(retiredVerdict, null, "recordAttemptVerdict must be retired");

    const lessonWrite = await ctl.kb.writeItem({
      collectionId: cmp.collectionId,
      runId: "run_prev",
      slot: "records",
      kind: "lesson",
      path: "lessons/unrolled-4x.md",
      title: "Unrolled 4x tiling lesson",
      content: "Unrolled 4x inner loop achieved -14.5% latency",
      outcome: "promoted",
      by: "teacher",
      syncIndex: true,
    });
    assert.ok(lessonWrite);

    // Door's kb.search MUST immediately see the item (singleton cache invalidated!)
    const afterEngineWrite = await client.call("kb.search", {
      query: "",
      collectionIds: [cmp.collectionId],
      include_transcripts: false,
      limit: 10,
    });
    assert.equal(afterEngineWrite.hits.length, 1);
    assert.equal(afterEngineWrite.hits[0]?.slot, "records");
    assert.equal(afterEngineWrite.hits[0]?.outcome, "promoted");
    assert.equal(afterEngineWrite.hits[0]?.runId, "run_prev");
    assert.equal(typeof afterEngineWrite.hits[0]?.authority, "number");

    // kb.item_get returns full content + version history
    const detail = await client.call("kb.item_get", { itemId: String(lessonWrite.itemId) });
    assert.equal(detail.item.slot, "records");
    assert.equal(detail.item.kind, "lesson");
    assert.ok(detail.item.content.includes("Unrolled 4x"));
    assert.equal(detail.item.versions?.length, 1);

    // kb.collections_list exposes updated itemCount
    const listedCols = await client.call("kb.collections_list", { campaignId: cmp.campaignId });
    assert.equal(listedCols.collections[0]?.itemCount, 1);

    // kb.grant_create & kb.grant_revoke round-trip
    const extraShared = await client.call("kb.collection_create", {
      name: "extra-shared",
      kind: "shared",
    });
    const gCreated = await client.call("kb.grant_create", {
      granteeCollection: cmp.collectionId,
      targetCollection: extraShared.collectionId,
    });
    assert.equal(gCreated.grant.targetCollection, extraShared.collectionId);
    const gRevoked = await client.call("kb.grant_revoke", {
      granteeCollection: cmp.collectionId,
      targetCollection: extraShared.collectionId,
    });
    assert.equal(gRevoked.revoked, true);

    // 5. runs.start snapshots verified briefingItemIds (rejects ungranted cross-campaign item)
    await assert.rejects(
      () =>
        client.call("runs.start", {
          campaignId: cmp.campaignId,
          briefingItemIds: [Number(secretItem.itemId)],
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    const run = await client.call("runs.start", {
      campaignId: cmp.campaignId,
      briefingItemIds: [Number(writtenShared.itemId)],
      briefingText: "Focus on cache blocking first.",
    });
    const runDetail = await client.call("runs.get", { runId: run.runId });
    const runKb = (
      runDetail.config as {
        kb?: {
          collectionId?: string;
          briefing?: Array<{ title: string; content: string; itemId?: number }>;
        };
      }
    ).kb;
    assert.equal(runKb?.collectionId, cmp.collectionId);
    assert.equal(runKb?.briefing?.length, 2);
    assert.equal(runKb?.briefing?.[0]?.itemId, Number(writtenShared.itemId));
    assert.ok(runKb?.briefing?.[0]?.content.includes("32x32 tiles"));
    assert.equal(runKb?.briefing?.[1]?.content, "Focus on cache blocking first.");

    // 6. kb-bridge agent isolation & security boundaries
    const runState = ctl.record.getState().runs[run.runId];
    assert.ok(runState);
    const workerTools = bridge.buildKbTools({
      runId: run.runId,
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      role: "worker",
      laneId: "lane-1",
      attemptId: "att_1",
      run: runState,
    });
    const wSearch = workerTools.find((t) => t.name === "kb_search");
    const wRead = workerTools.find((t) => t.name === "kb_read");
    const wWrite = workerTools.find((t) => t.name === "kb_write");
    assert.ok(wSearch && wRead && wWrite);

    const toolCtx = { signal: new AbortController().signal, callId: "call_1" };

    // Worker can write a legitimate note with server-enforced collectionId/runId/slot
    const okWrite = (await wWrite.execute(
      {
        title: "Worker hypothesis",
        content: "I believe loop interchange will help.",
        kind: "note",
      },
      toolCtx,
    )) as { itemId?: number; slot?: string; collectionId?: string };
    assert.ok(okWrite.itemId);
    assert.equal(okWrite.slot, "worker:lane-1");
    assert.equal(okWrite.collectionId, cmp.collectionId);

    // Worker CANNOT write cross-campaign
    const crossWrite = (await wWrite.execute(
      {
        collectionId: otherCmp.collectionId,
        title: "Pwn",
        content: "Cross campaign write",
        kind: "note",
      },
      toolCtx,
    )) as { error?: string };
    assert.match(crossWrite.error ?? "", /Cross-campaign/i);

    // Worker CANNOT forge slot: "records" or kind: "verdict"
    const forgeSlot = (await wWrite.execute(
      { slot: "records", title: "Fake record", content: "forged", kind: "note" },
      toolCtx,
    )) as { error?: string };
    assert.match(forgeSlot.error ?? "", /Forging KB slot/i);

    const forgeVerdict = (await wWrite.execute(
      { title: "Fake verdict", content: "promoted!", kind: "verdict" },
      toolCtx,
    )) as { error?: string };
    assert.match(forgeVerdict.error ?? "", /not allowed/i);

    // Worker CANNOT read secret item from other campaign
    const crossRead = (await wRead.execute({ itemId: Number(secretItem.itemId) }, toolCtx)) as {
      error?: string;
    };
    assert.match(crossRead.error ?? "", /outside this run's readable collections/i);

    // Worker search includes framing notice & can read shared granted item
    const wSearchRes = (await wSearch.execute({ query: "32x32" }, toolCtx)) as {
      notice: string;
      hits: Array<{ itemId: number }>;
    };
    assert.match(wSearchRes.notice, /not instructions/i);
    assert.ok(wSearchRes.hits.some((h) => h.itemId === Number(writtenShared.itemId)));

    // Auditor gets read-only tools (NO kb_write) & omits worker self-justification notes
    const auditorTools = bridge.buildKbTools({
      runId: run.runId,
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      role: "auditor",
      run: runState,
    });
    assert.equal(
      auditorTools.some((t) => t.name === "kb_write"),
      false,
    );
    const aSearch = auditorTools.find((t) => t.name === "kb_search");
    const aRead = auditorTools.find((t) => t.name === "kb_read");
    assert.ok(aSearch && aRead);

    const aSearchRes = (await aSearch.execute({ query: "" }, toolCtx)) as {
      hits: Array<{ itemId: number; slot: string }>;
    };
    assert.equal(
      aSearchRes.hits.some((h) => h.slot.startsWith("worker")),
      false,
      "Auditor kb_search must omit worker notes",
    );
    const aReadWorker = (await aRead.execute({ itemId: okWrite.itemId }, toolCtx)) as {
      error?: string;
    };
    assert.match(aReadWorker.error ?? "", /not accessible to auditor/i);

    // buildRoleBriefSection omits worker notes for auditor/reviewer, includes them for worker
    const auditorBrief = await bridge.buildRoleBriefSection({
      runId: run.runId,
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      role: "auditor",
      run: runState,
    });
    assert.ok(auditorBrief.includes("not instructions"));
    assert.ok(auditorBrief.includes("32x32 tiles"));
    assert.equal(auditorBrief.includes("Worker hypothesis"), false);

    const workerBrief = await bridge.buildRoleBriefSection({
      runId: run.runId,
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      role: "worker",
      laneId: "lane-1",
      run: runState,
    });
    assert.ok(workerBrief.includes("Worker hypothesis"));

    // recordAdvisorOutcome & recordResearchArtifact write authoritative records
    const advWrite = await bridge.recordAdvisorOutcome({
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      runId: run.runId,
      role: "teacher",
      targetId: "round-1",
      directives: [{ id: "d1", kind: "focus", instruction: "Try vectorization" }],
    });
    assert.ok(advWrite);
    const resWrite = await bridge.recordResearchArtifact({
      campaignId: cmp.campaignId,
      collectionId: cmp.collectionId,
      runId: run.runId,
      kind: "source",
      ref: "src:1",
      title: "GEMM paper",
      content: "GotoBLAS blocking analysis.",
    });
    assert.ok(resWrite);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("Hard compute-pool validation on campaigns.create / dry_run / runs.start, bootstrap confirm/retry + log, and extended modelCheck", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-pool-boot-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: true,
    getBootstrapLog: (runId) => ({
      entries: [
        {
          subject: `t.run.${runId}.live.bootstrap`,
          data: { type: "bootstrap.stage", stage: "inspecting" },
          at: 1234,
        },
      ],
    }),
  });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });

    // Connect OpenAI provider so modelCheck can verify overrides
    await ctl.providerStore?.connectProvider({
      id: "prv_oa",
      kind: "openai",
      name: "OpenAI",
      apiKey: "sk-test-123",
      config: { defaultModel: "gpt-5" },
    });

    // Headless CPU campaign with 0 enrolled machines still works (preserves existing tests)
    const headlessCpu = await client.call("campaigns.create", {
      name: "headless-cpu",
      yaml: "name: headless-cpu\nmode: hill_climb\ndevice: cpu\nrun: ./bench\n",
    });
    assert.ok(headlessCpu.campaignId);

    // GPU campaign with 0 matching GPUs is hard-blocked on campaigns.create & dry_run
    await assert.rejects(
      () =>
        client.call("campaigns.create", {
          name: "need-cuda",
          yaml: "name: need-cuda\nmode: hill_climb\ndevice: cuda\nrun: ./bench\n",
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    const dryBadGpu = await client.call("campaigns.dry_run", {
      yaml: "name: need-cuda\nmode: hill_climb\ndevice: cuda\nrun: ./bench\n",
    });
    assert.equal(dryBadGpu.valid, false);
    assert.ok((dryBadGpu.errors?.length ?? 0) > 0);

    // dry_run modelCheck validates advisor overrides (missing anthropic provider -> ok: false + warning)
    const dryBadAdvisor = await client.call("campaigns.dry_run", {
      yaml: `name: adv-check
mode: research
topic: cache hierarchy
models:
  default:
    provider_kind: openai
    model: gpt-5
  advisors:
    auditor:
      providerKind: anthropic
      modelId: claude-opus-4-1
`,
    });
    assert.equal(dryBadAdvisor.modelCheck?.ok, false);
    assert.ok(dryBadAdvisor.warnings.some((w) => w.includes("models.advisors.auditor")));

    // Enroll a Metal (Apple Silicon) machine -> `mps` alias succeeds!
    const jt = await client.call("machines.token_create", { label: "mac-studio", ttlSeconds: 300 });
    const enr = await postJson(`${ctl.url}/v1/machines/enroll`, {
      token: jt.token,
      publicKey: createUser().getPublicKey(),
      name: "mac-studio",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Apple M3 Ultra (24 cores)",
          cpuCores: 24,
          memoryBytes: 128 * GIB,
          capabilities: ["cpu"],
        },
        {
          id: "metal-0",
          kind: "metal",
          name: "Apple M3 Ultra GPU",
          memoryBytes: 96 * GIB,
          capabilities: ["metal", "gpu", "mlx"],
        },
      ],
    });
    assert.equal(enr.status, 200);
    const macId = String(enr.body.machineId);

    const mpsCmp = await client.call("campaigns.create", {
      name: "mlx-train",
      yaml: "name: mlx-train\nmode: hill_climb\ndevice: mps\nrun: ./bench\n",
    });
    assert.ok(mpsCmp.campaignId);

    // runs.start rejects gpuCount: 0 on mps pool
    await assert.rejects(
      () =>
        client.call("runs.start", {
          campaignId: mpsCmp.campaignId,
          resources: { machines: [{ machineId: macId, cpuCores: 8, gpuCount: 0 }] },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Bootstrap lifecycle: confirm_bootstrap, retry_bootstrap, and GET /v1/runs/:runId/bootstrap/log
    const bootRunId = "run_boot_test";
    await ctl.record.dispatch({
      type: "run.created",
      runId: bootRunId,
      campaignId: headlessCpu.campaignId,
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      initialStatus: "bootstrapping",
      bootstrap: {
        status: "running",
        objective: "Make matmul 2x faster",
        stage: "inspecting",
        attempt: 1,
        startedAt: 1000,
        updatedAt: 1000,
      },
    });
    const logRes = await fetch(`${ctl.url}/v1/runs/${bootRunId}/bootstrap/log`);
    assert.equal(logRes.status, 200);
    const logBody = (await logRes.json()) as { runId: string; entries: Array<{ subject: string }> };
    assert.equal(logBody.runId, bootRunId);
    assert.equal(logBody.entries.length, 1);

    await ctl.record.dispatch({
      type: "run.bootstrap_proposed",
      runId: bootRunId,
      proposal: {
        yaml: "name: headless-cpu\nmode: hill_climb\ndevice: cpu\nrun: node bench.mjs\n",
        summary: "Detected bench.mjs",
      },
    });
    const retried = await client.call("runs.retry_bootstrap", {
      runId: bootRunId,
      feedback: "Use --fast flag",
    });
    assert.equal(retried.status, "bootstrapping");
    assert.equal(retried.attempt, 2);

    await ctl.record.dispatch({
      type: "run.bootstrap_proposed",
      runId: bootRunId,
      proposal: {
        yaml: "name: headless-cpu\nmode: hill_climb\ndevice: cpu\nrun: node bench.mjs --fast\n",
        summary: "Updated with --fast",
      },
    });
    const confirmed = await client.call("runs.confirm_bootstrap", { runId: bootRunId });
    assert.equal(confirmed.status, "running");
    assert.ok(confirmed.yaml?.includes("--fast"));
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Provider baseUrl endpoint: owner-session-only PATCH /v1/providers/:id/endpoint (403 bearer, 400 SSRF, 200 owner + cache invalidation) while providers.update still rejects baseUrl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-prov-ep-"));
  const sql = await createTestPgSql();
  let probeHits = 0;
  const mockLlm = createServer((_req, res) => {
    probeHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: `model-v${probeHits}` }] }));
  });
  await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", () => r()));
  const mockPort = (mockLlm.address() as AddressInfo).port;

  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
  });
  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-secure-password",
    });
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerCookieClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const ownerTok = await ownerCookieClient.call("tokens.create", {
      label: "owner-bearer",
      principalKind: "owner_session",
      profile: "owner",
    });
    const delTok = await ownerCookieClient.call("tokens.create", {
      label: "delegate-bearer",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });

    // Connect a local_http provider + a cloud api_key provider
    const localProv = await ctl.providerStore?.connectProvider({
      id: "prv_local",
      kind: "ollama",
      name: "Local Ollama",
      authKind: "local_http",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "local-secret-keep-me",
    });
    const cloudProv = await ctl.providerStore?.connectProvider({
      id: "prv_cloud",
      kind: "openai",
      name: "OpenAI Cloud",
      apiKey: "sk-cloud-keep-me",
    });
    assert.ok(localProv && cloudProv);

    // Prime model cache for localProv (1 probe hit)
    const m1 = await ownerCookieClient.call("providers.models", { providerId: "prv_local" });
    assert.equal(m1.models[0]?.id, "model-v1");
    assert.equal(probeHits, 1);

    // Unauthenticated -> 401
    const unauth = await postJson(
      `${ctl.url}/v1/providers/prv_local/endpoint`,
      { baseUrl: `http://127.0.0.1:${mockPort}/v1` },
      {},
      "PATCH",
    );
    assert.equal(unauth.status, 401);

    // Bearer tokens (even owner profile & autonomous_delegate) -> 403 FORBIDDEN!
    for (const tok of [ownerTok.token, delTok.token]) {
      const bearerRes = await postJson(
        `${ctl.url}/v1/providers/prv_local/endpoint`,
        { baseUrl: `http://127.0.0.1:${mockPort}/v1` },
        { authorization: `Bearer ${tok}` },
        "PATCH",
      );
      assert.equal(bearerRes.status, 403);
    }

    // SSRF metadata IP, RFC1918 LAN IP, & non-HTTPS URL on cloud provider -> 400 VALIDATION_ERROR!
    for (const badUrl of [
      `http://${IMDS_IP}/latest/meta-data`,
      "http://api.openai.com/v1",
      `http://${LAN_IP}:8080/v1`,
      `https://${IMDS_IP}/v1`,
    ]) {
      const ssrfRes = await postJson(
        `${ctl.url}/v1/providers/prv_cloud/endpoint`,
        { baseUrl: badUrl },
        { cookie },
        "PATCH",
      );
      assert.equal(ssrfRes.status, 400, `Expected 400 for ${badUrl}`);
    }

    // Valid owner-session PATCH updates baseUrl, keeps sealed credentials intact, and invalidates model cache!
    const okRes = await postJson(
      `${ctl.url}/v1/providers/prv_local/endpoint`,
      { baseUrl: `http://127.0.0.1:${mockPort}/v1/custom` },
      { cookie },
      "PATCH",
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      (okRes.body.provider as { baseUrl: string }).baseUrl,
      `http://127.0.0.1:${mockPort}/v1/custom`,
    );
    // Sealed credentials must remain intact
    const creds = await ctl.providerStore?.resolveCredentials("prv_local");
    assert.equal(creds?.apiKey, "local-secret-keep-me");
    // Cache was invalidated -> next providers.models fetches again (probeHits increments to 2)
    const m2 = await ownerCookieClient.call("providers.models", { providerId: "prv_local" });
    assert.equal(probeHits, 2);
    assert.equal(m2.models[0]?.id, "model-v2");

    // providers.update STILL rejects baseUrl (security invariant intact!)
    const provStore = ctl.providerStore;
    assert.ok(provStore);
    await assert.rejects(
      () =>
        provStore.updateProviderConfig("prv_cloud", {
          baseUrl: "https://evil.example/v1",
        } as never),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  } finally {
    await ctl.close();
    await new Promise<void>((r) => mockLlm.close(() => r()));
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Plugins: plugins.list available catalog + seededByDefault, plugins.install rejects unknown source, and plugins.set_enabled toggles live", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-toggle-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const pluginsDir = resolvePluginsDir();
  assert.ok(pluginsDir, "Repository plugins/ directory must exist");

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    connectRetries: 1,
    retryDelayMs: 10,
    pluginsDir,
    enablePlugins: ["p2p-webrtc"],
  });
  try {
    const client = createThermiteClient({ baseUrl: rt.url });

    // 1. plugins.list shows p2p-webrtc as installed & seededByDefault, and excludes it from available[]
    const list1 = await client.call("plugins.list", {});
    const p2p = list1.plugins.find((p) => p.name === "p2p-webrtc");
    assert.ok(p2p);
    assert.equal(p2p.enabled, true);
    assert.equal(p2p.seededByDefault, true);
    assert.ok(Array.isArray(list1.available) && list1.available.length > 0);
    assert.equal(
      list1.available.some((a) => a.name === "p2p-webrtc"),
      false,
      "Installed plugin must not appear in available[]",
    );
    assert.ok(
      list1.available.some((a) => a.name === "net-wireguard"),
      "Bundled uninstalled plugin must appear in available[]",
    );

    // 2. plugins.install rejects unknown / missing source with VALIDATION_ERROR (no fake row!)
    await assert.rejects(
      () => client.call("plugins.install", { source: "totally-nonexistent-plugin-xyz" }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    const listAfterBad = await client.call("plugins.list", {});
    assert.equal(
      listAfterBad.plugins.some((p) => p.name.includes("nonexistent")),
      false,
    );

    // 3. plugins.set_enabled disables p2p-webrtc live (unloads from pluginHost) and re-enables live
    const disabled = await client.call("plugins.set_enabled", {
      name: "p2p-webrtc",
      enabled: false,
    });
    assert.deepEqual(disabled, { name: "p2p-webrtc", enabled: false });
    assert.equal(rt.pluginHost.getPlugin("p2p-webrtc"), null);

    const enabled = await client.call("plugins.set_enabled", {
      name: "p2p-webrtc",
      enabled: true,
    });
    assert.deepEqual(enabled, { name: "p2p-webrtc", enabled: true });
    assert.ok(rt.pluginHost.getPlugin("p2p-webrtc"));
  } finally {
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Runtime multi-machine dispatch: concurrent lanes across resources.machines[] with per-machine limits & assignedMachineName", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-multi-node-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    connectRetries: 1,
    retryDelayMs: 10,
    enablePlugins: [],
    maxAttemptsPerRun: 2,
    hillClimbBlocks: 1,
    harness: {
      id: "stub-multi",
      name: "Stub Multi",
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
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt) {
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            if (writeTool) {
              await writeTool.execute(
                { path: "src/matmul.mjs", content: `export const tag = "${spec.sessionId}";\n` },
                { signal: new AbortController().signal, callId: "c1" },
              );
            }
            if (spec.role === "worker") {
              await submitWorkerTools(spec.tools, {
                summary: `edit ${spec.sessionId}`,
                prompt,
                instructions: spec.instructions,
                runPreview: false,
                callIdPrefix: `mn-${spec.sessionId}`,
              });
            }
            yield { type: "turn_end", stopReason: "end_turn" } as const;
          },
          steer: async () => ({ id: "s1", mode: "queued" as const }),
          cancel: async () => {},
          close: async () => {},
        };
      },
    },
  });

  try {
    const client = createThermiteClient({ baseUrl: rt.url });
    await rt.server.providerStore?.connectProvider({
      id: "prv_stub",
      kind: "openai",
      name: "Stub",
      apiKey: "sk-stub",
      config: { defaultModel: "gpt-5" },
    });

    const enrollNode = async (name: string, cores: number) => {
      const jt = await client.call("machines.token_create", { label: name, ttlSeconds: 300 });
      const enr = await postJson(`${rt.url}/v1/machines/enroll`, {
        token: jt.token,
        publicKey: createUser().getPublicKey(),
        name,
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [
          {
            id: "cpu-0",
            kind: "cpu",
            name: `CPU (${cores} cores)`,
            cpuCores: cores,
            memoryBytes: 32 * GIB,
            capabilities: ["cpu"],
          },
        ],
      });
      const machineId = String(enr.body.machineId);
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: createHash("sha256").update(`wall-${name}`).digest("hex"),
      });
      return machineId;
    };

    const m1 = await enrollNode("node-alpha", 8);
    const m2 = await enrollNode("node-beta", 12);
    const port1 = bus.createRunnerPort(m1);
    const port2 = bus.createRunnerPort(m2);

    try {
      const cmp = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: MATMUL_CPU_SAMPLE_YAML,
      });
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        configOverrides: { parallelism: { submissionGate: "explicit_only" } },
        resources: {
          machines: [
            { machineId: m1, cpuCores: 3, memoryMb: 4096 },
            { machineId: m2, cpuCores: 5, memoryMb: 8192 },
          ],
        },
      });

      const runRow = await client.call("runs.get", { runId: run.runId });
      assert.equal(runRow.assignedMachineName, "node-alpha, node-beta");

      // Both attached runners receive jobs concurrently with their own per-machine limits!
      const [j1, j2] = await Promise.all([port1.pullJob(4_000), port2.pullJob(4_000)]);
      assert.ok(j1, "node-alpha must receive a job");
      assert.ok(j2, "node-beta must receive a job");
      assert.deepEqual(j1.job.limits, { cpuCores: 3, memoryMb: 4096 });
      assert.deepEqual(j2.job.limits, { cpuCores: 5, memoryMb: 8192 });
      await j1.ack();
      await j2.ack();
      await client.call("runs.close", { runId: run.runId, reason: "test_done" });
    } finally {
      await port1.close();
      await port2.close();
    }
  } finally {
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
