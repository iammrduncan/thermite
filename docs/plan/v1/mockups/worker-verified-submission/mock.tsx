import type * as Api from "../app/api.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";
import type { MockAttempt, MockCampaign, MockMachine, MockNeed } from "./scenarios.ts";

type LaneStateToggle = "working" | "ready" | "blocked";

type ExtendedRunDetail = Record<string, unknown> & {
  runId: string;
  campaignId: string;
  campaignName?: string;
  mode: string;
  status: string;
  openNeedsCount: number;
  lanes?: Api.RunLaneDetail[];
  goals?: Api.GoalProgressWithDeps[];
};

type ExtendedNeed = MockNeed & {
  blocker?: Api.NeedBlockerDetail;
};

let currentLaneState: LaneStateToggle = "working";

function resolveLaneState(toggles: Readonly<Record<string, string>>): LaneStateToggle {
  const raw = toggles.laneState;
  if (raw === "ready" || raw === "blocked") return raw;
  return "working";
}

function isoMinsAgo(minsAgo: number): string {
  return new Date(Date.now() - minsAgo * 60_000).toISOString();
}

function msMinsAgo(minsAgo: number): number {
  return Date.now() - minsAgo * 60_000;
}

const SM90_GOAL_YAML = `name: sm90-kernel-qual
mode: goal
device: cuda
repo: https://github.com/thermite-examples/sm90-kernel-qual
editable_paths:
  - kernels/**
  - include/**
build: cmake --build build --target sm90_kernels -j
check: ctest --test-dir build --output-on-failure
goals:
  - id: build-sm90
    run: ./build/tests/verify_sm90_ptx
  - id: smoke-short
    depends_on: [build-sm90]
    run: ./build/tests/smoke_short --seq-len 512
  - id: throughput-medium
    depends_on: [smoke-short]
    run: ./build/bench/bench_medium --json
    metric: tflops
    op: ">="
    value: 420
  - id: context-long
    depends_on: [smoke-short]
    run: ./build/tests/verify_long_context --seq-len 32768 --json
    metric: max_rel_err
    op: "<="
    value: 0.001
  - id: receipts-audit
    depends_on: [throughput-medium, context-long]
    review: true
`;

const FP8_HC_YAML = `name: cuda-fp8-gemm
mode: hill_climb
device: cuda
repo: https://github.com/thermite-examples/cuda-fp8-gemm
editable_paths:
  - kernels/fp8_gemm.cu
  - include/epilogue.cuh
build: cmake --build build --target fp8_gemm -j
check: ./build/tests/test_fp8_gemm --verify
run: ./build/bench/bench_fp8_gemm --json
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_rel_err
    op: "<="
    value: 0.001
`;

function buildGpuBoxMachine(): MockMachine {
  return {
    machineId: "m_gpu_box_1",
    name: "gpu-box-1",
    status: "online",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    degraded: false,
    infraCrashStreak: 0,
    transport: "Direct LAN",
    wallDetail: "container wall selfTest verified (--network=none)",
    wallProofDigest: "4d9a2b10c8e73a1f94b61c2e77a3f09812d4b6e801a9c3f4e21b7d88a1c0e94f",
    lastHeartbeatAt: isoMinsAgo(0),
    activeJobs: ["job_prev_sm90_07", "job_hc_fp8_14"],
    devices: [
      {
        id: "cuda-0",
        kind: "cuda",
        name: "NVIDIA H100 80GB (Judge · exclusive)",
        memoryBytes: 85_899_345_920,
        capabilities: ["cuda", "gpu", "sm90"],
      },
      {
        id: "cuda-1",
        kind: "cuda",
        name: "NVIDIA H100 80GB (Worker · Lab Bench)",
        memoryBytes: 85_899_345_920,
        capabilities: ["cuda", "gpu", "sm90"],
      },
    ],
    telemetry: [
      {
        id: "cuda-0",
        utilizationPct: 8,
        memoryUsedBytes: 2_400_000_000,
        memoryFreeBytes: 83_499_345_920,
        temperatureC: 41,
        allocatedMilliShare: 1000,
        activeSlots: 1,
        isolationMode: "exclusive",
        drained: false,
      },
      {
        id: "cuda-1",
        utilizationPct: 84,
        memoryUsedBytes: 31_200_000_000,
        memoryFreeBytes: 54_699_345_920,
        temperatureC: 67,
        allocatedMilliShare: 1000,
        activeSlots: 1,
        isolationMode: "exclusive",
        drained: false,
      },
    ],
  };
}

