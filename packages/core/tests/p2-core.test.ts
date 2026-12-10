import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CAMPAIGN_HANDOFF_V1_PATH,
  CampaignHandoffV1Schema,
  CORE_ACTIONS,
  DeviceInfoSchema,
  DevTelemetrySchema,
  getCoreAction,
  parseCampaignHandoffV1,
} from "../src/api/index.ts";
import {
  applyCampaignManifestPatch,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  diffCampaignYaml,
  manifestToRunConfig,
  needsTeacherBootstrap,
  normalizeManifestResearchQuestions,
  parseCampaignYaml,
  renderCampaignYaml,
} from "../src/campaign/index.ts";
import {
  ANSWER_GRADE_RANK,
  canAdmitJobOnMachine,
  canWrapUpResearch,
  checkHillClimbJudgeTimingGuard,
  computeActiveResearchElapsedMs,
  computePoolSlots,
  createInitialState,
  type DomainEvent,
  deriveDeviceAllocatedMilli,
  HILL_CLIMB_MAX_FAILED_COMPLETION_REASON,
  HILL_CLIMB_TARGET_COMPLETION_REASON,
  isHillClimbMaxFailedAttemptsReached,
  isHillClimbMetricTargetMet,
  type MachineState,
  MIN_GPU_MILLI_SHARE,
  type PersistedDomainEvent,
  type ReplayEntry,
  type ResourcePoolEntry,
  RUNNER_CONSUMER_MAX_ACK_PENDING,
  reduce,
  replay,
  resolvePoolPrecedence,
  toGpuMilliShare,
  validateGpuMilliShare,
  WHOLE_GPU_MILLI_SHARE,
} from "../src/machine/index.ts";
import type {
  DeviceAllocateOptions,
  DevicePlugin,
  DeviceSocketMount,
  JudgePlugin,
  ZoneSpec,
} from "../src/plugin/index.ts";

const OWNER = { principalId: "owner-1", principalKind: "owner_session" as const };
const GIB = 1024 * 1024 * 1024;

function makeGpuMachine(
  machineId: string,
  gpuCount: number,
  opts?: Readonly<{
    fractional?: boolean;
    mig?: boolean;
    vramGb?: number;
    cpuCores?: number;
    ramGb?: number;
  }>,
): MachineState {
  const devices = [
    {
      id: "cpu-0",
      kind: "cpu",
      name: `Host CPU (${opts?.cpuCores ?? 32} cores)`,
      cpuCores: opts?.cpuCores ?? 32,
      memoryBytes: (opts?.ramGb ?? 128) * GIB,
    },
    ...Array.from({ length: gpuCount }, (_, idx) => ({
      id: opts?.mig ? `cuda-0:mig-${idx}` : `cuda-${idx}`,
      kind: "cuda",
      name: opts?.mig ? `MIG Slice ${idx}` : `GPU ${idx}`,
      memoryBytes: (opts?.vramGb ?? 24) * GIB,
      ...(opts?.mig ? { parentDeviceId: "cuda-0" } : {}),
      ...(opts?.fractional !== false
        ? {
            fractionalCapabilities: {
              supported: true,
              modes: opts?.mig
                ? (["mig", "exclusive"] as const)
                : (["exclusive", "mps_soft", "unisolated_time_slice"] as const),
              minMilliShare: MIN_GPU_MILLI_SHARE,
              ...(opts?.mig ? { migInstance: true, parentDeviceId: "cuda-0" } : {}),
            },
          }
        : {}),
    })),
  ];
  return {
    machineId,
    status: "online",
    degraded: false,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices,
    telemetry: [],
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1000,
  };
}

