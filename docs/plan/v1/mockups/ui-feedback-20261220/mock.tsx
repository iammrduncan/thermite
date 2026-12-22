import type * as Api from "../app/api.ts";
import {
  applyMockupAppearance,
  type GoalLayoutMode,
  type ThermyStyle,
  type UiPalette,
  type UiSurfaceStyle,
} from "../brand/index.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";
import type { MockAttempt, MockCampaign, MockControlState } from "./scenarios.ts";

type InitStageToggle = "mirroring" | "preparing" | "baseline" | "ready-midrun";

let activeInitStage: InitStageToggle = "preparing";

function resolveStyle(raw?: string): UiSurfaceStyle {
  if (raw === "glass" || raw === "crisp") return raw;
  return "cozy";
}

function resolveBrand(raw?: string): { palette: UiPalette; thermyStyle: ThermyStyle } {
  switch (raw) {
    case "dracula":
      return { palette: "dracula", thermyStyle: "fx-flame" };
    case "ice-sleek":
      return { palette: "ice-cyan", thermyStyle: "fx-sleek" };
    case "orange":
      return { palette: "warm-orange", thermyStyle: "fx-flame" };
    default:
      return { palette: "oxy-cobalt", thermyStyle: "fx-flame" };
  }
}

function resolveGoalLayout(raw?: string): GoalLayoutMode {
  if (raw === "calm-goals-only" || raw === "before-busy") return raw;
  return "calm-latest5";
}

function readInitStageFromHash(): InitStageToggle | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash || "";
  const qIdx = hash.indexOf("?");
  if (qIdx < 0) return null;
  const sp = new URLSearchParams(hash.slice(qIdx + 1));
  const raw = sp.get("stage");
  if (raw === "mirroring" || raw === "preparing" || raw === "baseline" || raw === "ready-midrun") {
    return raw;
  }
  return null;
}

function isoMinsAgo(mins: number): string {
  return new Date(Date.now() - mins * 60_000).toISOString();
}

function msSecsAgo(secs: number): number {
  return Date.now() - secs * 1000;
}

const GPU_INIT_YAML = `name: gpu-kernel-init
mode: goal
device: cuda
repo: https://github.com/thermite-examples/gpu-kernel-init
editable_paths:
  - kernels/**
  - src/**
runtime:
  image: nvcr.io/nvidia/pytorch:24.10-py3
  mounts:
    - artifact: weights/base-fp16-v2
      target: /models/base
      provider: machinelearning-models
    - artifact: datasets/eval-bench-1k
      target: /data/eval
build: cmake --build build --target kernel_bench -j
check: ctest --test-dir build --output-on-failure
goals:
  - id: g_build_p100
    run: ./build/tests/verify_sm60_kernel
  - id: g_parity
    depends_on: [g_build_p100]
    run: ./build/tests/check_parity --json
    metric: max_rel_err
    op: "<="
    value: 0.001
  - id: g_latency
    depends_on: [g_parity]
    run: ./build/bench/bench_latency --json
    metric: time_ms
    op: "<="
    value: 14.5
`;

