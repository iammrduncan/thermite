import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getCoreAction,
  RunModelConfigPatchSchema,
  RunModelConfigSchema,
} from "../src/api/index.ts";
import {
  type ComputeMachineRef,
  createInitialState,
  deviceMatchesPool,
  getAllocationForMachine,
  getMachineAllocations,
  isGpuDevicePool,
  machineMatchesDevicePool,
  patchRunModelConfig,
  type RunConfig,
  reduce,
  resolveAdvisorModelSpec,
  resolveCombinerModelSpec,
  resolveRunModelSpec,
  resolveTeacherModelSpecs,
  validateComputePoolMatch,
} from "../src/machine/index.ts";
import type { ActorRef } from "../src/policy/index.ts";

const OWNER: ActorRef = {
  principalId: "owner-1",
  principalKind: "owner_session",
  grantId: "g-owner",
};

const baseConfig = (over: Partial<RunConfig> = {}): RunConfig => ({
  mode: "hill_climb",
  live: false,
  gitPolicy: { onChampion: "none" },
  ...over,
});

const GiB = 1024 ** 3;

const cpuMachine: ComputeMachineRef = {
  machineId: "m-cpu",
  name: "cpu-box",
  status: "online",
  wallPassed: true,
  devices: [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "Host CPU (8 cores)",
      cpuCores: 8,
      memoryBytes: 32 * GiB,
      capabilities: ["cpu", "avx2"],
    },
  ],
};

const metalMachine: ComputeMachineRef = {
  machineId: "m-mac",
  name: "mac-studio",
  status: "online",
  wallPassed: true,
  devices: [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "Apple M3 Ultra (24 cores)",
      cpuCores: 24,
      memoryBytes: 128 * GiB,
      capabilities: ["cpu"],
    },
    {
      id: "metal-0",
      kind: "metal",
      name: "Apple M3 Ultra GPU",
      memoryBytes: 64 * GiB,
      capabilities: ["metal", "gpu", "mlx"],
    },
  ],
};

const cudaMachine: ComputeMachineRef = {
  machineId: "m-cuda",
  name: "gpu-box",
  status: "online",
  wallPassed: true,
  devices: [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "EPYC (16 cores)",
      cpuCores: 16,
      memoryBytes: 64 * GiB,
      capabilities: ["cpu"],
    },
    {
      id: "cuda-0",
      kind: "cuda",
      name: "RTX 4090",
      memoryBytes: 24 * GiB,
      capabilities: ["cuda", "gpu", "fp16"],
    },
    {
      id: "cuda-1",
      kind: "cuda",
      name: "RTX 4090",
      memoryBytes: 24 * GiB,
      capabilities: ["cuda", "gpu", "fp16"],
    },
  ],
};

const vulkanMachine: ComputeMachineRef = {
  machineId: "m-vk",
  name: "vk-box",
  status: "online",
  wallPassed: true,
  devices: [
    {
      id: "vulkan-0",
      kind: "vulkan",
      name: "Vulkan GPU",
      memoryBytes: 16 * GiB,
      capabilities: ["vulkan", "gpu"],
    },
  ],
};