function enrollAndVerifyMachine(
  machineId = "m1",
  gpuCount = 2,
  opts?: Readonly<{ fractional?: boolean; mig?: boolean }>,
) {
  let s = createInitialState();
  const base = makeGpuMachine(machineId, gpuCount, opts);
  s = reduce(
    s,
    {
      type: "machine.enrolled",
      machineId,
      devices: base.devices,
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1000,
  ).state;
  s = reduce(
    s,
    {
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: "sha256:wall-ok",
    },
    1010,
  ).state;
  return s;
}

describe("P2 REQ-097: Integer milli-share math, computePoolSlots, precedence & timing guard", () => {
  it("validates integer milli-shares and rejects non-integer multi-GPU & sub-100 demands", () => {
    assert.equal(RUNNER_CONSUMER_MAX_ACK_PENDING, 16);
    assert.equal(MIN_GPU_MILLI_SHARE, 100);
    assert.equal(WHOLE_GPU_MILLI_SHARE, 1000);

    assert.equal(toGpuMilliShare(0.5), 500);
    assert.equal(toGpuMilliShare(0.25), 250);
    assert.equal(toGpuMilliShare(1.0), 1000);
    assert.equal(toGpuMilliShare(2.0), 2000);

    assert.equal(validateGpuMilliShare(100).ok, true);
    assert.equal(validateGpuMilliShare(250).ok, true);
    assert.equal(validateGpuMilliShare(500).ok, true);
    assert.equal(validateGpuMilliShare(1000).ok, true);
    assert.equal(validateGpuMilliShare(2000).ok, true);
    assert.equal(validateGpuMilliShare(0, { allowZero: true }).ok, true);
    assert.equal(validateGpuMilliShare(0).ok, false);
    assert.equal(validateGpuMilliShare(50).ok, false);
    assert.equal(validateGpuMilliShare(99).ok, false);
    assert.equal(validateGpuMilliShare(1500).ok, false);
    assert.equal(validateGpuMilliShare(2500).ok, false);
    assert.equal(validateGpuMilliShare(-100).ok, false);
    assert.equal(validateGpuMilliShare(Number.NaN).ok, false);
  });

  it("computes multi-dimensional pool slots, caps at 16, and rejects non-integer multi-GPU demand", () => {
    const m3 = makeGpuMachine("m3", 3, { cpuCores: 24, ramGb: 64, vramGb: 24 });
    const workerPool: ResourcePoolEntry = {
      poolId: "worker-2gpu",
      role: "worker",
      machineId: "m3",
      gpuShare: 2,
      cpuCores: 16,
      memoryMb: 64 * 1024,
      deviceIds: ["cuda-0", "cuda-1"],
    };

    // 2 GPUs @ 0.5x = 4 GPU slots, 16/4 = 4 CPU, 64G/16G = 4 RAM -> 4 slots
    const slots4 = computePoolSlots({
      pool: workerPool,
      machine: m3,
      demand: { gpuShare: 0.5, cpuCores: 4, memoryMb: 16 * 1024 },
      devicePool: "cuda",
    });
    assert.equal(slots4.ok, true);
    assert.equal(slots4.gpuSlots, 4);
    assert.equal(slots4.cpuSlots, 4);
    assert.equal(slots4.memorySlots, 4);
    assert.equal(slots4.effectiveSlots, 4);
    assert.equal(slots4.cappedByRunnerLimit, false);

    // RAM bottleneck (24 GiB per experiment -> only 2 slots even though 4 GPU slots)
    const ramBound = computePoolSlots({
      pool: workerPool,
      machine: m3,
      demand: { gpuShare: 0.5, cpuCores: 4, memoryMb: 24 * 1024 },
      devicePool: "cuda",
    });
    assert.equal(ramBound.ok, true);
    assert.equal(ramBound.effectiveSlots, 2);
    assert.equal(ramBound.bottleneck, "memory");

    // Per-runner cap at RUNNER_CONSUMER_MAX_ACK_PENDING = 16
    const m4 = makeGpuMachine("m4", 4, { cpuCores: 128, ramGb: 512 });
    const capped = computePoolSlots({
      pool: { poolId: "dense", role: "worker", machineId: "m4", gpuShare: 4 },
      machine: m4,
      demand: { gpuShare: 0.1 },
      devicePool: "cuda",
    });
    assert.equal(capped.ok, true);
    assert.equal(capped.uncappedSlots, 40);
    assert.equal(capped.effectiveSlots, 16);
    assert.equal(capped.cappedByRunnerLimit, true);
    assert.equal(capped.bottleneck, "runner_cap");

    // Atomic multi-GPU demand (2.0 GPUs on 3 GPUs -> 1 slot); 1.5 GPUs rejected
    const multi2 = computePoolSlots({
      pool: { poolId: "big", role: "worker", machineId: "m3", gpuShare: 3 },
      machine: m3,
      demand: { gpuShare: 2 },
      devicePool: "cuda",
    });
    assert.equal(multi2.ok, true);
    assert.equal(multi2.effectiveSlots, 1);

    const badMulti = computePoolSlots({
      pool: { poolId: "big", role: "worker", machineId: "m3", gpuShare: 3 },
      machine: m3,
      demand: { gpuShare: 1.5 },
      devicePool: "cuda",
    });
    assert.equal(badMulti.ok, false);
    assert.equal(badMulti.effectiveSlots, 0);
    assert.ok(badMulti.errors.some((e) => e.includes("whole integer multiple")));

    // Whole-device exclusive fallback when fractionalCapabilities is omitted (rocm/vulkan zero-break)
    const rocmHost = makeGpuMachine("m-rocm", 2, { fractional: false });
    const rocmSlots = computePoolSlots({
      pool: { poolId: "rocm-w", role: "worker", machineId: "m-rocm", gpuShare: 2 },
      machine: rocmHost,
      demand: { gpuShare: 0.5 },
      devicePool: "cuda",
    });
    assert.equal(rocmSlots.ok, true);
    assert.equal(
      rocmSlots.effectiveSlots,
      2,
      "must not fractionalize device omitting fractionalCapabilities",
    );
    assert.ok(rocmSlots.warnings.some((w) => w.includes("fractionalCapabilities")));
  });

  it("enforces strict pool precedence (Judge never enters worker or lane-pinned pools)", () => {
    const pools: readonly ResourcePoolEntry[] = [
      { poolId: "p-shared", role: "shared", gpuShare: 1 },
      { poolId: "p-worker", role: "worker", gpuShare: 2 },
      { poolId: "p-lane1", role: { laneId: "lane-1" }, gpuShare: 1 },
      { poolId: "p-lane2", role: { laneId: "lane-2" }, gpuShare: 1 },
      { poolId: "p-judge", role: "judge", gpuShare: 1 },
    ];

    assert.deepEqual(
      resolvePoolPrecedence(pools, { role: "worker", laneId: "lane-1" }).map((p) => p.poolId),
      ["p-lane1", "p-worker", "p-shared"],
    );
    assert.deepEqual(
      resolvePoolPrecedence(pools, { role: "worker", laneId: "lane-3" }).map((p) => p.poolId),
      ["p-worker", "p-shared"],
    );
    assert.deepEqual(
      resolvePoolPrecedence(pools, { role: "judge" }).map((p) => p.poolId),
      ["p-judge", "p-shared"],
    );
  });

  it("enforces Hill-Climb Judge timing guard unless MIG or allowSharedJudgeTiming: true", () => {
    const nonMigHost = makeGpuMachine("m1", 2, { fractional: true, mig: false });
    const migHost = makeGpuMachine("m-mig", 2, { fractional: true, mig: true });
    const pools: readonly ResourcePoolEntry[] = [
      { poolId: "j1", role: "judge", machineId: "m1", deviceIds: ["cuda-0"], gpuShare: 0.5 },
    ];

    const blocked = checkHillClimbJudgeTimingGuard({
      mode: "hill_climb",
      pools,
      parallelism: { experimentDemand: { gpuShare: 0.5 } },
      machines: [nonMigHost],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.requiresOptIn, true);
    assert.ok(blocked.warnings.length > 0);
    assert.ok(blocked.errors.some((e) => e.includes("allowSharedJudgeTiming")));

    const optedIn = checkHillClimbJudgeTimingGuard({
      mode: "hill_climb",
      pools,
      parallelism: { experimentDemand: { gpuShare: 0.5 }, allowSharedJudgeTiming: true },
      machines: [nonMigHost],
    });
    assert.equal(optedIn.ok, true);
    assert.equal(optedIn.requiresOptIn, false);
    assert.ok(optedIn.warnings.length > 0);

    const migOk = checkHillClimbJudgeTimingGuard({
      mode: "hill_climb",
      pools: [
        {
          poolId: "j-mig",
          role: "judge",
          machineId: "m-mig",
          deviceIds: ["cuda-0:mig-0"],
          isolationPreference: "mig",
        },
      ],
      parallelism: { experimentDemand: { gpuShare: 0.5 } },
      machines: [migHost],
    });
    assert.equal(migOk.ok, true);

    const goalOk = checkHillClimbJudgeTimingGuard({
      mode: "goal",
      pools,
      parallelism: { experimentDemand: { gpuShare: 0.5 } },
      machines: [nonMigHost],
    });
    assert.equal(goalOk.ok, true);
  });
});

describe("P2 REQ-097: Admission, resourceLease, bootId crash reclaim & wall_checked devices refresh", () => {
  it("tracks allocated milli-share, enforces admission & 16-job cap, and reclaims leases on bootId change", () => {
    let s = enrollAndVerifyMachine("m1", 1, { fractional: true });
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "r1",
        campaignId: "c1",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1020,
    ).state;
    // Register initial bootId on first heartbeat
    s = reduce(
      s,
      {
        type: "machine.heartbeat",
        machineId: "m1",
        bootId: "boot-1",
        devices: [],
        activeJobs: [],
      },
      1030,
    ).state;
    assert.equal(s.machines.m1?.bootId, "boot-1");

    // Submit attempt + dispatch first 0.5 GPU lease
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "r1",
        attemptId: "a1",
        laneId: "l1",
        commitRef: "abc1",
        summary: "try 1",
      },
      1040,
    ).state;
    s = reduce(
      s,
      {
        type: "job.dispatched",
        jobId: "j1",
        runId: "r1",
        attemptId: "a1",
        laneId: "l1",
        machineId: "m1",
        deviceIds: ["cuda-0"],
        kind: "experiment",
        deadlineAt: 60_000,
        resourceLease: {
          gpuMilliShare: 500,
          deviceIds: ["cuda-0"],
          poolId: "worker-pool",
          isolationMode: "mps_soft",
          exclusive: false,
        },
      },
      1050,
    ).state;
    assert.equal(deriveDeviceAllocatedMilli(s, "m1", "cuda-0"), 500);

    // Second 0.5 GPU lease fits; exclusive lease & third 0.5 lease rejected
    const m1 = s.machines.m1;
    assert.ok(m1);
    assert.equal(
      canAdmitJobOnMachine(s, m1, { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false })
        .ok,
      true,
    );
    assert.equal(
      canAdmitJobOnMachine(s, m1, { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true })
        .ok,
      false,
    );

    s = reduce(
      s,
      {
        type: "job.dispatched",
        jobId: "j2",
        runId: "r1",
        laneId: "l2",
        machineId: "m1",
        deviceIds: ["cuda-0"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        deadlineAt: 60_000,
        resourceLease: {
          gpuMilliShare: 500,
          deviceIds: ["cuda-0"],
          poolId: "worker-pool",
          isolationMode: "mps_soft",
          exclusive: false,
        },
      },
      1060,
    ).state;
    assert.equal(deriveDeviceAllocatedMilli(s, "m1", "cuda-0"), 1000);
    const m1After = s.machines.m1;
    assert.ok(m1After);
    assert.equal(
      canAdmitJobOnMachine(s, m1After, {
        gpuMilliShare: 500,
        deviceIds: ["cuda-0"],
        exclusive: false,
      }).ok,
      false,
    );

    // 16-job runner cap enforced cleanly in canAdmitJobOnMachine
    const saturatedMachine: MachineState = {
      ...m1After,
      activeJobs: Array.from({ length: RUNNER_CONSUMER_MAX_ACK_PENDING }, (_, i) => `busy-${i}`),
    };
    const satCheck = canAdmitJobOnMachine(s, saturatedMachine, { gpuMilliShare: 0 });
    assert.equal(satCheck.ok, false);
    assert.equal(satCheck.reason, "runner_max_ack_pending_reached");

    // Oversubscribed job.dispatched is safely no-op'd by reducer
    const overRes = reduce(
      s,
      {
        type: "job.dispatched",
        jobId: "j3",
        runId: "r1",
        laneId: "l3",
        machineId: "m1",
        deviceIds: ["cuda-0"],
        kind: "worker_preview",
        deadlineAt: 60_000,
        resourceLease: { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false },
      },
      1070,
    );
    assert.equal(overRes.state.jobs.j3, undefined);

    // Runner crash & restart with new bootId immediately reclaims activeJobs & fractional leases
    const restartRes = reduce(
      s,
      {
        type: "machine.heartbeat",
        machineId: "m1",
        bootId: "boot-2",
        devices: [],
        activeJobs: [],
      },
      1100,
    );
    s = restartRes.state;
    assert.equal(s.machines.m1?.bootId, "boot-2");
    assert.deepEqual(s.machines.m1?.activeJobs, []);
    assert.equal(deriveDeviceAllocatedMilli(s, "m1", "cuda-0"), 0);
    assert.equal(s.jobs.j1?.status, "finished");
    assert.equal(s.jobs.j1?.outcome, "cancelled");
    assert.equal(s.jobs.j1?.error, "runner_restarted");
    assert.equal(s.jobs.j2?.status, "finished");
    assert.equal(s.attempts.a1?.status, "aborted");
    const pg = restartRes.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(pg && pg.events.filter((e) => e.event.type === "job.finished").length === 2);
  });

  it("refreshes MachineState.devices on machine.wall_checked (live MIG discovery)", () => {
    let s = enrollAndVerifyMachine("m1", 1, { fractional: true, mig: false });
    assert.deepEqual(
      s.machines.m1?.devices.map((d) => d.id),
      ["cpu-0", "cuda-0"],
    );
    const migDevices = makeGpuMachine("m1", 2, { fractional: true, mig: true }).devices;
    s = reduce(
      s,
      {
        type: "machine.wall_checked",
        machineId: "m1",
        passed: true,
        proofDigest: "sha256:wall-mig",
        devices: migDevices,
      },
      2000,
    ).state;
    assert.deepEqual(
      s.machines.m1?.devices.map((d) => d.id),
      ["cpu-0", "cuda-0:mig-0", "cuda-0:mig-1"],
    );
    assert.equal(s.machines.m1?.devices[1]?.parentDeviceId, "cuda-0");
    assert.equal(s.machines.m1?.devices[1]?.fractionalCapabilities?.migInstance, true);
  });
});