function buildGpuInitRun(stageMode: InitStageToggle): Api.RunDetail {
  const startedAt = msSecsAgo(stageMode === "mirroring" ? 18 : stageMode === "preparing" ? 64 : 112);
  const now = Date.now();
  const baseRuntime: NonNullable<Api.RunDetail["runtime"]> = {
    image: "nvcr.io/nvidia/pytorch:24.10-py3",
    mounts: [
      {
        artifact: "weights/base-fp16-v2",
        target: "/models/base",
        provider: "machinelearning-models",
        digest: "sha256:8f2e91c4a0d3b7192f64c8e1d5509a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
      },
      {
        artifact: "datasets/eval-bench-1k",
        target: "/data/eval",
        digest: "sha256:3a91c0f82e441b70d912f55e8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b",
      },
    ],
    tmpfsMb: 512,
    tmpfsExec: false,
    maxProcs: 128,
  };

  if (stageMode === "ready-midrun") {
    const startup: Api.RunStartupState = {
      stage: "ready",
      startedAt,
      updatedAt: now,
      epoch: 1,
      previewStageId: "ready-midrun",
      midRunSyncingLabel:
        "lane-1 worker_preview verifying cached mount sha256:8f2e91c4 (0 attempts yet — stays in workspace)",
    };
    return {
      runId: "run_gpu_init",
      campaignId: "camp_gpu_init",
      campaignName: "gpu-kernel-init",
      mode: "goal",
      status: "running",
      live: false,
      createdAt: isoMinsAgo(4),
      gitOnChampion: "none",
      gitBranch: "thermite/gpu-kernel-init/run_gpu_init",
      attemptsCount: 0,
      promotedCount: 0,
      heldCount: 0,
      invalidCount: 0,
      openNeedsCount: 0,
      assignedMachineName: "gpu-node-01",
      assignedDeviceLabel: "cuda-0 (Tesla P100 16GB)",
      campaignRevision: 1,
      judgeEpoch: 1,
      progressSummary: "0/3 goals met · lane-1 running first worker preview on cuda-0",
      hasRepository: true,
      gitMode: "internal_mirror",
      objective:
        "Port and verify SM60 P100 GEMM kernel with numerical parity <= 0.001 and latency <= 14.5 ms.",
      runtime: baseRuntime,
      runtimeImageDigest:
        "sha256:41a90e2b77d4f8c1902a5b6c7d8e9f0123456789abcdef0123456789abcdef01",
      // Deliberately set runtimePrepare.status = "preparing" to prove Fix (4):
      // because startup.stage === "ready", a mid-run preview job NEVER flips back to prep!
      runtimePrepare: {
        status: "preparing",
        stage: "prepare_artifacts",
        machineId: "gpu-node-01",
        image: "nvcr.io/nvidia/pytorch:24.10-py3",
        imageDigest: "sha256:41a90e2b77d4f8c1902a5b6c7d8e9f0123456789abcdef0123456789abcdef01",
        cacheHit: true,
        startedAt: msSecsAgo(6),
        updatedAt: now,
      },
      config: {
        __startup: startup,
      },
      goalSummary: { met: 0, total: 3, failing: 0, measuring: 1, reviewPending: false },
      goals: [
        {
          id: "g_build_p100",
          status: "building",
          command: "./build/tests/verify_sm60_kernel",
          detail: "lane-1 compiling SM60 candidate preview on gpu-node-01 › cuda-0",
          activeLaneId: "lane-1",
        },
        {
          id: "g_parity",
          status: "unmeasured",
          dependsOn: ["g_build_p100"],
          waitingOnGoalIds: ["g_build_p100"],
          command: "./build/tests/check_parity --json",
          metric: "max_rel_err",
          op: "<=",
          target: 0.001,
        },
        {
          id: "g_latency",
          status: "unmeasured",
          dependsOn: ["g_parity"],
          waitingOnGoalIds: ["g_parity"],
          command: "./build/bench/bench_latency --json",
          metric: "time_ms",
          op: "<=",
          target: 14.5,
        },
      ],
      lanes: [
        {
          laneId: "lane-1",
          status: "active",
          activeJobId: "job_prev_p100_01",
          workingPhase: "previewing",
          activeGoalId: "g_build_p100",
          workerDeviceLabel: "cuda-0",
          judgeDeviceLabel: "cuda-0",
          wipTurns: 1,
          shelvedCount: 0,
        },
      ],
      directives: [],
      queuedIdeasCount: 1,
      activeModel: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      usage: {
        inputTokens: 14_200,
        outputTokens: 2_840,
        cacheReadTokens: 6_400,
        cacheWriteTokens: 1_200,
        calls: 3,
        costUsd: 0.14,
      },
      infraCrashStreak: 0,
      activeCampaignRevision: 1,
      consecutiveFailedAttempts: 0,
    };
  }

  const stageConfig: Record<
    Exclude<InitStageToggle, "ready-midrun">,
    {
      startupStage: Api.RunStartupStage;
      detail: string;
      prepStage: "prepare_artifacts" | "prepare_image" | "allocate_device" | "ready";
      artifacts: NonNullable<Api.RunRuntimePrepareState["artifacts"]>;
      logs: readonly string[];
    }
  > = {
    mirroring: {
      startupStage: "mirroring_repo",
      detail: "Fetching origin/main into internal Git mirror & pinning Judge snapshot",
      prepStage: "prepare_artifacts",
      artifacts: [
        {
          artifact: "weights/base-fp16-v2",
          provider: "machinelearning-models",
          stage: "pending",
          bytesDone: 0,
          bytesTotal: 2_684_354_560,
        },
        {
          artifact: "datasets/eval-bench-1k",
          stage: "pending",
          bytesDone: 0,
          bytesTotal: 314_572_800,
        },
      ],
      logs: [
        "[startup] Reserved machine gpu-node-01 › cuda-0 (NVIDIA Tesla P100 16GB, exclusive)",
        "[startup] Wall proof verified: wall-container (--network=none, rootless podman)",
        "[mirror] Cloning https://github.com/thermite-examples/gpu-kernel-init into Plane-1 mirror...",
        "[mirror] Receiving objects: 68% (412/605), 14.2 MiB | 22.8 MiB/s",
        "[mirror] Resolving judge snapshot tree (read-only outside worker worktrees)...",
      ],
    },
    preparing: {
      startupStage: "preparing_runtime",
      detail: "Staging pinned read-only artifacts & verifying OCI digest",
      prepStage: "prepare_artifacts",
      artifacts: [
        {
          artifact: "weights/base-fp16-v2",
          provider: "machinelearning-models",
          stage: "downloading",
          bytesDone: 1_825_361_100,
          bytesTotal: 2_684_354_560,
          rateBps: 148_500_000,
          detail: "Streaming chunks into runner host cache (/var/lib/thermite/artifacts)",
        },
        {
          artifact: "datasets/eval-bench-1k",
          stage: "cached",
          bytesDone: 314_572_800,
          bytesTotal: 314_572_800,
          digest: "sha256:3a91c0f82e441b70d912f55e8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b",
          detail: "SHA-256 verified from runner host cache",
        },
      ],
      logs: [
        "[startup] Machine gpu-node-01 › cuda-0 leased",
        "[mirror] Mirror synced @ commit 9f42b1c8 · judge snapshot sealed",
        "[prepare_runtime] Checking OCI image nvcr.io/nvidia/pytorch:24.10-py3 -> cache hit (sha256:41a90e2b…ef01)",
        "[prepare_runtime] Artifact datasets/eval-bench-1k verified (300 MiB, cache hit)",
        "[prepare_runtime] Staging weights/base-fp16-v2: 1.70 GiB / 2.50 GiB (141.6 MiB/s)...",
      ],
    },
    baseline: {
      startupStage: "running_baseline",
      detail: "Running initial build + baseline checks on gpu-node-01 › cuda-0",
      prepStage: "ready",
      artifacts: [
        {
          artifact: "weights/base-fp16-v2",
          provider: "machinelearning-models",
          stage: "cached",
          bytesDone: 2_684_354_560,
          bytesTotal: 2_684_354_560,
          digest: "sha256:8f2e91c4a0d3b7192f64c8e1d5509a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
        },
        {
          artifact: "datasets/eval-bench-1k",
          stage: "cached",
          bytesDone: 314_572_800,
          bytesTotal: 314_572_800,
          digest: "sha256:3a91c0f82e441b70d912f55e8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b",
        },
      ],
      logs: [
        "[mirror] Mirror synced @ commit 9f42b1c8 · judge snapshot sealed",
        "[prepare_runtime] OCI image sha256:41a90e2b…ef01 & 2 read-only mounts verified",
        "[wall] Offline container self-test passed (--network=none, tmpfs 512 MiB noexec)",
        "[baseline] Executing build: cmake --build build --target kernel_bench -j",
        "[baseline] [14/18] Building CUDA object kernels/sm60_gemm.cu.o (arch=sm_60)...",
      ],
    },
  };

  const cfg = stageConfig[stageMode];
  const startup: Api.RunStartupState = {
    stage: cfg.startupStage,
    detail: cfg.detail,
    startedAt,
    updatedAt: now,
    epoch: 1,
    previewStageId: stageMode,
    logTail: cfg.logs,
  };
  return {
    runId: "run_gpu_init",
    campaignId: "camp_gpu_init",
    campaignName: "gpu-kernel-init",
    mode: "goal",
    status: "running",
    live: false,
    createdAt: isoMinsAgo(2),
    gitOnChampion: "none",
    gitBranch: "thermite/gpu-kernel-init/run_gpu_init",
    attemptsCount: 0,
    promotedCount: 0,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 0,
    assignedMachineName: "gpu-node-01",
    assignedDeviceLabel: "cuda-0 (Tesla P100 16GB)",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: cfg.detail,
    hasRepository: true,
    gitMode: "internal_mirror",
    objective:
      "Port and verify SM60 P100 GEMM kernel with numerical parity <= 0.001 and latency <= 14.5 ms.",
    runtime: baseRuntime,
    runtimePrepare: {
      status: cfg.prepStage === "ready" ? "ready" : "preparing",
      stage: cfg.prepStage,
      machineId: "gpu-node-01",
      storageTarget: "runner_host",
      image: "nvcr.io/nvidia/pytorch:24.10-py3",
      imageDigest: "sha256:41a90e2b77d4f8c1902a5b6c7d8e9f0123456789abcdef0123456789abcdef01",
      cacheHit: true,
      startedAt,
      updatedAt: now,
      artifacts: cfg.artifacts,
    },
    config: {
      __startup: startup,
    },
    goalSummary: { met: 0, total: 3, failing: 0, measuring: 0, reviewPending: false },
    goals: [
      { id: "g_build_p100", status: "unmeasured", command: "./build/tests/verify_sm60_kernel" },
      {
        id: "g_parity",
        status: "unmeasured",
        dependsOn: ["g_build_p100"],
        waitingOnGoalIds: ["g_build_p100"],
        command: "./build/tests/check_parity --json",
        metric: "max_rel_err",
        op: "<=",
        target: 0.001,
      },
      {
        id: "g_latency",
        status: "unmeasured",
        dependsOn: ["g_parity"],
        waitingOnGoalIds: ["g_parity"],
        command: "./build/bench/bench_latency --json",
        metric: "time_ms",
        op: "<=",
        target: 14.5,
      },
    ],
    lanes: [],
    directives: [],
    queuedIdeasCount: 0,
    activeModel: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };
}

