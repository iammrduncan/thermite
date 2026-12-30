import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocateCpuSetForJob,
  applyCampaignManifestPatch,
  buildCpuSiblingMap,
  CORE_ACTIONS,
  type ControlState,
  CPUSET_PATTERN,
  type CpuTopology,
  canAdmitJobOnMachine,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  compileMcpTools,
  computePoolSlots,
  createGrantFromProfile,
  DeviceInfoSchema,
  type ExternalMachineLease,
  formatCpuSet,
  getCoreAction,
  isValidCpuSetSpec,
  type MachineState,
  parseCampaignYaml,
  parseCpuSet,
  patchCampaignYamlTopLevel,
  type ResourcePoolEntry,
  ResourcePoolEntrySchema,
  renderCampaignYaml,
  resolvePoolCpuSet,
  tryParseCpuSet,
  validateMachineCpuPools,
} from "../src/index.ts";

const NOW = Date.parse("2026-12-27T19:00:00Z");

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

function makeMachine(
  id: string,
  name: string,
  topology?: CpuTopology,
  logicalCpus = topology?.logicalCpus ?? 28,
): MachineState & { readonly name: string } {
  return {
    machineId: id,
    name,
    status: "online",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: `Test CPU (${logicalCpus} cores)`,
        cpuCores: logicalCpus,
        memoryBytes: 32 * 1024 * 1024 * 1024,
        ...(topology ? { cpuTopology: topology } : {}),
      },
    ],
    telemetry: [],
    activeJobs: [],
    lastHeartbeatAt: NOW,
    enrolledAt: NOW - 10_000,
    infraCrashStreak: 0,
    degraded: false,
  };
}

describe("CPU set parsing, formatting & strict validation", () => {
  it("parses lists, ranges, duplicates, and unsorted specs into canonical sorted arrays", () => {
    assert.equal(CPUSET_PATTERN.test("0,2,4-7"), true);
    assert.equal(isValidCpuSetSpec("0"), true);
    assert.equal(isValidCpuSetSpec("0,2,4,6"), true);
    assert.equal(isValidCpuSetSpec("0-3,8-11"), true);
    assert.equal(isValidCpuSetSpec("4095"), true);

    assert.deepEqual(parseCpuSet("0"), [0]);
    assert.deepEqual(parseCpuSet("0,2,4,6"), [0, 2, 4, 6]);
    assert.deepEqual(parseCpuSet("0-3,8-11"), [0, 1, 2, 3, 8, 9, 10, 11]);
    assert.deepEqual(parseCpuSet("6,2,0-2,4,2"), [0, 1, 2, 4, 6]);

    assert.equal(formatCpuSet([0, 2, 4, 6]), "0,2,4,6");
    assert.equal(formatCpuSet([0, 1, 2, 3, 8, 9, 10, 11]), "0-3,8-11");
    assert.equal(formatCpuSet([6, 2, 0, 1, 2, 4]), "0-2,4,6");
    assert.equal(formatCpuSet([]), "");
  });

  it("rejects malformed syntax, shell metacharacters, descending ranges, out-of-bounds IDs, and oversize specs", () => {
    const badSpecs = [
      "",
      " ",
      "0, 2",
      "0,",
      ",0",
      "0,,2",
      "-1",
      "0--3",
      "4-2",
      "4096",
      "0-4096",
      "999999999999999999999",
      "0;rm -rf /",
      "0$(whoami)",
      "0|cat",
      "a-b",
      `${Array.from({ length: 140 }, (_, i) => String(i)).join(",")}`,
    ];
    for (const spec of badSpecs) {
      assert.equal(
        isValidCpuSetSpec(spec),
        false,
        `expected invalid cpuSet: ${JSON.stringify(spec)}`,
      );
      const res = tryParseCpuSet(spec);
      assert.equal(res.ok, false);
      assert.throws(() => parseCpuSet(spec), RangeError);
    }
  });
});