describe("advisor model resolution & patching", () => {
  it("follows role override -> teacher[0] -> roles.advisor -> default precedence", () => {
    const cfgDefaultOnly = baseConfig({
      models: {
        default: {
          providerId: "p-anth",
          providerKind: "anthropic",
          modelId: "claude-sonnet",
          effort: "high",
        },
      },
    });
    assert.deepEqual(resolveTeacherModelSpecs(cfgDefaultOnly), [
      { providerId: "p-anth", providerKind: "anthropic", modelId: "claude-sonnet", effort: "high" },
    ]);
    assert.equal(resolveCombinerModelSpec(cfgDefaultOnly), null);
    assert.deepEqual(resolveAdvisorModelSpec(cfgDefaultOnly, "auditor"), {
      providerId: "p-anth",
      providerKind: "anthropic",
      modelId: "claude-sonnet",
      effort: "high",
    });

    const cfgLegacyAdvisor = baseConfig({
      models: {
        default: {
          providerId: "p-anth",
          providerKind: "anthropic",
          modelId: "claude-sonnet",
          effort: "high",
        },
        roles: {
          advisor: { providerId: "p-oai", providerKind: "openai", modelId: "o3" },
        },
      },
    });
    assert.deepEqual(resolveTeacherModelSpecs(cfgLegacyAdvisor), [
      { providerId: "p-oai", providerKind: "openai", modelId: "o3", effort: "high" },
    ]);
    assert.deepEqual(resolveAdvisorModelSpec(cfgLegacyAdvisor, "reviewer"), {
      providerId: "p-oai",
      providerKind: "openai",
      modelId: "o3",
      effort: "high",
    });

    const cfgMulti = baseConfig({
      models: {
        default: {
          providerId: "p-anth",
          providerKind: "anthropic",
          modelId: "claude-sonnet",
          effort: "medium",
        },
        roles: {
          advisor: { providerId: "p-oai", providerKind: "openai", modelId: "gpt-4.1" },
        },
        advisors: {
          teachers: [
            {
              providerId: "p-gem",
              providerKind: "google",
              modelId: "gemini-2.5-pro",
              effort: "high",
            },
            { providerId: "p-oai", providerKind: "openai", modelId: "o3" },
          ],
          auditor: { modelId: "gemini-2.5-flash" },
          reviewer: { providerId: "p-anth", providerKind: "anthropic", modelId: "claude-opus" },
        },
      },
    });

    const teachers = resolveTeacherModelSpecs(cfgMulti);
    assert.deepEqual(teachers, [
      { providerId: "p-gem", providerKind: "google", modelId: "gemini-2.5-pro", effort: "high" },
      { providerId: "p-oai", providerKind: "openai", modelId: "o3", effort: "high" },
    ]);
    // Combiner auto-enables on teacher[0] when >= 2 teachers
    assert.deepEqual(resolveCombinerModelSpec(cfgMulti), teachers[0]);
    // MED-04: auditor and reviewer inherit roles.advisor (not teachers[0])
    assert.deepEqual(resolveAdvisorModelSpec(cfgMulti, "auditor"), {
      providerId: "p-oai",
      providerKind: "openai",
      modelId: "gemini-2.5-flash",
      effort: "medium",
    });
    // Cross-provider override drops roles.advisor providerId/providerKind, keeps default effort
    assert.deepEqual(resolveAdvisorModelSpec(cfgMulti, "reviewer"), {
      providerId: "p-anth",
      providerKind: "anthropic",
      modelId: "claude-opus",
      effort: "medium",
    });
    // Teacher resolves from advisors.teachers[0] via resolveAdvisorModelSpec("teacher")
    assert.deepEqual(resolveAdvisorModelSpec(cfgMulti, "teacher"), {
      providerId: "p-gem",
      providerKind: "google",
      modelId: "gemini-2.5-pro",
      effort: "high",
    });
  });

  it("MED-06: resolveRunModelSpec applies models.lanes overrides for role='research'", () => {
    const cfg = baseConfig({
      mode: "research",
      models: {
        default: { providerId: "p-oai", providerKind: "openai", modelId: "gpt-4.1", effort: "low" },
        roles: {
          research: { modelId: "o3", effort: "medium" },
        },
        lanes: {
          "hyp-1": { providerId: "p-anth", providerKind: "anthropic", modelId: "claude-opus" },
          "hyp-2": { modelId: "o3-mini", effort: "high" },
          synthesis: { providerId: "p-gem", providerKind: "google", modelId: "gemini-2.5-pro" },
        },
      },
    });
    assert.deepEqual(resolveRunModelSpec(cfg, "research", "hyp-1"), {
      providerId: "p-anth",
      providerKind: "anthropic",
      modelId: "claude-opus",
      effort: "medium",
    });
    assert.deepEqual(resolveRunModelSpec(cfg, "research", "hyp-2"), {
      providerId: "p-oai",
      providerKind: "openai",
      modelId: "o3-mini",
      effort: "high",
    });
    assert.deepEqual(resolveRunModelSpec(cfg, "research", "synthesis"), {
      providerId: "p-gem",
      providerKind: "google",
      modelId: "gemini-2.5-pro",
      effort: "medium",
    });
    assert.deepEqual(resolveRunModelSpec(cfg, "research", "hyp-unmapped"), {
      providerId: "p-oai",
      providerKind: "openai",
      modelId: "o3",
      effort: "medium",
    });
  });

  it("handles combiner auto-enable, explicit override, and explicit disable", () => {
    const twoTeachers = [
      { providerId: "p1", providerKind: "openai", modelId: "m1" },
      { providerId: "p2", providerKind: "anthropic", modelId: "m2" },
    ];
    const auto = baseConfig({ models: { advisors: { teachers: twoTeachers } } });
    assert.deepEqual(resolveCombinerModelSpec(auto), twoTeachers[0]);

    const disabled = baseConfig({
      models: { advisors: { teachers: twoTeachers, combinerEnabled: false } },
    });
    assert.equal(resolveCombinerModelSpec(disabled), null);

    const overridden = baseConfig({
      models: {
        advisors: {
          teachers: twoTeachers,
          combiner: { providerId: "p3", providerKind: "google", modelId: "m3", effort: "xhigh" },
        },
      },
    });
    assert.deepEqual(resolveCombinerModelSpec(overridden), {
      providerId: "p3",
      providerKind: "google",
      modelId: "m3",
      effort: "xhigh",
    });

    // Single teacher never enables combiner even with combiner spec present
    const single = baseConfig({
      models: {
        advisors: {
          teachers: [
            twoTeachers[0] as { providerId: string; providerKind: string; modelId: string },
          ],
          combiner: { providerId: "p3", modelId: "m3" },
        },
      },
    });
    assert.equal(resolveCombinerModelSpec(single), null);
  });

  it("patches advisors cleanly including cross-provider switching and clearing", () => {
    const start = patchRunModelConfig(undefined, {
      default: { providerId: "p1", providerKind: "openai", modelId: "gpt-5", effort: "high" },
      advisors: {
        teachers: [
          { providerId: "p1", providerKind: "openai", modelId: "o3" },
          { providerId: "p2", providerKind: "anthropic", modelId: "claude-opus" },
        ],
        auditor: { providerId: "p1", providerKind: "openai", modelId: "o3-mini" },
      },
    });
    assert.equal(start?.advisors?.teachers?.length, 2);

    // Cross-provider switch on auditor drops stale providerKind/modelId
    const switched = patchRunModelConfig(start, {
      advisors: {
        combinerEnabled: false,
        auditor: { providerId: "p2", modelId: "claude-sonnet" },
      },
    });
    assert.deepEqual(switched?.advisors?.auditor, {
      providerId: "p2",
      modelId: "claude-sonnet",
    });
    assert.equal(switched?.advisors?.combinerEnabled, false);

    // Clearing advisors completely removes the key
    const cleared = patchRunModelConfig(switched, { advisors: null });
    assert.equal(cleared?.advisors, undefined);
    assert.deepEqual(cleared?.default, start?.default);
  });

  it("validates RunModelConfigSchema & RunModelConfigPatchSchema advisor constraints", () => {
    assert.equal(
      RunModelConfigSchema.safeParse({
        advisors: {
          teachers: Array.from({ length: 5 }, (_, i) => ({ modelId: `m${i}` })),
          combinerEnabled: true,
        },
      }).success,
      true,
    );
    assert.equal(
      RunModelConfigSchema.safeParse({
        advisors: {
          teachers: Array.from({ length: 6 }, (_, i) => ({ modelId: `m${i}` })),
        },
      }).success,
      false,
    );
    assert.equal(
      RunModelConfigPatchSchema.safeParse({
        advisors: { combinerEnabled: null, auditor: null, teachers: null },
      }).success,
      true,
    );
  });
});