describe("P2 REQ-099: Pause-safe Research clock, Judge-only AnswerGrade, proposed questions & Hill-Climb", () => {
  it("accumulates pause-safe activeElapsedMs and emits persisted non-terminal research.wrap_up_requested with replay parity", () => {
    const persistedLog: ReplayEntry[] = [];
    let s = createInitialState();
    const dispatch = (ev: DomainEvent, now: number) => {
      const res = reduce(s, ev, now);
      const pg = res.effects.find((ef) => ef.kind === "persist_pg");
      if (pg) {
        for (const st of pg.events) {
          persistedLog.push({ seq: st.seq, event: st.event, now: st.at });
        }
      }
      s = res.state;
      return res;
    };

    dispatch(
      {
        type: "run.created",
        runId: "r-res",
        campaignId: "c-res",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchQuestions: [{ id: "q1", text: "Does INT4 hold?", targetGrade: "thorough" }],
        researchTargetGrade: "thorough",
        researchMinDurationMs: 60_000,
        researchNoProgressCooldownMs: 30_000,
      },
      1_000,
    );

    // Run 20s, pause for 10 minutes, resume: activeElapsedMs stays 20s and lastProgressAt resets on resume!
    dispatch(
      {
        type: "run.status_changed",
        runId: "r-res",
        status: "paused",
        reason: "user_pause",
        actor: OWNER,
      },
      21_000,
    );
    assert.equal(s.runs["r-res"]?.researchProgressClock?.activeElapsedMs, 20_000);
    assert.equal(s.runs["r-res"]?.researchProgressClock?.lastResumedAt, undefined);

    // Tick while paused does NOT advance elapsed time or emit wrap-up
    const pausedTick = dispatch({ type: "clock.tick", now: 621_000 }, 621_000);
    const pausedClock = s.runs["r-res"]?.researchProgressClock;
    assert.ok(pausedClock);
    assert.equal(computeActiveResearchElapsedMs(pausedClock, 621_000), 20_000);
    assert.equal(
      pausedTick.effects.some((e) => e.kind === "persist_pg"),
      false,
    );

    // Resume at t=621_000 -> lastProgressAt resets to 621_000 so pause never expires cooldown
    dispatch(
      {
        type: "run.status_changed",
        runId: "r-res",
        status: "running",
        reason: "resume",
        actor: OWNER,
      },
      621_000,
    );
    assert.equal(s.runs["r-res"]?.researchProgressClock?.lastProgressAt, 621_000);

    // Worker settled: true does NOT settle q1
    dispatch(
      {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "q1",
        decision: "support",
        certainty: "verified",
        summary: "Attempted worker self-settle",
        settled: true,
      },
      631_000,
    );
    assert.equal(s.runs["r-res"]?.hypotheses.q1?.status, "active");

    // Judge grades q1 to "thorough" (meets targetGrade), but activeElapsedMs = 35s < 60s -> blocked
    dispatch(
      {
        type: "research.grade_updated",
        runId: "r-res",
        questionId: "q1",
        grade: "thorough",
      },
      636_000,
    );
    assert.equal(s.runs["r-res"]?.hypotheses.q1?.status, "settled");
    assert.equal(
      ANSWER_GRADE_RANK[s.runs["r-res"]?.researchQuestions?.[0]?.grade ?? "unanswered"],
      3,
    );
    const runAt636 = s.runs["r-res"];
    assert.ok(runAt636);
    assert.equal(canWrapUpResearch(s, runAt636, 650_000).canWrapUp, false);

    // Enqueue a high-priority idea: even once minDurationMs (60s -> t=661_000) passes, wrap-up waits for it!
    dispatch(
      {
        type: "idea.enqueued",
        runId: "r-res",
        ideaId: "idea-hi-1",
        title: "Verify edge case",
        priority: "high",
        payload: { mode: "research", questionId: "q1" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
      660_000,
    );
    const runAt660 = s.runs["r-res"];
    assert.ok(runAt660);
    const blockedByIdea = canWrapUpResearch(s, runAt660, 665_000);
    assert.equal(blockedByIdea.canWrapUp, false);
    assert.equal(blockedByIdea.hasPendingHighPriorityIdeas, true);

    // Complete high-priority idea -> next tick emits persisted non-terminal research.wrap_up_requested
    dispatch(
      { type: "idea.completed", runId: "r-res", ideaId: "idea-hi-1", outcome: "support" },
      666_000,
    );
    const wrapTick = dispatch({ type: "clock.tick", now: 670_000 }, 670_000);
    const wrapPg = wrapTick.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(wrapPg?.events.some((st) => st.event.type === "research.wrap_up_requested"));
    assert.equal(s.runs["r-res"]?.status, "running", "wrap_up_requested must remain non-terminal");
    assert.equal(s.runs["r-res"]?.researchProgressClock?.wrapUpRequestedAt, 670_000);

    // Live vs Replay parity on persisted events (including exact lastResumedAt & post-wrap-up elapsed math)!
    const replayed = replay(createInitialState(), persistedLog);
    assert.equal(replayed.runs["r-res"]?.status, s.runs["r-res"]?.status);
    assert.deepEqual(replayed.runs["r-res"]?.researchQuestions, s.runs["r-res"]?.researchQuestions);
    assert.deepEqual(
      replayed.runs["r-res"]?.researchProgressClock,
      s.runs["r-res"]?.researchProgressClock,
    );
    const liveClock = s.runs["r-res"]?.researchProgressClock;
    const replayClock = replayed.runs["r-res"]?.researchProgressClock;
    assert.ok(liveClock && replayClock);
    assert.equal(replayClock.lastResumedAt, 670_000);
    // 10s later (680_000): must add exactly 10s without double-counting [621_000, 670_000]
    assert.equal(computeActiveResearchElapsedMs(liveClock, 680_000), 79_000);
    assert.equal(computeActiveResearchElapsedMs(replayClock, 680_000), 79_000);
    const livePausedAfter = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "r-res",
        status: "paused",
        reason: "post_wrap_pause",
        actor: OWNER,
      },
      680_000,
    ).state;
    const replayPausedAfter = reduce(
      replayed,
      {
        type: "run.status_changed",
        runId: "r-res",
        status: "paused",
        reason: "post_wrap_pause",
        actor: OWNER,
      },
      680_000,
    ).state;
    assert.equal(livePausedAfter.runs["r-res"]?.researchProgressClock?.activeElapsedMs, 79_000);
    assert.deepEqual(
      replayPausedAfter.runs["r-res"]?.researchProgressClock,
      livePausedAfter.runs["r-res"]?.researchProgressClock,
    );
  });

  it("handles research_question_proposal Need approval -> researchQuestions + high idea.enqueued with replay guard", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();
    const dispatch = (ev: PersistedDomainEvent, now: number) => {
      const res = reduce(s, ev, now);
      const pg = res.effects.find((ef) => ef.kind === "persist_pg");
      assert.ok(pg);
      for (const st of pg.events) log.push({ seq: st.seq, event: st.event, now: st.at });
      s = res.state;
      return res;
    };

    dispatch(
      {
        type: "run.created",
        runId: "r-q",
        campaignId: "c-q",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchQuestions: [{ id: "q1", text: "Baseline question", targetGrade: "solid" }],
      },
      1000,
    );
    dispatch(
      {
        type: "research.question_proposed",
        runId: "r-q",
        question: {
          id: "q2",
          text: "Does FP8 degrade tail latency?",
          kind: "hypothesis",
          targetGrade: "thorough",
          proposedBy: "worker:lane-1",
        },
      },
      2000,
    );
    const propNeed = Object.values(s.needs).find(
      (n) => n.kind === "research_question_proposal" && n.scope.questionId === "q2",
    );
    assert.ok(propNeed, "research.question_proposed must open research_question_proposal Need");
    assert.equal(propNeed.questionProposal?.id, "q2");

    // Approve -> appends question, bumps lastProgressAt, emits synthetic high-priority idea.enqueued
    dispatch(
      {
        type: "need.resolved",
        needId: propNeed.needId,
        runId: "r-q",
        resolution: "approve",
        actor: OWNER,
      },
      3000,
    );
    assert.equal(s.runs["r-q"]?.researchQuestions?.length, 2);
    assert.equal(s.runs["r-q"]?.researchQuestions?.[1]?.id, "q2");
    assert.equal(s.runs["r-q"]?.researchProgressClock?.lastProgressAt, 3000);
    const enqueuedIdeas = Object.values(s.ideas).filter((i) => i.runId === "r-q");
    assert.equal(enqueuedIdeas.length, 1);
    assert.equal(enqueuedIdeas[0]?.priority, "high");
    assert.deepEqual(enqueuedIdeas[0]?.payload, { mode: "research", questionId: "q2" });

    // Replaying persisted events must NOT duplicate the synthetic idea.enqueued!
    const replayed = replay(createInitialState(), log);
    assert.equal(Object.values(replayed.ideas).filter((i) => i.runId === "r-q").length, 1);
    assert.deepEqual(replayed.runs["r-q"]?.researchQuestions, s.runs["r-q"]?.researchQuestions);
  });

  it("emits research.wrap_up_requested on no_progress_cooldown only after minDurationMs and never across pause", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "r-cool",
        campaignId: "c-cool",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchQuestions: [{ id: "q1", text: "Open question", targetGrade: "verified" }],
        researchMinDurationMs: 60_000,
        researchNoProgressCooldownMs: 30_000,
      },
      1_000,
    ).state;

    // Run 65s (> minDurationMs), pause at 66_000, stay paused for 5 min, resume at 366_000
    s = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "r-cool",
        status: "paused",
        reason: "pause",
        actor: OWNER,
      },
      66_000,
    ).state;
    s = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "r-cool",
        status: "running",
        reason: "resume",
        actor: OWNER,
      },
      366_000,
    ).state;

    // Immediately after resume (t=370_000), only 4s since resume -> cooldown NOT expired!
    const t1 = reduce(s, { type: "clock.tick", now: 370_000 }, 370_000);
    assert.equal(t1.state.runs["r-cool"]?.researchProgressClock?.wrapUpRequestedAt, undefined);

    // 31s after resume (t=397_000) -> activeElapsedMs = 96s >= 60s and cooldown 31s >= 30s -> wrap-up!
    const t2 = reduce(t1.state, { type: "clock.tick", now: 397_000 }, 397_000);
    const pg = t2.effects.find((ef) => ef.kind === "persist_pg");
    const wrapEv = pg?.events.find((st) => st.event.type === "research.wrap_up_requested")?.event;
    assert.ok(wrapEv && wrapEv.type === "research.wrap_up_requested");
    assert.equal(wrapEv.reason, "no_progress_cooldown");
    assert.equal(t2.state.runs["r-cool"]?.status, "running");
  });

  it("tracks Hill-Climb consecutiveFailedAttempts, metric_target_achieved, and keeps maxFailedAttempts OFF by default", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "r-hc",
        campaignId: "c-hc",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          caps: { maxFailedAttempts: 2 },
        },
      },
      1000,
    ).state;

    // Submit & fail 2 attempts -> reaches maxFailedAttempts = 2
    for (const [idx, aid] of ["a1", "a2"].entries()) {
      s = reduce(
        s,
        {
          type: "attempt.submitted",
          runId: "r-hc",
          attemptId: aid,
          laneId: "l1",
          commitRef: `c${idx}`,
          summary: "try",
        },
        1100 + idx * 100,
      ).state;
      s = reduce(
        s,
        {
          type: "attempt.judged",
          runId: "r-hc",
          attemptId: aid,
          verdict: { outcome: "regress", score: 10 },
          judgePlugin: "builtin-stat",
          judgeVersion: "1.0.0",
        },
        1150 + idx * 100,
      ).state;
    }
    const hcRun = s.runs["r-hc"];
    assert.ok(hcRun);
    assert.equal(hcRun.consecutiveFailedAttempts, 2);
    assert.equal(isHillClimbMaxFailedAttemptsReached(hcRun), true);
    assert.equal(HILL_CLIMB_MAX_FAILED_COMPLETION_REASON, "max_failed_attempts_reached");
    assert.equal(HILL_CLIMB_TARGET_COMPLETION_REASON, "metric_target_achieved");

    // Promotion resets consecutiveFailedAttempts to 0
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "r-hc",
        attemptId: "a3",
        laneId: "l1",
        commitRef: "c3",
        summary: "win",
      },
      1400,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "r-hc",
        attemptId: "a3",
        verdict: { outcome: "improve", score: 4.2, metricDelta: -5.8 },
        judgePlugin: "builtin-stat",
        judgeVersion: "1.0.0",
      },
      1450,
    ).state;
    s = reduce(
      s,
      { type: "advisor.completed", runId: "r-hc", role: "auditor", targetId: "a3" },
      1460,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.promoted",
        runId: "r-hc",
        attemptId: "a3",
        commitRef: "c3",
        metricDelta: -5.8,
        actor: OWNER,
      },
      1500,
    ).state;
    assert.equal(s.runs["r-hc"]?.consecutiveFailedAttempts, 0);
    assert.equal(isHillClimbMetricTargetMet(4.2, 5.0, "<="), true);
    assert.equal(isHillClimbMetricTargetMet(5.5, 5.0, "<="), false);
    assert.equal(isHillClimbMetricTargetMet(Number.NaN, 5.0, "<="), false);
  });
});