describe("Hybrid P/E topology resolution, SMT exclusion & slot math", () => {
  it("resolves explicit cpuSet, core_class (p_core / e_core), and all pools with SMT policy", () => {
    const pOneThread = resolvePoolCpuSet(
      { cpuCoreClass: "p_core", cpuSmtPolicy: "one_thread_per_core" },
      HYBRID_TOPOLOGY,
    );
    assert.deepEqual(pOneThread, {
      cpus: [0, 2, 4, 6, 8, 10, 12, 14],
      physicalCores: 8,
      source: "core_class",
      smtExclusive: true,
    });

    const pAllowSmt = resolvePoolCpuSet(
      { cpuCoreClass: "p_core", cpuSmtPolicy: "allow_smt" },
      HYBRID_TOPOLOGY,
    );
    assert.equal(pAllowSmt.cpus.length, 16);
    assert.equal(pAllowSmt.physicalCores, 8);
    assert.equal(pAllowSmt.source, "core_class");
    assert.equal(pAllowSmt.smtExclusive, false);

    const eCores = resolvePoolCpuSet(
      { cpuCoreClass: "e_core", cpuSmtPolicy: "one_thread_per_core" },
      HYBRID_TOPOLOGY,
    );
    assert.deepEqual(eCores.cpus, [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
    assert.equal(eCores.physicalCores, 12);

    const explicitWithSiblings = resolvePoolCpuSet(
      { cpuSet: "0,1,2,3", cpuSmtPolicy: "one_thread_per_core" },
      HYBRID_TOPOLOGY,
    );
    assert.deepEqual(explicitWithSiblings.cpus, [0, 1, 2, 3]);
    assert.equal(explicitWithSiblings.physicalCores, 2);
    assert.equal(explicitWithSiblings.source, "explicit");
    assert.equal(explicitWithSiblings.smtExclusive, true);

    const allOneThread = resolvePoolCpuSet(
      { cpuSmtPolicy: "one_thread_per_core" },
      UNIFORM_TOPOLOGY,
    );
    assert.deepEqual(allOneThread.cpus, [0, 1, 2, 3]);
    assert.equal(allOneThread.physicalCores, 4);
    assert.equal(allOneThread.source, "all");

    const sibMap = buildCpuSiblingMap(HYBRID_TOPOLOGY);
    assert.deepEqual(sibMap.get(0), [0, 1]);
    assert.deepEqual(sibMap.get(1), [0, 1]);
    assert.deepEqual(sibMap.get(16), [16]);
  });

  it("derives computePoolSlots CPU capacity from resolved cpuSet / cpuCoreClass / cpuSmtPolicy capped by cpuCores", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);

    const explicitSlots = computePoolSlots({
      pool: {
        poolId: "worker-p",
        role: "worker",
        machineId: "m-hybrid",
        gpuShare: 0,
        cpuSet: "0,2,4,6",
        cpuSmtPolicy: "one_thread_per_core",
        cpuCores: 8,
      },
      machine,
      demand: { cpuCores: 2 },
    });
    assert.equal(explicitSlots.ok, true);
    assert.equal(explicitSlots.cpuSlots, 2);
    assert.equal(explicitSlots.effectiveSlots, 2);

    // Declarative p_core with one_thread_per_core = 8 P-cores, capped by pool.cpuCores = 4 -> 2 slots of 2 cores
    const classCapped = computePoolSlots({
      pool: {
        poolId: "worker-class",
        role: "worker",
        machineId: "m-hybrid",
        gpuShare: 0,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuCores: 4,
      },
      machine,
      demand: { cpuCores: 2 },
    });
    assert.equal(classCapped.ok, true);
    assert.equal(classCapped.cpuSlots, 2);

    // Declarative p_core with allow_smt (16 logical CPUs), uncapped -> 8 slots of 2 cores
    const classSmt = computePoolSlots({
      pool: {
        poolId: "worker-smt",
        role: "worker",
        machineId: "m-hybrid",
        gpuShare: 0,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "allow_smt",
      },
      machine,
      demand: { cpuCores: 2 },
    });
    assert.equal(classSmt.ok, true);
    assert.equal(classSmt.cpuSlots, 8);

    // Non-hybrid machine requesting p_core -> 0 matching cores -> 0 slots
    const uniformMachine = makeMachine("m-uniform", "epyc-01", UNIFORM_TOPOLOGY);
    const zeroMatch = computePoolSlots({
      pool: {
        poolId: "worker-missing-class",
        role: "worker",
        machineId: "m-uniform",
        gpuShare: 0,
        cpuCoreClass: "p_core",
      },
      machine: uniformMachine,
      demand: { cpuCores: 1 },
    });
    assert.equal(zeroMatch.cpuSlots, 0);
    assert.equal(zeroMatch.effectiveSlots, 0);
  });
});

describe("validateMachineCpuPools (Gate 5 decisions 1A & 4A)", () => {
  it("passes clean disjoint P-core Worker + Judge pools with 0 errors and 0 warnings", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);
    const pools: ResourcePoolEntry[] = [
      {
        poolId: "worker-p",
        role: "worker",
        machineId: "m-hybrid",
        gpuShare: 0,
        cpuCores: 4,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "0,2,4,6",
      },
      {
        poolId: "judge-p",
        role: "judge",
        machineId: "m-hybrid",
        gpuShare: 0,
        cpuCores: 2,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "8,10",
      },
    ];
    const res = validateMachineCpuPools(pools, machine, { mode: "hill_climb" });
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
  });

  it("1A: hard-errors on overlapping logical CPUs or SMT siblings between Judge & Worker/Lane pools", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);

    // Direct logical CPU overlap (CPU 6)
    const direct = validateMachineCpuPools(
      [
        {
          poolId: "worker-p",
          role: "worker",
          machineId: "m-hybrid",
          cpuSet: "0,2,4,6",
          cpuSmtPolicy: "one_thread_per_core",
        },
        {
          poolId: "judge-p",
          role: "judge",
          machineId: "m-hybrid",
          cpuSet: "6,8",
          cpuSmtPolicy: "one_thread_per_core",
        },
      ],
      machine,
      { mode: "hill_climb" },
    );
    assert.ok(direct.errors.some((e) => e.includes("overlap") && e.includes("6")));

    // SMT sibling overlap (Worker uses CPU 1 while Judge uses sibling CPU 0 under one_thread_per_core)
    const smtCollision = validateMachineCpuPools(
      [
        {
          poolId: "lane-1",
          role: { laneId: "lane-1" },
          machineId: "m-hybrid",
          cpuSet: "1,3",
          cpuSmtPolicy: "allow_smt",
        },
        {
          poolId: "judge-p",
          role: "judge",
          machineId: "m-hybrid",
          cpuSet: "0,2",
          cpuSmtPolicy: "one_thread_per_core",
        },
      ],
      machine,
      { mode: "hill_climb" },
    );
    assert.ok(smtCollision.errors.some((e) => e.includes("SMT sibling collision")));
  });

  it("1A: emits dry-run warning (not hard error) for unpinned Hill-Climb Judge on hybrid CPU", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);
    const unpinnedShared = validateMachineCpuPools(
      [{ poolId: "shared-cpu", role: "shared", machineId: "m-hybrid", cpuCores: 8 }],
      machine,
      { mode: "hill_climb" },
    );
    assert.deepEqual(unpinnedShared.errors, []);
    assert.equal(unpinnedShared.warnings.length, 1);
    assert.match(unpinnedShared.warnings[0] ?? "", /hybrid CPU/i);

    const noPools = validateMachineCpuPools([], machine, { mode: "hill_climb" });
    assert.deepEqual(noPools.errors, []);
    assert.equal(noPools.warnings.length, 1);

    // Goal mode does not emit Hill-Climb timing warning
    const goalMode = validateMachineCpuPools(
      [{ poolId: "shared-cpu", role: "shared", machineId: "m-hybrid", cpuCores: 8 }],
      machine,
      { mode: "goal" },
    );
    assert.deepEqual(goalMode.errors, []);
    assert.deepEqual(goalMode.warnings, []);
  });

  it("4A: fails closed when explicit cpuSet or cpuCoreClass is requested on cpusetEnforceable:false or legacy host", () => {
    const unenforceableMachine = makeMachine("m-macos", "mac-studio", {
      ...HYBRID_TOPOLOGY,
      cpusetEnforceable: false,
      cpusetMethod: "none",
      cpusetDetail: "macOS does not support Linux cpuset pinning",
    });
    const legacyMachine = makeMachine("m-legacy", "old-runner", undefined, 16);

    for (const host of [unenforceableMachine, legacyMachine]) {
      const explicitPin = validateMachineCpuPools(
        [{ poolId: "judge", role: "judge", machineId: host.machineId, cpuSet: "0,2" }],
        host,
      );
      assert.ok(explicitPin.errors.length >= 1, `expected fail-closed error for ${host.machineId}`);

      const classPin = validateMachineCpuPools(
        [{ poolId: "judge", role: "judge", machineId: host.machineId, cpuCoreClass: "p_core" }],
        host,
      );
      assert.ok(classPin.errors.length >= 1, `expected fail-closed error for ${host.machineId}`);

      // Plain cpuCores budget continues working cleanly
      const plainBudget = validateMachineCpuPools(
        [{ poolId: "shared", role: "shared", machineId: host.machineId, cpuCores: 4 }],
        host,
        { mode: "goal" },
      );
      assert.deepEqual(plainBudget.errors, []);
    }
  });

  it("reports out-of-bounds CPUs, missing core class on non-hybrid host, and cpuSet/cpuCoreClass disagreement warning", () => {
    const hybrid = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);
    const uniform = makeMachine("m-uniform", "epyc-01", UNIFORM_TOPOLOGY);

    const oob = validateMachineCpuPools(
      [{ poolId: "bad-oob", role: "worker", machineId: "m-hybrid", cpuSet: "0,28,31" }],
      hybrid,
    );
    assert.ok(oob.errors.some((e) => e.includes("28,31") && e.includes("do not exist")));

    const missingClass = validateMachineCpuPools(
      [{ poolId: "bad-class", role: "judge", machineId: "m-uniform", cpuCoreClass: "p_core" }],
      uniform,
    );
    assert.ok(missingClass.errors.some((e) => e.includes("matched 0 cores")));

    const disagree = validateMachineCpuPools(
      [
        {
          poolId: "mixed",
          role: "worker",
          machineId: "m-hybrid",
          cpuCoreClass: "p_core",
          cpuSet: "16,17",
        },
      ],
      hybrid,
    );
    assert.deepEqual(disagree.errors, []);
    assert.ok(disagree.warnings.some((w) => w.includes('outside cpuCoreClass "p_core"')));
  });
});