describe("shared device pool matching & multi-machine validation", () => {
  it("normalizes metal/mps/mlx and vulkan/vulkan-gpu aliases", () => {
    const metalDev = metalMachine.devices[1];
    assert.ok(metalDev);
    assert.equal(deviceMatchesPool(metalDev, "metal"), true);
    assert.equal(deviceMatchesPool(metalDev, "mps"), true);
    assert.equal(deviceMatchesPool(metalDev, "mlx"), true);
    assert.equal(deviceMatchesPool(metalDev, "MPS"), true);
    assert.equal(deviceMatchesPool(metalDev, "cuda"), false);
    assert.equal(deviceMatchesPool(metalDev, "cpu"), false);

    const vkDev = vulkanMachine.devices[0];
    assert.ok(vkDev);
    assert.equal(deviceMatchesPool(vkDev, "vulkan"), true);
    assert.equal(deviceMatchesPool(vkDev, "vulkan-gpu"), true);
    assert.equal(deviceMatchesPool(vkDev, "cuda"), false);

    assert.equal(isGpuDevicePool("cpu"), false);
    assert.equal(isGpuDevicePool("metal"), true);
    assert.equal(isGpuDevicePool("mps"), true);
    assert.equal(isGpuDevicePool("cuda"), true);
    assert.equal(isGpuDevicePool("vulkan-gpu"), true);

    assert.equal(machineMatchesDevicePool(metalMachine, "mps"), true);
    assert.equal(machineMatchesDevicePool(cpuMachine, "mps"), false);
    assert.equal(machineMatchesDevicePool(vulkanMachine, "vulkan-gpu"), true);
  });

  it("extracts allocations for both legacy flat machineId and machines[]", () => {
    const legacy = { machineId: "m-cpu", cpuCores: 4, memoryMb: 8192 };
    assert.deepEqual(getMachineAllocations(legacy), [
      { machineId: "m-cpu", cpuCores: 4, memoryMb: 8192 },
    ]);
    assert.deepEqual(getAllocationForMachine(legacy, "m-cpu"), {
      machineId: "m-cpu",
      cpuCores: 4,
      memoryMb: 8192,
    });
    assert.equal(getAllocationForMachine(legacy, "m-other"), undefined);

    const multi = {
      machines: [
        { machineId: "m-cuda", gpuCount: 1, deviceIds: ["cuda-0"] },
        { machineId: "m-mac", gpuCount: 1 },
      ],
    };
    assert.equal(getMachineAllocations(multi).length, 2);
    assert.deepEqual(getAllocationForMachine(multi, "m-cuda"), {
      machineId: "m-cuda",
      gpuCount: 1,
      deviceIds: ["cuda-0"],
    });
  });

  it("validates compute pool matches, multi-machine headroom, and research/cpu edge cases", () => {
    // Research skips compute requirement
    const research = validateComputePoolMatch({
      mode: "research",
      device: "cuda",
      machines: [],
    });
    assert.equal(research.ok, true);

    // Headless cpu with 0 machines warns (preserves no_machine tests)
    const emptyCpu = validateComputePoolMatch({
      mode: "hill_climb",
      device: "cpu",
      machines: [],
    });
    assert.equal(emptyCpu.ok, true);
    assert.equal(emptyCpu.warnings.length, 1);

    // GPU pool with only CPU machine hard-blocks
    const noCuda = validateComputePoolMatch({
      mode: "hill_climb",
      device: "cuda",
      machines: [cpuMachine],
    });
    assert.equal(noCuda.ok, false);
    assert.match(noCuda.errors[0] ?? "", /cuda/i);

    // Attached Apple Silicon machine passes for both metal and mps
    const okMetal = validateComputePoolMatch({
      mode: "hill_climb",
      device: "mps",
      resources: { machines: [{ machineId: "m-mac", cpuCores: 8, gpuCount: 1 }] },
      machines: [cpuMachine, metalMachine],
    });
    assert.equal(okMetal.ok, true);
    assert.deepEqual(okMetal.matchedMachineIds, ["m-mac"]);

    // Attached machine with gpuCount === 0 on GPU pool hard-blocks
    const zeroGpu = validateComputePoolMatch({
      mode: "hill_climb",
      device: "cuda",
      resources: { machines: [{ machineId: "m-cuda", gpuCount: 0 }] },
      machines: [cudaMachine],
    });
    assert.equal(zeroGpu.ok, false);
    assert.match(zeroGpu.errors[0] ?? "", /0 GPUs/);

    // Exceeding headroom from another open run hard-blocks
    const headroomBlocked = validateComputePoolMatch({
      mode: "hill_climb",
      device: "cuda",
      resources: { machines: [{ machineId: "m-cuda", gpuCount: 2 }] },
      machines: [cudaMachine],
      runs: [
        {
          runId: "r-existing",
          status: "bootstrapping",
          resources: { machines: [{ machineId: "m-cuda", gpuCount: 1 }] },
        },
      ],
    });
    assert.equal(headroomBlocked.ok, false);
    assert.match(headroomBlocked.errors[0] ?? "", /Not enough free "cuda" GPUs/);

    // Duplicate machineId in runs.start ResAlloc schema is rejected
    const startAction = getCoreAction("runs.start");
    const dupRes = startAction.input.safeParse({
      campaignId: "cmp-1",
      resources: {
        machines: [
          { machineId: "m-cuda", gpuCount: 1 },
          { machineId: "m-cuda", gpuCount: 1 },
        ],
      },
    });
    assert.equal(dupRes.success, false);
  });
});