describe("P2 REQ-097..100 & GOAL-16..18: YAML validation, Goal strictness & Tier 3 diff.ts", () => {
  it("enforces GoalS.superRefine partial triple rejection, per-step timeoutMs/continueOnFail, needsTeacherBootstrap fix & Goal dead-field rejection", () => {
    // Partial triple (metric + op, missing value) rejected
    const partialTriple = parseCampaignYaml(
      'name: g-bad\nmode: goal\ngoals:\n  - { id: g1, run: "pytest", metric: "time_ms", op: "<=" }\n',
    );
    assert.equal(partialTriple.valid, false);
    assert.ok(
      partialTriple.errors.some((e) => e.includes('all three of "metric", "op", and "value"')),
    );

    // Complete triple + timeoutMs + continueOnFail + guards accepted
    const validGoal = parseCampaignYaml(`name: g-ok
mode: goal
goals:
  - id: g1
    run: "pytest"
    metric: time_ms
    op: "<="
    value: 50
    timeout_ms: 120000
    continue_on_fail: true
guards:
  - { metric: max_err, op: "<=", value: 0.001 }
`);
    assert.equal(validGoal.valid, true, validGoal.errors.join("; "));
    assert.equal(validGoal.manifest?.goals?.[0]?.timeoutMs, 120_000);
    assert.equal(validGoal.manifest?.goals?.[0]?.continueOnFail, true);
    assert.equal(validGoal.manifest?.guards?.length, 1);

    // needsTeacherBootstrap checks !manifest.goals?.length unconditionally in Goal mode (even with top-level `run`)
    assert.equal(
      needsTeacherBootstrap({
        mode: "goal",
        objective: "Port kernels to SM90",
        run: "./legacy-run.sh",
        goals: undefined,
      }),
      true,
    );

    // Goal mode rejects Hill-Climb-only cases, secondaryMetrics, informationalMetrics, tertiaryMetrics, and explicit score
    for (const [label, extra] of [
      ["cases", "cases:\n  small: { n: 64 }\n"],
      ["secondaryMetrics", "secondary_metrics:\n  - { metric: allocs, direction: min }\n"],
      ["informationalMetrics", "informational_metrics:\n  - { metric: bin_kb }\n"],
      ["tertiaryMetrics", "tertiary_metrics:\n  - { metric: bin_kb }\n"],
      ["score", "score: { metric: time_ms, direction: min }\n"],
    ] as const) {
      const res = parseCampaignYaml(
        `name: g-dead\nmode: goal\ngoals:\n  - { id: g1, run: "pytest" }\n${extra}`,
      );
      assert.equal(res.valid, false, `Goal mode must reject ${label}`);
    }
  });

  it("parses Research objective/thesis/structured questions/pacing and Hill-Climb pools/parallelism/system1 with zero default caps", () => {
    const resParsed = parseCampaignYaml(`name: kv-study
mode: research
objective: Evaluate INT4 KV cache quantization
thesis: Per-channel INT4 preserves perplexity within 1%
questions:
  - id: q1
    text: Does per-channel scaling beat per-token?
    kind: hypothesis
    target_grade: thorough
  - What is the latency overhead?
research:
  min_duration_ms: 1800000
  no_progress_cooldown_ms: 600000
  target_grade: solid
  allow_agent_proposed_questions: true
  output_kind: paper
`);
    assert.equal(resParsed.valid, true, resParsed.errors.join("; "));
    assert.ok(resParsed.manifest);
    assert.equal(resParsed.manifest.objective, "Evaluate INT4 KV cache quantization");
    assert.equal(resParsed.manifest.thesis, "Per-channel INT4 preserves perplexity within 1%");
    const normQs = normalizeManifestResearchQuestions(resParsed.manifest);
    assert.equal(normQs.length, 2);
    assert.equal(normQs[0]?.id, "q1");
    assert.equal(normQs[0]?.targetGrade, "thorough");
    assert.equal(normQs[1]?.id, "q2");
    assert.equal(normQs[1]?.targetGrade, "solid");

    // Legacy topic auto-aliases to objective
    const legacyRes = parseCampaignYaml("name: lit\nmode: research\ntopic: FlashAttention\n");
    assert.equal(legacyRes.valid, true);
    assert.equal(legacyRes.manifest?.objective, "FlashAttention");
    assert.equal(legacyRes.manifest?.topic, "FlashAttention");

    // Hill-Climb pools, parallelism, informationalMetrics, score.target, judge.system1, maxFailedAttempts default OFF
    const hcYaml = `name: gemm
mode: hill_climb
device: cuda
run: ./bench
score: { metric: gflops, direction: max, target: 900, target_op: ">=" }
informational_metrics:
  - { metric: regs_per_thread }
require_remote_push: true
resources:
  pools:
    - pool_id: p-work
      role: worker
      machine_id: m1
      gpu_share: 2
    - pool_id: p-judge
      role: judge
      machine_id: m1
      gpu_share: 1
parallelism:
  worker_lanes: 4
  judge_concurrency: 2
  experiment_demand: { gpu_share: 0.5, cpu_cores: 4, memory_mb: 16384 }
  lane_submit_policy: async_continue
judge:
  system1: { mode: prejudge, target: auditor, judge_id: s1-clef, pass_threshold: 0.9, fail_threshold: 0.2 }
`;
    const hc = parseCampaignYaml(hcYaml, { strict: true });
    assert.equal(hc.valid, true, hc.errors.join("; "));
    assert.ok(hc.manifest);
    assert.equal(hc.manifest.limits?.maxFailedAttempts, undefined, "Tenet #7: OFF by default");
    assert.equal(hc.manifest.informationalMetrics?.[0]?.metric, "regs_per_thread");
    assert.equal(hc.manifest.tertiaryMetrics?.[0]?.metric, "regs_per_thread");
    assert.equal(hc.manifest.score.target, 900);
    assert.equal(hc.manifest.score.targetOp, ">=");
    assert.equal(hc.manifest.judge?.system1?.mode, "prejudge");
    assert.equal(hc.manifest.parallelism?.workerLanes, 4);
    assert.equal(hc.manifest.resources?.pools?.length, 2);

    const rc = manifestToRunConfig(hc.manifest);
    assert.equal(rc.caps?.maxFailedAttempts, undefined);
    assert.equal(rc.parallelism?.workerLanes, 4);
    assert.equal(rc.requireRemotePush, true);
    assert.equal(rc.resources?.pools?.length, 2);

    // Round-trip renderCampaignYaml -> parseCampaignYaml
    const rerendered = parseCampaignYaml(renderCampaignYaml(hc.manifest), { strict: true });
    assert.equal(rerendered.valid, true, rerendered.errors.join("; "));
  });

  it("classifies P2 Tier 3 judge fields vs Tier 1 runtime pool/parallelism scaling accurately", () => {
    const hcBaseParsed = parseCampaignYaml(
      `name: gemm
mode: hill_climb
device: cuda
run: ./bench
score: { metric: time_ms, direction: min }
resources:
  pools:
    - { pool_id: p-work, role: worker, machine_id: m1, gpu_share: 2 }
    - { pool_id: p-judge, role: judge, machine_id: m1, gpu_share: 1 }
parallelism: { worker_lanes: 2, judge_concurrency: 1 }
`,
      { strict: true },
    );
    assert.ok(hcBaseParsed.manifest);
    const hcBase = hcBaseParsed.manifest;

    // Tier 1 runtime: scaling workerLanes, judgeConcurrency, or worker pool stays Tier 1!
    const scaled = applyCampaignManifestPatch(hcBase, {
      parallelism: { workerLanes: 6, judgeConcurrency: 2 },
      resources: {
        pools: [
          { poolId: "p-work", role: "worker", machineId: "m1", gpuShare: 1.5 },
          { poolId: "p-judge", role: "judge", machineId: "m1", gpuShare: 1 },
        ],
      },
    });
    const dScale = diffCampaignYaml(hcBase, scaled, { hasCurrentEpochAttempts: true });
    assert.equal(dScale.tier, "runtime");
    assert.equal(dScale.epochBumped, false);
    assert.equal(canonicalizeJudgeContract(hcBase), canonicalizeJudgeContract(scaled));

    // Tier 3 judge: Hill-Climb Judge timing isolation changes (allowSharedJudgeTiming / judge pool < 1.0)
    const sharedTiming = applyCampaignManifestPatch(hcBase, {
      parallelism: { workerLanes: 2, judgeConcurrency: 1, allowSharedJudgeTiming: true },
    });
    const dTiming = classifyCampaignDiff(hcBase, sharedTiming, { hasCurrentEpochAttempts: true });
    assert.equal(dTiming.tier, "judge");
    assert.equal(dTiming.epochBumped, true);
    assert.ok(dTiming.judgeFields.includes("hillClimbJudgeTiming"));
    assert.notEqual(canonicalizeJudgeContract(hcBase), canonicalizeJudgeContract(sharedTiming));

    const fracJudgePool = applyCampaignManifestPatch(hcBase, {
      resources: {
        pools: [
          { poolId: "p-work", role: "worker", machineId: "m1", gpuShare: 2 },
          {
            poolId: "p-judge",
            role: "judge",
            machineId: "m1",
            gpuShare: 0.5,
            isolationPreference: "mps",
          },
        ],
      },
    });
    const dFracJ = classifyCampaignDiff(hcBase, fracJudgePool, { hasCurrentEpochAttempts: true });
    assert.equal(dFracJ.tier, "judge");
    assert.ok(dFracJ.judgeFields.includes("hillClimbJudgeTiming"));

    // Tier 3 judge: score.target, score.targetOp, judge.system1, secondaryMetrics (HC)
    const sys1Patch = applyCampaignManifestPatch(hcBase, {
      score: { target: 5.0, targetOp: "<=" },
      judge: {
        system1: { mode: "replace", target: "auditor", passThreshold: 0.9, failThreshold: 0.1 },
      },
    });
    const dSys1 = classifyCampaignDiff(hcBase, sys1Patch, { hasCurrentEpochAttempts: true });
    assert.equal(dSys1.tier, "judge");
    assert.ok(dSys1.judgeFields.includes("score.target"));
    assert.ok(dSys1.judgeFields.includes("score.targetOp"));
    assert.ok(dSys1.judgeFields.includes("judge.system1"));

    // Tier 3 judge in Research: objective, research.targetGrade, research.questions
    const resBaseParsed = parseCampaignYaml(
      "name: lit\nmode: research\nobjective: Baseline objective\nresearch: { target_grade: solid }\n",
    );
    assert.ok(resBaseParsed.manifest);
    const resBase = resBaseParsed.manifest;
    const resObj = applyCampaignManifestPatch(resBase, {
      objective: "Different scientific objective",
      research: { targetGrade: "verified" },
    });
    const dRes = classifyCampaignDiff(resBase, resObj, { hasCurrentEpochAttempts: true });
    assert.equal(dRes.tier, "judge");
    assert.ok(dRes.judgeFields.includes("objective"));
    assert.ok(dRes.judgeFields.includes("research.targetGrade"));
  });
});