describe("allocateCpuSetForJob & canAdmitJobOnMachine disjoint admission", () => {
  it("allocates disjoint CPUs and reserves SMT siblings across active state.jobs and externalLeases", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);
    const workerPool: ResourcePoolEntry = {
      poolId: "worker-p",
      role: "worker",
      machineId: "m-hybrid",
      cpuCores: 4,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
    };
    const judgePool: ResourcePoolEntry = {
      poolId: "judge-p",
      role: "judge",
      machineId: "m-hybrid",
      cpuCores: 2,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
    };

    // Slot 1 picks 0,2 and reserves SMT siblings 1,3
    const slot1 = allocateCpuSetForJob({ pool: workerPool, machine, cpuCores: 2 });
    assert.equal(slot1.ok, true);
    if (!slot1.ok) return;
    assert.equal(slot1.cpusetCpus, "0,2");
    assert.deepEqual(slot1.cpus, [0, 2]);
    assert.deepEqual(slot1.reservedSiblings, [1, 3]);
    assert.equal(slot1.cpuSmtExclusive, true);

    const stateAfterSlot1: Pick<ControlState, "jobs"> = {
      jobs: {
        job_1: {
          jobId: "job_1",
          runId: "run_1",
          machineId: "m-hybrid",
          deviceIds: ["cpu-0"],
          kind: "worker_preview",
          status: "running",
          deadlineAt: NOW + 60_000,
          resourceLease: {
            gpuMilliShare: 0,
            cpuCores: 2,
            cpusetCpus: slot1.cpusetCpus,
            cpuSmtExclusive: slot1.cpuSmtExclusive,
            poolId: "worker-p",
          },
        },
      },
    };

    // External lease (e.g. notebook) holding CPU 4 exclusively blocks 4 and sibling 5
    const externalLeases: ExternalMachineLease[] = [
      {
        leaseId: "nb_1",
        machineId: "m-hybrid",
        resourceLease: {
          gpuMilliShare: 0,
          cpuCores: 1,
          cpusetCpus: "4",
          cpuSmtExclusive: true,
        },
      },
    ];

    // Slot 2 skips 0-3 (job_1) and 4-5 (nb_1), picks 6,8 and reserves 7,9
    const slot2 = allocateCpuSetForJob({
      pool: workerPool,
      machine,
      cpuCores: 2,
      state: stateAfterSlot1,
      externalLeases,
    });
    assert.equal(slot2.ok, true);
    if (!slot2.ok) return;
    assert.equal(slot2.cpusetCpus, "6,8");
    assert.deepEqual(slot2.reservedSiblings, [7, 9]);

    const stateAfterSlot2: Pick<ControlState, "jobs"> = {
      jobs: {
        ...stateAfterSlot1.jobs,
        job_2: {
          jobId: "job_2",
          runId: "run_1",
          machineId: "m-hybrid",
          deviceIds: ["cpu-0"],
          kind: "worker_preview",
          status: "running",
          deadlineAt: NOW + 60_000,
          resourceLease: {
            gpuMilliShare: 0,
            cpuCores: 2,
            cpusetCpus: slot2.cpusetCpus,
            cpuSmtExclusive: slot2.cpuSmtExclusive,
            poolId: "worker-p",
          },
        },
      },
    };

    // 3rd worker slot is rejected because workerPool.cpuCores === 4 is exhausted
    const slot3 = allocateCpuSetForJob({
      pool: workerPool,
      machine,
      cpuCores: 2,
      state: stateAfterSlot2,
      externalLeases,
    });
    assert.equal(slot3.ok, false);
    if (!slot3.ok) assert.equal(slot3.reason, "pool_cpu_capacity_exhausted");

    // Judge pool still gets remaining disjoint P-cores 10,12!
    const judgeSlot = allocateCpuSetForJob({
      pool: judgePool,
      machine,
      cpuCores: 2,
      state: stateAfterSlot2,
      externalLeases,
    });
    assert.equal(judgeSlot.ok, true);
    if (!judgeSlot.ok) return;
    assert.equal(judgeSlot.cpusetCpus, "10,12");
    assert.deepEqual(judgeSlot.reservedSiblings, [11, 13]);

    // Even an allow_smt job cannot land on CPU 1 (sibling reserved by job_1 cpuSmtExclusive: true)
    const allowSmtOnReservedSibling = allocateCpuSetForJob({
      pool: {
        poolId: "smt-worker",
        role: "worker",
        machineId: "m-hybrid",
        cpuSet: "1,3",
        cpuSmtPolicy: "allow_smt",
      },
      machine,
      cpuCores: 1,
      state: stateAfterSlot1,
    });
    assert.equal(allowSmtOnReservedSibling.ok, false);

    // Reverse symmetry: an active allow_smt job on CPU 0 blocks a one_thread_per_core job on sibling CPU 1
    const allowSmtJob = allocateCpuSetForJob({
      pool: {
        poolId: "judge-strict",
        role: "judge",
        machineId: "m-hybrid",
        cpuSet: "1",
        cpuSmtPolicy: "one_thread_per_core",
      },
      machine,
      cpuCores: 1,
      activeLeases: [{ gpuMilliShare: 0, cpuCores: 1, cpusetCpus: "0", cpuSmtExclusive: false }],
    });
    assert.equal(allowSmtJob.ok, false);

    // canAdmitJobOnMachine enforces disjoint cpusetCpus & SMT sibling exclusion
    const admitGood = canAdmitJobOnMachine(
      stateAfterSlot1,
      machine,
      { gpuMilliShare: 0, cpuCores: 2, cpusetCpus: "8,10", cpuSmtExclusive: true },
      externalLeases,
    );
    assert.equal(admitGood.ok, true);

    const admitCollision = canAdmitJobOnMachine(
      stateAfterSlot1,
      machine,
      { gpuMilliShare: 0, cpuCores: 1, cpusetCpus: "1", cpuSmtExclusive: false },
      externalLeases,
    );
    assert.equal(admitCollision.ok, false);
    assert.equal(admitCollision.reason, "cpuset_collision");

    const admitExtCollision = canAdmitJobOnMachine(
      stateAfterSlot1,
      machine,
      { gpuMilliShare: 0, cpuCores: 1, cpusetCpus: "5", cpuSmtExclusive: false },
      externalLeases,
    );
    assert.equal(admitExtCollision.ok, false);
  });

  it("4A: allocateCpuSetForJob fails closed on unenforceable host", () => {
    const noCpuset = makeMachine("m-mac", "mac-studio", {
      ...HYBRID_TOPOLOGY,
      cpusetEnforceable: false,
      cpusetMethod: "none",
      cpusetDetail: "delegate missing",
    });
    const res = allocateCpuSetForJob({
      pool: { poolId: "j", role: "judge", cpuSet: "0,2" },
      machine: noCpuset,
      cpuCores: 2,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.reason, /cpuset_unenforceable/);
  });
});

