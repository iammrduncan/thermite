import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocateCpuSetForJob,
  canAdmitJobOnMachine,
  checkSharedExclusivePoolContentionWarnings,
  classifyWorkerPreviewComparability,
  createInitialState,
  deriveDeviceLeaseSummary,
  isControlPlaceholderJobId,
  type MachineState,
  type ResourcePoolEntry,
  reduce,
  WHOLE_GPU_MILLI_SHARE,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner-i159", principalKind: "owner_session" as const };

function makeGpuMachine(machineId: string, devices: MachineState["devices"]): MachineState {
  return {
    machineId,
    status: "online",
    degraded: false,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallBoundary: "container",
    wallPassed: true,
    devices,
    telemetry: devices.map((d) => ({ id: d.id, drained: true })),
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1_000,
  };
}

function makeHybridCpuMachine(machineId: string): MachineState {
  return {
    machineId,
    status: "online",
    degraded: false,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallBoundary: "container",
    wallPassed: true,
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Hybrid CPU (16 cores)",
        cpuCores: 16,
        cpuTopology: {
          physicalCores: 12,
          logicalCpus: 16,
          smtEnabled: true,
          hybrid: true,
          numaNodes: 1,
          cpusetEnforceable: true,
          cpusetMethod: "cgroup_cpuset",
          groups: [
            {
              kind: "p_core",
              label: "P-cores",
              physicalCores: 4,
              logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
              primaryLogicalCpus: [0, 2, 4, 6],
              smtSiblings: [
                [0, 1],
                [2, 3],
                [4, 5],
                [6, 7],
              ],
            },
            {
              kind: "e_core",
              label: "E-cores",
              physicalCores: 8,
              logicalCpus: [8, 9, 10, 11, 12, 13, 14, 15],
              primaryLogicalCpus: [8, 9, 10, 11, 12, 13, 14, 15],
            },
          ],
        },
      },
    ],
    telemetry: [{ id: "cpu-0", drained: true }],
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1_000,
  };
}

