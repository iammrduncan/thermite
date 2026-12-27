import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import {
  buildCpuSiblingMap,
  type ControlState,
  type CpuTopology,
  type DeviceInfo,
  type ExternalMachineLease,
  type MachineState,
  parseCpuSet,
  type ResourcePoolEntry,
} from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import {
  assertDevicesDrained,
  createCampaignEngine,
  hasUnpinnedCpuWorkloadOnMachine,
} from "../src/engine/scheduler.ts";
import {
  bootControlRuntime,
  type ControlBus,
  createControlRecord,
  createControlServer,
  createWallToolsPlugin,
  createWorktreeManager,
  type JobResultMessage,
  type MachineHeartbeatMessage,
  migrateControlDb,
  registerDefaultJudge,
} from "../src/index.ts";
import { buildJobResourceLeaseResult } from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileAsync = promisify(execFile);

const HYBRID_TOPOLOGY: CpuTopology = {
  physicalCores: 20,
  logicalCpus: 28,
  smtEnabled: true,
  hybrid: true,
  numaNodes: 1,
  cpusetEnforceable: true,
  cpusetMethod: "cgroup_cpuset",
  groups: [
    {
      kind: "p_core",
      label: "P-cores",
      physicalCores: 8,
      logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      primaryLogicalCpus: [0, 2, 4, 6, 8, 10, 12, 14],
      smtSiblings: [
        [0, 1],
        [2, 3],
        [4, 5],
        [6, 7],
        [8, 9],
        [10, 11],
        [12, 13],
        [14, 15],
      ],
    },
    {
      kind: "e_core",
      label: "E-cores",
      physicalCores: 12,
      logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
      primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
    },
  ],
};

const UNIFORM_TOPOLOGY: CpuTopology = {
  physicalCores: 4,
  logicalCpus: 8,
  smtEnabled: true,
  hybrid: false,
  numaNodes: 1,
  cpusetEnforceable: true,
  cpusetMethod: "taskset",
  groups: [
    {
      kind: "standard",
      label: "Cores",
      physicalCores: 4,
      logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
      primaryLogicalCpus: [0, 1, 2, 3],
      smtSiblings: [
        [0, 4],
        [1, 5],
        [2, 6],
        [3, 7],
      ],
    },
  ],
};

const UNENFORCEABLE_TOPOLOGY: CpuTopology = {
  ...HYBRID_TOPOLOGY,
  cpusetEnforceable: false,
  cpusetMethod: "none",
  cpusetDetail: "macOS does not support Linux cpuset pinning",
};

function makeCpuDevices(
  topology?: CpuTopology,
  logicalCpus = topology?.logicalCpus ?? 28,
): DeviceInfo[] {
  return [
    {
      id: "cpu-0",
      kind: "cpu",
      name: `Benchmark CPU (${logicalCpus} cores)`,
      cpuCores: logicalCpus,
      memoryBytes: 64 * 1024 * 1024 * 1024,
      capabilities: ["cpu"],
      ...(topology ? { cpuTopology: topology } : {}),
    },
  ];
}

function makeMachineState(
  machineId: string,
  topology?: CpuTopology,
  logicalCpus = topology?.logicalCpus ?? 28,
): MachineState {
  const now = Date.now();
  return {
    machineId,
    status: "online",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: makeCpuDevices(topology, logicalCpus),
    telemetry: [{ id: "cpu-0", drained: true }],
    activeJobs: [],
    lastHeartbeatAt: now,
    enrolledAt: now - 10_000,
    infraCrashStreak: 0,
    degraded: false,
  };
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Thermite Test",
      GIT_AUTHOR_EMAIL: "test@thermite.local",
      GIT_COMMITTER_NAME: "Thermite Test",
      GIT_COMMITTER_EMAIL: "test@thermite.local",
    },
  });
  return stdout.trim();
}

async function createLocalBareRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const bareDir = join(baseDir, `${name}.git`);
  const workDir = join(baseDir, `${name}-seed`);
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await git(["init", "--bare", "--initial-branch=main"], bareDir);
  await git(["init", "--initial-branch=main"], workDir);
  await git(["config", "user.name", "Thermite Test"], workDir);
  await git(["config", "user.email", "test@thermite.local"], workDir);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(workDir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }
  await git(["add", "."], workDir);
  await git(["commit", "-m", "initial seed"], workDir);
  await git(["remote", "add", "origin", bareDir], workDir);
  await git(["push", "-u", "origin", "main"], workDir);
  await rm(workDir, { recursive: true, force: true });
  return bareDir;
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for ${msg} after ${timeoutMs}ms`);
}

function createFakeRunnerBus(opts: {
  onDispatch: (
    machineId: string,
    payload: Parameters<ControlBus["dispatchJob"]>[1],
  ) => JobResultMessage | undefined | Promise<JobResultMessage | undefined>;
}) {
  const raw = createTestBus();
  const dispatched: Array<{
    machineId: string;
    payload: Parameters<ControlBus["dispatchJob"]>[1];
  }> = [];
  let hbHandler: ((msg: MachineHeartbeatMessage) => Promise<void> | void) | null = null;
  let resHandler: ((msg: JobResultMessage) => Promise<void> | void) | null = null;

  const bus: ControlBus = {
    ...raw,
    async subscribeHeartbeats(handler) {
      hbHandler = handler;
      return raw.subscribeHeartbeats(handler);
    },
    async subscribeJobResults(handler) {
      resHandler = handler;
      return raw.subscribeJobResults(handler);
    },
    async dispatchJob(machineId, payload) {
      dispatched.push({ machineId, payload });
      const res = await raw.dispatchJob(machineId, payload);
      void Promise.resolve(opts.onDispatch(machineId, payload)).then(async (result) => {
        if (result && resHandler) {
          await resHandler(result);
        }
      });
      return res;
    },
  };

  return {
    bus,
    dispatched,
    async emitHeartbeat(msg: MachineHeartbeatMessage) {
      if (hbHandler) await hbHandler(msg);
    },
  };
}

async function enrollMachineDirect(
  record: Awaited<ReturnType<typeof createControlServer>>["record"],
  sql: Awaited<ReturnType<typeof createTestPgSql>>,
  opts: {
    machineId: string;
    name: string;
    devices: readonly DeviceInfo[];
    wallPlugin?: string;
  },
) {
  const wallPlugin = opts.wallPlugin ?? "wall-container";
  const nkeyPub = `UDTEST${opts.machineId.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
  await sql`
    INSERT INTO thermite_machines (machine_id, name, public_key, devices, wall_plugin, wall_version, wall_passed)
    VALUES (
      ${opts.machineId},
      ${opts.name},
      ${nkeyPub},
      ${JSON.stringify(opts.devices)}::jsonb,
      ${wallPlugin},
      '1.0.0',
      true
    )
    ON CONFLICT (machine_id) DO UPDATE SET devices = EXCLUDED.devices, name = EXCLUDED.name, wall_plugin = EXCLUDED.wall_plugin
  `;
  await record.dispatch({
    type: "machine.enrolled",
    machineId: opts.machineId,
    devices: opts.devices,
    wallPlugin,
    wallVersion: "1.0.0",
  });
  await record.dispatch({
    type: "machine.wall_checked",
    machineId: opts.machineId,
    passed: true,
    proofDigest: `sha256:test-${opts.machineId}`,
    devices: opts.devices,
  });
}