describe("Campaign YAML round-trip, aliases, patch, diff & CORE_ACTIONS contracts", () => {
  it("parses snake_case aliases, unquoted single-CPU cpuSet: 0, renders, patches, and diffs cleanly", () => {
    const yaml = `name: microgpt-cpu
mode: hill_climb
device: cpu
run: ./bench.sh
resources:
  pools:
    - pool_id: worker-p
      role: worker
      machine_id: m-hybrid
      gpu_share: 0
      cpu_cores: 4
      cpu_core_class: p_core
      cpu_smt_policy: one_thread_per_core
      cpu_set: "0,2,4,6"
    - pool_id: judge-p
      role: judge
      machine_id: m-hybrid
      gpu_share: 0
      cpu_cores: 1
      cpu_core_class: p_core
      cpu_smt_policy: one_thread_per_core
      cpu_set: 8
`;
    const parsed = parseCampaignYaml(yaml);
    assert.equal(parsed.valid, true, parsed.errors.join("; "));
    assert.ok(parsed.manifest);
    const pools = parsed.manifest.resources?.pools ?? [];
    assert.equal(pools.length, 2);
    assert.equal(pools[0]?.cpuSet, "0,2,4,6");
    assert.equal(pools[0]?.cpuCoreClass, "p_core");
    assert.equal(pools[0]?.cpuSmtPolicy, "one_thread_per_core");
    assert.equal(pools[1]?.cpuSet, "8");

    // Round-trip through renderCampaignYaml -> parseCampaignYaml
    const rendered = renderCampaignYaml(parsed.manifest);
    const reparsed = parseCampaignYaml(rendered);
    assert.equal(reparsed.valid, true, reparsed.errors.join("; "));
    assert.deepEqual(reparsed.manifest?.resources?.pools, parsed.manifest.resources?.pools);

    // Patch Worker CPU pool -> runtime tier (no epoch bump!)
    const workerPatched = applyCampaignManifestPatch(parsed.manifest, {
      resources: {
        pools: [
          {
            poolId: "worker-p",
            role: "worker",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 2,
            cpuCoreClass: "p_core",
            cpuSmtPolicy: "one_thread_per_core",
            cpuSet: "0,2",
          },
          pools[1] as ResourcePoolEntry,
        ],
      },
    });
    const dWorker = classifyCampaignDiff(parsed.manifest, workerPatched, {
      hasCurrentEpochAttempts: true,
    });
    assert.equal(dWorker.tier, "runtime");
    assert.equal(dWorker.epochBumped, false);
    assert.ok(dWorker.runtimeFields.includes("resources"));

    // Patch top-level YAML preserves new fields
    const patchedYaml = patchCampaignYamlTopLevel(rendered, ["resources"], workerPatched);
    const parsedPatchedYaml = parseCampaignYaml(patchedYaml);
    assert.equal(parsedPatchedYaml.valid, true);
    assert.equal(parsedPatchedYaml.manifest?.resources?.pools?.[0]?.cpuSet, "0,2");

    // Patch Hill-Climb Judge CPU pin -> judge tier (hillClimbJudgeTiming)
    const judgePatched = applyCampaignManifestPatch(parsed.manifest, {
      resources: {
        pools: [
          pools[0] as ResourcePoolEntry,
          {
            poolId: "judge-p",
            role: "judge",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 2,
            cpuCoreClass: "e_core",
            cpuSmtPolicy: "allow_smt",
            cpuSet: "16,17",
          },
        ],
      },
    });
    const dJudge = classifyCampaignDiff(parsed.manifest, judgePatched, {
      hasCurrentEpochAttempts: true,
    });
    assert.equal(dJudge.tier, "judge");
    assert.equal(dJudge.epochBumped, true);
    assert.ok(dJudge.judgeFields.includes("hillClimbJudgeTiming"));

    // Reject invalid cpuSet in YAML via Zod refinement
    const badYaml = parseCampaignYaml(
      `name: bad\nmode: hill_climb\ndevice: cpu\nrun: ./b.sh\nresources:\n  pools:\n    - { poolId: p1, role: judge, cpuSet: "0;rm -rf /" }\n`,
    );
    assert.equal(badYaml.valid, false);
  });

  it("registers 4 campaign draft actions (CORE_ACTIONS = 94), DeviceInfo.cpuTopology, and internal-principal denial", () => {
    assert.equal(CORE_ACTIONS.length, 96);

    const listDef = getCoreAction("campaigns.drafts_list");
    assert.equal(listDef.http.method, "GET");
    assert.equal(listDef.http.path, "/v1/campaigns/drafts");
    assert.equal(listDef.capability, "runs:read");
    assert.equal(listDef.mcp?.readOnly, true);

    const getDef = getCoreAction("campaigns.drafts_get");
    assert.equal(getDef.http.method, "GET");
    assert.equal(getDef.http.path, "/v1/campaigns/drafts/:draftId");
    assert.equal(getDef.capability, "runs:read");
    assert.equal(getDef.mcp?.readOnly, true);

    const saveDef = getCoreAction("campaigns.drafts_save");
    assert.equal(saveDef.http.method, "POST");
    assert.equal(saveDef.http.path, "/v1/campaigns/drafts");
    assert.equal(saveDef.capability, "runs:write");
    assert.equal(saveDef.idempotent, true);

    const delDef = getCoreAction("campaigns.drafts_delete");
    assert.equal(delDef.http.method, "DELETE");
    assert.equal(delDef.http.path, "/v1/campaigns/drafts/:draftId");
    assert.equal(delDef.capability, "runs:write");
    assert.equal(delDef.mcp?.destructive, true);

    // campaigns.create accepts optional draftId
    const createDef = getCoreAction("campaigns.create");
    assert.equal(
      createDef.input.safeParse({
        name: "demo",
        yaml: "name: demo\nmode: hill_climb\nrun: ./run.sh\n",
        draftId: "draft_microgpt_cpu",
      }).success,
      true,
    );

    // DeviceInfoSchema accepts cpuTopology & ResourcePoolEntrySchema validates cpuSet
    assert.equal(
      DeviceInfoSchema.safeParse({
        id: "cpu-0",
        kind: "cpu",
        name: "Hybrid CPU (28 cores)",
        cpuCores: 28,
        cpuTopology: HYBRID_TOPOLOGY,
      }).success,
      true,
    );
    assert.equal(
      ResourcePoolEntrySchema.safeParse({
        poolId: "p1",
        role: "judge",
        cpuSet: "0,2",
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
      }).success,
      true,
    );

    const owner = createGrantFromProfile({
      id: "g-owner",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner",
    });
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_worker" }), []);
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_advisor" }), []);
  });

  it("#12: treats explicit cpuSmtPolicy allow_smt identically to omitted in Hill-Climb Judge timing contracts", () => {
    const baseUnpinned = parseCampaignYaml(
      [
        "name: smt-diff-unpinned",
        "mode: hill_climb",
        "device: cpu",
        "run: ./bench.sh",
        "resources:",
        "  pools:",
        "    - poolId: judge-cpu",
        "      role: judge",
        "      machineId: m-hybrid",
        "      gpuShare: 0",
        "      cpuCores: 4",
      ].join("\n"),
    );
    assert.equal(baseUnpinned.valid, true);
    assert.ok(baseUnpinned.manifest);

    const allowSmtUnpinned = applyCampaignManifestPatch(baseUnpinned.manifest, {
      resources: {
        pools: [
          {
            poolId: "judge-cpu",
            role: "judge",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 4,
            cpuSmtPolicy: "allow_smt",
          },
        ],
      },
    });
    assert.equal(
      canonicalizeJudgeContract(baseUnpinned.manifest),
      canonicalizeJudgeContract(allowSmtUnpinned),
    );
    const diffUnpinned = classifyCampaignDiff(baseUnpinned.manifest, allowSmtUnpinned, {
      hasCurrentEpochAttempts: true,
    });
    assert.equal(diffUnpinned.tier, "runtime");
    assert.equal(diffUnpinned.epochBumped, false);
    assert.deepEqual(diffUnpinned.judgeFields, []);

    const basePinned = applyCampaignManifestPatch(baseUnpinned.manifest, {
      resources: {
        pools: [
          {
            poolId: "judge-cpu",
            role: "judge",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 2,
            cpuSet: "0,2",
          },
        ],
      },
    });
    const allowSmtPinned = applyCampaignManifestPatch(basePinned, {
      resources: {
        pools: [
          {
            poolId: "judge-cpu",
            role: "judge",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 2,
            cpuSet: "0,2",
            cpuSmtPolicy: "allow_smt",
          },
        ],
      },
    });
    assert.equal(canonicalizeJudgeContract(basePinned), canonicalizeJudgeContract(allowSmtPinned));
    const diffPinned = classifyCampaignDiff(basePinned, allowSmtPinned, {
      hasCurrentEpochAttempts: true,
    });
    assert.equal(diffPinned.tier, "runtime");
    assert.equal(diffPinned.epochBumped, false);
    assert.deepEqual(diffPinned.judgeFields, []);

    // Switching to one_thread_per_core MUST still bump Tier-3 judge epoch
    const strictSmtPinned = applyCampaignManifestPatch(allowSmtPinned, {
      resources: {
        pools: [
          {
            poolId: "judge-cpu",
            role: "judge",
            machineId: "m-hybrid",
            gpuShare: 0,
            cpuCores: 2,
            cpuSet: "0,2",
            cpuSmtPolicy: "one_thread_per_core",
          },
        ],
      },
    });
    assert.notEqual(
      canonicalizeJudgeContract(allowSmtPinned),
      canonicalizeJudgeContract(strictSmtPinned),
    );
    const diffStrict = classifyCampaignDiff(allowSmtPinned, strictSmtPinned, {
      hasCurrentEpochAttempts: true,
    });
    assert.equal(diffStrict.tier, "judge");
    assert.equal(diffStrict.epochBumped, true);
    assert.ok(diffStrict.judgeFields.includes("hillClimbJudgeTiming"));
  });
});