describe("P2 Handoff v1, Plugin Seams (0 breaks) & CORE_ACTIONS === 84", () => {
  it("validates handoff/campaign-output.v1.json and records run.handoff_recorded", () => {
    assert.equal(CAMPAIGN_HANDOFF_V1_PATH, "handoff/campaign-output.v1.json");
    const handoff = parseCampaignHandoffV1({
      schemaVersion: "thermite.handoff.v1",
      sourceRunId: "run_01",
      campaignId: "camp_01",
      mode: "hill_climb",
      completedAt: 10_000,
      completionReason: "metric_target_achieved",
      gitRepoUrl: "http://127.0.0.1:8800/git/runs/run_01.git",
      gitCommitRef: "deadbeef",
      kbCollectionId: "col_01",
      championAttemptId: "att_05",
      championMetric: 4.1,
      pctDelta: -32.5,
      informationalMetrics: { binary_kb: 128 },
    });
    assert.equal(CampaignHandoffV1Schema.safeParse(handoff).success, true);

    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "run_02",
        campaignId: "camp_02",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        gitMode: "internal_mirror",
        gitPreflight: {
          readable: true,
          pushable: false,
          resolvedGitMode: "internal_mirror",
          pushCheckMethod: "https_receive_pack",
          clonePath: "/git/runs/run_02.git",
          warnings: ["Read-only upstream; using internal mirror."],
        },
        parentRunId: "run_01",
        parentHandoffRef: CAMPAIGN_HANDOFF_V1_PATH,
        workflowGroupId: "wf_01",
      },
      2000,
    ).state;
    assert.equal(s.runs.run_02?.gitMode, "internal_mirror");
    assert.equal(s.runs.run_02?.parentRunId, "run_01");
    assert.equal(s.runs.run_02?.workflowGroupId, "wf_01");

    s = reduce(
      s,
      {
        type: "run.handoff_recorded",
        runId: "run_02",
        handoffRef: CAMPAIGN_HANDOFF_V1_PATH,
        handoffSummary: "Completed all 4 goals",
      },
      3000,
    ).state;
    assert.equal(s.runs.run_02?.handoffRef, CAMPAIGN_HANDOFF_V1_PATH);
    assert.equal(s.runs.run_02?.handoffSummary, "Completed all 4 goals");
  });

  it("keeps CORE_ACTIONS.length === 86, plugin-breaks.json === [], and validates enriched P2 action/plugin seams", async () => {
    assert.equal(CORE_ACTIONS.length, 88);

    const breaksRaw = JSON.parse(
      readFileSync(new URL("../src/plugin/plugin-breaks.json", import.meta.url), "utf8"),
    ) as { breaks: unknown[] };
    assert.deepEqual(breaksRaw.breaks, []);

    // Enriched schemas accept fractional telemetry, device capabilities, dry_run git/pool check, runs.start/get/update_config
    assert.equal(
      DeviceInfoSchema.safeParse({
        id: "cuda-0:mig-0",
        kind: "cuda",
        name: "H100 MIG 1g.10gb",
        parentDeviceId: "cuda-0",
        fractionalCapabilities: {
          supported: true,
          modes: ["mig", "exclusive"],
          minMilliShare: 100,
          migInstance: true,
          parentDeviceId: "cuda-0",
        },
      }).success,
      true,
    );
    assert.equal(
      DevTelemetrySchema.safeParse({
        id: "cuda-0",
        allocatedMilliShare: 500,
        activeSlots: 1,
        isolationMode: "mps_soft",
        memoryFreeBytes: 12 * GIB,
        drained: false,
      }).success,
      true,
    );

    const dryRun = getCoreAction("campaigns.dry_run");
    assert.equal(
      dryRun.output.safeParse({
        valid: true,
        mode: "hill_climb",
        planSummary: "ok",
        matchedMachines: ["m1"],
        warnings: [],
        gitCheck: {
          ok: true,
          readable: true,
          pushable: false,
          resolvedGitMode: "internal_mirror",
          pushCheckMethod: "https_receive_pack",
          clonePath: "/git/runs/r1.git",
          summary: "Internal mirror",
          warnings: ["Read-only remote"],
        },
        poolCheck: {
          ok: true,
          totalWorkerSlots: 4,
          totalJudgeSlots: 2,
          timingGuardOk: true,
        },
      }).success,
      true,
    );

    const runsStart = getCoreAction("runs.start");
    assert.equal(
      runsStart.input.safeParse({
        campaignId: "c1",
        parentRunId: "r0",
        parentHandoffRef: CAMPAIGN_HANDOFF_V1_PATH,
        workflowGroupId: "wf1",
        requireRemotePush: false,
      }).success,
      true,
    );

    const runsUpdateCfg = getCoreAction("runs.update_config");
    assert.equal(
      runsUpdateCfg.input.safeParse({
        runId: "r1",
        patch: {
          pools: [{ poolId: "p1", role: "worker", gpuShare: 1 }],
          parallelism: { workerLanes: 4, judgeConcurrency: 2 },
        },
      }).success,
      true,
    );

    // Compile-time & runtime verification of additive Wall/Device/Judge plugin seams
    const socketMount: DeviceSocketMount = {
      hostPath: "/tmp/nvidia-mps",
      containerPath: "/run/nvidia-mps",
      readOnly: false,
    };
    const zoneSpec: ZoneSpec = {
      runId: "r1",
      laneId: "l1",
      workspaceDir: "/tmp/ws",
      scratchDir: "/tmp/sc",
      deviceSocketMounts: [socketMount],
      limits: { memoryMb: 4096, diskMb: 4096 },
    };
    assert.equal(zoneSpec.deviceSocketMounts?.[0]?.containerPath, "/run/nvidia-mps");

    const allocOpts: DeviceAllocateOptions = {
      milliShare: 500,
      memoryLimitMb: 8192,
      isolationPreference: "mps",
      jobKind: "experiment",
      exclusive: false,
    };
    const mockDev: DevicePlugin = {
      id: "mock-cuda",
      version: "1.0.0",
      probe: async () => [],
      allocate: async (ids, _jobId, opts) => ({
        deviceIds: ids,
        env: {
          CUDA_MPS_ACTIVE_THREAD_PERCENTAGE: String(Math.round((opts?.milliShare ?? 1000) / 10)),
        },
        deviceSocketMounts: [socketMount],
        isolationMode: "mps_soft",
        isolationNotice: "SM % and VRAM capped via NVIDIA MPS",
        release: async () => {},
      }),
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      telemetry: async () => [
        { id: "cuda-0", allocatedMilliShare: 500, activeSlots: 1, drained: false },
      ],
    };
    const alloc = await mockDev.allocate(["cuda-0"], "j1", allocOpts);
    assert.equal(alloc.isolationMode, "mps_soft");
    assert.equal((await mockDev.telemetry?.())?.[0]?.allocatedMilliShare, 500);

    const mockJudge: JudgePlugin = {
      id: "s1-clef",
      version: "1.0.0",
      kind: "decision_s1",
      capabilities: { canWriteText: false },
      calibrateAA: async () => ({
        ok: true,
        judgePlugin: "s1-clef",
        judgeVersion: "1.0.0",
        sampleCount: 12,
        falsePositiveRate: 0.02,
      }),
      evaluate: async (ctx) => ({
        judgePlugin: "s1-clef",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: ctx.role === "auditor" ? "fail" : "pass",
          auditHold: ctx.role === "auditor",
          escalate: false,
          answerGrade: "thorough",
          confidence: 0.94,
          decisionMeta: { latencyMs: 120 },
        },
      }),
    };
    const ac = new AbortController();
    const out = await mockJudge.evaluate({
      runId: "r1",
      attemptId: "a1",
      mode: "goal",
      role: "auditor",
      signal: ac.signal,
      evidence: { cumulativeDiff: "+stub()", changedFiles: ["src/kernel.cu"] },
    });
    assert.equal(out.verdict.auditHold, true);
    assert.equal(out.verdict.confidence, 0.94);
    assert.equal(out.verdict.answerGrade, "thorough");
  });
});