test("buildJobResourceLeaseResult allocates disjoint cpusetCpus, enforces SMT sibling exclusion across jobs & external leases, and fails closed on 4A/1A", () => {
  const machine = makeMachineState("mach_hybrid", HYBRID_TOPOLOGY);
  const workerPool: ResourcePoolEntry = {
    poolId: "worker-p",
    role: "worker",
    machineId: "mach_hybrid",
    gpuShare: 0,
    cpuCores: 4,
    cpuCoreClass: "p_core",
    cpuSmtPolicy: "one_thread_per_core",
  };
  const judgePool: ResourcePoolEntry = {
    poolId: "judge-p",
    role: "judge",
    machineId: "mach_hybrid",
    gpuShare: 0,
    cpuCores: 2,
    cpuCoreClass: "p_core",
    cpuSmtPolicy: "one_thread_per_core",
  };
  const parsed = parseCampaignYaml(
    [
      "name: hybrid-cpu",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
      "parallelism:",
      "  worker_lanes: 2",
      "  judge_concurrency: 1",
      "  experiment_demand:",
      "    cpu_cores: 2",
    ].join("\n"),
  );
  assert.equal(parsed.valid, true);
  assert.ok(parsed.manifest);
  const manifest = {
    ...parsed.manifest,
    resources: { pools: [workerPool, judgePool] },
  };

  // 1. First worker job gets disjoint P-cores 0,2 (reserving SMT siblings 1,3)
  const w1 = buildJobResourceLeaseResult({
    run: undefined,
    manifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "worker_preview",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(w1.ok, true);
  if (!w1.ok) return;
  assert.equal(w1.lease.poolId, "worker-p");
  assert.equal(w1.lease.cpusetCpus, "0,2");
  assert.equal(w1.lease.cpuSmtExclusive, true);
  assert.equal(w1.lease.cpuCores, 2);

  // 2. Active worker job on 0,2 + external notebook lease on CPU 4 (SMT exclusive -> blocks 4 & 5)
  const stateWithW1: Pick<ControlState, "jobs"> = {
    jobs: {
      job_w1: {
        jobId: "job_w1",
        runId: "run_1",
        machineId: "mach_hybrid",
        deviceIds: ["cpu-0"],
        kind: "worker_preview",
        status: "running",
        deadlineAt: Date.now() + 60_000,
        resourceLease: w1.lease,
      },
    },
  };
  const notebookLeases: ExternalMachineLease[] = [
    {
      leaseId: "nb_1",
      machineId: "mach_hybrid",
      resourceLease: {
        gpuMilliShare: 0,
        cpuCores: 1,
        cpusetCpus: "4",
        cpuSmtExclusive: true,
      },
    },
  ];

  // Second worker skips 0-3 (job_w1) and 4-5 (notebook), allocates 6,8
  const w2 = buildJobResourceLeaseResult({
    run: undefined,
    manifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "worker_preview",
    laneId: "lane-2",
    state: stateWithW1,
    externalLeases: notebookLeases,
  });
  assert.equal(w2.ok, true);
  if (!w2.ok) return;
  assert.equal(w2.lease.cpusetCpus, "6,8");
  assert.equal(w2.lease.cpuSmtExclusive, true);

  const stateWithW1W2: Pick<ControlState, "jobs"> = {
    jobs: {
      ...stateWithW1.jobs,
      job_w2: {
        jobId: "job_w2",
        runId: "run_1",
        machineId: "mach_hybrid",
        deviceIds: ["cpu-0"],
        kind: "worker_preview",
        status: "running",
        deadlineAt: Date.now() + 60_000,
        resourceLease: w2.lease,
      },
    },
  };

  // 3. Third worker is rejected as transient capacity exhaustion (pool.cpuCores === 4 is full)
  const w3 = buildJobResourceLeaseResult({
    run: undefined,
    manifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "worker_preview",
    laneId: "lane-3",
    state: stateWithW1W2,
    externalLeases: notebookLeases,
  });
  assert.equal(w3.ok, false);
  if (!w3.ok) {
    assert.equal(w3.reason, "pool_cpu_capacity_exhausted");
    assert.equal(w3.transient, true);
  }

  // 4. Judge still allocates remaining disjoint P-cores 10,12 concurrently
  const j1 = buildJobResourceLeaseResult({
    run: undefined,
    manifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "judge",
    laneId: "lane-1",
    state: stateWithW1W2,
    externalLeases: notebookLeases,
  });
  assert.equal(j1.ok, true);
  if (!j1.ok) return;
  assert.equal(j1.lease.poolId, "judge-p");
  assert.equal(j1.lease.cpusetCpus, "10,12");
  assert.equal(j1.lease.cpuSmtExclusive, true);

  // 5. SMT sibling exclusion blocks an allow_smt pool from booking partner threads 1,3 of job_w1
  const smtCollisionManifest = {
    ...parsed.manifest,
    resources: {
      pools: [
        {
          poolId: "smt-worker",
          role: "worker" as const,
          machineId: "mach_hybrid",
          gpuShare: 0,
          cpuCores: 2,
          cpuSet: "1,3",
          cpuSmtPolicy: "allow_smt" as const,
        },
      ],
    },
  };
  const smtDenied = buildJobResourceLeaseResult({
    run: undefined,
    manifest: smtCollisionManifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "worker_preview",
    state: stateWithW1,
  });
  assert.equal(smtDenied.ok, false);
  if (!smtDenied.ok) {
    assert.match(smtDenied.reason, /insufficient_disjoint_cpus/);
    assert.equal(smtDenied.transient, true);
  }

  // 6. Gate 5 4A: explicit cpuSet or cpuCoreClass fails closed (non-transient) on cpusetEnforceable:false or legacy host
  const macMachine = makeMachineState("mach_mac", UNENFORCEABLE_TOPOLOGY);
  const legacyMachine = makeMachineState("mach_legacy", undefined, 16);
  for (const host of [macMachine, legacyMachine]) {
    const classManifest = {
      ...parsed.manifest,
      resources: {
        pools: [
          {
            poolId: "judge-p",
            role: "judge" as const,
            machineId: host.machineId,
            gpuShare: 0,
            cpuCores: 2,
            cpuCoreClass: "p_core" as const,
          },
        ],
      },
    };
    const classRes = buildJobResourceLeaseResult({
      run: undefined,
      manifest: classManifest,
      machine: host,
      deviceIds: ["cpu-0"],
      executionRole: "judge",
    });
    assert.equal(classRes.ok, false);
    if (!classRes.ok) {
      assert.equal(classRes.reason, "cpuset_unenforceable");
      assert.equal(classRes.transient, false);
    }

    const explicitManifest = {
      ...parsed.manifest,
      resources: {
        pools: [
          {
            poolId: "judge-explicit",
            role: "judge" as const,
            machineId: host.machineId,
            gpuShare: 0,
            cpuCores: 2,
            cpuSet: "0,2",
          },
        ],
      },
    };
    const explicitRes = buildJobResourceLeaseResult({
      run: undefined,
      manifest: explicitManifest,
      machine: host,
      deviceIds: ["cpu-0"],
      executionRole: "judge",
    });
    assert.equal(explicitRes.ok, false);
    if (!explicitRes.ok) {
      assert.equal(explicitRes.reason, "cpuset_unenforceable");
      assert.equal(explicitRes.transient, false);
    }

    // Plain cpuCores budget continues working with cpusetCpus omitted
    const plainManifest = {
      ...parsed.manifest,
      resources: {
        pools: [
          {
            poolId: "plain-cpu",
            role: "shared" as const,
            machineId: host.machineId,
            gpuShare: 0,
            cpuCores: 4,
          },
        ],
      },
    };
    const plainRes = buildJobResourceLeaseResult({
      run: undefined,
      manifest: plainManifest,
      machine: host,
      deviceIds: ["cpu-0"],
      executionRole: "judge",
    });
    assert.equal(plainRes.ok, true);
    if (plainRes.ok) {
      assert.equal(plainRes.lease.cpusetCpus, undefined);
      assert.equal(plainRes.lease.cpuCores, 2);
    }
  }

  // 7. Gate 5 1A: explicit overlapping pools on same host fail closed (non-transient)
  const overlapManifest = {
    ...parsed.manifest,
    resources: {
      pools: [
        {
          poolId: "worker-p",
          role: "worker" as const,
          machineId: "mach_hybrid",
          gpuShare: 0,
          cpuCores: 4,
          cpuSet: "0,2,4,6",
          cpuSmtPolicy: "one_thread_per_core" as const,
        },
        {
          poolId: "judge-p",
          role: "judge" as const,
          machineId: "mach_hybrid",
          gpuShare: 0,
          cpuCores: 2,
          cpuSet: "6,8",
          cpuSmtPolicy: "one_thread_per_core" as const,
        },
      ],
    },
  };
  const overlapRes = buildJobResourceLeaseResult({
    run: undefined,
    manifest: overlapManifest,
    machine,
    deviceIds: ["cpu-0"],
    executionRole: "judge",
  });
  assert.equal(overlapRes.ok, false);
  if (!overlapRes.ok) {
    assert.equal(overlapRes.reason, "invalid_cpu_pool");
    assert.equal(overlapRes.transient, false);
    assert.match(overlapRes.error, /overlap/i);
  }
});

test("end-to-end runtime + scheduler assigns disjoint cpusetCpus across concurrent workers & judge, queues overflow worker until core frees, and prevents physical-core/SMT collisions", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "thermite-cpu-pin-e2e-"));
  const dataDir = join(baseDir, "data");
  await mkdir(dataDir, { recursive: true });
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(baseDir, "cpu-pin-repo", {
    "app.c": "int f(void) { return 1; }\n",
  });

  const sibMap = buildCpuSiblingMap(HYBRID_TOPOLOGY);
  const activeLogicalOwners = new Map<number, string>();
  const activeCoreCollisions: string[] = [];

  let activePreviews = 0;
  let peakConcurrentPreviews = 0;
  let completedPreviews = 0;
  let completedLaneJudges = 0;
  let concurrentWorkerAndJudgeObserved = false;
  let activeJudges = 0;

  let releaseFirstTwoPreviews: (() => void) | null = null;
  const firstTwoPreviewsBarrier = new Promise<void>((resolve) => {
    releaseFirstTwoPreviews = resolve;
  });
  let releaseThirdPreviewOnJudge: (() => void) | null = null;
  const thirdPreviewJudgeBarrier = new Promise<void>((resolve) => {
    releaseThirdPreviewOnJudge = resolve;
  });
  let releasedBarrier = false;

  const laneTurnCounts = new Map<string, number>();
  const harness: HarnessPlugin = {
    id: "cpu-pin-test-harness",
    name: "CPU Pin Test Harness",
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
        async *runTurn(_prompt, turnOpts) {
          const sig = turnOpts?.signal ?? new AbortController().signal;
          const laneId = spec.laneId ?? spec.sessionId;
          const n = (laneTurnCounts.get(laneId) ?? 0) + 1;
          laneTurnCounts.set(laneId, n);
          if (n > 1) {
            await new Promise<void>((resolve) => {
              if (sig.aborted) return resolve();
              sig.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "turn_end", stopReason: "cancelled" } as HarnessEvent;
            return;
          }
          const writeTool = spec.tools.find((t) => t.name === "write_file");
          assert.ok(writeTool);
          await writeTool.execute(
            {
              path: "app.c",
              content: `int f(void) { return ${laneId === "lane-1" ? 2 : laneId === "lane-2" ? 3 : 4}; }\n`,
            },
            { callId: `wf-${laneId}`, signal: sig },
          );
          const previewTool = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(previewTool, `${laneId}: expected run_experiment tool`);
          await previewTool.execute(
            { goalId: "g1", build: true },
            { callId: `prev-${laneId}`, signal: sig },
          );
          const submitTool = spec.tools.find((t) => t.name === "submit_attempt");
          assert.ok(submitTool, `${laneId}: expected submit_attempt tool`);
          await submitTool.execute(
            { goalId: "g1", summary: `cpu-pin edit from ${laneId}` },
            { callId: `sub-${laneId}`, signal: sig },
          );
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  const claimActiveCpus = (jobId: string, cpuset: string | undefined, smtExclusive?: boolean) => {
    if (!cpuset) return [] as number[];
    const cpus = parseCpuSet(cpuset);
    const claimed: number[] = [];
    for (const c of cpus) {
      const toClaim = smtExclusive ? [...(sibMap.get(c) ?? [c])] : [c];
      for (const id of toClaim) {
        const prev = activeLogicalOwners.get(id);
        if (prev && prev !== jobId) {
          activeCoreCollisions.push(`CPU ${id} double-booked by ${prev} and ${jobId}`);
        }
        activeLogicalOwners.set(id, jobId);
        claimed.push(id);
      }
    }
    return claimed;
  };
  const releaseActiveCpus = (jobId: string, claimed: readonly number[]) => {
    for (const id of claimed) {
      if (activeLogicalOwners.get(id) === jobId) activeLogicalOwners.delete(id);
    }
  };

  const runnerBus = createFakeRunnerBus({
    onDispatch: async (mid, payload) => {
      const lease = payload.resourceLease;
      const claimed = claimActiveCpus(payload.jobId, lease?.cpusetCpus, lease?.cpuSmtExclusive);
      try {
        if (payload.laneId === "epoch-baseline") {
          return {
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "invalid",
            exitCode: 1,
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
              exitCode: s.kind === "goal" ? 1 : 0,
              durationMs: 5,
            })),
          };
        }

        if (payload.executionRole === "worker_preview" || payload.kind === "worker_preview") {
          activePreviews += 1;
          peakConcurrentPreviews = Math.max(peakConcurrentPreviews, activePreviews);
          if (activeJudges > 0) concurrentWorkerAndJudgeObserved = true;
          // Emit cpu-0 drained:false heartbeat while worker is running to verify pinned Judge still admits!
          await runnerBus.emitHeartbeat({
            machineId: mid,
            at: Date.now(),
            bootId: "boot-hybrid-1",
            activeJobs: [payload.jobId],
            devices: [{ id: "cpu-0", drained: false }],
          });
          if (!releasedBarrier && activePreviews >= 2) {
            // Keep both worker slots busy briefly so the 3rd lane is provably queued before slot 1 finishes
            setTimeout(() => {
              releasedBarrier = true;
              releaseFirstTwoPreviews?.();
            }, 220);
          }
          if (!releasedBarrier) {
            await Promise.race([firstTwoPreviewsBarrier, new Promise((r) => setTimeout(r, 1_500))]);
          } else {
            // Hold the 3rd preview open until Judge 1 overlaps concurrently (with 2s safety fallback)
            await Promise.race([
              thirdPreviewJudgeBarrier,
              new Promise((r) => setTimeout(r, 2_000)),
            ]);
          }
          if (activeJudges > 0) concurrentWorkerAndJudgeObserved = true;
          activePreviews -= 1;
          completedPreviews += 1;
          return {
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            exitCode: 0,
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
          };
        }

        // Judge job
        activeJudges += 1;
        if (activePreviews > 0) {
          concurrentWorkerAndJudgeObserved = true;
          releaseThirdPreviewOnJudge?.();
        }
        await new Promise((r) => setTimeout(r, 100));
        if (activePreviews > 0) {
          concurrentWorkerAndJudgeObserved = true;
          releaseThirdPreviewOnJudge?.();
        }
        activeJudges -= 1;
        completedLaneJudges += 1;
        return {
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "invalid",
          exitCode: 1,
          stepResults: (payload.steps ?? []).map((s) => ({
            id: s.id,
            kind: s.kind,
            outcome: s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
            exitCode: s.kind === "goal" ? 1 : 0,
            durationMs: 5,
          })),
        };
      } finally {
        releaseActiveCpus(payload.jobId, claimed);
      }
    },
  });

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    harness,
    wall: createWallToolsPlugin(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    trialPollMs: 30,
    fetch: async () => Response.json({ data: [{ id: "cpu-pin-model" }] }),
  });

  try {
    const store = rt.server.providerStore;
    assert.ok(store);
    const prov = await store.connectProvider({
      id: "prv_cpu_pin",
      kind: "ollama",
      name: "CPU Pin Mock Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "cpu-pin-model", modelIds: ["cpu-pin-model"] },
      enabled: true,
    });
    await store.setWorkspaceDefaultProviderId(prov.id);

    const machHybrid = "mach_hybrid_e2e";
    await enrollMachineDirect(rt.server.record, sql, {
      machineId: machHybrid,
      name: "cpu-bench-01",
      devices: makeCpuDevices(HYBRID_TOPOLOGY),
    });
    await runnerBus.emitHeartbeat({
      machineId: machHybrid,
      at: Date.now(),
      bootId: "boot-hybrid-1",
      activeJobs: [],
      devices: [{ id: "cpu-0", drained: true }],
    });

    const client = createThermiteClient({ baseUrl: rt.url });
    const cmp = await client.call("campaigns.create", {
      name: "hybrid-cpu-pin-e2e",
      yaml: [
        "name: hybrid-cpu-pin-e2e",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [app.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
        "resources:",
        "  pools:",
        "    - pool_id: worker-p",
        "      role: worker",
        `      machine_id: ${machHybrid}`,
        "      gpu_share: 0",
        "      cpu_cores: 4",
        "      cpu_core_class: p_core",
        "      cpu_smt_policy: one_thread_per_core",
        '      cpu_set: "0,2,4,6"',
        "    - pool_id: judge-p",
        "      role: judge",
        `      machine_id: ${machHybrid}`,
        "      gpu_share: 0",
        "      cpu_cores: 2",
        "      cpu_core_class: p_core",
        "      cpu_smt_policy: one_thread_per_core",
        '      cpu_set: "8,10"',
        "parallelism:",
        "  worker_lanes: 3",
        "  judge_concurrency: 1",
        "  experiment_demand:",
        "    cpu_cores: 2",
      ].join("\n"),
    });

    const started = await client.call("runs.start", { campaignId: cmp.campaignId });
    await waitUntil(
      () => completedPreviews >= 3 && completedLaneJudges >= 3,
      20_000,
      () => {
        const st = rt.server.record.getState();
        return `3 previews + 3 judges complete (previews=${completedPreviews}, judges=${completedLaneJudges}, peakPreviews=${peakConcurrentPreviews}, dispatched=${JSON.stringify(runnerBus.dispatched.map((d) => ({ lane: d.payload.laneId, kind: d.payload.kind, cpuset: d.payload.resourceLease?.cpusetCpus, smt: d.payload.resourceLease?.cpuSmtExclusive, pool: d.payload.resourceLease?.poolId })))}, needs=${JSON.stringify(Object.values(st.needs))})`;
      },
    );

    assert.deepEqual(
      activeCoreCollisions,
      [],
      "concurrent jobs must never share a physical core or reserved SMT sibling",
    );
    assert.equal(
      peakConcurrentPreviews,
      2,
      "3 lanes sharing a 4-core (2-slot) worker pool must peak at 2 concurrent previews and queue the 3rd cleanly",
    );
    assert.equal(
      concurrentWorkerAndJudgeObserved,
      true,
      "pinned Judge (8,10) must run concurrently with active pinned Worker previews (0,2 / 4,6)",
    );

    const runDispatches = runnerBus.dispatched.filter((d) => d.payload.runId === started.runId);
    const baselineDisp = runDispatches.find((d) => d.payload.laneId === "epoch-baseline");
    assert.ok(baselineDisp, "expected epoch-baseline dispatch");
    assert.equal(baselineDisp.payload.resourceLease?.poolId, "judge-p");
    assert.equal(baselineDisp.payload.resourceLease?.cpusetCpus, "8,10");
    assert.equal(baselineDisp.payload.resourceLease?.cpuSmtExclusive, true);

    const previewDisps = runDispatches.filter(
      (d) => d.payload.kind === "worker_preview" || d.payload.executionRole === "worker_preview",
    );
    assert.equal(previewDisps.length, 3, "expected all 3 lane worker_preview jobs to dispatch");
    const previewCpusets = previewDisps.map((d) => d.payload.resourceLease?.cpusetCpus);
    assert.ok(
      previewCpusets.includes("0,2"),
      `expected "0,2" among ${JSON.stringify(previewCpusets)}`,
    );
    assert.ok(
      previewCpusets.includes("4,6"),
      `expected "4,6" among ${JSON.stringify(previewCpusets)}`,
    );
    for (const p of previewDisps) {
      assert.equal(p.payload.resourceLease?.poolId, "worker-p");
      assert.equal(p.payload.resourceLease?.cpuSmtExclusive, true);
      assert.ok(
        p.payload.resourceLease?.cpusetCpus === "0,2" ||
          p.payload.resourceLease?.cpusetCpus === "4,6",
        `unexpected worker cpuset ${p.payload.resourceLease?.cpusetCpus}`,
      );
    }

    const judgeDisps = runDispatches.filter(
      (d) =>
        d.payload.laneId !== "epoch-baseline" &&
        d.payload.kind !== "worker_preview" &&
        d.payload.executionRole !== "worker_preview",
    );
    assert.equal(judgeDisps.length, 3, "expected all 3 lane judge jobs to dispatch");
    for (const j of judgeDisps) {
      assert.equal(j.payload.resourceLease?.poolId, "judge-p");
      assert.equal(j.payload.resourceLease?.cpusetCpus, "8,10");
      assert.equal(j.payload.resourceLease?.cpuSmtExclusive, true);
    }

    const abortedAttempts = Object.values(rt.server.record.getState().attempts).filter(
      (a) => a.runId === started.runId && a.status === "aborted",
    );
    assert.equal(abortedAttempts.length, 0, "queued CPU-pinned lanes must not abort");
  } finally {
    await rt.close();
    await sql.end();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("scheduler execJob respects external lease SMT sibling exclusion (queues until released) and fails closed on cpusetEnforceable:false (4A)", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "thermite-cpu-sched-"));
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(baseDir, "sched-repo", {
    "app.c": "int f(void) { return 1; }\n",
  });
  const reposDir = join(baseDir, "repos");
  const worktreesDir = join(baseDir, "worktrees");
  const scratchDir = join(baseDir, "scratch");
  await mkdir(reposDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });

  try {
    await migrateControlDb(sql);
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir });
    await worktrees.ensureBareMirror("repo_sched", bareRepo);
    const record = await createControlRecord({ sql });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("Unexpected callAction in cpu-pinning scheduler test");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: [
        { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
        { a1: [10, 10.05, 9.95, 10], a2: [10, 10.1, 9.9, 10] },
        { a1: [10, 10.02, 9.98, 10], a2: [10, 10.03, 9.97, 10] },
      ],
    });

    // Dynamic external lease list (simulating a live notebook holding CPUs 0,2 exclusively -> blocking SMT siblings 1,3)
    let activeExternalLeases: ExternalMachineLease[] = [
      {
        leaseId: "nb_smt_hold",
        machineId: "mach_hybrid",
        resourceLease: {
          gpuMilliShare: 0,
          cpuCores: 2,
          cpusetCpus: "0,2",
          cpuSmtExclusive: true,
        },
      },
    ];
    await pluginHost.load({
      manifest: {
        name: "test-notebooks",
        version: "1.0.0",
        description: "Test external lease provider",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./index.ts",
          },
        },
      },
      setup: (t) => {
        t.registerResourceLeaseProvider(() => activeExternalLeases);
      },
    });

    await enrollMachineDirect(record, sql, {
      machineId: "mach_hybrid",
      name: "cpu-bench-01",
      devices: makeCpuDevices(HYBRID_TOPOLOGY),
    });
    await enrollMachineDirect(record, sql, {
      machineId: "mach_mac",
      name: "mac-studio",
      devices: makeCpuDevices(UNENFORCEABLE_TOPOLOGY),
      wallPlugin: "wall-host",
    });

    const dispatchedLeases: Array<{
      runId: string;
      machineId: string;
      cpusetCpus?: string;
      cpuSmtExclusive?: boolean;
      atMs: number;
    }> = [];

    const harness: HarnessPlugin = {
      id: "sched-cpu-harness",
      name: "Scheduler CPU Harness",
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
          async *runTurn(_prompt, turnOpts) {
            const sig = turnOpts?.signal ?? new AbortController().signal;
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            await writeTool.execute(
              { path: "app.c", content: "int f(void) { return 42; }\n" },
              { callId: "wf", signal: sig },
            );
            const submitTool = spec.tools.find((t) => t.name === "submit_attempt");
            assert.ok(submitTool);
            await submitTool.execute(
              { goalId: "g1", summary: "test edit" },
              { callId: "sub", signal: sig },
            );
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const engine = createCampaignEngine({
      record,
      pluginHost,
      harness,
      wall: createWallToolsPlugin(),
      worktrees,
      scratchRoot: scratchDir,
      modelConfig: {
        model: { id: "mock-model" },
        provider: {
          id: "mock-ollama",
          authKind: "local_http" as const,
          apiShape: "openai_chat" as const,
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        credentials: async () => ({}),
      },
      runJob: async (job) => {
        const stateJob = record.getState().jobs[job.jobId];
        dispatchedLeases.push({
          runId: job.runId,
          machineId: stateJob?.machineId ?? "",
          cpusetCpus: job.resourceLease?.cpusetCpus,
          cpuSmtExclusive: job.resourceLease?.cpuSmtExclusive,
          atMs: Date.now(),
        });
        return {
          outcome: "ok",
          passed: true,
          exitCode: 0,
          stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 }],
        };
      },
    });

    // Part A: External lease on 0,2 (SMT exclusive) blocks job pinned to SMT siblings 1,3 until released
    const runSmtId = "run_smt_ext";
    await record.dispatch({
      type: "run.created",
      runId: runSmtId,
      campaignId: "cmp_smt_ext",
      mode: "goal",
      devicePool: "cpu",
      config: {
        mode: "goal",
        live: true,
        gitPolicy: { onChampion: "none" },
        resources: {
          pools: [
            {
              poolId: "judge-sib",
              role: "judge",
              machineId: "mach_hybrid",
              gpuShare: 0,
              cpuCores: 2,
              cpuSet: "1,3",
              cpuSmtPolicy: "allow_smt",
            },
          ],
        },
        parallelism: {
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2 },
        },
      },
      actor: { principalId: "owner", principalKind: "owner_session" },
    });

    const releaseAtMs = Date.now() + 220;
    const releaseTimer = setTimeout(() => {
      activeExternalLeases = [];
    }, 220);

    const smtAttempt = await engine.runGoalAttempt({
      runId: runSmtId,
      laneId: "lane-1",
      attemptId: "att_smt_1",
      repoId: "repo_sched",
      machineId: "mach_hybrid",
      deviceIds: ["cpu-0"],
      editablePaths: ["app.c"],
      instructions: "edit app.c",
      prompt: "edit app.c",
      goals: [{ id: "g1", run: "true" }],
      resourceLease: { gpuMilliShare: 0, cpuCores: 2, poolId: "judge-sib", deviceIds: ["cpu-0"] },
    });
    clearTimeout(releaseTimer);
    assert.equal(smtAttempt.verdict?.outcome, "pass");
    const smtDispatch = dispatchedLeases.find((d) => d.runId === runSmtId);
    assert.ok(smtDispatch, "expected job to dispatch after external lease released");
    assert.equal(smtDispatch.cpusetCpus, "1,3");
    assert.equal(smtDispatch.cpuSmtExclusive, false);
    assert.ok(
      smtDispatch.atMs >= releaseAtMs - 25,
      `job must queue until external SMT-exclusive lease releases (dispatched at ${smtDispatch.atMs}, released at ${releaseAtMs})`,
    );

    // Part B (Gate 5 4A): Runtime dispatch fails closed immediately on cpusetEnforceable:false machine
    const runMacId = "run_mac_4a";
    await record.dispatch({
      type: "run.created",
      runId: runMacId,
      campaignId: "cmp_mac_4a",
      mode: "goal",
      devicePool: "cpu",
      config: {
        mode: "goal",
        live: true,
        gitPolicy: { onChampion: "none" },
        resources: {
          pools: [
            {
              poolId: "judge-mac",
              role: "judge",
              machineId: "mach_mac",
              gpuShare: 0,
              cpuCores: 2,
              cpuSet: "0,2",
            },
          ],
        },
        parallelism: {
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2 },
        },
      },
      actor: { principalId: "owner", principalKind: "owner_session" },
    });

    const macDispatchesBefore = dispatchedLeases.filter((d) => d.runId === runMacId).length;
    const macAttempt = await engine.runGoalAttempt({
      runId: runMacId,
      laneId: "lane-1",
      attemptId: "att_mac_1",
      repoId: "repo_sched",
      machineId: "mach_mac",
      deviceIds: ["cpu-0"],
      editablePaths: ["app.c"],
      instructions: "edit app.c",
      prompt: "edit app.c",
      goals: [{ id: "g1", run: "true" }],
      resourceLease: { gpuMilliShare: 0, cpuCores: 2, poolId: "judge-mac", deviceIds: ["cpu-0"] },
    });
    assert.equal(macAttempt.verdict, undefined, "unenforceable host must abort before verdict");
    assert.equal(
      dispatchedLeases.filter((d) => d.runId === runMacId).length,
      macDispatchesBefore,
      "must never dispatch pinned job to runner with cpusetEnforceable:false",
    );
    const macAttState = record.getState().attempts.att_mac_1;
    assert.equal(macAttState?.status, "aborted");
    assert.match(macAttState?.abortedReason ?? "", /cpuset/i);

    // Also test declarative cpuCoreClass: "p_core" failing closed (4A) on cpusetEnforceable:false machine
    const runMacClassId = "run_mac_4a_class";
    await record.dispatch({
      type: "run.created",
      runId: runMacClassId,
      campaignId: "cmp_mac_4a_class",
      mode: "goal",
      devicePool: "cpu",
      config: {
        mode: "goal",
        live: true,
        gitPolicy: { onChampion: "none" },
        resources: {
          pools: [
            {
              poolId: "judge-mac-class",
              role: "judge",
              machineId: "mach_mac",
              gpuShare: 0,
              cpuCores: 2,
              cpuCoreClass: "p_core",
            },
          ],
        },
        parallelism: {
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2 },
        },
      },
      actor: { principalId: "owner", principalKind: "owner_session" },
    });
    const macClassAttempt = await engine.runGoalAttempt({
      runId: runMacClassId,
      laneId: "lane-1",
      attemptId: "att_mac_class_1",
      repoId: "repo_sched",
      machineId: "mach_mac",
      deviceIds: ["cpu-0"],
      editablePaths: ["app.c"],
      instructions: "edit app.c",
      prompt: "edit app.c",
      goals: [{ id: "g1", run: "true" }],
      resourceLease: {
        gpuMilliShare: 0,
        cpuCores: 2,
        poolId: "judge-mac-class",
        deviceIds: ["cpu-0"],
      },
    });
    assert.equal(macClassAttempt.verdict, undefined);
    assert.equal(
      dispatchedLeases.filter((d) => d.runId === runMacClassId).length,
      0,
      "must never dispatch cpuCoreClass-pinned job to runner with cpusetEnforceable:false",
    );
    const macClassAttState = record.getState().attempts.att_mac_class_1;
    assert.equal(macClassAttState?.status, "aborted");
    assert.match(macClassAttState?.abortedReason ?? "", /cpuset/i);
  } finally {
    await sql.end();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("campaigns.dry_run, runs.start, runs.update_config & runs.update_campaign enforce 1A & 4A CPU pool validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cpu-door-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    dataDir: dir,
  });

  try {
    await enrollMachineDirect(ctl.record, sql, {
      machineId: "mach_hybrid",
      name: "cpu-bench-01",
      devices: makeCpuDevices(HYBRID_TOPOLOGY),
    });
    await enrollMachineDirect(ctl.record, sql, {
      machineId: "mach_uniform",
      name: "epyc-01",
      devices: makeCpuDevices(UNIFORM_TOPOLOGY),
    });
    await enrollMachineDirect(ctl.record, sql, {
      machineId: "mach_mac",
      name: "mac-studio",
      devices: makeCpuDevices(UNENFORCEABLE_TOPOLOGY),
      wallPlugin: "wall-host",
    });

    const client = createThermiteClient({ baseUrl: ctl.url });

    // machines.list preserves cpuTopology intact
    const machList = await client.call("machines.list", {});
    const listedHybrid = machList.machines.find((m) => m.machineId === "mach_hybrid");
    assert.ok(listedHybrid);
    const cpuDev = listedHybrid.devices.find((d) => d.id === "cpu-0");
    assert.equal(cpuDev?.cpuTopology?.hybrid, true);
    assert.equal(cpuDev?.cpuTopology?.cpusetEnforceable, true);
    assert.equal(cpuDev?.cpuTopology?.groups.length, 2);

    // 1. Clean disjoint P-core Worker + Judge pools -> valid: true, 0 errors, 0 CPU warnings
    const cleanYaml = [
      "name: clean-hybrid",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
      "resources:",
      "  pools:",
      "    - poolId: worker-p",
      "      role: worker",
      "      machineId: mach_hybrid",
      "      gpuShare: 0",
      "      cpuCores: 4",
      "      cpuCoreClass: p_core",
      "      cpuSmtPolicy: one_thread_per_core",
      '      cpuSet: "0,2,4,6"',
      "    - poolId: judge-p",
      "      role: judge",
      "      machineId: mach_hybrid",
      "      gpuShare: 0",
      "      cpuCores: 2",
      "      cpuCoreClass: p_core",
      "      cpuSmtPolicy: one_thread_per_core",
      '      cpuSet: "8,10"',
      "parallelism:",
      "  workerLanes: 2",
      "  judgeConcurrency: 1",
      "  experimentDemand:",
      "    cpuCores: 2",
    ].join("\n");
    const cleanDry = await client.call("campaigns.dry_run", { yaml: cleanYaml });
    assert.equal(cleanDry.valid, true, JSON.stringify(cleanDry.errors));
    assert.equal(cleanDry.errors, undefined);
    assert.equal(cleanDry.poolCheck?.ok, true);
    assert.equal(cleanDry.poolCheck?.totalWorkerSlots, 2);
    assert.equal(cleanDry.poolCheck?.totalJudgeSlots, 1);
    assert.ok(
      !cleanDry.warnings.some((w) => /hybrid CPU/i.test(w)),
      `unexpected hybrid warning: ${JSON.stringify(cleanDry.warnings)}`,
    );

    // 2. 1A hard error: direct logical CPU overlap between Worker & Judge
    const directOverlapYaml = cleanYaml.replace('cpuSet: "8,10"', 'cpuSet: "6,8"');
    const directOverlapDry = await client.call("campaigns.dry_run", { yaml: directOverlapYaml });
    assert.equal(directOverlapDry.valid, false);
    assert.equal(directOverlapDry.poolCheck?.ok, false);
    assert.ok(
      directOverlapDry.errors?.some((e) => e.includes("overlap") && e.includes("6")),
      `expected overlap error, got ${JSON.stringify(directOverlapDry.errors)}`,
    );

    // 3. 1A hard error: SMT sibling collision between Lane & Judge under one_thread_per_core
    const smtOverlapYaml = [
      "name: smt-overlap",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
      "resources:",
      "  pools:",
      "    - poolId: lane-1",
      "      role:",
      "        laneId: lane-1",
      "      machineId: mach_hybrid",
      "      gpuShare: 0",
      '      cpuSet: "1,3"',
      "      cpuSmtPolicy: allow_smt",
      "    - poolId: judge-p",
      "      role: judge",
      "      machineId: mach_hybrid",
      "      gpuShare: 0",
      '      cpuSet: "0,2"',
      "      cpuSmtPolicy: one_thread_per_core",
    ].join("\n");
    const smtOverlapDry = await client.call("campaigns.dry_run", { yaml: smtOverlapYaml });
    assert.equal(smtOverlapDry.valid, false);
    assert.ok(
      smtOverlapDry.errors?.some((e) => /SMT sibling collision/i.test(e)),
      `expected SMT sibling error, got ${JSON.stringify(smtOverlapDry.errors)}`,
    );

    // 4. Out-of-bounds CPU IDs on 28-CPU host
    const oobYaml = cleanYaml.replace('cpuSet: "8,10"', 'cpuSet: "8,28,31"');
    const oobDry = await client.call("campaigns.dry_run", { yaml: oobYaml });
    assert.equal(oobDry.valid, false);
    assert.ok(
      oobDry.errors?.some((e) => e.includes("28,31") && e.includes("do not exist")),
      `expected out-of-bounds error, got ${JSON.stringify(oobDry.errors)}`,
    );

    // 5. Missing core class on non-hybrid host -> hard error
    const missingClassYaml = [
      "name: uniform-pcore",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
      "resources:",
      "  pools:",
      "    - poolId: judge-p",
      "      role: judge",
      "      machineId: mach_uniform",
      "      gpuShare: 0",
      "      cpuCoreClass: p_core",
    ].join("\n");
    const missingClassDry = await client.call("campaigns.dry_run", { yaml: missingClassYaml });
    assert.equal(missingClassDry.valid, false);
    assert.ok(
      missingClassDry.errors?.some((e) => e.includes("matched 0 cores")),
      `expected 0-match class error, got ${JSON.stringify(missingClassDry.errors)}`,
    );

    // 6. 4A hard error: explicit cpuSet AND cpuCoreClass on cpusetEnforceable:false machine
    for (const pinLine of ['cpuSet: "0,2"', "cpuCoreClass: p_core"]) {
      const macPinYaml = [
        "name: mac-pin",
        "mode: hill_climb",
        "device: cpu",
        'run: "true"',
        "resources:",
        "  pools:",
        "    - poolId: judge-mac",
        "      role: judge",
        "      machineId: mach_mac",
        "      gpuShare: 0",
        `      ${pinLine}`,
      ].join("\n");
      const macPinDry = await client.call("campaigns.dry_run", { yaml: macPinYaml });
      assert.equal(macPinDry.valid, false, `expected 4A hard error for ${pinLine}`);
      assert.ok(
        macPinDry.errors?.some((e) => /cpuset pinning unavailable/i.test(e)),
        `expected actionable 4A error for ${pinLine}, got ${JSON.stringify(macPinDry.errors)}`,
      );
    }

    // 7. 1A non-blocking warning: unpinned Hill-Climb CPU Judge on hybrid host (no pools AND unpinned shared pool)
    const unpinnedHybridYaml = [
      "name: unpinned-hybrid",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
    ].join("\n");
    const unpinnedDry = await client.call("campaigns.dry_run", {
      yaml: unpinnedHybridYaml,
      machineIds: ["mach_hybrid"],
    });
    assert.equal(unpinnedDry.valid, true, JSON.stringify(unpinnedDry.errors));
    assert.equal(unpinnedDry.errors, undefined);
    assert.ok(
      unpinnedDry.warnings.some((w) => /hybrid CPU host/i.test(w) && /cpu-bench-01/.test(w)),
      `expected 1A hybrid warning with machine name, got ${JSON.stringify(unpinnedDry.warnings)}`,
    );

    // 8. Non-blocking warning: cpuSet + cpuCoreClass disagreement
    const disagreeYaml = [
      "name: class-disagree",
      "mode: goal",
      "device: cpu",
      "goals:",
      "  - id: g1",
      '    run: "true"',
      "resources:",
      "  pools:",
      "    - poolId: worker-mixed",
      "      role: worker",
      "      machineId: mach_hybrid",
      "      gpuShare: 0",
      "      cpuCoreClass: p_core",
      '      cpuSet: "16,17"',
    ].join("\n");
    const disagreeDry = await client.call("campaigns.dry_run", { yaml: disagreeYaml });
    assert.equal(disagreeDry.valid, true, JSON.stringify(disagreeDry.errors));
    assert.ok(
      disagreeDry.warnings.some((w) => w.includes('outside cpuCoreClass "p_core"')),
      `expected disagreement warning, got ${JSON.stringify(disagreeDry.warnings)}`,
    );

    // 9. Plain cpuCores budget on unenforceable host succeeds cleanly (Goal mode)
    const plainMacYaml = [
      "name: plain-mac",
      "mode: goal",
      "device: cpu",
      "goals:",
      "  - id: g1",
      '    run: "true"',
      "resources:",
      "  pools:",
      "    - poolId: shared-mac",
      "      role: shared",
      "      machineId: mach_mac",
      "      gpuShare: 0",
      "      cpuCores: 4",
    ].join("\n");
    const plainMacDry = await client.call("campaigns.dry_run", { yaml: plainMacYaml });
    assert.equal(plainMacDry.valid, true, JSON.stringify(plainMacDry.errors));

    // 10. runs.start rejects 1A overlap & 4A unenforceable, but allows 1A unpinned hybrid warning
    const overlapCamp = await client.call("campaigns.create", {
      name: "overlap-camp",
      yaml: directOverlapYaml,
    });
    await assert.rejects(
      () => client.call("runs.start", { campaignId: overlapCamp.campaignId }),
      /overlap/i,
    );

    const macPinCamp = await client.call("campaigns.create", {
      name: "mac-pin-camp",
      yaml: [
        "name: mac-pin-camp",
        "mode: hill_climb",
        "device: cpu",
        'run: "true"',
        "resources:",
        "  pools:",
        "    - poolId: judge-mac",
        "      role: judge",
        "      machineId: mach_mac",
        "      gpuShare: 0",
        '      cpuSet: "0,2"',
      ].join("\n"),
    });
    await assert.rejects(
      () => client.call("runs.start", { campaignId: macPinCamp.campaignId }),
      /cpuset pinning unavailable/i,
    );

    const cleanCamp = await client.call("campaigns.create", {
      name: "clean-camp",
      yaml: cleanYaml,
    });
    const startedRun = await client.call("runs.start", { campaignId: cleanCamp.campaignId });
    assert.ok(startedRun.runId);

    // 11. runs.update_config rejects overlapping CPU pools and 4A unenforceable pools
    await assert.rejects(
      () =>
        client.call("runs.update_config", {
          runId: startedRun.runId,
          patch: {
            pools: [
              {
                poolId: "worker-p",
                role: "worker",
                machineId: "mach_hybrid",
                gpuShare: 0,
                cpuCores: 4,
                cpuSet: "0,2,4,6",
                cpuSmtPolicy: "one_thread_per_core",
              },
              {
                poolId: "judge-p",
                role: "judge",
                machineId: "mach_hybrid",
                gpuShare: 0,
                cpuCores: 2,
                cpuSet: "6,8",
                cpuSmtPolicy: "one_thread_per_core",
              },
            ],
          },
        }),
      /overlap/i,
    );

    await assert.rejects(
      () =>
        client.call("runs.update_config", {
          runId: startedRun.runId,
          patch: {
            pools: [
              {
                poolId: "judge-mac",
                role: "judge",
                machineId: "mach_mac",
                gpuShare: 0,
                cpuCores: 2,
                cpuSet: "0,2",
              },
            ],
          },
        }),
      /cpuset pinning unavailable/i,
    );

    // 12. runs.update_campaign rejects 1A overlap and 4A unenforceable, and surfaces 1A hybrid warning on dryRun
    await assert.rejects(
      () =>
        client.call("runs.update_campaign", {
          runId: startedRun.runId,
          yaml: directOverlapYaml,
          dryRun: true,
        }),
      /overlap/i,
    );

    const unpinnedEditDry = await client.call("runs.update_campaign", {
      runId: startedRun.runId,
      yaml: [
        "name: clean-hybrid",
        "mode: hill_climb",
        "device: cpu",
        'run: "true"',
        "resources:",
        "  pools:",
        "    - poolId: shared-unpinned",
        "      role: shared",
        "      machineId: mach_hybrid",
        "      gpuShare: 0",
        "      cpuCores: 6",
      ].join("\n"),
      dryRun: true,
    });
    assert.ok(
      unpinnedEditDry.warnings.some((w) => /hybrid CPU host/i.test(w)),
      `expected hybrid warning in runs.update_campaign dryRun, got ${JSON.stringify(unpinnedEditDry.warnings)}`,
    );
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("alpha.3 regressions: #2 CPU-pinned exclusive:false, #6 unpinned CPU drain guard, #7 unenforceable one_thread_per_core drain guard", () => {
  const hybridMachine = makeMachineState("mach_hybrid", HYBRID_TOPOLOGY);
  const macMachine = makeMachineState("mach_mac", UNENFORCEABLE_TOPOLOGY);
  const gpuMachine: MachineState = {
    ...makeMachineState("mach_gpu", HYBRID_TOPOLOGY),
    devices: [
      ...makeCpuDevices(HYBRID_TOPOLOGY),
      {
        id: "cuda-0",
        kind: "cuda",
        name: "GPU 0",
        memoryBytes: 24 * 1024 * 1024 * 1024,
        capabilities: ["cuda", "gpu"],
      },
    ],
  };

  // #2: buildJobResourceLeaseResult sets exclusive: false on CPU-pinned worker, judge, AND clean_room leases,
  // while keeping exclusive: true for GPU clean_room and unpinned CPU clean_room.
  const cpuParsed = parseCampaignYaml(
    [
      "name: cpu-excl-test",
      "mode: hill_climb",
      "device: cpu",
      'run: "true"',
      "parallelism:",
      "  worker_lanes: 2",
      "  judge_concurrency: 1",
      "  experiment_demand:",
      "    cpu_cores: 2",
    ].join("\n"),
  );
  assert.ok(cpuParsed.manifest);
  const pinnedManifest = {
    ...cpuParsed.manifest,
    resources: {
      pools: [
        {
          poolId: "worker-p",
          role: "worker" as const,
          machineId: "mach_hybrid",
          gpuShare: 0,
          cpuCores: 4,
          cpuSet: "0,2,4,6",
          cpuSmtPolicy: "one_thread_per_core" as const,
        },
        {
          poolId: "judge-p",
          role: "judge" as const,
          machineId: "mach_hybrid",
          gpuShare: 0,
          cpuCores: 2,
          cpuSet: "8,10",
          cpuSmtPolicy: "one_thread_per_core" as const,
        },
      ],
    },
  };

  const wLease = buildJobResourceLeaseResult({
    run: undefined,
    manifest: pinnedManifest,
    machine: hybridMachine,
    deviceIds: ["cpu-0"],
    executionRole: "worker_preview",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(wLease.ok, true);
  if (wLease.ok) {
    assert.equal(wLease.lease.cpusetCpus, "0,2");
    assert.equal(wLease.lease.exclusive, false);
  }

  const jLease = buildJobResourceLeaseResult({
    run: undefined,
    manifest: pinnedManifest,
    machine: hybridMachine,
    deviceIds: ["cpu-0"],
    executionRole: "judge",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(jLease.ok, true);
  if (jLease.ok) {
    assert.equal(jLease.lease.cpusetCpus, "8,10");
    assert.equal(jLease.lease.exclusive, false);
  }

  const pinnedCleanRoom = buildJobResourceLeaseResult({
    run: undefined,
    manifest: pinnedManifest,
    machine: hybridMachine,
    deviceIds: ["cpu-0"],
    executionRole: "clean_room",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(pinnedCleanRoom.ok, true);
  if (pinnedCleanRoom.ok) {
    assert.equal(pinnedCleanRoom.lease.cpusetCpus, "8,10");
    assert.equal(pinnedCleanRoom.lease.exclusive, false);
  }

  const unpinnedCleanRoom = buildJobResourceLeaseResult({
    run: undefined,
    manifest: cpuParsed.manifest,
    machine: hybridMachine,
    deviceIds: ["cpu-0"],
    executionRole: "clean_room",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(unpinnedCleanRoom.ok, true);
  if (unpinnedCleanRoom.ok) {
    assert.equal(unpinnedCleanRoom.lease.cpusetCpus, undefined);
    assert.equal(unpinnedCleanRoom.lease.exclusive, true);
  }

  const gpuParsed = parseCampaignYaml(
    ["name: gpu-excl-test", "mode: hill_climb", "device: cuda", 'run: "true"'].join("\n"),
  );
  assert.ok(gpuParsed.manifest);
  const gpuCleanRoom = buildJobResourceLeaseResult({
    run: undefined,
    manifest: gpuParsed.manifest,
    machine: gpuMachine,
    deviceIds: ["cuda-0"],
    executionRole: "clean_room",
    laneId: "lane-1",
    state: { jobs: {} },
  });
  assert.equal(gpuCleanRoom.ok, true);
  if (gpuCleanRoom.ok) {
    assert.equal(gpuCleanRoom.lease.gpuMilliShare, 1000);
    assert.equal(gpuCleanRoom.lease.exclusive, true);
  }

  // #6 & #7: Drain checks block pinned bypass when unpinned CPU job/notebook is active OR when one_thread_per_core is unenforceable
  const baseState: ControlState = {
    seq: 1,
    lastNow: Date.now(),
    runs: {
      run_mac: {
        runId: "run_mac",
        campaignId: "cmp_mac",
        mode: "hill_climb",
        status: "running",
        config: {
          mode: "hill_climb",
          live: true,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              {
                poolId: "mac-smt",
                role: "judge",
                machineId: "mach_mac",
                gpuShare: 0,
                cpuCores: 2,
                cpuSmtPolicy: "one_thread_per_core",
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
    machines: {
      mach_hybrid: { ...hybridMachine, telemetry: [{ id: "cpu-0", drained: false }] },
      mach_mac: { ...macMachine, telemetry: [{ id: "cpu-0", drained: false }] },
    },
    jobs: {
      job_pinned_worker: {
        jobId: "job_pinned_worker",
        runId: "run_1",
        machineId: "mach_hybrid",
        deviceIds: ["cpu-0"],
        kind: "worker_preview",
        status: "running",
        deadlineAt: Date.now() + 60_000,
        resourceLease: {
          gpuMilliShare: 0,
          cpuCores: 2,
          cpusetCpus: "0,2",
          cpuSmtExclusive: true,
          exclusive: false,
          poolId: "worker-p",
          deviceIds: ["cpu-0"],
        },
      },
    },
    attempts: {},
    needs: {},
    ideas: {},
  };

  const pinnedJudgeLease = {
    gpuMilliShare: 0,
    cpuCores: 2,
    cpusetCpus: "8,10",
    cpuSmtExclusive: true,
    exclusive: false,
    poolId: "judge-p",
    deviceIds: ["cpu-0"],
  };

  // Only a pinned worker is active -> drain bypass succeeds
  assert.equal(hasUnpinnedCpuWorkloadOnMachine(baseState, "mach_hybrid"), false);
  assert.doesNotThrow(() =>
    assertDevicesDrained(baseState, "mach_hybrid", ["cpu-0"], pinnedJudgeLease, "run_1"),
  );

  // Active unpinned CPU job -> blocks pinned drain bypass
  const stateWithUnpinnedJob: ControlState = {
    ...baseState,
    jobs: {
      ...baseState.jobs,
      job_unpinned: {
        jobId: "job_unpinned",
        runId: "run_other",
        machineId: "mach_hybrid",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        status: "running",
        deadlineAt: Date.now() + 60_000,
        resourceLease: { gpuMilliShare: 0, cpuCores: 2, deviceIds: ["cpu-0"] },
      },
    },
  };
  assert.equal(hasUnpinnedCpuWorkloadOnMachine(stateWithUnpinnedJob, "mach_hybrid"), true);
  assert.equal(
    hasUnpinnedCpuWorkloadOnMachine(stateWithUnpinnedJob, "mach_hybrid", "job_unpinned"),
    false,
  );
  assert.throws(
    () =>
      assertDevicesDrained(
        stateWithUnpinnedJob,
        "mach_hybrid",
        ["cpu-0"],
        pinnedJudgeLease,
        "run_1",
      ),
    /not drained/i,
  );

  // Active unpinned CPU Notebook (external lease) -> blocks pinned drain bypass
  const unpinnedNotebook: ExternalMachineLease = {
    leaseId: "nb_unpinned_cpu",
    machineId: "mach_hybrid",
    resourceLease: { gpuMilliShare: 0, cpuCores: 2, deviceIds: ["cpu-0"] },
  };
  assert.equal(
    hasUnpinnedCpuWorkloadOnMachine(baseState, "mach_hybrid", undefined, [unpinnedNotebook]),
    true,
  );
  assert.throws(
    () =>
      assertDevicesDrained(baseState, "mach_hybrid", ["cpu-0"], pinnedJudgeLease, "run_1", {
        externalLeases: [unpinnedNotebook],
      }),
    /not drained/i,
  );

  // #7: Unenforceable one_thread_per_core pool on mach_mac MUST NOT bypass drain check
  assert.throws(
    () =>
      assertDevicesDrained(
        baseState,
        "mach_mac",
        ["cpu-0"],
        { gpuMilliShare: 0, poolId: "mac-smt", deviceIds: ["cpu-0"] },
        "run_mac",
      ),
    /not drained/i,
  );
});

test("alpha.3 regression #4: heartbeat with upgraded runnerVersion auto-reprobes cpuTopology without probe-spamming", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "thermite-reprobe-upgrade-"));
  const dataDir = join(baseDir, "data");
  await mkdir(dataDir, { recursive: true });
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
  });

  try {
    const client = createThermiteClient({ baseUrl: rt.url });
    const jt = await client.call("machines.token_create", {
      label: "upgrade-node",
      ttlSeconds: 300,
    });
    const enrolled = await client.call("machines.enroll", {
      token: jt.token,
      publicKey: createUser().getPublicKey(),
      name: "upgrade-node",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      runnerVersion: "1.0.0-alpha.2",
      devices: [
        { id: "cpu-0", kind: "cpu", name: "CPU (28 cores)", cpuCores: 28, capabilities: ["cpu"] },
      ],
    });
    const machineId = enrolled.machineId;
    await rt.server.record.dispatch({
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: createHash("sha256").update("initial-pass").digest("hex"),
      runnerVersion: "1.0.0-alpha.2",
    });

    const port = bus.createRunnerPort(machineId);
    try {
      // 1. First heartbeat on alpha.2 (no cpuTopology) triggers ONE probe for machineId:1.0.0-alpha.2
      await port.publishHeartbeat({
        bootId: "boot-old",
        runnerVersion: "1.0.0-alpha.2",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const probeOld = await port.pullJob(1_500);
      assert.ok(
        probeOld && probeOld.job.kind === "self_test",
        "expected initial missing-topology probe",
      );
      await port.publishJobResult({
        jobId: probeOld.job.jobId,
        runId: probeOld.job.runId,
        machineId,
        outcome: "ok",
        artifactsDigest: createHash("sha256").update("old-pass").digest("hex"),
        selfTestNonce: probeOld.job.selfTestNonce,
        runnerVersion: "1.0.0-alpha.2",
      });
      await probeOld.ack();
      await new Promise((r) => setTimeout(r, 40));

      // 2. Subsequent heartbeat on SAME runnerVersion + bootId must NOT spam self_test probes
      await port.publishHeartbeat({
        bootId: "boot-old",
        runnerVersion: "1.0.0-alpha.2",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      assert.equal(
        await port.pullJob(150),
        null,
        "must not spam self_test on repeated heartbeats with same runnerVersion & bootId",
      );

      // 3. Upgraded runner heartbeat (1.0.0-alpha.3) immediately auto-reprobes and populates cpuTopology
      await port.publishHeartbeat({
        bootId: "boot-new",
        runnerVersion: "1.0.0-alpha.3",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const probeUpgraded = await port.pullJob(1_500);
      assert.ok(
        probeUpgraded && probeUpgraded.job.kind === "self_test",
        "upgraded runnerVersion heartbeat must trigger immediate self_test reprobe",
      );
      await port.publishJobResult({
        jobId: probeUpgraded.job.jobId,
        runId: probeUpgraded.job.runId,
        machineId,
        outcome: "ok",
        artifactsDigest: createHash("sha256").update("new-pass").digest("hex"),
        selfTestNonce: probeUpgraded.job.selfTestNonce,
        runnerVersion: "1.0.0-alpha.3",
        devices: makeCpuDevices(HYBRID_TOPOLOGY),
      });
      await probeUpgraded.ack();

      await waitUntil(
        () =>
          rt.server.record.getState().machines[machineId]?.devices[0]?.cpuTopology?.hybrid === true,
        3_000,
        "upgraded runner cpuTopology persisted",
      );

      // 4. Subsequent heartbeat after upgrade must NOT re-probe
      await port.publishHeartbeat({
        bootId: "boot-new",
        runnerVersion: "1.0.0-alpha.3",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      assert.equal(await port.pullJob(150), null, "must not re-probe once topology is up to date");
    } finally {
      await port.close();
    }
  } finally {
    await rt.close();
    await sql.end();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("alpha.3 regression #8: rejudge resolves CPU-pinned judge lease and succeeds while another pinned job is active on cpu-0", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "thermite-rejudge-pin-"));
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(baseDir, "rejudge-repo", {
    "app.c": "int f(void) { return 1; }\n",
  });
  const reposDir = join(baseDir, "repos");
  const worktreesDir = join(baseDir, "worktrees");
  const scratchDir = join(baseDir, "scratch");
  const snapshotDir = join(baseDir, "snapshot");
  await mkdir(reposDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
  await mkdir(snapshotDir, { recursive: true });

  try {
    await migrateControlDb(sql);
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir });
    await worktrees.ensureBareMirror("repo_rj", bareRepo);
    const headSha = await worktrees.resolveCommitSha("repo_rj", "HEAD");
    assert.ok(headSha);
    const record = await createControlRecord({ sql });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("Unexpected callAction in rejudge test");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: [
        { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
        { a1: [10, 10.05, 9.95, 10], a2: [10, 10.1, 9.9, 10] },
        { a1: [10, 10.02, 9.98, 10], a2: [10, 10.03, 9.97, 10] },
      ],
    });

    await enrollMachineDirect(record, sql, {
      machineId: "mach_hybrid",
      name: "cpu-bench-01",
      devices: makeCpuDevices(HYBRID_TOPOLOGY),
    });

    const runId = "run_rj_pin";
    await record.dispatch({
      type: "run.created",
      runId,
      campaignId: "cmp_rj_pin",
      mode: "hill_climb",
      devicePool: "cpu",
      config: {
        mode: "hill_climb",
        live: true,
        gitPolicy: { onChampion: "none" },
        resources: {
          pools: [
            {
              poolId: "worker-p",
              role: "worker",
              machineId: "mach_hybrid",
              gpuShare: 0,
              cpuCores: 4,
              cpuSet: "0,2,4,6",
              cpuSmtPolicy: "one_thread_per_core",
            },
            {
              poolId: "judge-p",
              role: "judge",
              machineId: "mach_hybrid",
              gpuShare: 0,
              cpuCores: 2,
              cpuSet: "8,10",
              cpuSmtPolicy: "one_thread_per_core",
            },
          ],
        },
        parallelism: {
          workerLanes: 2,
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2 },
        },
      },
      actor: { principalId: "owner", principalKind: "owner_session" },
    });

    // Submit an attempt to rejudge
    await record.dispatch({
      type: "attempt.submitted",
      runId,
      attemptId: "att_rj_1",
      laneId: "lane-1",
      commitRef: headSha,
      summary: "candidate for pinned rejudge",
    });

    // Simulate an active pinned worker job holding CPUs 0,2 while cpu-0 reports drained:false!
    await record.dispatch({
      type: "job.dispatched",
      jobId: "job:worker_active_1",
      runId,
      laneId: "lane-1",
      machineId: "mach_hybrid",
      deviceIds: ["cpu-0"],
      kind: "worker_preview",
      executionRole: "worker_preview",
      deadlineAt: Date.now() + 60_000,
      resourceLease: {
        gpuMilliShare: 0,
        cpuCores: 2,
        cpusetCpus: "0,2",
        cpuSmtExclusive: true,
        exclusive: false,
        poolId: "worker-p",
        deviceIds: ["cpu-0"],
      },
    });
    await record.dispatch({
      type: "machine.heartbeat",
      machineId: "mach_hybrid",
      devices: [{ id: "cpu-0", drained: false }],
      activeJobs: ["job:worker_active_1"],
    });

    const seenRejudgeLeases: Array<{
      poolId?: string;
      cpusetCpus?: string;
      cpuSmtExclusive?: boolean;
      exclusive?: boolean;
    }> = [];

    const noopHarness: HarnessPlugin = {
      id: "rj-noop",
      name: "RJ Noop",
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
          async *runTurn() {
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const engine = createCampaignEngine({
      record,
      pluginHost,
      harness: noopHarness,
      wall: createWallToolsPlugin(),
      worktrees,
      scratchRoot: scratchDir,
      modelConfig: {
        model: { id: "mock-model" },
        provider: {
          id: "mock-ollama",
          authKind: "local_http" as const,
          apiShape: "openai_chat" as const,
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        credentials: async () => ({}),
      },
      runJob: async (job, ctx) => {
        seenRejudgeLeases.push({
          poolId: job.resourceLease?.poolId,
          cpusetCpus: job.resourceLease?.cpusetCpus,
          cpuSmtExclusive: job.resourceLease?.cpuSmtExclusive,
          exclusive: job.resourceLease?.exclusive,
        });
        return {
          outcome: "ok",
          passed: true,
          metrics: { primary: ctx.role === "baseline" ? 10.0 : 5.0 },
        };
      },
    });

    const rjRes = await engine.rejudgeAttempt({
      runId,
      attemptId: "att_rj_1",
      reason: "verify_pinned_rejudge",
      snapshotDir,
      blocks: 2,
      direction: "min",
    });
    assert.ok(
      rjRes.verdict,
      "expected rejudge to complete with a verdict while pinned worker is active",
    );
    assert.ok(
      seenRejudgeLeases.length >= 4,
      `expected interleaved rejudge legs, got ${seenRejudgeLeases.length}`,
    );
    for (const lease of seenRejudgeLeases) {
      assert.equal(lease.poolId, "judge-p");
      assert.equal(lease.cpusetCpus, "8,10");
      assert.equal(lease.cpuSmtExclusive, true);
      assert.equal(lease.exclusive, false);
    }
  } finally {
    await sql.end();
    await rm(baseDir, { recursive: true, force: true });
  }
});