describe("Workstream A regressions (#6, #7, #11)", () => {
  it("#6: enforces mutual exclusion between CPU-pinned and unpinned CPU workloads while leaving GPU workloads unaffected", () => {
    const hybridWithGpu: MachineState & { readonly name: string } = {
      ...makeMachine("m-mix", "bench-gpu-cpu", HYBRID_TOPOLOGY),
      devices: [
        ...makeMachine("m-mix", "bench-gpu-cpu", HYBRID_TOPOLOGY).devices,
        {
          id: "cuda-0",
          kind: "cuda",
          name: "Test GPU",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          fractionalCapabilities: {
            supported: true,
            modes: ["mps_soft", "exclusive"],
          },
        },
      ],
    };
    const pinnedPool: ResourcePoolEntry = {
      poolId: "judge-p",
      role: "judge",
      machineId: "m-mix",
      gpuShare: 0,
      cpuCores: 4,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
    };

    // 1. Active unpinned CPU job (explicit resourceLease) blocks pinned allocation & admission
    const stateWithUnpinnedJob: Pick<ControlState, "jobs"> = {
      jobs: {
        job_unpinned: {
          jobId: "job_unpinned",
          runId: "run_other",
          machineId: "m-mix",
          deviceIds: ["cpu-0"],
          kind: "experiment",
          status: "running",
          deadlineAt: NOW + 60_000,
          resourceLease: { gpuMilliShare: 0, cpuCores: 2, deviceIds: ["cpu-0"] },
        },
      },
    };
    const allocBlockedByJob = allocateCpuSetForJob({
      pool: pinnedPool,
      machine: hybridWithGpu,
      cpuCores: 2,
      state: stateWithUnpinnedJob,
    });
    assert.equal(allocBlockedByJob.ok, false);
    if (!allocBlockedByJob.ok) {
      assert.equal(allocBlockedByJob.reason, "cpuset_unpinned_conflict");
      assert.equal(allocBlockedByJob.transient, true);
      assert.ok(allocBlockedByJob.detail && allocBlockedByJob.detail.length > 0);
    }

    const admitPinnedBlocked = canAdmitJobOnMachine(stateWithUnpinnedJob, hybridWithGpu, {
      gpuMilliShare: 0,
      cpuCores: 2,
      cpusetCpus: "0,2",
      cpuSmtExclusive: true,
      deviceIds: ["cpu-0"],
    });
    assert.equal(admitPinnedBlocked.ok, false);
    assert.equal(admitPinnedBlocked.reason, "cpuset_unpinned_conflict");
    assert.equal(admitPinnedBlocked.transient, true);

    // 2. Active legacy unpinned CPU job without resourceLease also blocks pinned allocation & admission
    const stateWithLegacyCpuJob: Pick<ControlState, "jobs"> = {
      jobs: {
        job_legacy_cpu: {
          jobId: "job_legacy_cpu",
          runId: "run_legacy",
          machineId: "m-mix",
          deviceIds: ["cpu-0"],
          kind: "experiment",
          status: "running",
          deadlineAt: NOW + 60_000,
        },
      },
    };
    const allocBlockedLegacy = allocateCpuSetForJob({
      pool: pinnedPool,
      machine: hybridWithGpu,
      cpuCores: 2,
      state: stateWithLegacyCpuJob,
    });
    assert.equal(allocBlockedLegacy.ok, false);
    if (!allocBlockedLegacy.ok) {
      assert.equal(allocBlockedLegacy.reason, "cpuset_unpinned_conflict");
      assert.equal(allocBlockedLegacy.transient, true);
    }

    // 3. Active unpinned external CPU lease (e.g. CPU notebook with or without deviceIds) blocks pinned workloads
    const extUnpinnedCpu: ExternalMachineLease[] = [
      {
        leaseId: "nb:cpu-1",
        machineId: "m-mix",
        resourceLease: { gpuMilliShare: 0, cpuCores: 2 },
      },
    ];
    const allocBlockedExt = allocateCpuSetForJob({
      pool: pinnedPool,
      machine: hybridWithGpu,
      cpuCores: 2,
      externalLeases: extUnpinnedCpu,
    });
    assert.equal(allocBlockedExt.ok, false);
    if (!allocBlockedExt.ok) {
      assert.equal(allocBlockedExt.reason, "cpuset_unpinned_conflict");
      assert.equal(allocBlockedExt.transient, true);
    }
    const admitPinnedBlockedExt = canAdmitJobOnMachine(
      { jobs: {} },
      hybridWithGpu,
      { gpuMilliShare: 0, cpuCores: 2, cpusetCpus: "0,2", cpuSmtExclusive: true },
      extUnpinnedCpu,
    );
    assert.equal(admitPinnedBlockedExt.ok, false);
    assert.equal(admitPinnedBlockedExt.reason, "cpuset_unpinned_conflict");
    assert.equal(admitPinnedBlockedExt.transient, true);

    // 4. Reverse direction: active CPU-pinned job blocks incoming unpinned CPU lease (with or without deviceIds)
    const stateWithPinnedJob: Pick<ControlState, "jobs"> = {
      jobs: {
        job_pinned: {
          jobId: "job_pinned",
          runId: "run_pinned",
          machineId: "m-mix",
          deviceIds: ["cpu-0"],
          kind: "experiment",
          status: "running",
          deadlineAt: NOW + 60_000,
          resourceLease: {
            gpuMilliShare: 0,
            cpuCores: 2,
            cpusetCpus: "0,2",
            cpuSmtExclusive: true,
            deviceIds: ["cpu-0"],
          },
        },
      },
    };
    const admitUnpinnedBlocked = canAdmitJobOnMachine(stateWithPinnedJob, hybridWithGpu, {
      gpuMilliShare: 0,
      cpuCores: 2,
      deviceIds: ["cpu-0"],
    });
    assert.equal(admitUnpinnedBlocked.ok, false);
    assert.equal(admitUnpinnedBlocked.reason, "cpuset_unpinned_conflict");
    assert.equal(admitUnpinnedBlocked.transient, true);

    const admitUnpinnedNoDevBlocked = canAdmitJobOnMachine(stateWithPinnedJob, hybridWithGpu, {
      gpuMilliShare: 0,
      cpuCores: 2,
    });
    assert.equal(admitUnpinnedNoDevBlocked.ok, false);
    assert.equal(admitUnpinnedNoDevBlocked.reason, "cpuset_unpinned_conflict");
    assert.equal(admitUnpinnedNoDevBlocked.transient, true);

    // 5. GPU jobs (gpuMilliShare > 0) are completely unaffected in both directions
    const stateWithGpuJob: Pick<ControlState, "jobs"> = {
      jobs: {
        job_gpu: {
          jobId: "job_gpu",
          runId: "run_gpu",
          machineId: "m-mix",
          deviceIds: ["cuda-0"],
          kind: "experiment",
          status: "running",
          deadlineAt: NOW + 60_000,
          resourceLease: {
            gpuMilliShare: 500,
            cpuCores: 2,
            deviceIds: ["cuda-0"],
            exclusive: false,
          },
        },
      },
    };
    const allocAlongsideGpu = allocateCpuSetForJob({
      pool: pinnedPool,
      machine: hybridWithGpu,
      cpuCores: 2,
      state: stateWithGpuJob,
    });
    assert.equal(allocAlongsideGpu.ok, true);

    const admitPinnedAlongsideGpu = canAdmitJobOnMachine(stateWithGpuJob, hybridWithGpu, {
      gpuMilliShare: 0,
      cpuCores: 2,
      cpusetCpus: "0,2",
      cpuSmtExclusive: true,
      deviceIds: ["cpu-0"],
    });
    assert.equal(admitPinnedAlongsideGpu.ok, true);

    const admitGpuAlongsidePinned = canAdmitJobOnMachine(stateWithPinnedJob, hybridWithGpu, {
      gpuMilliShare: 500,
      cpuCores: 2,
      deviceIds: ["cuda-0"],
      exclusive: false,
    });
    assert.equal(admitGpuAlongsidePinned.ok, true);

    // 6. Two unpinned CPU workloads still coexist within core budget
    const twoUnpinned = canAdmitJobOnMachine(stateWithUnpinnedJob, hybridWithGpu, {
      gpuMilliShare: 0,
      cpuCores: 2,
      deviceIds: ["cpu-0"],
    });
    assert.equal(twoUnpinned.ok, true);
  });

  it("#7: warns when cpuSmtPolicy one_thread_per_core is requested without explicit pin on unenforceable or legacy host", () => {
    const unenforceable = makeMachine("m-macos", "mac-studio", {
      ...UNIFORM_TOPOLOGY,
      cpusetEnforceable: false,
      cpusetMethod: "none",
      cpusetDetail: "macOS does not support Linux cpuset pinning",
    });
    const legacy = makeMachine("m-legacy", "old-runner", undefined, 8);
    const enforceable = makeMachine("m-linux", "linux-box", UNIFORM_TOPOLOGY);

    for (const host of [unenforceable, legacy]) {
      const res = validateMachineCpuPools(
        [
          {
            poolId: "smt-only",
            role: "worker",
            machineId: host.machineId,
            cpuSmtPolicy: "one_thread_per_core",
            cpuCoreClass: "any",
            cpuCores: 2,
          },
        ],
        host,
        { mode: "goal" },
      );
      assert.deepEqual(res.errors, []);
      assert.equal(res.warnings.length, 1);
      assert.match(res.warnings[0] ?? "", /one_thread_per_core/i);
      assert.match(res.warnings[0] ?? "", /unpinned/i);
    }

    const okRes = validateMachineCpuPools(
      [
        {
          poolId: "smt-only",
          role: "worker",
          machineId: enforceable.machineId,
          cpuSmtPolicy: "one_thread_per_core",
          cpuCores: 2,
        },
      ],
      enforceable,
      { mode: "goal" },
    );
    assert.deepEqual(okRes.errors, []);
    assert.deepEqual(okRes.warnings, []);
  });

  it("#11: aligns fractional cpuCores slot math with allocateCpuSetForJob and rejects cpuCores < 1 on pinned pools", () => {
    const machine = makeMachine("m-hybrid", "cpu-bench-01", HYBRID_TOPOLOGY);

    // Fractional pool.cpuCores=2.5 + demand=1.5 -> floor(2.5)=2, ceil(1.5)=2 -> 1 slot
    const poolFrac: ResourcePoolEntry = {
      poolId: "worker-frac",
      role: "worker",
      machineId: "m-hybrid",
      gpuShare: 0,
      cpuSet: "0,2,4,6",
      cpuSmtPolicy: "one_thread_per_core",
      cpuCores: 2.5,
    };
    const slots1 = computePoolSlots({
      pool: poolFrac,
      machine,
      demand: { cpuCores: 1.5 },
    });
    assert.equal(slots1.ok, true);
    assert.equal(slots1.cpuSlots, 1);
    assert.equal(slots1.effectiveSlots, 1);

    const a1 = allocateCpuSetForJob({ pool: poolFrac, machine, cpuCores: 1.5 });
    assert.equal(a1.ok, true);
    if (!a1.ok) return;
    assert.equal(a1.cpus.length, 2);
    const a2 = allocateCpuSetForJob({
      pool: poolFrac,
      machine,
      cpuCores: 1.5,
      activeLeases: [
        {
          gpuMilliShare: 0,
          poolId: "worker-frac",
          cpuCores: 1.5,
          cpusetCpus: a1.cpusetCpus,
          cpuSmtExclusive: true,
        },
      ],
    });
    assert.equal(a2.ok, false);
    if (!a2.ok) assert.equal(a2.reason, "pool_cpu_capacity_exhausted");

    // Fractional pool.cpuCores=2.5 + demand=0.5 -> floor(2.5)=2, max(1, ceil(0.5))=1 -> 2 slots
    const slots2 = computePoolSlots({
      pool: poolFrac,
      machine,
      demand: { cpuCores: 0.5 },
    });
    assert.equal(slots2.ok, true);
    assert.equal(slots2.cpuSlots, 2);
    assert.equal(slots2.effectiveSlots, 2);

    // Sub-core pinned pool.cpuCores=0.5 -> 0 slots (matches allocateCpuSetForJob) and validation error
    const subCorePool: ResourcePoolEntry = {
      poolId: "judge-subcore",
      role: "judge",
      machineId: "m-hybrid",
      gpuShare: 0,
      cpuSet: "0,2",
      cpuCores: 0.5,
    };
    const slotsZero = computePoolSlots({
      pool: subCorePool,
      machine,
      demand: { cpuCores: 0.5 },
    });
    assert.equal(slotsZero.cpuSlots, 0);
    assert.equal(slotsZero.effectiveSlots, 0);

    const slotsZeroNoDemand = computePoolSlots({
      pool: subCorePool,
      machine,
    });
    assert.equal(slotsZeroNoDemand.effectiveSlots, 0);

    const subCoreAlloc = allocateCpuSetForJob({ pool: subCorePool, machine, cpuCores: 0.5 });
    assert.equal(subCoreAlloc.ok, false);
    if (!subCoreAlloc.ok) assert.equal(subCoreAlloc.reason, "insufficient_pool_cpu_cores");

    const valExplicit = validateMachineCpuPools([subCorePool], machine, { mode: "goal" });
    assert.ok(valExplicit.errors.some((e) => e.includes("cpuCores >= 1")));

    const valClass = validateMachineCpuPools(
      [
        {
          poolId: "j-class",
          role: "judge",
          machineId: "m-hybrid",
          cpuCoreClass: "p_core",
          cpuCores: 0.5,
        },
      ],
      machine,
      { mode: "goal" },
    );
    assert.ok(valClass.errors.some((e) => e.includes("cpuCores >= 1")));

    const valSmt = validateMachineCpuPools(
      [
        {
          poolId: "j-smt",
          role: "judge",
          machineId: "m-hybrid",
          cpuSmtPolicy: "one_thread_per_core",
          cpuCores: 0.5,
        },
      ],
      machine,
      { mode: "goal" },
    );
    assert.ok(valSmt.errors.some((e) => e.includes("cpuCores >= 1")));

    // Unpinned fractional pool still allowed and divides fractionally
    const unpinnedFrac: ResourcePoolEntry = {
      poolId: "shared-frac",
      role: "shared",
      machineId: "m-hybrid",
      gpuShare: 0,
      cpuCores: 2.5,
    };
    const valUnpinned = validateMachineCpuPools([unpinnedFrac], machine, { mode: "goal" });
    assert.deepEqual(valUnpinned.errors, []);
    const unpinnedSlots = computePoolSlots({
      pool: unpinnedFrac,
      machine,
      demand: { cpuCores: 0.5 },
    });
    assert.equal(unpinnedSlots.cpuSlots, 5);
    assert.equal(unpinnedSlots.effectiveSlots, 5);
  });
});