function buildGoalRun(
  runId: string,
  campaignId: string,
  campaignName: string,
  stateMode: LaneStateToggle,
): ExtendedRunDetail {
  const isReady = stateMode === "ready";
  const isBlocked = stateMode === "blocked";

  const lane: Api.RunLaneDetail = isBlocked
    ? {
        laneId: "lane-1",
        status: "paused",
        workingPhase: "blocked",
        activeGoalId: "smoke-short",
        workerDeviceLabel: "cuda-1",
        judgeDeviceLabel: "cuda-0",
        wipCommitRef: "7e41b0c2",
        wipTreeHash: "8f3a1c29d4b1e770",
        wipTurns: 2,
        shelvedCount: 0,
        noSubmitTurns: 2,
        blockedNeedId: runId === "run_goal_blocked" ? "need_blocker_tok_01" : "need_blocker_sm90_01",
        blockedGoalId: "smoke-short",
        blockedReason:
          "Blocked on smoke-short (missing_asset: /models/tokenizer/tokenizer.json) · 0 Judge jobs wasted — awaiting operator decision above",
      }
    : isReady
      ? {
          laneId: "lane-1",
          status: "active",
          activeJobId: "job_judge_sm90_05",
          workingPhase: "ready",
          activeGoalId: "smoke-short",
          workerDeviceLabel: "cuda-1",
          judgeDeviceLabel: "cuda-0",
          wipCommitRef: "9c4e21af",
          wipTreeHash: "9c4e21af7021c844",
          wipTurns: 2,
          shelvedCount: 1,
          noSubmitTurns: 0,
          lastPreview: {
            treeHash: "9c4e21af7021c844",
            commitRef: "9c4e21af",
            outcome: "ok",
            matchesWorktree: true,
            deviceLabel: "cuda-1",
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: ["smoke-short"],
            failedGoalIds: [],
            targetGoalId: "smoke-short",
            checksPassed: 3,
            checksTotal: 3,
            judgeLabel: "cuda-0",
            judgeUntouched: false,
            at: msMinsAgo(1),
          },
        }
      : {
          laneId: "lane-1",
          status: "active",
          activeJobId: "job_prev_sm90_07",
          workingPhase: "previewing",
          activeGoalId: "smoke-short",
          workerDeviceLabel: "cuda-1",
          judgeDeviceLabel: "cuda-0",
          wipCommitRef: "8f3a1c29",
          wipTreeHash: "8f3a1c29d4b1e770",
          wipTurns: 2,
          shelvedCount: 1,
          noSubmitTurns: 2,
          lastPreview: {
            treeHash: "8f3a1c29d4b1e770",
            commitRef: "8f3a1c29",
            outcome: "invalid",
            matchesWorktree: true,
            deviceLabel: "cuda-1",
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: [],
            failedGoalIds: ["smoke-short"],
            targetGoalId: "smoke-short",
            checksPassed: 2,
            checksTotal: 3,
            judgeUntouched: true,
            at: msMinsAgo(2),
          },
        };

  const goals: Api.GoalProgressWithDeps[] = [
    {
      id: "build-sm90",
      status: "met",
      kind: "deterministic",
      command: "./build/tests/verify_sm90_ptx",
      detail: "Compiled SM90 fp8 kernels cleanly in 18.4s (ptxas 0 spills)",
      lastAttemptId: `${runId}_att_04`,
    },
    {
      id: "smoke-short",
      status: isBlocked ? "failing" : isReady ? "measuring" : "failing",
      kind: "deterministic",
      dependsOn: ["build-sm90"],
      activeLaneId: "lane-1",
      ...(isBlocked
        ? {
            blockedByNeedId:
              runId === "run_goal_blocked" ? "need_blocker_tok_01" : "need_blocker_sm90_01",
          }
        : {}),
      command: "./build/tests/smoke_short --seq-len 512",
      detail: isBlocked
        ? "Missing pinned tokenizer asset on gpu-box-1 › cuda-1 — escalated via escalate_blocker (0 Judge jobs wasted)"
        : isReady
          ? "Worker preview 3/3 checks passed on cuda-1 (tree 9c4e21a) → submitting to Judge cuda-0"
          : "Worker preview on cuda-1: build ✓ · check ✓ · smoke-short ✗ (epilogue barrier mismatch on warp 3)",
      lastAttemptId: `${runId}_att_04`,
    },
    {
      id: "throughput-medium",
      status: "unmeasured",
      kind: "deterministic",
      dependsOn: ["smoke-short"],
      waitingOnGoalIds: ["smoke-short"],
      command: "./build/bench/bench_medium --json",
      metric: "tflops",
      op: ">=",
      target: 420,
      detail: "Unlocks automatically once smoke-short is Judge-verified on frontier",
    },
    {
      id: "context-long",
      status: "unmeasured",
      kind: "deterministic",
      dependsOn: ["smoke-short"],
      waitingOnGoalIds: ["smoke-short"],
      command: "./build/tests/verify_long_context --seq-len 32768 --json",
      metric: "max_rel_err",
      op: "<=",
      target: 0.001,
      detail: "Unlocks automatically once smoke-short is Judge-verified on frontier",
    },
    {
      id: "receipts-audit",
      status: "unmeasured",
      kind: "hybrid",
      dependsOn: ["throughput-medium", "context-long"],
      waitingOnGoalIds: ["throughput-medium", "context-long"],
      command: "",
      reviewRequired: true,
      reviewStatus: "pending",
      detail: "Review panel runs only after all deterministic prerequisite goals pass on Judge",
    },
  ];

  return {
    runId,
    campaignId,
    campaignName,
    mode: "goal",
    status: "running",
    live: false,
    createdAt: isoMinsAgo(95),
    gitOnChampion: "push",
    gitBranch: `thermite/${campaignName}/${runId}`,
    attemptsCount: 4,
    promotedCount: 0,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: isBlocked ? 1 : 0,
    assignedMachineName: "gpu-box-1",
    assignedDeviceLabel: "cuda-0 (Judge) · cuda-1 (Worker)",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: isBlocked
      ? "1/5 goals met · lane-1 blocked on smoke-short (0 Judge jobs wasted)"
      : isReady
        ? "1/5 goals met · lane-1 tree 9c4e21a verified → submitting to Judge cuda-0"
        : "1/5 goals met · lane-1 previewing smoke-short on cuda-1 (Judge untouched)",
    hasRepository: true,
    gitMode: "internal_mirror",
    objective:
      "Qualify SM90 FP8 kernel pipeline in dependency order: verify build-sm90 -> smoke-short -> throughput-medium & context-long -> receipts-audit.",
    goalSummary: {
      met: 1,
      total: 5,
      failing: isReady ? 0 : 1,
      measuring: isReady ? 1 : 0,
      reviewPending: true,
    },
    goals,
    goalFrontier: {
      frontierAttemptId: `${runId}_att_04`,
      frontierStage: "check_ok_partial_goals",
      frontierMetMask: ["build-sm90"],
      frontierGeneration: 2,
      wipStreak: 0,
      wipLimit: 3,
      noProgressStreak: 0,
      bestFrontierAttemptId: `${runId}_att_04`,
      epochBaseCommitRef: "4b19e02",
    },
    lanes: [lane],
    directives: [
      {
        id: "dir_sm90_01",
        kind: "focus",
        instruction:
          "Verify smoke-short cleanly on cuda-1 with run_experiment before calling submit_attempt.",
        laneId: "lane-1",
        sourceRole: "owner",
        createdAt: msMinsAgo(25),
      },
    ],
    queuedIdeasCount: 2,
    teacherIntervalMs: 3_600_000,
    poolUtilization: {
      activeWorkerLanes: isBlocked ? 0 : 1,
      workerLanes: 1,
      workerSlotsUsed: isBlocked ? 0 : 1,
      workerSlotsTotal: 1,
      judgeSlotsUsed: isReady ? 1 : 0,
      judgeSlotsTotal: 1,
    },
    config: {
      models: {
        worker: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
        teacher: { providerId: "prov_openai", modelId: "gpt-5.2" },
        reviewer: { providerId: "prov_anthropic", modelId: "claude-opus-4-6" },
      },
      parallelism: {
        workerLanes: 1,
        judgeConcurrency: 1,
        laneSubmitPolicy: "await_verdict",
        submissionGate: "verified_preview",
      },
    },
    activeModel: {
      providerId: "prov_anthropic",
      modelId: "claude-sonnet-4-6",
    },
    usage: {
      inputTokens: 118_400,
      outputTokens: 19_200,
      cacheReadTokens: 74_800,
      cacheWriteTokens: 8_900,
      reasoningTokens: 9_100,
      costUsd: 1.12,
      calls: 19,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };
}

function buildGoalAttempts(runId: string): MockAttempt[] {
  return [
    {
      attemptId: `${runId}_att_04`,
      runId,
      laneId: "lane-1",
      commitRef: "7c19e04",
      parentId: `${runId}_att_03`,
      baseCommitRef: "4b19e02",
      summary: "Fix SM90 WGMMA descriptor alignment for build-sm90 verification",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary:
        "Judge cuda-0 confirmed 1/5 goals met (build-sm90 passed; smoke-short unlocked next)",
      createdAt: isoMinsAgo(18),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 34_200,
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      targetGoalIds: ["build-sm90"],
      goalChecks: [
        { goalId: "build-sm90", passed: true, command: "./build/tests/verify_sm90_ptx" },
        {
          goalId: "smoke-short",
          passed: false,
          command: "./build/tests/smoke_short --seq-len 512",
        },
      ],
    },
    {
      attemptId: `${runId}_att_03`,
      runId,
      laneId: "lane-1",
      commitRef: "5e10b22",
      baseCommitRef: "4b19e02",
      summary: "Enable SM90 async TMA load headers and CMake target wiring",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      verdictSummary: "build-sm90 PTX register bound exceeded (172 > 168 max regs)",
      createdAt: isoMinsAgo(42),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 29_500,
      isFrontier: false,
      frontierStage: "build_ok_check_fail",
      targetGoalIds: ["build-sm90"],
    },
  ];
}

function buildHillClimbRun(stateMode: LaneStateToggle): ExtendedRunDetail {
  const isPreviewOnly = stateMode === "working";
  const lane: Api.RunLaneDetail = {
    laneId: "lane-1",
    status: "active",
    activeJobId: isPreviewOnly ? "job_prev_fp8_18" : "job_judge_fp8_15",
    workingPhase: isPreviewOnly ? "ready" : "awaiting_verdict",
    workerDeviceLabel: "cuda-1",
    judgeDeviceLabel: "cuda-0",
    wipCommitRef: "4e91b0a3",
    wipTreeHash: "4e91b0a3c812f90e",
    wipTurns: 3,
    shelvedCount: 2,
    noSubmitTurns: 0,
    lastPreview: {
      treeHash: "4e91b0a3c812f90e",
      commitRef: "4e91b0a3",
      outcome: "ok",
      matchesWorktree: true,
      deviceLabel: "cuda-1",
      buildPassed: true,
      checkPassed: true,
      guardsOk: true,
      baselinePrimary: 41.2,
      primary: 37.8,
      relativeDeltaPct: 8.3,
      metricUnit: "ms",
      metricDirection: "min",
      judgeLabel: "cuda-0",
      judgeUntouched: false,
      at: msMinsAgo(1),
    },
    recentShelved: [
      {
        seq: 2,
        ref: "shelved/lane-1/002",
        primary: 44.9,
        baselinePrimary: 41.2,
        relativeDeltaPct: -9.0,
        metricSummary: "44.9 ms (+9.0%)",
        deviceLabel: "cuda-1",
        reason: "4-stage K-loop unroll spilled 32B/thread — shelved on worker",
        at: msMinsAgo(7),
      },
    ],
  };

  return {
    runId: "run_hc_fp8",
    campaignId: "camp_hc_fp8",
    campaignName: "cuda-fp8-gemm",
    mode: "hill_climb",
    status: "running",
    live: false,
    createdAt: isoMinsAgo(160),
    metricName: "time_ms",
    metricDirection: "min",
    gitOnChampion: "push",
    gitBranch: "thermite/cuda-fp8-gemm/run_hc_fp8",
    attemptsCount: 6,
    promotedCount: 4,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 0,
    baselineMetric: 52.4,
    championMetric: 41.2,
    championDeltaPct: 21.4,
    sparkline: [52.4, 48.6, 45.8, 43.9, 41.2],
    championAttemptId: "att_fp8_06",
    assignedMachineName: "gpu-box-1",
    assignedDeviceLabel: "cuda-0 (Judge) · cuda-1 (Worker)",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary:
      "41.2 ms (-21.4% vs 52.4 ms baseline) · lane-1 verified 37.8 ms (-8.3%) on cuda-1 → Judge cuda-0",
    hasRepository: true,
    gitMode: "remote_push",
    guards: [{ metric: "max_rel_err", op: "<=", value: 0.001, label: "max_rel_err" }],
    secondaryMetrics: [{ metric: "tflops", label: "Throughput", unit: "tflops" }],
    lanes: [lane],
    directives: [],
    queuedIdeasCount: 2,
    teacherIntervalMs: 3_600_000,
    poolUtilization: {
      activeWorkerLanes: 1,
      workerLanes: 1,
      workerSlotsUsed: 1,
      workerSlotsTotal: 1,
      judgeSlotsUsed: 1,
      judgeSlotsTotal: 1,
    },
    config: {
      models: {
        worker: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
        teacher: { providerId: "prov_openai", modelId: "gpt-5.2" },
      },
      parallelism: {
        workerLanes: 1,
        judgeConcurrency: 1,
        submissionGate: "verified_preview",
        workerMaxRegressionPct: 0.05,
      },
    },
    activeModel: {
      providerId: "prov_anthropic",
      modelId: "claude-sonnet-4-6",
    },
    usage: {
      inputTokens: 162_800,
      outputTokens: 28_400,
      cacheReadTokens: 98_200,
      cacheWriteTokens: 11_400,
      costUsd: 1.54,
      calls: 26,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };
}

function buildHillClimbAttempts(): MockAttempt[] {
  return [
    {
      attemptId: "att_fp8_06",
      runId: "run_hc_fp8",
      laneId: "lane-1",
      commitRef: "a91c4e0",
      parentId: "att_fp8_05",
      baseCommitRef: "8d3b211",
      summary: "Swizzle 128B shared-memory FP8 staging tiles to remove bank conflicts",
      status: "promoted",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 43.9,
      candidatePrimary: 41.2,
      metricDelta: 6.2,
      verdictSummary: "Judge cuda-0 paired A/B confirmed 43.9 -> 41.2 ms (-6.2%, p=0.0008)",
      createdAt: isoMinsAgo(16),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 42_100,
      extraMetrics: { max_rel_err: 0.00038, tflops: 418.4 },
    },
    {
      attemptId: "att_fp8_05",
      runId: "run_hc_fp8",
      laneId: "lane-1",
      commitRef: "8d3b211",
      parentId: "att_fp8_04",
      baseCommitRef: "7a0e192",
      summary: "Vectorize 128-bit epilogue FP8 stores with async cp.async.bulk",
      status: "promoted",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 45.8,
      candidatePrimary: 43.9,
      metricDelta: 4.1,
      verdictSummary: "Judge cuda-0 paired A/B confirmed 45.8 -> 43.9 ms (-4.1%, p=0.0021)",
      createdAt: isoMinsAgo(41),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 39_800,
      extraMetrics: { max_rel_err: 0.00041, tflops: 392.1 },
    },
    {
      attemptId: "att_fp8_04",
      runId: "run_hc_fp8",
      laneId: "lane-1",
      commitRef: "7a0e192",
      parentId: "att_fp8_03",
      baseCommitRef: "61f9d04",
      summary: "Overlap TMA weight prefetch with MMA warp-group execute",
      status: "promoted",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 48.6,
      candidatePrimary: 45.8,
      metricDelta: 5.8,
      verdictSummary: "Judge cuda-0 paired A/B confirmed 48.6 -> 45.8 ms (-5.8%, p=0.0014)",
      createdAt: isoMinsAgo(68),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 41_400,
      extraMetrics: { max_rel_err: 0.00044, tflops: 375.8 },
    },
    {
      attemptId: "att_fp8_03",
      runId: "run_hc_fp8",
      laneId: "lane-1",
      commitRef: "61f9d04",
      baseCommitRef: "42a0c18",
      summary: "Pack FP8 per-channel scale factors into constant cache",
      status: "promoted",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 52.4,
      candidatePrimary: 48.6,
      metricDelta: 7.3,
      verdictSummary: "Judge cuda-0 paired A/B confirmed 52.4 -> 48.6 ms (-7.3%, p=0.0004)",
      createdAt: isoMinsAgo(102),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 38_900,
      extraMetrics: { max_rel_err: 0.00042, tflops: 354.2 },
    },
  ];
}

function buildBlockerNeed(needId: string, runId: string): ExtendedNeed {
  return {
    needId,
    runId,
    kind: "worker_blocked",
    summary:
      "Missing pinned tokenizer asset (/models/tokenizer/tokenizer.json) required by smoke-short on gpu-box-1.",
    status: "open",
    blocker: {
      category: "missing_asset",
      laneId: "lane-1",
      goalId: "smoke-short",
      deviceLabel: "gpu-box-1 › cuda-1",
      evidence:
        "FileNotFoundError: /models/tokenizer/tokenizer.json (reproduced on cuda-1 worker_preview; path is read-only mount outside editable_paths)",
      judgeJobsWasted: 0,
      alternateGoalIds: ["throughput-medium"],
    },
  };
}

function buildLiveSnapshotEntries(
  runId: string,
  stateMode: LaneStateToggle,
): ReadonlyArray<Record<string, unknown>> {
  const baseAt = Date.now() - 90_000;
  const sub = `t.run.${runId}.live.lane.lane-1.harness`;

  if (runId === "run_goal_blocked" || (runId === "run_goal_sm90" && stateMode === "blocked")) {
    return [
      {
        seq: 1,
        subject: sub,
        at: baseAt,
        data: {
          type: "reasoning_delta",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          delta:
            "smoke-short failed immediately inside container mount check. Checking whether /models/tokenizer/tokenizer.json exists before writing edits.",
        },
      },
      {
        seq: 2,
        subject: sub,
        at: baseAt + 1_200,
        data: {
          type: "tool_start",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_1",
          name: "checkpoint_wip",
          input: { summary: "Add diagnostic guard around tokenizer path loader for smoke-short" },
        },
      },
      {
        seq: 3,
        subject: sub,
        at: baseAt + 1_650,
        data: {
          type: "tool_end",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_1",
          name: "checkpoint_wip",
          ok: true,
          durationMs: 450,
          output: JSON.stringify(
            {
              ok: true,
              wipRef: `refs/thermite/runs/${runId}/draft/lane-1`,
              treeHash: "8f3a1c29d4b1e770",
              wipTurns: 2,
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 4,
        subject: sub,
        at: baseAt + 2_400,
        data: {
          type: "tool_start",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_2",
          name: "run_experiment",
          input: { goalIds: ["smoke-short"], check: true, device: "cuda-1" },
        },
      },
      {
        seq: 5,
        subject: sub,
        at: baseAt + 16_200,
        data: {
          type: "tool_end",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_2",
          name: "run_experiment",
          isError: true,
          durationMs: 13_800,
          output: JSON.stringify(
            {
              advisory: true,
              device: "gpu-box-1 › cuda-1",
              treeHash: "8f3a1c29d4b1e770",
              buildPassed: true,
              checkPassed: true,
              failedGoalIds: ["smoke-short"],
              error:
                "FileNotFoundError: /models/tokenizer/tokenizer.json (read-only mount missing pinned tokenizer asset)",
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 6,
        subject: sub,
        at: baseAt + 17_400,
        data: {
          type: "tool_start",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_3",
          name: "escalate_blocker",
          input: {
            category: "missing_asset",
            goalId: "smoke-short",
            summary:
              "Missing pinned tokenizer asset (/models/tokenizer/tokenizer.json) required by smoke-short on gpu-box-1.",
            evidence:
              "FileNotFoundError: /models/tokenizer/tokenizer.json inside --network=none worker_preview container",
          },
        },
      },
      {
        seq: 7,
        subject: sub,
        at: baseAt + 17_720,
        data: {
          type: "tool_end",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          callId: "tc_blk_3",
          name: "escalate_blocker",
          ok: true,
          durationMs: 320,
          output: JSON.stringify(
            {
              ok: true,
              needId: runId === "run_goal_blocked" ? "need_blocker_tok_01" : "need_blocker_sm90_01",
              kind: "worker_blocked",
              lanePaused: true,
              judgeJobsUsed: 0,
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 8,
        subject: sub,
        at: baseAt + 18_100,
        data: {
          type: "text_delta",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          delta:
            "Escalated missing pinned tokenizer asset for `smoke-short` to the operator via `escalate_blocker`. WIP stays preserved on `draft/lane-1` with **0 Judge jobs wasted** while awaiting resolution.",
        },
      },
      {
        seq: 9,
        subject: sub,
        at: baseAt + 18_300,
        data: {
          type: "model_usage",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          usage: {
            modelId: "claude-sonnet-4-6",
            inputTokens: 9_420,
            outputTokens: 640,
            cacheReadTokens: 6_800,
            costUsd: 0.024,
            calls: 2,
          },
        },
      },
      {
        seq: 10,
        subject: sub,
        at: baseAt + 18_500,
        data: {
          type: "turn_end",
          sessionId: `sess_${runId}_1`,
          laneId: "lane-1",
          role: "worker",
          stopReason: "end_turn",
        },
      },
    ];
  }

  if (runId === "run_hc_fp8") {
    return [
      {
        seq: 1,
        subject: sub,
        at: baseAt,
        data: {
          type: "reasoning_delta",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          delta:
            "Testing 4-stage K-loop unroll on worker device cuda-1 against cached worker baseline (41.2 ms) before touching Judge cuda-0.",
        },
      },
      {
        seq: 2,
        subject: sub,
        at: baseAt + 1_100,
        data: {
          type: "tool_start",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_1",
          name: "run_experiment",
          input: { device: "cuda-1", summary: "4-stage K-loop unroll preview" },
        },
      },
      {
        seq: 3,
        subject: sub,
        at: baseAt + 19_400,
        data: {
          type: "tool_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_1",
          name: "run_experiment",
          ok: true,
          durationMs: 18_300,
          output: JSON.stringify(
            {
              advisory: true,
              device: "gpu-box-1 › cuda-1",
              treeHash: "2d7c410b9e14a001",
              buildPassed: true,
              checkPassed: true,
              guardsOk: true,
              workerBaselinePrimary: 41.2,
              primary: 44.9,
              relativeDeltaPct: -9.0,
              note: "Regression (+9.0% slower) vs worker baseline 41.2 ms — register spills observed.",
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 4,
        subject: sub,
        at: baseAt + 20_200,
        data: {
          type: "tool_start",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_2",
          name: "discard_wip",
          input: { reason: "4-stage K-loop unroll regressed to 44.9 ms (+9.0%) due to register spills" },
        },
      },
      {
        seq: 5,
        subject: sub,
        at: baseAt + 20_580,
        data: {
          type: "tool_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_2",
          name: "discard_wip",
          ok: true,
          durationMs: 380,
          output: JSON.stringify(
            {
              ok: true,
              shelvedRef: "refs/thermite/runs/run_hc_fp8/shelved/lane-1/002",
              resetToCommitRef: "a91c4e0",
              judgeJobsUsed: 0,
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 6,
        subject: sub,
        at: baseAt + 24_800,
        data: {
          type: "tool_start",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_3",
          name: "checkpoint_wip",
          input: { summary: "Fuse FP8 scale multiply into warp-specialized epilogue" },
        },
      },
      {
        seq: 7,
        subject: sub,
        at: baseAt + 25_190,
        data: {
          type: "tool_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_3",
          name: "checkpoint_wip",
          ok: true,
          durationMs: 390,
          output: JSON.stringify(
            {
              ok: true,
              wipRef: "refs/thermite/runs/run_hc_fp8/draft/lane-1",
              treeHash: "4e91b0a3c812f90e",
              wipTurns: 3,
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 8,
        subject: sub,
        at: baseAt + 26_000,
        data: {
          type: "tool_start",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_4",
          name: "run_experiment",
          input: { device: "cuda-1", summary: "Verify fused FP8 scale epilogue" },
        },
      },
      {
        seq: 9,
        subject: sub,
        at: baseAt + 43_200,
        data: {
          type: "tool_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_4",
          name: "run_experiment",
          ok: true,
          durationMs: 17_200,
          output: JSON.stringify(
            {
              advisory: true,
              device: "gpu-box-1 › cuda-1",
              treeHash: "4e91b0a3c812f90e",
              buildPassed: true,
              checkPassed: true,
              guardsOk: true,
              workerBaselinePrimary: 41.2,
              primary: 37.8,
              relativeDeltaPct: 8.3,
              gateStatus: "ready_to_submit",
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 10,
        subject: sub,
        at: baseAt + 44_100,
        data: {
          type: "tool_start",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_5",
          name: "submit_attempt",
          input: {
            summary: "Fuse FP8 scale multiply into warp-specialized epilogue (-8.3% on cuda-1)",
            hypothesis: "Eliminates intermediate shared-memory round-trip in epilogue",
          },
        },
      },
      {
        seq: 11,
        subject: sub,
        at: baseAt + 44_620,
        data: {
          type: "tool_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          callId: "tc_hc_5",
          name: "submit_attempt",
          ok: true,
          durationMs: 520,
          output: JSON.stringify(
            {
              ok: true,
              accepted: true,
              treeHash: "4e91b0a3c812f90e",
              queuedForJudge: true,
              judgeDevice: "gpu-box-1 › cuda-0",
            },
            null,
            2,
          ),
        },
      },
      {
        seq: 12,
        subject: sub,
        at: baseAt + 45_100,
        data: {
          type: "text_delta",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          delta:
            "Shelved the 4-stage unroll dead-end (`44.9 ms`, `+9.0%`, 0 Judge trials burned) via `discard_wip`, verified the fused epilogue at **37.8 ms (-8.3%)** on `cuda-1` (`build ✓ · check ✓ · tree 4e91b0a`), and submitted cleanly to Judge `cuda-0` for paired A/B confirmation.",
        },
      },
      {
        seq: 13,
        subject: sub,
        at: baseAt + 45_300,
        data: {
          type: "model_usage",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          usage: {
            modelId: "claude-sonnet-4-6",
            inputTokens: 14_820,
            outputTokens: 1_240,
            cacheReadTokens: 10_400,
            costUsd: 0.041,
            calls: 4,
          },
        },
      },
      {
        seq: 14,
        subject: sub,
        at: baseAt + 45_500,
        data: {
          type: "turn_end",
          sessionId: "sess_hc_fp8_1",
          laneId: "lane-1",
          role: "worker",
          stopReason: "end_turn",
        },
      },
    ];
  }

  // Default: Goal Working / Ready (`run_goal_sm90`) — shows both NOT_READY rejection at 0 Judge cost AND tree-matched acceptance!
  const entries: Array<Record<string, unknown>> = [
    {
      seq: 1,
      subject: sub,
      at: baseAt,
      data: {
        type: "reasoning_delta",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        delta:
          "Focusing strictly on activeGoalId=smoke-short (build-sm90 is already met). Checkpointing prologue patch and previewing on worker cuda-1.",
      },
    },
    {
      seq: 2,
      subject: sub,
      at: baseAt + 1_200,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_1",
        name: "checkpoint_wip",
        input: { summary: "Wire SM90 warp-tile prologue for smoke-short" },
      },
    },
    {
      seq: 3,
      subject: sub,
      at: baseAt + 1_610,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_1",
        name: "checkpoint_wip",
        ok: true,
        durationMs: 410,
        output: JSON.stringify(
          {
            ok: true,
            wipRef: "refs/thermite/runs/run_goal_sm90/draft/lane-1",
            treeHash: "8f3a1c29d4b1e770",
            wipTurns: 1,
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 4,
      subject: sub,
      at: baseAt + 2_500,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_2",
        name: "run_experiment",
        input: { goalIds: ["smoke-short"], check: true, device: "cuda-1" },
      },
    },
    {
      seq: 5,
      subject: sub,
      at: baseAt + 18_700,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_2",
        name: "run_experiment",
        isError: true,
        durationMs: 16_200,
        output: JSON.stringify(
          {
            advisory: true,
            device: "gpu-box-1 › cuda-1",
            treeHash: "8f3a1c29d4b1e770",
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: [],
            failedGoalIds: ["smoke-short"],
            checks: "2/3 passed (build ✓ · check ✓ · smoke-short ✗)",
            detail: "Assertion failed: warp 3 epilogue fence arrived before TMA store drain",
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 6,
      subject: sub,
      at: baseAt + 19_600,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_3",
        name: "submit_attempt",
        input: {
          summary: "Attempt partial smoke-short submit before fixing warp 3 barrier",
          targetGoalIds: ["smoke-short"],
        },
      },
    },
    {
      seq: 7,
      subject: sub,
      at: baseAt + 19_780,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_3",
        name: "submit_attempt",
        isError: true,
        durationMs: 180,
        output: JSON.stringify(
          {
            ok: false,
            code: "NOT_READY",
            reasonCode: "TARGET_GOAL_FAILED",
            detail:
              "Active goal smoke-short failed in last worker preview (tree 8f3a1c2, 2/3 checks). 0 Judge jobs dispatched.",
            nextAction:
              "Fix smoke-short, re-run run_experiment({ goalIds: ['smoke-short'], check: true }), then call submit_attempt.",
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 8,
      subject: sub,
      at: baseAt + 20_400,
      data: {
        type: "text_delta",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        delta:
          "`submit_attempt` was gated in-turn (`NOT_READY: TARGET_GOAL_FAILED`, **0 Judge cost**). Adding `cp.async.bulk.wait_group 0` before the warp 3 epilogue fence and re-running preview on `cuda-1`.",
      },
    },
    {
      seq: 9,
      subject: sub,
      at: baseAt + 20_700,
      data: {
        type: "model_usage",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        usage: {
          modelId: "claude-sonnet-4-6",
          inputTokens: 11_240,
          outputTokens: 980,
          cacheReadTokens: 7_900,
          costUsd: 0.031,
          calls: 3,
        },
      },
    },
    {
      seq: 10,
      subject: sub,
      at: baseAt + 20_900,
      data: {
        type: "turn_end",
        sessionId: "sess_goal_sm90_1",
        laneId: "lane-1",
        role: "worker",
        stopReason: "end_turn",
      },
    },
    {
      seq: 11,
      subject: sub,
      at: baseAt + 28_000,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_4",
        name: "checkpoint_wip",
        input: { summary: "Drain TMA bulk store group before warp 3 epilogue fence" },
      },
    },
    {
      seq: 12,
      subject: sub,
      at: baseAt + 28_390,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_4",
        name: "checkpoint_wip",
        ok: true,
        durationMs: 390,
        output: JSON.stringify(
          {
            ok: true,
            wipRef: "refs/thermite/runs/run_goal_sm90/draft/lane-1",
            treeHash: "9c4e21af7021c844",
            wipTurns: 2,
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 13,
      subject: sub,
      at: baseAt + 29_100,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_5",
        name: "run_experiment",
        input: { goalIds: ["smoke-short"], check: true, device: "cuda-1" },
      },
    },
    {
      seq: 14,
      subject: sub,
      at: baseAt + 44_900,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_5",
        name: "run_experiment",
        ok: true,
        durationMs: 15_800,
        output: JSON.stringify(
          {
            advisory: true,
            device: "gpu-box-1 › cuda-1",
            treeHash: "9c4e21af7021c844",
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: ["smoke-short"],
            failedGoalIds: [],
            checks: "3/3 passed (build ✓ · check ✓ · smoke-short ✓)",
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 15,
      subject: sub,
      at: baseAt + 45_500,
      data: {
        type: "tool_start",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_6",
        name: "submit_attempt",
        input: {
          summary: "Drain TMA store group before warp 3 epilogue fence (smoke-short verified)",
          targetGoalIds: ["smoke-short"],
        },
      },
    },
    {
      seq: 16,
      subject: sub,
      at: baseAt + 45_940,
      data: {
        type: "tool_end",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        callId: "tc_g_6",
        name: "submit_attempt",
        ok: true,
        durationMs: 440,
        output: JSON.stringify(
          {
            ok: true,
            accepted: true,
            treeHash: "9c4e21af7021c844",
            matchedLastPreview: true,
            queuedForJudge: true,
            judgeDevice: "gpu-box-1 › cuda-0",
          },
          null,
          2,
        ),
      },
    },
    {
      seq: 17,
      subject: sub,
      at: baseAt + 46_200,
      data: {
        type: "text_delta",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        delta:
          "Tree hash `9c4e21a` matched the passing `cuda-1` preview (`build ✓ · check ✓ · smoke-short ✓`). `submit_attempt` accepted and queued cleanly on Judge `cuda-0`.",
      },
    },
    {
      seq: 18,
      subject: sub,
      at: baseAt + 46_400,
      data: {
        type: "model_usage",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        usage: {
          modelId: "claude-sonnet-4-6",
          inputTokens: 12_180,
          outputTokens: 890,
          cacheReadTokens: 9_600,
          costUsd: 0.029,
          calls: 2,
        },
      },
    },
    {
      seq: 19,
      subject: sub,
      at: baseAt + 46_600,
      data: {
        type: "turn_end",
        sessionId: "sess_goal_sm90_2",
        laneId: "lane-1",
        role: "worker",
        stopReason: "end_turn",
      },
    },
  ];
  return entries;
}

function seedState(ctx: MockupPhaseRuntimeContext): void {
  currentLaneState = resolveLaneState(ctx.toggles);
  const state = ctx.controller.getState();

  // Strip unserved plugin uiEntry bundles so isolated mockups emit 0 404 console errors.
  const plugins = (state as unknown as { plugins?: Array<{ uiEntry?: string }> }).plugins;
  if (Array.isArray(plugins)) {
    for (const p of plugins) {
      if (p.uiEntry) delete p.uiEntry;
    }
  }

  if (ctx.scenario === "fresh-install") return;

  const gpuBox = buildGpuBoxMachine();
  if (!state.machines.some((m) => m.machineId === gpuBox.machineId)) {
    state.machines = [gpuBox, ...state.machines];
  }

  const runs = state.runs as unknown as Record<string, ExtendedRunDetail>;
  runs.run_goal_sm90 = buildGoalRun("run_goal_sm90", "camp_sm90_qual", "sm90-kernel-qual", currentLaneState);
  runs.run_goal_blocked = buildGoalRun(
    "run_goal_blocked",
    "camp_sm90_blocked",
    "sm90-kernel-qual (blocked)",
    "blocked",
  );
  runs.run_hc_fp8 = buildHillClimbRun(currentLaneState);

  const extraCampaigns: MockCampaign[] = [
    {
      campaignId: "camp_sm90_qual",
      name: "sm90-kernel-qual",
      mode: "goal",
      repoUrl: "https://github.com/thermite-examples/sm90-kernel-qual",
      yaml: SM90_GOAL_YAML,
      createdAt: isoMinsAgo(110),
    },
    {
      campaignId: "camp_sm90_blocked",
      name: "sm90-kernel-qual (blocked)",
      mode: "goal",
      repoUrl: "https://github.com/thermite-examples/sm90-kernel-qual",
      yaml: SM90_GOAL_YAML,
      createdAt: isoMinsAgo(105),
    },
    {
      campaignId: "camp_hc_fp8",
      name: "cuda-fp8-gemm",
      mode: "hill_climb",
      repoUrl: "https://github.com/thermite-examples/cuda-fp8-gemm",
      yaml: FP8_HC_YAML,
      createdAt: isoMinsAgo(180),
    },
  ];
  for (const camp of extraCampaigns) {
    if (!state.campaigns.some((c) => c.campaignId === camp.campaignId)) {
      state.campaigns.unshift(camp);
    }
  }

  state.runYaml.run_goal_sm90 = SM90_GOAL_YAML;
  state.runYaml.run_goal_blocked = SM90_GOAL_YAML;
  state.runYaml.run_hc_fp8 = FP8_HC_YAML;

  state.attemptsByRun.run_goal_sm90 = buildGoalAttempts("run_goal_sm90");
  state.attemptsByRun.run_goal_blocked = buildGoalAttempts("run_goal_blocked");
  state.attemptsByRun.run_hc_fp8 = buildHillClimbAttempts();

  state.diffsByAttempt.run_goal_sm90_att_04 = {
    attemptId: "run_goal_sm90_att_04",
    runId: "run_goal_sm90",
    commitRef: "7c19e04",
    parentRef: "4b19e02",
    parentCommitRef: "4b19e02",
    files: ["include/sm90_desc.cuh"],
    diffText:
      "diff --git a/include/sm90_desc.cuh b/include/sm90_desc.cuh\n--- a/include/sm90_desc.cuh\n+++ b/include/sm90_desc.cuh\n@@ -28,3 +28,4 @@\n-constexpr uint32_t kDescAlign = 64;\n+constexpr uint32_t kDescAlign = 128; // SM90 WGMMA descriptor alignment\n",
  };
  state.diffsByAttempt.run_goal_blocked_att_04 = {
    ...state.diffsByAttempt.run_goal_sm90_att_04,
    attemptId: "run_goal_blocked_att_04",
    runId: "run_goal_blocked",
  };
  state.diffsByAttempt.att_fp8_06 = {
    attemptId: "att_fp8_06",
    runId: "run_hc_fp8",
    commitRef: "a91c4e0",
    parentRef: "8d3b211",
    parentCommitRef: "8d3b211",
    files: ["kernels/fp8_gemm.cu"],
    diffText:
      "diff --git a/kernels/fp8_gemm.cu b/kernels/fp8_gemm.cu\n--- a/kernels/fp8_gemm.cu\n+++ b/kernels/fp8_gemm.cu\n@@ -112,4 +112,5 @@\n-using SmemLayout = Layout<Shape<_128, _64>>;\n+using SmemLayout = decltype(composition(Swizzle<3, 4, 3>{}, Layout<Shape<_128, _64>>{}));\n",
  };

  state.ideasByRun.run_goal_sm90 = [
    {
      ideaId: "idea:run_goal_sm90:1",
      runId: "run_goal_sm90",
      title: "Drain TMA bulk store group before warp 3 epilogue fence",
      body: "Prevents race in smoke-short seq-len 512 verification.",
      priority: "high",
      score: 91,
      status: "claimed",
      claimedBy: "lane-1",
      dedupeKey: "sm90-tma-wait-group",
      provenance: { producerKind: "worker", producerId: "worker:lane-1" },
      endorsedBy: ["worker"],
      endorsements: 1,
      enqueuedAt: msMinsAgo(12),
      releaseRetries: 0,
      updatedAt: msMinsAgo(2),
      payload: { mode: "goal", targetGoalIds: ["smoke-short"] },
    },
  ];
  state.ideasByRun.run_goal_blocked = [];
  state.ideasByRun.run_hc_fp8 = [
    {
      ideaId: "idea:run_hc_fp8:1",
      runId: "run_hc_fp8",
      title: "Fuse FP8 scale multiply into warp-specialized epilogue",
      body: "Verified at 37.8 ms (-8.3%) on cuda-1 worker preview.",
      priority: "high",
      score: 94,
      status: "claimed",
      claimedBy: "lane-1",
      dedupeKey: "fuse-fp8-scale-epilogue",
      provenance: { producerKind: "teacher", producerId: "teacher:run_hc_fp8" },
      endorsedBy: ["teacher"],
      endorsements: 1,
      enqueuedAt: msMinsAgo(20),
      releaseRetries: 0,
      updatedAt: msMinsAgo(1),
      payload: {
        mode: "hill_climb",
        hypothesis: "Cut epilogue shared-memory round-trip",
        expectedDirection: "min",
      },
    },
  ];

  // Replace/seed our phase-specific worker_blocked Needs cleanly.
  const otherNeeds = state.needs.filter(
    (n) => n.needId !== "need_blocker_tok_01" && n.needId !== "need_blocker_sm90_01",
  );
  const phaseNeeds: ExtendedNeed[] = [buildBlockerNeed("need_blocker_tok_01", "run_goal_blocked")];
  if (currentLaneState === "blocked") {
    phaseNeeds.push(buildBlockerNeed("need_blocker_sm90_01", "run_goal_sm90"));
  }
  state.needs = [...phaseNeeds, ...otherNeeds];
}

function installLiveStreamHook(): () => void {
  const g = globalThis as unknown as { EventSource?: typeof EventSource };
  const BaseES = g.EventSource;
  if (!BaseES) return () => {};

  class WorkerLoopMockEventSource extends EventTarget {
    readonly url: string;
    readonly withCredentials = false;
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    private inner: EventSource | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(url: string | URL) {
      super();
      this.url = String(url);
      const match = /\/v1\/runs\/(run_goal_sm90|run_goal_blocked|run_hc_fp8)\/live/.exec(this.url);
      if (!match?.[1]) {
        const inner = new BaseES(url);
        this.inner = inner;
        for (const evName of ["open", "connected", "snapshot", "live", "error"]) {
          inner.addEventListener(evName, (ev) => {
            if (evName === "open") {
              this.readyState = 1;
              this.onopen?.(ev);
            }
            if (ev instanceof MessageEvent) {
              this.dispatchEvent(new MessageEvent(evName, { data: ev.data }));
            } else {
              this.dispatchEvent(new Event(evName));
            }
          });
        }
        return;
      }

      const runId = match[1];
      this.timer = setTimeout(() => {
        this.readyState = 1;
        const openEv = new Event("open");
        this.dispatchEvent(openEv);
        this.onopen?.(openEv);
        this.dispatchEvent(new MessageEvent("connected", { data: "{}" }));
        const entries = buildLiveSnapshotEntries(runId, currentLaneState);
        this.dispatchEvent(
          new MessageEvent("snapshot", {
            data: JSON.stringify({
              runId,
              lastSeq: entries.length,
              truncated: false,
              bytes: 2048,
              entries,
            }),
          }),
        );
      }, 10);
    }

    close(): void {
      this.readyState = 2;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.inner?.close();
    }
  }

  g.EventSource = WorkerLoopMockEventSource as unknown as typeof EventSource;
  return () => {
    if (g.EventSource === (WorkerLoopMockEventSource as unknown as typeof EventSource)) {
      g.EventSource = BaseES;
    }
  };
}

const mock: MockupPhaseMockModule = {
  installRuntime(ctx) {
    seedState(ctx);
    return installLiveStreamHook();
  },
  resetRuntime(ctx) {
    seedState(ctx);
  },
  createRouteOverrides(toggles) {
    currentLaneState = resolveLaneState(toggles);
    return [
      (ctx) => {
        if (ctx.method === "POST") {
          const m = /^\/v1\/needs\/([^/]+)\/resolve$/.exec(ctx.pathname);
          if (m?.[1]) {
            const needId = decodeURIComponent(m[1]);
            const idx = ctx.state.needs.findIndex((n) => n.needId === needId);
            if (idx >= 0) {
              const target = ctx.state.needs[idx] as ExtendedNeed | undefined;
              if (target && target.kind === "worker_blocked") {
                const body = (ctx.body && typeof ctx.body === "object" ? ctx.body : {}) as Record<
                  string,
                  unknown
                >;
                const resolution = typeof body.resolution === "string" ? body.resolution : "resume";
                const note = typeof body.note === "string" ? body.note.trim() : "";
                ctx.state.needs.splice(idx, 1);
                const runs = ctx.state.runs as unknown as Record<string, ExtendedRunDetail>;
                const run = runs[target.runId];
                if (run) {
                  run.openNeedsCount = ctx.state.needs.filter(
                    (n) => n.runId === target.runId && n.status === "open",
                  ).length;
                  const nextGoalId =
                    resolution === "override"
                      ? (target.blocker?.alternateGoalIds?.[0] ?? "throughput-medium")
                      : (target.blocker?.goalId ?? "smoke-short");
                  if (run.lanes?.[0]) {
                    run.lanes[0] = {
                      ...run.lanes[0],
                      status: resolution === "dismiss" ? "idle" : "active",
                      workingPhase: resolution === "dismiss" ? "idle" : "working",
                      activeGoalId: resolution === "dismiss" ? undefined : nextGoalId,
                      blockedNeedId: undefined,
                      blockedGoalId: undefined,
                      blockedReason: undefined,
                      lastPreview: undefined,
                    };
                  }
                  if (run.goals) {
                    run.goals = run.goals.map((g) => {
                      if (g.id === target.blocker?.goalId) {
                        return {
                          ...g,
                          blockedByNeedId: undefined,
                          activeLaneId: resolution === "resume" ? "lane-1" : undefined,
                          detail:
                            resolution === "resume"
                              ? note
                                ? `Resumed by operator: ${note}`
                                : "Blocker resolved by operator — lane-1 re-verifying on cuda-1"
                              : resolution === "override"
                                ? `Lane redirected to ${nextGoalId} by operator`
                                : "Blocker dismissed by operator",
                        };
                      }
                      if (resolution === "override" && g.id === nextGoalId) {
                        return {
                          ...g,
                          activeLaneId: "lane-1",
                          detail: "Redirected lane-1 here while smoke-short asset is provisioned",
                        };
                      }
                      return g;
                    });
                  }
                }
                return {
                  body: {
                    needId,
                    resolution,
                    resolvedAt: new Date().toISOString(),
                  },
                };
              }
            }
          }
        }
        return null;
      },
    ];
  },
};

export default mock;