function enrichGoalRun(state: MockControlState) {
  const existing = state.runs.run_goal_cuda;
  if (!existing) return;

  state.runs.run_goal_cuda = {
    ...existing,
    live: true,
    assignedMachineName: "gpu-box-1",
    assignedDeviceLabel: "cuda-0 (Judge) · cuda-1 (Worker)",
    runtime: {
      image: "nvcr.io/nvidia/cuda:12.6.2-devel-ubuntu24.04",
      mounts: [{ artifact: "datasets/fp8-ref-v3", target: "/data/fp8-ref" }],
      tmpfsMb: 512,
      tmpfsExec: false,
      maxProcs: 128,
    },
    runtimeImageDigest:
      "sha256:9c82d14fa30e7710bb2e44c910a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0",
    runtimePrepare: {
      status: "ready",
      stage: "ready",
      machineId: "gpu-box-1",
      image: "nvcr.io/nvidia/cuda:12.6.2-devel-ubuntu24.04",
      imageDigest: "sha256:9c82d14fa30e7710bb2e44c910a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0",
      cacheHit: true,
      startedAt: msSecsAgo(3800),
      updatedAt: msSecsAgo(3720),
    },
    objective:
      "Port and verify FP8 tensor-core GEMM kernel across compile, unit parity, accuracy, and 420 TFLOPS throughput acceptance goals.",
    progressSummary: "2/5 goals met · frontier #8 · lane-1 previewing g_accuracy",
    goalSummary: { met: 2, total: 5, failing: 1, measuring: 0, reviewPending: true },
    goalFrontier: {
      frontierAttemptId: "att_cuda_08",
      frontierStage: "check_ok_partial_goals",
      frontierMetMask: ["g_compile", "g_unit"],
      frontierGeneration: 3,
      wipStreak: 1,
      wipLimit: 3,
      noProgressStreak: 0,
      bestFrontierAttemptId: "att_cuda_08",
      epochBaseCommitRef: "4b19e02c",
    },
    goals: [
      {
        id: "g_compile",
        status: "met",
        command: "cmake --build build --target fp8_gemm",
        detail: "Compiled SM90/SM89 FP8 targets cleanly in 14.2s (0 register spills)",
        lastAttemptId: "att_cuda_08",
      },
      {
        id: "g_unit",
        status: "met",
        dependsOn: ["g_compile"],
        command: "./build/tests/test_fp8_gemm",
        detail: "All 48 unit test cases passed across M/N/K tile shapes",
        lastAttemptId: "att_cuda_08",
      },
      {
        id: "g_accuracy",
        status: "failing",
        dependsOn: ["g_unit"],
        activeLaneId: "lane-1",
        command: "./build/tests/test_accuracy --json",
        metric: "max_rel_err",
        op: "<=",
        target: 0.001,
        actual: 0.0018,
        reviewRequired: true,
        reviewStatus: "pending",
        detail:
          "Epilogue FP8 per-channel scale accumulator drifts on non-multiple-of-128 K slices (max_rel_err=0.0018 vs <= 0.0010 on shape 4096x4096x768; warp 3 reduction missing __syncwarp barrier before shared writeback)",
        lastAttemptId: "att_cuda_08",
      },
      {
        id: "g_throughput",
        status: "failing",
        dependsOn: ["g_unit"],
        command: "./build/bench/bench_fp8 --json",
        metric: "tflops",
        op: ">=",
        target: 420,
        actual: 386.4,
        detail:
          "Measured 386.4 TFLOPS (33.6 short of 420.0 target) — 2-stage pipeline stalls on global TMA weight prefetch",
        lastAttemptId: "att_cuda_07",
      },
      {
        id: "g_review_audit",
        status: "unmeasured",
        dependsOn: ["g_accuracy", "g_throughput"],
        waitingOnGoalIds: ["g_accuracy", "g_throughput"],
        command: "",
        reviewRequired: true,
        reviewStatus: "pending",
        detail: "Automated review panel runs after deterministic goals pass on Judge",
      },
    ],
    lanes: [
      {
        laneId: "lane-1",
        status: "active",
        activeJobId: "job_prev_cuda_12",
        workingPhase: "previewing",
        activeGoalId: "g_accuracy",
        workerDeviceLabel: "cuda-1",
        judgeDeviceLabel: "cuda-0",
        wipCommitRef: "8f3a1c29",
        wipTreeHash: "8f3a1c29d4b1e770",
        wipTurns: 2,
        shelvedCount: 1,
        lastPreview: {
          treeHash: "8f3a1c29d4b1e770",
          commitRef: "8f3a1c29",
          outcome: "invalid",
          matchesWorktree: true,
          deviceLabel: "cuda-1",
          buildPassed: true,
          checkPassed: true,
          passedGoalIds: ["g_compile", "g_unit"],
          failedGoalIds: ["g_accuracy"],
          targetGoalId: "g_accuracy",
          checksPassed: 2,
          checksTotal: 3,
          judgeUntouched: true,
          at: msSecsAgo(45),
        },
      },
    ],
    attemptsCount: 8,
    queuedIdeasCount: 3,
    poolUtilization: {
      activeWorkerLanes: 1,
      workerLanes: 2,
      workerSlotsUsed: 1,
      workerSlotsTotal: 2,
      judgeSlotsUsed: 0,
      judgeSlotsTotal: 1,
    },
  };

  const richAttempts: MockAttempt[] = [
    {
      attemptId: "att_cuda_08",
      runId: "run_goal_cuda",
      laneId: "lane-1",
      commitRef: "9e44b10",
      parentId: "att_cuda_07",
      baseCommitRef: "4b19e02c",
      summary: "Promote FP32 epilogue scaling accumulator to fix K-slice rounding drift",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "2/5 goals met (g_compile, g_unit passed; g_accuracy improved 0.0029 -> 0.0018)",
      createdAt: isoMinsAgo(6),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 31_400,
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6", effort: "high" },
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        { goalId: "g_unit", passed: true, command: "./build/tests/test_fp8_gemm" },
        { goalId: "g_accuracy", passed: false, command: "./build/tests/test_accuracy --json" },
        { goalId: "g_throughput", passed: false, command: "./build/bench/bench_fp8 --json" },
      ],
    },
    {
      attemptId: "att_cuda_07",
      runId: "run_goal_cuda",
      laneId: "lane-2",
      commitRef: "8d31a04",
      parentId: "att_cuda_06",
      baseCommitRef: "4b19e02c",
      summary: "Swizzle 128B shared-memory staging tiles to lift throughput to 386.4 TFLOPS",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "2/5 goals met · throughput 341.2 -> 386.4 TFLOPS (+13.2%)",
      createdAt: isoMinsAgo(17),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 34_900,
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        { goalId: "g_unit", passed: true, command: "./build/tests/test_fp8_gemm" },
        { goalId: "g_accuracy", passed: false, command: "./build/tests/test_accuracy --json" },
        { goalId: "g_throughput", passed: false, command: "./build/bench/bench_fp8 --json" },
      ],
    },
    {
      attemptId: "att_cuda_06",
      runId: "run_goal_cuda",
      laneId: "lane-1",
      commitRef: "7c19e04",
      parentId: "att_cuda_05",
      baseCommitRef: "4b19e02c",
      summary: "Fix warp-group MMA descriptor stride for non-square N=3072 shapes",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "2/5 goals met (g_unit now green across all 48 shapes)",
      createdAt: isoMinsAgo(31),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 28_600,
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        { goalId: "g_unit", passed: true, command: "./build/tests/test_fp8_gemm" },
        { goalId: "g_accuracy", passed: false, command: "./build/tests/test_accuracy --json" },
      ],
    },
    {
      attemptId: "att_cuda_05",
      runId: "run_goal_cuda",
      laneId: "lane-2",
      commitRef: "6b04d81",
      parentId: "att_cuda_04",
      baseCommitRef: "4b19e02c",
      summary: "Try 4-stage async cp.async.bulk K-loop prefetch",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      verdictSummary: "Shared memory footprint exceeded 228 KiB per SM on PTX link",
      createdAt: isoMinsAgo(48),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 22_100,
      model: { providerId: "prov_openai", modelId: "gpt-5.2" },
      goalChecks: [
        { goalId: "g_compile", passed: false, command: "cmake --build build --target fp8_gemm" },
      ],
    },
    {
      attemptId: "att_cuda_04",
      runId: "run_goal_cuda",
      laneId: "lane-1",
      commitRef: "5e10b22",
      parentId: "att_cuda_03",
      baseCommitRef: "4b19e02c",
      summary: "Pack per-channel FP8 scale vectors into constant memory bank",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "1/5 goals met (g_compile passed; g_unit failed on 3 edge shapes)",
      createdAt: isoMinsAgo(64),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 27_300,
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        { goalId: "g_unit", passed: false, command: "./build/tests/test_fp8_gemm" },
      ],
    },
    {
      attemptId: "att_cuda_03",
      runId: "run_goal_cuda",
      laneId: "lane-1",
      commitRef: "4a88f10",
      parentId: "att_cuda_02",
      baseCommitRef: "4b19e02c",
      summary: "Wire CMake SM90a architecture flags and FP8 header guards",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "1/5 goals met (g_compile green)",
      createdAt: isoMinsAgo(81),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 25_000,
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
      ],
    },
    {
      attemptId: "att_cuda_02",
      runId: "run_goal_cuda",
      laneId: "lane-2",
      commitRef: "3d77c01",
      baseCommitRef: "4b19e02c",
      summary: "Initial FP8 E4M3 tile loader prototype",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      verdictSummary: "nvcc error: identifier __nv_fp8x4_e4m3 undefined without cuda_fp8.h",
      createdAt: isoMinsAgo(96),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 14_200,
      model: { providerId: "prov_openai", modelId: "gpt-5.2" },
    },
    {
      attemptId: "att_cuda_01",
      runId: "run_goal_cuda",
      laneId: "lane-1",
      commitRef: "2c50a90",
      baseCommitRef: "4b19e02c",
      summary: "Baseline verification scaffold for FP8 GEMM port",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      verdictSummary: "0/5 goals met on initial baseline scaffold",
      createdAt: isoMinsAgo(112),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 19_800,
      model: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
    },
  ];
  state.attemptsByRun.run_goal_cuda = richAttempts;

  const sampleDiffText = `diff --git a/kernels/fp8_gemm.cu b/kernels/fp8_gemm.cu
index 8d31a04..9e44b10 100644
--- a/kernels/fp8_gemm.cu
+++ b/kernels/fp8_gemm.cu
@@ -184,9 +184,11 @@ __device__ inline void epilogue_store_tile(
   const float scale = row_scales[row] * col_scales[col];
-  __half acc_out = __float2half_rn(accum * scale);
+  // Keep epilogue accumulation in FP32 across K-slices before final cast
+  const float scaled = fmaf(accum, scale, 0.0f);
+  __syncwarp();
+  __half acc_out = __float2half_rn(scaled);
   out[row * ldc + col] = acc_out;
 }`;
  for (const att of richAttempts) {
    if (!state.diffsByAttempt[att.attemptId]) {
      state.diffsByAttempt[att.attemptId] = {
        attemptId: att.attemptId,
        runId: "run_goal_cuda",
        commitRef: att.commitRef ?? "9e44b10",
        parentRef: att.parentId ?? "8d31a04",
        parentCommitRef: att.baseCommitRef ?? "8d31a04",
        files: ["kernels/fp8_gemm.cu"],
        diffText: sampleDiffText,
      };
    }
  }
}