describe("bootstrap reducer transitions", () => {
  it("transitions bootstrapping -> awaiting_confirmation -> retry -> proposed -> confirmed (running)", () => {
    let state = createInitialState();

    // 1. Create run in bootstrapping status
    const r1 = reduce(
      state,
      {
        type: "run.created",
        runId: "run-b1",
        campaignId: "cmp-1",
        mode: "hill_climb",
        config: baseConfig(),
        initialStatus: "bootstrapping",
        bootstrap: {
          status: "running",
          objective: "Speed up matrix multiplication by 2x",
          repoUrl: "https://example.test/matmul.git",
          stage: "inspecting",
          attempt: 1,
          startedAt: 1000,
          updatedAt: 1000,
        },
      },
      1000,
    );
    state = r1.state;
    assert.equal(state.runs["run-b1"]?.status, "bootstrapping");
    assert.equal(state.runs["run-b1"]?.bootstrap?.attempt, 1);

    // 2. Teacher fails first attempt -> awaiting_confirmation with failed status
    const r2 = reduce(
      state,
      {
        type: "run.bootstrap_failed",
        runId: "run-b1",
        error: "Could not detect benchmark command",
      },
      1100,
    );
    state = r2.state;
    assert.equal(state.runs["run-b1"]?.status, "awaiting_confirmation");
    assert.equal(state.runs["run-b1"]?.bootstrap?.status, "failed");
    assert.equal(state.runs["run-b1"]?.bootstrap?.error, "Could not detect benchmark command");

    // 3. Owner asks Teacher to retry with feedback -> bootstrapping, attempt 2
    const r3 = reduce(
      state,
      {
        type: "run.bootstrap_retry",
        runId: "run-b1",
        feedback: "Run python bench.py --json",
        actor: OWNER,
      },
      1200,
    );
    state = r3.state;
    assert.equal(state.runs["run-b1"]?.status, "bootstrapping");
    assert.equal(state.runs["run-b1"]?.bootstrap?.status, "running");
    assert.equal(state.runs["run-b1"]?.bootstrap?.attempt, 2);
    assert.equal(state.runs["run-b1"]?.bootstrap?.feedback, "Run python bench.py --json");
    assert.equal(state.runs["run-b1"]?.bootstrap?.error, undefined);

    // 4. Teacher proposes config -> awaiting_confirmation, error cleared
    const r4 = reduce(
      state,
      {
        type: "run.bootstrap_proposed",
        runId: "run-b1",
        proposal: {
          yaml: "name: matmul\nmode: hill_climb\nrun: python bench.py --json\n",
          summary: "Benchmarks matmul throughput via bench.py",
          inspectedFiles: ["bench.py", "matmul.py"],
          run: "python bench.py --json",
          metric: "gflops",
          direction: "max",
          guards: [{ metric: "max_err", op: "<=", value: 1e-5 }],
        },
        model: { providerId: "p-anth", modelId: "claude-sonnet" },
      },
      1300,
    );
    state = r4.state;
    assert.equal(state.runs["run-b1"]?.status, "awaiting_confirmation");
    assert.equal(state.runs["run-b1"]?.bootstrap?.status, "proposed");
    assert.equal(state.runs["run-b1"]?.bootstrap?.proposal?.metric, "gflops");
    assert.equal(state.runs["run-b1"]?.bootstrap?.model?.modelId, "claude-sonnet");

    // 5. Owner confirms with optional model patch -> running
    const r5 = reduce(
      state,
      {
        type: "run.bootstrap_confirmed",
        runId: "run-b1",
        yaml: "name: matmul\nmode: hill_climb\nrun: python bench.py --json --fast\n",
        config: {
          models: {
            default: { providerId: "p-anth", modelId: "claude-opus" },
          },
        },
        actor: OWNER,
      },
      1400,
    );
    state = r5.state;
    assert.equal(state.runs["run-b1"]?.status, "running");
    assert.equal(state.runs["run-b1"]?.bootstrap?.status, "confirmed");
    assert.equal(
      state.runs["run-b1"]?.bootstrap?.proposal?.yaml,
      "name: matmul\nmode: hill_climb\nrun: python bench.py --json --fast\n",
    );
    assert.equal(state.runs["run-b1"]?.config.models?.default?.modelId, "claude-opus");

    // Confirming again when already running is a safe no-op
    const r6 = reduce(
      state,
      {
        type: "run.bootstrap_confirmed",
        runId: "run-b1",
        yaml: "ignored",
        actor: OWNER,
      },
      1500,
    );
    assert.equal(r6.state, state);
    assert.equal(r6.effects.length, 0);
  });

  it("accepts structured goals[] on BootstrapProposal in runs.get schema", () => {
    const getAction = getCoreAction("runs.get");
    const parsed = getAction.output.safeParse({
      runId: "run-goal-boot",
      campaignId: "cmp-goal",
      mode: "goal",
      status: "awaiting_confirmation",
      live: true,
      createdAt: "2026-12-03T00:00:00Z",
      config: { mode: "goal", live: true, gitPolicy: { onChampion: "none" } },
      bootstrap: {
        status: "proposed",
        objective: "Add FP16 support and reach >= 120 tok/s",
        attempt: 1,
        startedAt: 1000,
        updatedAt: 2000,
        proposal: {
          yaml: "name: fp16\nmode: goal\ngoals:\n  - { id: tests, run: npm test }\n",
          summary: "Verify unit tests and FP16 throughput",
          goals: [
            { id: "tests", run: "npm test" },
            {
              id: "speed",
              run: "./bench --fp16",
              metric: "tok_s",
              op: ">=",
              value: 120,
              review: true,
            },
          ],
        },
      },
    });
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.bootstrap?.proposal?.goals?.length, 2);
      assert.equal(parsed.data.bootstrap?.proposal?.goals?.[1]?.review, true);
    }
  });
});