describe("Issue #159 Sans-I/O core resource & comparability invariants", () => {
  it("#1: ignores Control rejudge:* placeholder jobs consistently across lease & admission checks while preserving scheduleRejudgeJob poolId", () => {
    assert.equal(isControlPlaceholderJobId("rejudge:att-1:42"), true);
    assert.equal(isControlPlaceholderJobId("job:run-1:1"), false);
    assert.equal(isControlPlaceholderJobId("preview:run-1:lane-1:1"), false);

    let state = createInitialState();
    const step = (ev: Parameters<typeof reduce>[1], at: number) => {
      const res = reduce(state, ev, at);
      state = res.state;
      return res;
    };

    step(
      {
        type: "machine.enrolled",
        machineId: "m-gpu",
        devices: [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      },
      1_000,
    );
    step(
      {
        type: "machine.wall_checked",
        machineId: "m-gpu",
        passed: true,
        proofDigest: "sha256:ok",
      },
      1_050,
    );
    step(
      {
        type: "run.created",
        runId: "r-rj",
        campaignId: "c-rj",
        mode: "hill_climb",
        devicePool: "cuda",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              {
                poolId: "shared-gpu",
                role: "shared",
                machineId: "m-gpu",
                deviceIds: ["cuda-0"],
                isolationPreference: "exclusive",
              },
            ],
          },
        },
      },
      1_100,
    );
    step(
      {
        type: "attempt.submitted",
        runId: "r-rj",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "a".repeat(40),
        summary: "cand",
      },
      1_200,
    );
    const rejRes = step(
      {
        type: "attempt.rejudge_requested",
        runId: "r-rj",
        attemptId: "att-1",
        reason: "verify",
        actor: OWNER,
      },
      1_300,
    );
    const disp = rejRes.effects.find((ef) => ef.kind === "dispatch_job");
    assert.ok(disp && disp.kind === "dispatch_job");
    assert.ok(disp.job.jobId.startsWith("rejudge:att-1:"));
    assert.equal(disp.job.resourceLease?.poolId, "shared-gpu");
    assert.equal(disp.job.resourceLease?.exclusive, true);

    const mach = state.machines["m-gpu"];
    assert.ok(mach);
    const sum = deriveDeviceLeaseSummary(state, "m-gpu", "cuda-0");
    assert.equal(sum.hasExclusive, false);
    assert.equal(sum.allocatedMilli, 0);
    assert.deepEqual(sum.activeJobIds, []);

    const admit = canAdmitJobOnMachine(state, mach, {
      poolId: "shared-gpu",
      deviceIds: ["cuda-0"],
      gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
      exclusive: true,
    });
    assert.equal(admit.ok, true, `expected child job admissible, got ${admit.reason}`);

    // Also verify CPU pinned allocation ignores rejudge:* parent carrying a cpuset resourceLease
    const cpuMach = makeHybridCpuMachine("m-cpu");
    const cpuState = {
      jobs: {
        "rejudge:att-cpu:9": {
          jobId: "rejudge:att-cpu:9",
          runId: "r-cpu",
          machineId: "m-cpu",
          deviceIds: ["cpu-0"],
          kind: "measure" as const,
          status: "running" as const,
          deadlineAt: 99_000,
          resourceLease: {
            poolId: "judge-p",
            gpuMilliShare: 0,
            cpuCores: 4,
            cpusetCpus: "0,2,4,6",
            cpuSmtExclusive: true,
          },
        },
      },
    };
    const alloc = allocateCpuSetForJob({
      pool: { poolId: "judge-p", cpuCoreClass: "p_core", cpuSmtPolicy: "one_thread_per_core" },
      machine: cpuMach,
      cpuCores: 4,
      state: cpuState,
    });
    assert.equal(alloc.ok, true, "rejudge:* placeholder must not block CPU core allocation");
  });

  it("#2: checkSharedExclusivePoolContentionWarnings flags 1-GPU exclusive shared pool with workerLanes > 1 + async_continue only", () => {
    const oneGpu = makeGpuMachine("m-1gpu", [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }]);
    const twoGpus = makeGpuMachine("m-2gpu", [
      { id: "cuda-0", kind: "cuda", name: "RTX 4090" },
      { id: "cuda-1", kind: "cuda", name: "RTX 4090" },
    ]);
    const sharedOneGpuPool: ResourcePoolEntry[] = [
      {
        poolId: "shared-0",
        role: "shared",
        machineId: "m-1gpu",
        deviceIds: ["cuda-0"],
        isolationPreference: "exclusive",
      },
    ];

    // Contended: 1-GPU exclusive shared pool + workerLanes: 2 + async_continue -> warns
    const warned = checkSharedExclusivePoolContentionWarnings({
      mode: "hill_climb",
      pools: sharedOneGpuPool,
      parallelism: { workerLanes: 2, laneSubmitPolicy: "async_continue" },
      machines: [oneGpu],
      devicePool: "cuda",
    });
    assert.equal(warned.length, 1);
    assert.match(warned[0] ?? "", /async_continue/);
    assert.match(warned[0] ?? "", /shared-0/);

    // Implicit 1-GPU shared machine (no explicit pools) -> warns
    const warnedImplicit = checkSharedExclusivePoolContentionWarnings({
      mode: "hill_climb",
      parallelism: { workerLanes: 2, laneSubmitPolicy: "async_continue" },
      machines: [oneGpu],
      devicePool: "cuda",
    });
    assert.equal(warnedImplicit.length, 1);

    // Safe configs: await_verdict, workerLanes: 1, 2-GPU shared pool, dedicated judge pool, or research mode -> 0 warnings
    assert.deepEqual(
      checkSharedExclusivePoolContentionWarnings({
        mode: "hill_climb",
        pools: sharedOneGpuPool,
        parallelism: { workerLanes: 2, laneSubmitPolicy: "await_verdict" },
        machines: [oneGpu],
        devicePool: "cuda",
      }),
      [],
    );
    assert.deepEqual(
      checkSharedExclusivePoolContentionWarnings({
        mode: "hill_climb",
        pools: sharedOneGpuPool,
        parallelism: { workerLanes: 1, laneSubmitPolicy: "async_continue" },
        machines: [oneGpu],
        devicePool: "cuda",
      }),
      [],
    );
    assert.deepEqual(
      checkSharedExclusivePoolContentionWarnings({
        mode: "hill_climb",
        pools: [
          {
            poolId: "shared-2",
            role: "shared",
            machineId: "m-2gpu",
            deviceIds: ["cuda-0", "cuda-1"],
            isolationPreference: "exclusive",
          },
        ],
        parallelism: { workerLanes: 2, laneSubmitPolicy: "async_continue" },
        machines: [twoGpus],
        devicePool: "cuda",
      }),
      [],
    );
    assert.deepEqual(
      checkSharedExclusivePoolContentionWarnings({
        mode: "hill_climb",
        pools: [
          { poolId: "j-0", role: "judge", machineId: "m-2gpu", deviceIds: ["cuda-0"] },
          { poolId: "w-1", role: "worker", machineId: "m-2gpu", deviceIds: ["cuda-1"] },
        ],
        parallelism: { workerLanes: 2, laneSubmitPolicy: "async_continue" },
        machines: [twoGpus],
        devicePool: "cuda",
      }),
      [],
    );
    assert.deepEqual(
      checkSharedExclusivePoolContentionWarnings({
        mode: "research",
        pools: sharedOneGpuPool,
        parallelism: { workerLanes: 2, laneSubmitPolicy: "async_continue" },
        machines: [oneGpu],
        devicePool: "cuda",
      }),
      [],
    );
  });

  it("#5: classifyWorkerPreviewComparability distinguishes asymmetric/shared pools while keeping exclusive dual-GPU comparable", () => {
    const dualGpu = makeGpuMachine("gpu-box-1", [
      { id: "cuda-0", kind: "cuda", name: "GPU 0" },
      { id: "cuda-1", kind: "cuda", name: "GPU 1" },
    ]);

    // Critical invariant: exclusive identical-class dual-GPU on same machine MUST stay comparable: true!
    const dualComparable = classifyWorkerPreviewComparability({
      workerMachineId: "gpu-box-1",
      judgeMachineId: "gpu-box-1",
      workerDeviceIds: ["cuda-1"],
      judgeDeviceIds: ["cuda-0"],
      workerLease: { gpuMilliShare: WHOLE_GPU_MILLI_SHARE, deviceIds: ["cuda-1"], exclusive: true },
      workerMachine: dualGpu,
      judgeMachine: dualGpu,
    });
    assert.equal(dualComparable.comparable, true);
    assert.equal(dualComparable.asymmetricPool, false);
    assert.equal(dualComparable.sharedPool, false);
    assert.deepEqual(dualComparable.reasons, []);

    // Same-machine shared exclusive single GPU -> comparable: true
    const singleExclusive = classifyWorkerPreviewComparability({
      workerMachineId: "gpu-box-1",
      judgeMachineId: "gpu-box-1",
      workerDeviceIds: ["cuda-0"],
      judgeDeviceIds: ["cuda-0"],
      workerLease: { gpuMilliShare: WHOLE_GPU_MILLI_SHARE, deviceIds: ["cuda-0"], exclusive: true },
      judgeLease: { gpuMilliShare: WHOLE_GPU_MILLI_SHARE, deviceIds: ["cuda-0"], exclusive: true },
      workerMachine: dualGpu,
      judgeMachine: dualGpu,
    });
    assert.equal(singleExclusive.comparable, true);

    // Hybrid CPU: E-core shared worker vs P-core exclusive judge -> non-comparable (asymmetric + shared)
    const hybrid = makeHybridCpuMachine("hybrid-1");
    const eVsP = classifyWorkerPreviewComparability({
      workerMachineId: "hybrid-1",
      judgeMachineId: "hybrid-1",
      workerDeviceIds: ["cpu-0"],
      judgeDeviceIds: ["cpu-0"],
      workerPool: {
        poolId: "worker-e",
        role: "worker",
        machineId: "hybrid-1",
        cpuCoreClass: "e_core",
        cpuCores: 8,
        cpuSmtPolicy: "allow_smt",
      },
      judgePool: {
        poolId: "judge-p",
        role: "judge",
        machineId: "hybrid-1",
        cpuCoreClass: "p_core",
        cpuCores: 4,
        cpuSmtPolicy: "one_thread_per_core",
      },
      workerMachine: hybrid,
      judgeMachine: hybrid,
      workerLanes: 2,
    });
    assert.equal(eVsP.comparable, false);
    assert.equal(eVsP.asymmetricPool, true);
    assert.equal(eVsP.sharedPool, true);
    assert.ok(eVsP.reasons.includes("cpu_core_class_mismatch"));
    assert.ok(eVsP.caveat && eVsP.caveat.length > 20);

    // Different machines -> asymmetric, non-comparable
    const diffMachine = classifyWorkerPreviewComparability({
      workerMachineId: "m-worker",
      judgeMachineId: "m-judge",
      workerDeviceIds: ["cuda-0"],
      judgeDeviceIds: ["cuda-0"],
      workerLease: { gpuMilliShare: WHOLE_GPU_MILLI_SHARE, deviceIds: ["cuda-0"], exclusive: true },
      judgeLease: { gpuMilliShare: WHOLE_GPU_MILLI_SHARE, deviceIds: ["cuda-0"], exclusive: true },
    });
    assert.equal(diffMachine.comparable, false);
    assert.equal(diffMachine.asymmetricPool, true);
    assert.ok(diffMachine.reasons.includes("different_machine"));

    // Fractional MPS GPU worker vs exclusive GPU Judge -> non-comparable (asymmetric + shared)
    const mpsWorker = classifyWorkerPreviewComparability({
      workerMachineId: "gpu-box-1",
      judgeMachineId: "gpu-box-1",
      workerDeviceIds: ["cuda-1"],
      judgeDeviceIds: ["cuda-0"],
      workerLease: {
        gpuMilliShare: 500,
        deviceIds: ["cuda-1"],
        exclusive: false,
        isolationMode: "mps_soft",
      },
      judgeLease: {
        gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
        deviceIds: ["cuda-0"],
        exclusive: true,
        isolationMode: "exclusive",
      },
      workerMachine: dualGpu,
      judgeMachine: dualGpu,
    });
    assert.equal(mpsWorker.comparable, false);
    assert.equal(mpsWorker.asymmetricPool, true);
    assert.equal(mpsWorker.sharedPool, true);
    assert.ok(mpsWorker.reasons.includes("gpu_share_mismatch"));
    assert.ok(mpsWorker.reasons.includes("worker_gpu_shared"));
  });
});