function seedPhaseState(state: MockControlState, initStage: InitStageToggle) {
  // Remove remote plugin uiEntry URLs not hosted by the static mockup server so console stays 100% clean.
  for (const p of state.plugins) {
    if (typeof p.uiEntry === "string" && p.uiEntry.startsWith("/v1/plugins/")) {
      delete p.uiEntry;
    }
  }

  enrichGoalRun(state);

  const gpuInitRun = buildGpuInitRun(initStage);
  state.runs.run_gpu_init = gpuInitRun;
  state.runYaml.run_gpu_init = GPU_INIT_YAML;
  state.attemptsByRun.run_gpu_init = [];

  const gpuCamp: MockCampaign = {
    campaignId: "camp_gpu_init",
    name: "gpu-kernel-init",
    mode: "goal",
    repoUrl: "https://github.com/thermite-examples/gpu-kernel-init",
    createdAt: gpuInitRun.createdAt,
  };
  if (!state.campaigns.some((c) => c.campaignId === gpuCamp.campaignId)) {
    state.campaigns.unshift(gpuCamp);
  }
}

const phaseMock: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    const uiStyle = resolveStyle(toggles.style);
    const { palette, thermyStyle } = resolveBrand(toggles.brand);
    const goalLayout = resolveGoalLayout(toggles.goalLayout);
    const hashStage = readInitStageFromHash();
    if (hashStage) activeInitStage = hashStage;
    applyMockupAppearance({ uiStyle, palette, thermyStyle, goalLayout });

    let seededKey = "";
    return [
      (ctx) => {
        const key = `${ctx.state.scenario}:${activeInitStage}`;
        if (seededKey !== key || !ctx.state.runs.run_gpu_init) {
          seedPhaseState(ctx.state, activeInitStage);
          seededKey = key;
        }
        return null;
      },
    ];
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    const uiStyle = resolveStyle(ctx.toggles.style);
    const { palette, thermyStyle } = resolveBrand(ctx.toggles.brand);
    const goalLayout = resolveGoalLayout(ctx.toggles.goalLayout);
    const hashStage = readInitStageFromHash();
    if (hashStage) activeInitStage = hashStage;

    applyMockupAppearance({ uiStyle, palette, thermyStyle, goalLayout });
    seedPhaseState(ctx.controller.getState(), activeInitStage);
    window.dispatchEvent(new CustomEvent("thermite:runs-changed"));

    const onStageEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ stage?: InitStageToggle }>).detail;
      const next = detail?.stage;
      if (
        next === "mirroring" ||
        next === "preparing" ||
        next === "baseline" ||
        next === "ready-midrun"
      ) {
        activeInitStage = next;
        seedPhaseState(ctx.controller.getState(), activeInitStage);
        window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
      }
    };
    window.addEventListener("thermite:mockup-init-stage", onStageEvent);

    return () => {
      window.removeEventListener("thermite:mockup-init-stage", onStageEvent);
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    activeInitStage = "preparing";
    seedPhaseState(ctx.controller.getState(), activeInitStage);
    window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
  },
};

export default phaseMock;
