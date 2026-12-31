import type { WallBoundary } from "../plugin/wall.ts";
import type { ActorRef } from "../policy/index.ts";
import { scrubDiagnosticSecrets } from "./diagnostics.ts";
import type { IdeaState } from "./ideas.ts";
import type * as T from "./types.ts";
import {
  DEFAULT_BREAKER_CONFIG,
  MAX_PENDING_RESEARCH_REQUESTS,
  MAX_RESEARCH_REQUEST_BYTES,
} from "./types.ts";

export type LaneStatus = "active" | "paused";
export type HypothesisStatus = "active" | "stalled" | "settled";
export type JobStatus = "running" | "cancelling" | "finished";
export type NeedStatus = "open" | "resolved";
type ASt = "submitted" | "judged" | "held";
export type AttemptStatus = ASt | "promoted" | "declined" | "invalidated" | "aborted";

type R<X> = Readonly<X>;
type MapOf<V> = Readonly<Record<string, V>>;
type Strs = readonly string[];
type AdvAt = Readonly<Partial<Record<T.AdvisorRole, number>>>;
type JRecs = readonly T.JudgedVerdictRecord[];
type Dirs = readonly T.ScopedDirective[];
type Devs = readonly T.DeviceInfo[];
type Tels = readonly T.DeviceTelemetry[];

export type PendingAuditState = R<{ targetId: string; role: T.AdvisorRole; deadlineAt: number }>;
type Lane1 = { laneId: string; status: LaneStatus; pauseReason?: string; lastInvalidHash?: string };
type LaneGoal = {
  frontierAttemptId?: string;
  frontierStage?: T.GoalFrontierStage;
  frontierMetMask?: Strs;
  frontierProximity?: number;
  pinnedBaseAttemptId?: string;
  wipHeadAttemptId?: string;
  wipStreak?: number;
  noProgressStreak?: number;
};
type LaneWork = {
  workingPhase?: T.LaneWorkingPhase;
  activeGoalId?: string;
  activeGoalCompeting?: boolean;
  activeIdeaId?: string;
  workerDeviceLabel?: string;
  judgeDeviceLabel?: string;
  wipRef?: string;
  wipCommitRef?: string;
  wipTreeHash?: string;
  wipBaseCommitRef?: string;
  wipBaseAttemptId?: string;
  wipSummary?: string;
  wipTurns?: number;
  sessionGen?: number;
  lastPreview?: T.LaneLastPreview;
  noSubmitTurns?: number;
  identicalPreviewErrorHash?: string;
  identicalPreviewErrorStreak?: number;
  shelvedCount?: number;
  recentShelved?: readonly T.LaneShelvedWip[];
};
export type LaneState = R<
  Lane1 & { identicalInvalidStreak: number; lastAttemptId?: string } & LaneGoal & LaneWork
>;
type Hyp1 = {
  hypothesisId: string;
  status: HypothesisStatus;
  resumedAtRound?: number;
  oscillationTeacherCycles?: number;
  lastOscillationTeacherRound?: number;
};
export type HypothesisState = R<Hyp1 & { history: readonly T.ResearchRoundEntry[] }>;
type R1 = { runId: string; campaignId: string; mode: T.RunMode; status: T.RunStatus };
type R2 = { config: T.RunConfig; championAttemptId?: string; infraCrashStreak: number };
type R3 = { advisorsPaused: boolean; advisorLastAt: AdvAt; activeDirectives: Dirs };
type R4 = { pendingAudits: MapOf<PendingAuditState>; pendingRejudges: Strs };
type R5 = { lanes: MapOf<LaneState>; hypotheses: MapOf<HypothesisState> };
export type RunState = R<
  R1 &
    R2 &
    R3 &
    R4 &
    R5 & {
      lastGitSync?: T.GitSyncStatus;
      usage?: T.UsageTotals;
      bootstrap?: T.RunBootstrapState;
      campaignYaml?: string;
      campaignRevision?: number;
      judgeEpoch?: number;
      judgeContractDigest?: string;
      repoId?: string;
      remoteUrl?: string;
      devicePool?: string;
      hasInvalidatedAttempt?: boolean;
      epochBaseCommitRef?: string;
      epochBaseAttemptId?: string;
      epochChampions?: MapOf<string>;
      epochBaseline?: T.EpochBaselineState;
      campaignRevisions?: readonly T.CampaignRevisionEntry[];
      startup?: T.RunStartupState;
      runtimePrepare?: T.RunRuntimePrepareState;
      latestRuntimeImageDigest?: string;
      pendingArtifactSync?: T.PendingArtifactSyncState;
      startedAt?: number;
      createdAt?: number;
      archivedAt?: number;
      pendingAACalibrationEpoch?: number;
      aaCalibratedEpoch?: number;
      frontierAttemptId?: string;
      frontierStage?: T.GoalFrontierStage;
      frontierMetMask?: Strs;
      frontierProximity?: number;
      frontierGeneration?: number;
      frontierPinGeneration?: number;
      frontierAdvanceSeq?: number;
      wipHeadAttemptId?: string;
      wipStreak?: number;
      noProgressStreak?: number;
      bestFrontierAttemptId?: string;
      pinnedBaseAttemptId?: string;
      goalFootprints?: Readonly<Record<string, Strs>>;
      teacherRun?: T.TeacherRunLease;
      teacherLastStartedAt?: number;
      teacherLastCompletedAt?: number;
      researchRequests?: readonly T.WorkerResearchRequest[];
      lastWorkerActivityAt?: number;
      gitMode?: T.RunGitMode;
      gitPreflight?: T.GitPreflightResult;
      parentRunId?: string;
      parentHandoffRef?: string;
      workflowGroupId?: string;
      handoffRef?: string;
      handoffSummary?: string;
      researchProgressClock?: T.ResearchProgressClock;
      researchQuestions?: readonly T.ResearchQuestionSpec[];
      researchTargetGrade?: T.AnswerGrade;
      consecutiveFailedAttempts?: number;
      workerBaselines?: MapOf<T.WorkerBaselineEntry>;
      blockedGoalIds?: Strs;
    }
>;
type M1 = {
  machineId: string;
  status: T.MachineStatus;
  degraded: boolean;
  degradedReason?: string;
  wallPlugin: string;
};
type M2 = {
  wallVersion: string;
  wallBoundary?: WallBoundary;
  wallPassed: boolean;
  wallProofDigest?: string;
  wallDetail?: string;
};
type M3 = { devices: Devs; telemetry: Tels; activeJobs: Strs; infraCrashStreak: number };
export type MachineState = R<
  M1 &
    M2 &
    M3 & {
      enrolledAt: number;
      lastHeartbeatAt?: number;
      bootId?: string;
      runnerVersion?: string;
      reportedActiveJobs?: Strs;
      deviceProbes?: readonly T.MachineDeviceProbe[];
      runtimeCapabilities?: T.MachineRuntimeCapabilities;
      artifacts?: readonly T.MachineArtifactInfo[];
    }
>;
type JE1 = {
  machineId: string;
  status: JobStatus;
  outcome?: T.JobOutcome;
  errorHash?: string;
  error?: string;
};
type JE2 = {
  metrics?: T.MetricSamples;
  artifactsDigest?: string;
  cancelEmittedAt?: number;
  dispatchedAt?: number;
  finishedAt?: number;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly T.JobStepResult[];
  uploadedArtifacts?: readonly T.UploadedAttemptArtifact[];
  artifactWarnings?: Strs;
};
export type JobState = Omit<
  T.JobSpec,
  "commitRef" | "reason" | "hiddenRepo" | "hiddenMounts" | "hiddenFiles"
> &
  R<JE1 & JE2>;
type A1 = { attemptId: string; runId: string; laneId: string; parentId?: string };
type A2 = { commitRef: string; summary: string; status: AttemptStatus; verdict?: T.Verdict };
type A3 = { judgePlugin?: string; judgeVersion?: string; verdicts: JRecs; rejudges: JRecs };
type A4 = { pendingNeedId?: string; metricDelta?: number; gitSync?: T.GitSyncStatus };
export type AttemptState = R<
  A1 &
    A2 &
    A3 &
    A4 & {
      model?: T.AttemptModelProvenance;
      usage?: T.UsageTotals;
      campaignRevision?: number;
      judgeEpoch?: number;
      runtimeImageDigest?: string;
      runtimeCacheHit?: boolean;
      baseCommitRef?: string;
      changedFiles?: Strs;
      abortedReason?: string;
      ideaId?: string;
      ideaClaimToken?: number;
      targetGoalIds?: Strs;
      frontierGeneration?: number;
      submittedAt?: number;
    }
>;
type N1 = { needId: string; runId: string; kind: T.NeedKind; scope: T.NeedScope; summary: string };
type N2 = { status: NeedStatus; openedAt: number; deadlineAt?: number; resolvedAt?: number };
export type NeedState = R<
  N1 &
    N2 & {
      resolution?: T.NeedResolution;
      resolvedBy?: ActorRef;
      advisory?: boolean;
      questionProposal?: T.ResearchQuestionSpec;
      blocker?: T.NeedBlockerDetail;
    }
>;
type C1 = { seq: number; lastNow: number; runs: MapOf<RunState>; machines: MapOf<MachineState> };
type C2 = {
  jobs: MapOf<JobState>;
  attempts: MapOf<AttemptState>;
  needs: MapOf<NeedState>;
  ideas: MapOf<IdeaState>;
};
export type ControlState = R<C1 & C2>;
type SP1 = { r?: RunState; m?: MachineState; j?: JobState };
export type StatePatch = SP1 & {
  a?: AttemptState;
  n?: NeedState;
  i?: IdeaState;
  ideas?: MapOf<IdeaState>;
};

export const put = <V>(m: MapOf<V>, k: string, v: V): MapOf<V> => ({ ...m, [k]: v });
export const mergeState = (s: ControlState, p: StatePatch): ControlState => ({
  ...s,
  runs: p.r ? put(s.runs, p.r.runId, p.r) : s.runs,
  machines: p.m ? put(s.machines, p.m.machineId, p.m) : s.machines,
  jobs: p.j ? put(s.jobs, p.j.jobId, p.j) : s.jobs,
  attempts: p.a ? put(s.attempts, p.a.attemptId, p.a) : s.attempts,
  needs: p.n ? put(s.needs, p.n.needId, p.n) : s.needs,
  ideas: p.ideas ? p.ideas : p.i ? put(s.ideas, p.i.ideaId, p.i) : s.ideas,
});
export function createInitialState(): ControlState {
  return {
    seq: 0,
    lastNow: 0,
    runs: {},
    machines: {},
    jobs: {},
    attempts: {},
    needs: {},
    ideas: {},
  };
}
export const upsertOp = (table: T.ProjectionTable, id: string, data: unknown, runId?: string) =>
  ({ table, op: "upsert", id, ...(runId !== undefined ? { runId } : {}), data }) as T.ProjectionOp;
export const deleteOp = (table: T.ProjectionTable, id: string, runId?: string) =>
  ({
    table,
    op: "delete",
    id,
    ...(runId !== undefined ? { runId } : {}),
    data: null,
  }) as T.ProjectionOp;

export function diffProjections(prev: ControlState, next: ControlState): T.ProjectionOp[] {
  const ops: T.ProjectionOp[] = [];
  type Opt<V> = MapOf<V> | undefined;
  type Rid<V> = (v: V) => string;
  const diff = <V>(t: T.ProjectionTable, p: Opt<V>, n: MapOf<V>, rid?: Rid<V>, pfx = "") => {
    if (n === p) return;
    for (const [k, v] of Object.entries(n))
      if (v !== p?.[k]) ops.push(upsertOp(t, `${pfx}${k}`, v, rid?.(v)));
    if (p) {
      for (const [k, v] of Object.entries(p))
        if (!Object.hasOwn(n, k)) ops.push(deleteOp(t, `${pfx}${k}`, rid?.(v)));
    }
  };
  if (next.runs !== prev.runs) {
    for (const [id, r] of Object.entries(next.runs)) {
      const pr = prev.runs[id];
      if (r === pr) continue;
      ops.push(upsertOp("runs", id, r, id));
      diff("lanes", pr?.lanes, r.lanes, () => id, `${id}:`);
      diff("hypotheses", pr?.hypotheses, r.hypotheses, () => id, `${id}:`);
    }
    for (const [id, pr] of Object.entries(prev.runs)) {
      if (Object.hasOwn(next.runs, id)) continue;
      ops.push(deleteOp("runs", id, id));
      for (const lid of Object.keys(pr.lanes)) ops.push(deleteOp("lanes", `${id}:${lid}`, id));
      for (const hid of Object.keys(pr.hypotheses))
        ops.push(deleteOp("hypotheses", `${id}:${hid}`, id));
    }
  }
  diff("machines", prev.machines, next.machines);
  diff("jobs", prev.jobs, next.jobs, (j) => j.runId);
  diff("attempts", prev.attempts, next.attempts, (a) => a.runId);
  diff("needs", prev.needs, next.needs, (n) => n.runId);
  diff("ideas", prev.ideas, next.ideas, (i) => i.runId);
  return ops;
}

export const resolveBreakerConfig = (c: T.RunConfig) => {
  const rawWip = c.goalWipRepairLimit;
  const goalWipRepairLimit =
    typeof rawWip === "number" && Number.isFinite(rawWip)
      ? Math.max(0, Math.trunc(rawWip))
      : DEFAULT_BREAKER_CONFIG.goalWipRepairLimit;
  return { ...DEFAULT_BREAKER_CONFIG, ...c, goalWipRepairLimit };
};
export const isPublicLiveRun = (run: RunState | undefined): boolean => run?.config.live === true;
export const isTerminalRunStatus = (status: T.RunStatus): boolean =>
  status === "closed" || status === "completed";
export const isTerminalRun = (run: RunState | undefined): boolean =>
  run !== undefined && isTerminalRunStatus(run.status);
export const effectiveRunStartupStage = (
  run: Pick<RunState, "startup"> | undefined,
): T.RunStartupStage => run?.startup?.stage ?? "ready";
export const isTerminalAttemptStatus = (status: AttemptStatus): boolean =>
  status === "promoted" ||
  status === "invalidated" ||
  status === "declined" ||
  status === "aborted";
export const isMachineEligible = (m: MachineState | undefined): m is MachineState =>
  m !== undefined && m.status === "online" && m.wallPassed && !m.degraded;

export const isContainerIsolatedMachine = (
  m: Pick<MachineState, "wallBoundary" | "wallPassed" | "wallPlugin">,
): boolean =>
  m.wallPassed && (m.wallBoundary ? m.wallBoundary !== "app" : m.wallPlugin !== "wall-host");

export function getPinnedMachineIds(res?: T.ResourceAllocation): readonly string[] {
  if (!res) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const id = raw?.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  if (res.machineId) add(res.machineId);
  if (res.machines?.length) {
    for (const m of res.machines) add(m.machineId);
  }
  if (res.pools?.length) {
    for (const p of res.pools) add(p.machineId);
  }
  return out;
}

export function filterMachinesByIsolationPreference(
  physicalMatches: readonly MachineState[],
  pinnedMachineIds?: ReadonlySet<string> | readonly string[],
): MachineState[] {
  const hasIsolated = physicalMatches.some((m) => isContainerIsolatedMachine(m));
  if (!hasIsolated) return [...physicalMatches];
  const pinned: ReadonlySet<string> | null = !pinnedMachineIds
    ? null
    : "has" in pinnedMachineIds
      ? pinnedMachineIds
      : pinnedMachineIds.length > 0
        ? new Set(pinnedMachineIds)
        : null;
  return physicalMatches.filter(
    (m) => isContainerIsolatedMachine(m) || (pinned?.has(m.machineId) ?? false),
  );
}

export function sanitizeJobError(raw: string | undefined, maxLen = 160): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = scrubDiagnosticSecrets(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const lim = Math.max(16, Math.trunc(maxLen));
  return cleaned.length > lim ? `${cleaned.slice(0, lim - 1)}…` : cleaned;
}
const cmpM = (a: MachineState, b: MachineState) =>
  Number(isContainerIsolatedMachine(b)) - Number(isContainerIsolatedMachine(a)) ||
  a.activeJobs.length - b.activeJobs.length ||
  a.machineId.localeCompare(b.machineId);

export type SelectEligibleMachineOptions = R<{
  hasHeadroom?: (m: MachineState) => boolean;
}>;

export const selectEligibleMachine = (
  s: ControlState,
  run?: RunState,
  devicePool?: string,
  opts?: SelectEligibleMachineOptions,
) => {
  const allocs = run ? getMachineAllocations(run.config.resources) : [];
  const pinnedIds = run ? getPinnedMachineIds(run.config.resources) : [];
  const pinnedSet = pinnedIds.length > 0 ? new Set(pinnedIds) : null;
  const allowed = allocs.length > 0 ? new Set(allocs.map((a) => a.machineId)) : pinnedSet;
  const pool =
    devicePool ??
    run?.devicePool ??
    (run?.config.resources?.gpuCount && run.config.resources.gpuCount > 0 ? "gpu" : undefined);
  const physicalMatches = Object.values(s.machines).filter((m) => {
    if (!isMachineEligible(m)) return false;
    if (allowed && !allowed.has(m.machineId)) return false;
    if (pool && !machineMatchesDevicePool(m, pool)) return false;
    const slice =
      getAllocationForMachine(run?.config.resources, m.machineId) ??
      (allocs.length === 0 ? run?.config.resources : undefined);
    if (slice) {
      const errs = checkSliceAgainstMachine(m, m.machineId, pool ?? "cpu", slice, false);
      if (errs.length > 0) return false;
    }
    return true;
  });
  const isolationFiltered = filterMachinesByIsolationPreference(
    physicalMatches,
    pinnedSet ?? undefined,
  );
  const admitted = opts?.hasHeadroom
    ? isolationFiltered.filter((m) => opts.hasHeadroom?.(m))
    : isolationFiltered;
  return admitted.sort(cmpM)[0];
};
export const NON_WORKER_LANE_IDS: ReadonlySet<string> = new Set([
  "epoch-baseline",
  "prepare-runtime",
  "bootstrap",
]);

export function isNonWorkerLaneId(laneId: string): boolean {
  return NON_WORKER_LANE_IDS.has(laneId);
}

/**
 * Returns `true` when `laneId` belongs to the run's currently configured worker lanes:
 * - Excludes internal non-worker lanes (`epoch-baseline`, `prepare-runtime`, `bootstrap`).
 * - When `config.parallelism.workerLanes` is explicitly configured, excludes numbered
 *   retired ghost lanes `lane-<k>` with `k > workerLanes` (e.g. `lane-2` after shrinking to 1).
 */
export function isConfiguredWorkerLaneId(run: RunState, laneId: string): boolean {
  if (NON_WORKER_LANE_IDS.has(laneId)) return false;
  const rawLimit = run.config.parallelism?.workerLanes;
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1) {
    const limit = Math.max(1, Math.min(64, Math.trunc(rawLimit)));
    const match = /^lane-(\d+)$/.exec(laneId);
    if (match?.[1]) {
      const idx = Number(match[1]);
      return idx >= 1 && idx <= limit;
    }
  }
  return true;
}

/** Resolves concrete configured worker lane IDs (`["lane-1", ..., "lane-N"]`); `[]` for research. */
export function resolveConfiguredWorkerLaneIds(
  run: RunState,
  workerLanesOverride?: number,
): readonly string[] {
  if (run.mode === "research") return [];
  const raw =
    typeof workerLanesOverride === "number" &&
    Number.isFinite(workerLanesOverride) &&
    workerLanesOverride >= 1
      ? workerLanesOverride
      : run.config.parallelism?.workerLanes;
  const explicit =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : undefined;
  const lanePools = (run.config.resources?.pools ?? []).filter(
    (p) => typeof p.role === "object" && p.role !== null && typeof p.role.laneId === "string",
  );
  const allocs = getMachineAllocations(run.config.resources);
  const count = Math.min(
    64,
    Math.max(1, explicit ?? (lanePools.length > 0 ? lanePools.length : Math.max(allocs.length, 1))),
  );
  return Array.from({ length: count }, (_, idx) => `lane-${idx + 1}`);
}

export type OpenBlockingLaneNeed = R<{ needId: string; kind: T.NeedKind }>;
const LANE_BLOCKING_KINDS = new Set<T.NeedKind>([
  "audit_hold",
  "audit_timeout",
  "worker_blocked",
  "build_loop",
  "goal_stalled",
]);

/** Returns an open non-advisory blocking Need holding `(runId, laneId)` (or run-scoped `infra_paused`). */
export function hasOpenBlockingNeedOnLane(
  state: ControlState,
  runId: string,
  laneId: string,
): OpenBlockingLaneNeed | null {
  let fallback: OpenBlockingLaneNeed | null = null;
  for (const n of Object.values(state.needs)) {
    if (n.runId !== runId || n.status !== "open" || n.advisory === true) continue;
    if (n.kind === "infra_paused") {
      if ((n.scope.laneId === undefined || n.scope.laneId === laneId) && !fallback)
        fallback = { needId: n.needId, kind: n.kind };
      continue;
    }
    if (!LANE_BLOCKING_KINDS.has(n.kind)) continue;
    const lid =
      n.scope.laneId ??
      n.blocker?.laneId ??
      (n.scope.attemptId ? state.attempts[n.scope.attemptId]?.laneId : undefined);
    if (lid !== laneId) continue;
    if (n.kind === "audit_hold" || n.kind === "audit_timeout")
      return { needId: n.needId, kind: n.kind };
    if (!fallback) fallback = { needId: n.needId, kind: n.kind };
  }
  return fallback;
}

const isOpenAuditNeed = (n: NeedState | undefined, runId: string): boolean =>
  n !== undefined &&
  n.runId === runId &&
  n.status === "open" &&
  (n.kind === "audit_hold" || n.kind === "audit_timeout");

/** True when a Goal run has a current-epoch passing attempt in `status === "held"` with open audit hold. */
export function hasHeldPassingGoalAttempt(state: ControlState, run: RunState): boolean {
  if (run.mode !== "goal") return false;
  const curEpoch = run.judgeEpoch ?? 1;
  for (const a of Object.values(state.attempts)) {
    if (a.runId !== run.runId || a.status !== "held" || a.verdict?.outcome !== "pass") continue;
    const attemptEpoch = a.verdicts[a.verdicts.length - 1]?.judgeEpoch ?? a.judgeEpoch ?? 1;
    if (attemptEpoch !== curEpoch) continue;
    if (
      (a.pendingNeedId && isOpenAuditNeed(state.needs[a.pendingNeedId], run.runId)) ||
      Object.values(state.needs).some(
        (n) => isOpenAuditNeed(n, run.runId) && n.scope.attemptId === a.attemptId,
      )
    ) {
      return true;
    }
  }
  return false;
}

export type AllLanesPausedSummary = R<{
  allPaused: boolean;
  label?: string;
  parkedOnAuditHold?: boolean;
}>;
const BREAKER_PAUSE_REASONS = new Set([
  "build_loop",
  "worker_blocked",
  "goal_stalled",
  "infra_crash_loop",
]);

/** Summarizes whether a running code run has zero active worker lanes (all paused or parked on audit hold). */
export function summarizeAllLanesPaused(
  state: ControlState,
  run: RunState,
  workerLanesOverride?: number,
): AllLanesPausedSummary {
  if (run.status !== "running" || run.mode === "research") return { allPaused: false };
  if (run.mode === "goal" && hasHeldPassingGoalAttempt(state, run)) {
    return { allPaused: true, label: "all lanes paused (audit review)", parkedOnAuditHold: true };
  }
  const laneIds = resolveConfiguredWorkerLaneIds(run, workerLanesOverride);
  if (laneIds.length === 0) return { allPaused: false };
  const pausedLanes: LaneState[] = [];
  for (const lid of laneIds) {
    const lane = run.lanes[lid];
    if (lane?.status !== "paused") return { allPaused: false };
    pausedLanes.push(lane);
  }
  if (pausedLanes.every((l) => l.pauseReason === "audit_hold" || l.pauseReason === "audit_timeout"))
    return { allPaused: true, label: "all lanes paused (audit review)", parkedOnAuditHold: true };
  if (pausedLanes.every((l) => l.pauseReason === "manual"))
    return { allPaused: true, label: "all lanes paused (manual)" };
  if (
    pausedLanes.every(
      (l) => l.pauseReason !== undefined && BREAKER_PAUSE_REASONS.has(l.pauseReason),
    )
  ) {
    return { allPaused: true, label: "all lanes paused (breaker)" };
  }
  return { allPaused: true, label: "all lanes paused" };
}

/** Formats a 1-2 line Git champion delivery note for code-mode Workers/Advisors (`""` for research). */
export function formatGitDeliveryNote(run: RunState): string {
  if (run.mode === "research") return "";
  const policy = run.config.gitPolicy;
  const action = policy?.onChampion ?? "none";
  const branch = policy?.branch?.trim();
  const base = policy?.base?.trim();
  const gitMode = run.gitMode;
  if (action === "none" || gitMode === "internal_mirror" || gitMode === "internal_managed") {
    const detail =
      action === "none"
        ? `onChampion=none${gitMode ? ` (gitMode=${gitMode})` : ""}; Control`
        : `Control (gitMode=${gitMode})`;
    return `Git champion delivery: ${detail} stores promoted champions in its bare mirror without remote pushes. Do not run git push/PR commands or open worker_blocked Needs over missing remote push/PR tools.`;
  }
  const branchPart = branch ? ` on branch "${branch}"` : "";
  const basePart = action === "pr" && base ? ` (base "${base}")` : "";
  const modePart = gitMode ? ` [${gitMode}]` : "";
  return `Git champion delivery: Control (git-sync) automatically handles post-promotion "${action}" delivery${branchPart}${basePart}${modePart}. Do not attempt git push/PR commands in worker sandboxes or open worker_blocked Needs over missing push/PR tools or credentials.`;
}

/**
 * Returns `true` iff at least one configured worker lane (or research hypothesis) can still run.
 * Used to prevent periodic Teacher triggers from firing endlessly when every configured worker
 * lane is paused (e.g. on an open `worker_blocked` / `build_loop` / `goal_stalled` Need).
 */
export function hasRunnableWorkerLane(run: RunState): boolean {
  if (run.mode === "research") {
    const hyps = Object.values(run.hypotheses);
    return hyps.length === 0 || hyps.some((h) => h.status !== "stalled" && h.status !== "settled");
  }
  const rawLimit = run.config.parallelism?.workerLanes;
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1) {
    const limit = Math.max(1, Math.min(64, Math.trunc(rawLimit)));
    for (let i = 1; i <= limit; i += 1) {
      const lane = run.lanes[`lane-${i}`];
      if (lane?.status !== "paused") return true;
    }
    for (const lane of Object.values(run.lanes)) {
      if (!isConfiguredWorkerLaneId(run, lane.laneId)) continue;
      if (/^lane-\d+$/.test(lane.laneId)) continue;
      if (lane.status !== "paused") return true;
    }
    return false;
  }
  const configured = Object.values(run.lanes).filter((l) =>
    isConfiguredWorkerLaneId(run, l.laneId),
  );
  return configured.length === 0 || configured.some((l) => l.status !== "paused");
}

/**
 * Drops stale non-owner (e.g. Teacher) directives targeting a newly resumed lane or referencing
 * the resolved `worker_blocked` Need so the worker does not wake up reading an obsolete
 * "remain paused awaiting resolution of need:..." instruction. Owner directives are never pruned.
 */
export function pruneStalePauseDirectivesForLane(
  directives: Dirs,
  laneId: string | undefined,
  needId: string,
): Dirs {
  const shortSuffix = needId.split(":").pop()?.trim() ?? "";
  const hasNumericSuffix = /^\d{3,}$/.test(shortSuffix);
  const shortNeedRe = hasNumericSuffix
    ? new RegExp(`\\bneed[\\s:#-]*${shortSuffix}\\b`, "i")
    : null;
  const pauseCueRe =
    /\b(remain paused|stay paused|await(?:ing)? operator resolution|worker_blocked)\b/i;
  return directives.filter((d) => {
    if (d.sourceRole === "owner") return true;
    if (laneId && d.laneId === laneId) return false;
    if (d.instruction.includes(needId)) return false;
    if (shortNeedRe?.test(d.instruction)) return false;
    if (!d.laneId && pauseCueRe.test(d.instruction)) return false;
    return true;
  });
}

function measureUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (measureUtf8Bytes(text) <= maxBytes) return text;
  const ellipsis = "…";
  const ellipsisBytes = 3;
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let used = 0;
  let end = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let step = 1;
    let charBytes = 3;
    if (code <= 0x7f) charBytes = 1;
    else if (code <= 0x7ff) charBytes = 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      }
    }
    if (used + charBytes > budget) break;
    used += charBytes;
    end = i + step;
    if (step === 2) i += 1;
  }
  return maxBytes >= ellipsisBytes ? `${text.slice(0, end)}${ellipsis}` : text.slice(0, end);
}

export function normalizeResearchQuestionKey(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, " ");
}

export function buildWorkerResearchRequest(input: {
  requestId: string;
  laneId: string;
  attemptId?: string;
  question: string;
  context?: string;
  urgency?: T.WorkerResearchRequestUrgency;
  requestedAt?: number;
}): T.WorkerResearchRequest {
  const cleanQuestionRaw = scrubDiagnosticSecrets(input.question.trim()).trim();
  const maxQuestionBytes = input.context?.trim()
    ? Math.floor(MAX_RESEARCH_REQUEST_BYTES * 0.6)
    : MAX_RESEARCH_REQUEST_BYTES;
  const question = truncateUtf8Bytes(cleanQuestionRaw, maxQuestionBytes);
  const questionBytes = measureUtf8Bytes(question);
  let context: string | undefined;
  if (typeof input.context === "string" && input.context.trim()) {
    const cleanContext = scrubDiagnosticSecrets(input.context.trim()).trim();
    const remBytes = Math.max(0, MAX_RESEARCH_REQUEST_BYTES - questionBytes);
    if (cleanContext && remBytes > 0) {
      context = truncateUtf8Bytes(cleanContext, remBytes);
    }
  }
  const urgency: T.WorkerResearchRequestUrgency =
    input.urgency === "low" || input.urgency === "high" ? input.urgency : "normal";
  return Object.freeze({
    requestId: input.requestId.trim(),
    laneId: input.laneId.trim(),
    ...(input.attemptId?.trim() ? { attemptId: input.attemptId.trim() } : {}),
    question,
    ...(context ? { context } : {}),
    urgency,
    ...(typeof input.requestedAt === "number" && Number.isFinite(input.requestedAt)
      ? { requestedAt: input.requestedAt }
      : {}),
  });
}

export type PendingResearchRequestClassification =
  | R<{ status: "new" }>
  | R<{ status: "duplicate"; existing: T.WorkerResearchRequest }>
  | R<{ status: "full"; count: number }>;

export function classifyPendingResearchRequest(
  existing: readonly T.WorkerResearchRequest[] | undefined,
  incoming: Pick<T.WorkerResearchRequest, "requestId" | "question">,
): PendingResearchRequestClassification {
  const list = existing ?? [];
  const key = normalizeResearchQuestionKey(incoming.question);
  for (const item of list) {
    if (
      item.requestId === incoming.requestId ||
      normalizeResearchQuestionKey(item.question) === key
    ) {
      return { status: "duplicate", existing: item };
    }
  }
  if (list.length >= MAX_PENDING_RESEARCH_REQUESTS) {
    return { status: "full", count: list.length };
  }
  return { status: "new" };
}

export function mergePendingResearchRequests(
  existing: readonly T.WorkerResearchRequest[] | undefined,
  incoming: readonly T.WorkerResearchRequest[] | undefined,
): readonly T.WorkerResearchRequest[] {
  const out: T.WorkerResearchRequest[] = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const pushOne = (raw: T.WorkerResearchRequest) => {
    if (out.length >= MAX_PENDING_RESEARCH_REQUESTS) return;
    const key = normalizeResearchQuestionKey(raw.question);
    if (!key || seenIds.has(raw.requestId) || seenKeys.has(key)) return;
    seenIds.add(raw.requestId);
    seenKeys.add(key);
    out.push(buildWorkerResearchRequest(raw));
  };
  for (const item of existing ?? []) pushOne(item);
  for (const item of incoming ?? []) pushOne(item);
  return out;
}

export const ensureLane = (run: RunState, laneId: string): LaneState =>
  run.lanes[laneId] ?? { laneId, status: "active", identicalInvalidStreak: 0 };
export const selectActiveDirectives = (run: RunState, laneId: string | undefined, now: number) => {
  const rawDismissed = run.config.dismissedDirectiveIds;
  const dismissed = rawDismissed?.length ? new Set(rawDismissed) : null;
  return run.activeDirectives.filter(
    (d) =>
      d.sourceRole !== "auditor" &&
      (!d.expiresAt || d.expiresAt > now) &&
      !dismissed?.has(d.id) &&
      (!laneId || !d.laneId || d.laneId === laneId),
  );
};

export const MAX_NON_OWNER_DIRECTIVES = 64;

export type MergeDirectivesOptions = Readonly<{
  replaceRoles?: readonly (T.LegacyAdvisorRole | "owner")[];
  /**
   * When set alongside `replaceRoles`, restricts superseding to existing directives whose
   * `laneId` matches one of these values (`undefined` matches unscoped/run-wide directives).
   * When omitted, all directives matching `replaceRoles` are superseded regardless of `laneId`.
   */
  replaceLaneScopes?: readonly (string | undefined)[];
  /**
   * Optional default `laneId` stamped onto incoming directives that omit `laneId`.
   */
  defaultLaneId?: string;
}>;

export function mergeDirectives(
  existing: Dirs,
  incoming: Dirs,
  role: T.LegacyAdvisorRole | "owner",
  now: number,
  opts?: MergeDirectivesOptions,
): readonly T.ScopedDirective[] {
  const replaceSet = opts?.replaceRoles?.length ? new Set(opts.replaceRoles) : null;
  const hasLaneFilter = opts?.replaceLaneScopes !== undefined;
  const replaceLaneSet = hasLaneFilter ? new Set(opts.replaceLaneScopes) : null;
  const defaultLaneId = opts?.defaultLaneId?.trim() || undefined;
  const map = new Map<string, T.ScopedDirective>();
  let droppedAny = false;
  for (const d of existing) {
    if (d.expiresAt !== undefined && d.expiresAt <= now) {
      droppedAny = true;
      continue;
    }
    if (
      replaceSet &&
      d.sourceRole !== undefined &&
      replaceSet.has(d.sourceRole) &&
      (!hasLaneFilter || replaceLaneSet?.has(d.laneId))
    ) {
      droppedAny = true;
      continue;
    }
    map.set(d.id, d);
  }
  let addedAny = false;
  for (const d of incoming) {
    if (d.expiresAt !== undefined && d.expiresAt <= now) continue;
    const nextRole = replaceSet?.has(role) ? role : (d.sourceRole ?? role);
    if (nextRole !== "owner" && map.get(d.id)?.sourceRole === "owner") continue;
    const laneId = d.laneId?.trim() || defaultLaneId;
    const { laneId: _dropLane, ...rest } = d;
    map.set(d.id, {
      ...rest,
      ...(laneId !== undefined ? { laneId } : {}),
      sourceRole: nextRole,
      createdAt: d.createdAt ?? now,
    });
    addedAny = true;
  }
  if (!droppedAny && !addedAny) return existing;
  const merged = Array.from(map.values());
  let nonOwnerCount = 0;
  for (const d of merged) {
    if (d.sourceRole !== "owner") nonOwnerCount += 1;
  }
  if (nonOwnerCount <= MAX_NON_OWNER_DIRECTIVES) return merged;
  let toDrop = nonOwnerCount - MAX_NON_OWNER_DIRECTIVES;
  return merged.filter((d) => {
    if (d.sourceRole === "owner") return true;
    if (toDrop > 0) {
      toDrop -= 1;
      return false;
    }
    return true;
  });
}

export const sameScope = (a: T.NeedScope, b: T.NeedScope) =>
  a.attemptId === b.attemptId &&
  a.laneId === b.laneId &&
  a.hypothesisId === b.hypothesisId &&
  a.questionId === b.questionId &&
  a.goalId === b.goalId;
export const hasOpenNeed = (s: ControlState, rid: string, k: T.NeedKind, sc: T.NeedScope) =>
  Object.values(s.needs).some(
    (n) => n.status === "open" && n.runId === rid && n.kind === k && sameScope(n.scope, sc),
  );

export type AttemptIdLookupResult =
  | R<{ kind: "found"; attempt: AttemptState }>
  | R<{ kind: "ambiguous"; matches: Strs }>
  | R<{ kind: "not_found"; reason?: "prefix_too_short" | "not_found" }>;

/**
 * Pure Sans-I/O attempt ID resolver scoped to `runId`:
 * - Exact match wins at any length.
 * - Otherwise requires `>= 6` characters for unique prefix match, returning `ambiguous` with
 *   sorted matching IDs when multiple attempts share the prefix or `not_found` otherwise.
 */
export function resolveAttemptIdPrefix(
  state: Pick<ControlState, "attempts">,
  runId: string,
  rawId: string,
): AttemptIdLookupResult {
  const trimmed = rawId.trim();
  if (!trimmed) return { kind: "not_found", reason: "not_found" };
  const exact = state.attempts[trimmed];
  if (exact && exact.runId === runId) return { kind: "found", attempt: exact };
  if (trimmed.length < 6) return { kind: "not_found", reason: "prefix_too_short" };
  const matches: AttemptState[] = [];
  for (const att of Object.values(state.attempts)) {
    if (att.runId === runId && att.attemptId.startsWith(trimmed)) {
      matches.push(att);
    }
  }
  if (matches.length === 0) return { kind: "not_found", reason: "not_found" };
  if (matches.length === 1 && matches[0]) return { kind: "found", attempt: matches[0] };
  const ids = matches.map((a) => a.attemptId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { kind: "ambiguous", matches: ids };
}

export type WorkerBaselineKeyInput = R<{
  judgeEpoch: number;
  championCommitRef: string;
  machineId: string;
  deviceIds: Strs;
  caseName?: string;
}>;

/**
 * Deterministic cache key for lazy Hill-Climb worker-device baselines:
 * `${judgeEpoch}:${championCommitRef}:${machineId}:${sortedDeviceIds}:${caseName ?? "default"}`.
 */
export function workerBaselineCacheKey(input: WorkerBaselineKeyInput): string {
  const sortedDevices = [...input.deviceIds]
    .map((d) => d.trim())
    .filter(Boolean)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const casePart = input.caseName?.trim() || "default";
  return `${input.judgeEpoch}:${input.championCommitRef.trim()}:${input.machineId.trim()}:${sortedDevices.join(",")}:${casePart}`;
}

/**
 * Direction-signed percent change relative to baseline:
 * - `> 0` always means improvement in `direction`, `< 0` means regression.
 * - Returned in percentage points (e.g. `8.2524` for `+8.25%` improvement, `-9.0` for `-9.0%` regression).
 * - Safely falls back to signed raw delta × 100 when `baselinePrimary === 0` (`0` when equal),
 *   and returns `undefined` for non-finite inputs.
 */
export function computeRelativeDeltaPct(
  baselinePrimary: number,
  candidatePrimary: number,
  direction: T.MetricDirection,
): number | undefined {
  if (!Number.isFinite(baselinePrimary) || !Number.isFinite(candidatePrimary)) return undefined;
  const rawSigned =
    direction === "min" ? baselinePrimary - candidatePrimary : candidatePrimary - baselinePrimary;
  if (rawSigned === 0) return 0;
  const denom = Math.abs(baselinePrimary);
  const pct = denom > 0 ? (rawSigned / denom) * 100 : rawSigned * 100;
  return Math.round(pct * 10_000) / 10_000;
}

export type ResolveSubmissionGateOptions = R<{
  hasWorkerPreviewDevice: boolean;
  enableWorkerPreview: boolean;
}>;

/**
 * Resolves the effective worker submission gate mode:
 * - Returns `"verified_preview"` by default whenever worker preview is enabled and a worker/shared
 *   device is available, unless explicitly configured as `"explicit_only"`.
 * - Auto-degrades cleanly to `"explicit_only"` when preview is disabled or no worker device exists.
 */
export function resolveSubmissionGate(
  run: Pick<RunState, "config"> | undefined,
  opts: ResolveSubmissionGateOptions,
): T.SubmissionGateMode {
  if (!opts.enableWorkerPreview || !opts.hasWorkerPreviewDevice) {
    return "explicit_only";
  }
  return run?.config.parallelism?.submissionGate === "explicit_only"
    ? "explicit_only"
    : "verified_preview";
}

const MSTR_KEYS = ["providerId", "providerKind", "modelId", "effort"] as const;
const MNUM_KEYS = ["temperature", "topP"] as const;
const MKEYS = [...MSTR_KEYS, ...MNUM_KEYS] as const;
type MSpecVal = T.ModelSpec | T.ModelSpecPatch | null;
const pickSpec = (s: T.ModelSpec | T.ModelSpecPatch): T.ModelSpec => {
  const out: Record<string, string | number> = {};
  for (const k of MSTR_KEYS) if (typeof s[k] === "string") out[k] = s[k];
  for (const k of MNUM_KEYS) {
    const v = s[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out as T.ModelSpec;
};
function switchedProvider(b: T.ModelSpec, o: T.ModelSpec): boolean {
  const [p0, p1, k0, k1] = [b.providerId, o.providerId, b.providerKind, o.providerKind];
  if ((p1 && p0 && p1 !== p0) || (k1 && k0 && k1 !== k0)) return true;
  return Boolean((p1 && !p0 && (!k1 || k1 !== k0)) || (k1 && !k0 && (!p1 || p1 !== p0)));
}
function mergeSpec(base?: T.ModelSpec, over?: T.ModelSpec): T.ModelSpec {
  const [b, o] = [base && pickSpec(base), over && pickSpec(over)];
  if (!o) return b ?? {};
  if (!b) return o;
  return switchedProvider(b, o)
    ? {
        ...(b.effort && { effort: b.effort }),
        ...(b.temperature !== undefined && { temperature: b.temperature }),
        ...(b.topP !== undefined && { topP: b.topP }),
        ...o,
      }
    : { ...b, ...o };
}
const ACTIVE_MODEL_ROLES = new Set<string>(["worker", "advisor", "research", "judge"]);

export function stripLegacyRunModelConfig(
  raw: T.RunModelConfig | Readonly<Record<string, unknown>> | undefined,
): T.RunModelConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as Readonly<Record<string, unknown>>;
  let roles: Partial<Record<T.ModelRole, T.ModelSpec>> | undefined;
  if (src.roles && typeof src.roles === "object" && !Array.isArray(src.roles)) {
    const nextRoles: Partial<Record<T.ModelRole, T.ModelSpec>> = {};
    for (const [k, v] of Object.entries(src.roles as Record<string, unknown>)) {
      if (!ACTIVE_MODEL_ROLES.has(k) || !v || typeof v !== "object") continue;
      const spec = pickSpec(v as T.ModelSpec);
      if (Object.keys(spec).length) nextRoles[k as T.ModelRole] = spec;
    }
    if (Object.keys(nextRoles).length) roles = nextRoles;
  }
  let advisors: T.AdvisorModelsConfig | undefined;
  if (src.advisors && typeof src.advisors === "object" && !Array.isArray(src.advisors)) {
    const a = src.advisors as Record<string, unknown>;
    const teachers = Array.isArray(a.teachers)
      ? (a.teachers as T.ModelSpec[]).map((t) => pickSpec(t)).filter((t) => Object.keys(t).length)
      : undefined;
    const combiner =
      a.combiner && typeof a.combiner === "object"
        ? pickSpec(a.combiner as T.ModelSpec)
        : undefined;
    const auditor =
      a.auditor && typeof a.auditor === "object" ? pickSpec(a.auditor as T.ModelSpec) : undefined;
    const reviewer =
      a.reviewer && typeof a.reviewer === "object"
        ? pickSpec(a.reviewer as T.ModelSpec)
        : undefined;
    const nextAdv: T.AdvisorModelsConfig = {
      ...(teachers?.length ? { teachers } : {}),
      ...(combiner && Object.keys(combiner).length ? { combiner } : {}),
      ...(typeof a.combinerEnabled === "boolean" ? { combinerEnabled: a.combinerEnabled } : {}),
      ...(auditor && Object.keys(auditor).length ? { auditor } : {}),
      ...(reviewer && Object.keys(reviewer).length ? { reviewer } : {}),
    };
    if (Object.keys(nextAdv).length) advisors = nextAdv;
  }
  const def =
    src.default && typeof src.default === "object"
      ? pickSpec(src.default as T.ModelSpec)
      : undefined;
  const fb =
    src.fallback && typeof src.fallback === "object"
      ? pickSpec(src.fallback as T.ModelSpec)
      : undefined;
  const lanes =
    src.lanes && typeof src.lanes === "object" && !Array.isArray(src.lanes)
      ? (Object.fromEntries(
          Object.entries(src.lanes as Record<string, unknown>).flatMap(([k, v]) => {
            if (!v || typeof v !== "object") return [];
            const spec = pickSpec(v as T.ModelSpec);
            return Object.keys(spec).length ? [[k, spec]] : [];
          }),
        ) as MapOf<T.ModelSpec>)
      : undefined;
  const out: T.RunModelConfig = {
    ...(def && Object.keys(def).length ? { default: def } : {}),
    ...(fb && Object.keys(fb).length ? { fallback: fb } : {}),
    ...(roles ? { roles } : {}),
    ...(lanes && Object.keys(lanes).length ? { lanes } : {}),
    ...(advisors ? { advisors } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export function stripLegacyRunModelConfigPatch(
  raw: T.RunModelConfigPatch | Readonly<Record<string, unknown>> | null | undefined,
): T.RunModelConfigPatch | null | undefined {
  if (raw === null || raw === undefined) return raw;
  if (typeof raw !== "object") return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (src.roles && typeof src.roles === "object" && !Array.isArray(src.roles)) {
    const cleanRoles: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.roles as Record<string, unknown>)) {
      if (ACTIVE_MODEL_ROLES.has(k)) cleanRoles[k] = v;
    }
    out.roles = cleanRoles;
  }
  if (src.advisors && typeof src.advisors === "object" && !Array.isArray(src.advisors)) {
    const { strategist: _dropStrat, ...cleanAdv } = src.advisors as Record<string, unknown>;
    out.advisors = cleanAdv;
  }
  return out as T.RunModelConfigPatch;
}

export function stripLegacyRunConfig(config: T.RunConfig): T.RunConfig {
  const {
    plannerModel: _pm,
    plannerFallbackModel: _pfm,
    plannerInvalidEpochLimit: _piel,
    models,
    ...rest
  } = config as T.RunConfig & Record<string, unknown>;
  const cleanModels = stripLegacyRunModelConfig(models);
  return {
    ...(rest as Omit<T.RunConfig, "models">),
    ...(cleanModels ? { models: cleanModels } : {}),
  };
}

export function resolveRunModelSpec(
  c: T.RunConfig,
  role: T.ModelRole,
  laneId?: string,
): T.ModelSpec {
  const [def, m] = [c.models?.default, c.models];
  const roleSpec =
    role === "research" ? (m?.roles?.research ?? m?.roles?.worker) : m?.roles?.[role];
  const s = mergeSpec(def, roleSpec);
  return (role === "worker" || role === "research") && laneId && m?.lanes?.[laneId]
    ? mergeSpec(s, m.lanes[laneId])
    : s;
}
export function resolveTeacherModelSpecs(c: T.RunConfig): readonly T.ModelSpec[] {
  const m = c.models;
  const advisorBase = mergeSpec(m?.default, m?.roles?.advisor);
  const rawTeachers = m?.advisors?.teachers;
  if (!rawTeachers?.length) return [advisorBase];
  const first = mergeSpec(advisorBase, rawTeachers[0]);
  return [first, ...rawTeachers.slice(1).map((spec) => mergeSpec(first, spec))];
}

export function resolveCombinerModelSpec(c: T.RunConfig): T.ModelSpec | null {
  const teachers = resolveTeacherModelSpecs(c);
  if (teachers.length < 2 || c.models?.advisors?.combinerEnabled === false) return null;
  return mergeSpec(teachers[0], c.models?.advisors?.combiner);
}

export function resolveAdvisorModelSpec(c: T.RunConfig, role: T.AdvisorRole): T.ModelSpec {
  if (role === "teacher") return resolveTeacherModelSpecs(c)[0] ?? {};
  const advisorBase = mergeSpec(c.models?.default, c.models?.roles?.advisor);
  return mergeSpec(advisorBase, c.models?.advisors?.[role]);
}

function patchSpec(prev: T.ModelSpec | undefined, patch: MSpecVal) {
  if (patch === null) return undefined;
  const out: Record<string, string | number> = { ...mergeSpec(prev, pickSpec(patch)) };
  for (const k of MKEYS) if (patch[k] === null) delete out[k];
  return Object.keys(out).length ? (out as T.ModelSpec) : undefined;
}
function patchSpecMap<K extends string>(
  prev: Readonly<Partial<Record<K, T.ModelSpec>>> | undefined,
  patch: Readonly<Partial<Record<K, MSpecVal>>> | null | undefined,
) {
  if (patch === undefined) return prev;
  if (patch === null) return undefined;
  const next: Partial<Record<K, T.ModelSpec>> = { ...(prev ?? {}) };
  for (const [k, v] of Object.entries(patch) as [K, MSpecVal | undefined][]) {
    if (v === undefined) continue;
    const m = patchSpec(next[k], v);
    if (m) next[k] = m;
    else delete next[k];
  }
  return Object.keys(next).length ? next : undefined;
}
function patchAdvisorsConfig(
  prev: T.AdvisorModelsConfig | undefined,
  patch: T.AdvisorModelsConfigPatch | null | undefined,
): T.AdvisorModelsConfig | undefined {
  if (patch === undefined) return prev;
  if (patch === null) return undefined;
  const teachers =
    patch.teachers === undefined
      ? prev?.teachers
      : patch.teachers === null
        ? undefined
        : patch.teachers.length > 0
          ? patch.teachers.map((spec) => pickSpec(spec))
          : undefined;
  const combiner =
    patch.combiner === undefined ? prev?.combiner : patchSpec(prev?.combiner, patch.combiner);
  const combinerEnabled =
    patch.combinerEnabled === undefined
      ? prev?.combinerEnabled
      : patch.combinerEnabled === null
        ? undefined
        : patch.combinerEnabled;
  const auditor =
    patch.auditor === undefined ? prev?.auditor : patchSpec(prev?.auditor, patch.auditor);
  const reviewer =
    patch.reviewer === undefined ? prev?.reviewer : patchSpec(prev?.reviewer, patch.reviewer);
  const out: T.AdvisorModelsConfig = {
    ...(teachers && { teachers }),
    ...(combiner && { combiner }),
    ...(combinerEnabled !== undefined && { combinerEnabled }),
    ...(auditor && { auditor }),
    ...(reviewer && { reviewer }),
  };
  return Object.keys(out).length ? out : undefined;
}
export function patchRunModelConfig(
  prev: T.RunModelConfig | undefined,
  p: T.RunModelConfigPatch | null,
): T.RunModelConfig | undefined {
  const cleanPrev = stripLegacyRunModelConfig(prev);
  const cleanP = stripLegacyRunModelConfigPatch(p);
  if (cleanP === null || cleanP === undefined) return undefined;
  const d =
    cleanP.default === undefined
      ? cleanPrev?.default
      : patchSpec(cleanPrev?.default, cleanP.default);
  const f =
    cleanP.fallback === undefined
      ? cleanPrev?.fallback
      : patchSpec(cleanPrev?.fallback, cleanP.fallback);
  const roles = patchSpecMap(cleanPrev?.roles, cleanP.roles);
  const lanes = patchSpecMap(cleanPrev?.lanes, cleanP.lanes) as MapOf<T.ModelSpec> | undefined;
  const advisors = patchAdvisorsConfig(cleanPrev?.advisors, cleanP.advisors);
  const out = {
    ...(d && { default: d }),
    ...(f && { fallback: f }),
    ...(roles && { roles }),
    ...(lanes && { lanes }),
    ...(advisors && { advisors }),
  };
  return Object.keys(out).length ? out : undefined;
}

const CPU_CORES_RE = /\((\d+)\s+cores?\)/i;
const MIB = 1024 * 1024;

/**
 * Normalizes a device kind or pool token to its canonical hardware pool.
 *
 * Bare `"mps"` is intentionally NOT mapped to `"metal"` here because NVIDIA CUDA devices
 * advertise `"mps"` (Multi-Process Service) in `capabilities`, while Apple Silicon devices
 * report `kind: "metal"` (and `"mlx"`). NVIDIA `"mig"` / `"cuda-mps"` stay in `"cuda"`.
 */
export function canonicalDevicePool(raw: string): string {
  const p = raw.trim().toLowerCase();
  if (p === "mlx" || p === "metal") return "metal";
  if (p === "vulkan" || p === "vulkan-gpu") return "vulkan";
  if (p === "mig" || p === "cuda-mps") return "cuda";
  return p;
}

function canonicalDeviceCapability(raw: string, deviceKind: string): string {
  const c = raw.trim().toLowerCase();
  if (c === "mps") return deviceKind === "metal" ? "metal" : "mps";
  if (c === "mlx" || c === "metal") return "metal";
  if (c === "vulkan" || c === "vulkan-gpu") return "vulkan";
  return c;
}

export function isGpuDevicePool(pool: string): boolean {
  const p = canonicalDevicePool(pool);
  return Boolean(p) && p !== "cpu";
}

export function deviceMatchesPool(device: T.DeviceInfo, pool: string): boolean {
  const rawPool = pool.trim().toLowerCase();
  if (!rawPool) return false;
  const target = canonicalDevicePool(rawPool);
  const rawKind = device.kind.trim().toLowerCase();
  const kind = canonicalDevicePool(rawKind);
  if (target === "gpu") {
    return (
      kind !== "cpu" ||
      (device.capabilities?.some((c) => c.trim().toLowerCase() === "gpu") ?? false)
    );
  }
  const caps = (device.capabilities ?? []).map((c) => canonicalDeviceCapability(c, kind));
  // Campaign YAML may use `device: mps` for PyTorch Apple Metal, while NVIDIA CUDA devices
  // advertise `"mps"` (Multi-Process Service) in capabilities / `mps_soft` fractional modes.
  if (rawPool === "mps") {
    if (kind === "metal") return true;
    return (
      caps.includes("mps") || (device.fractionalCapabilities?.modes.includes("mps_soft") ?? false)
    );
  }
  // Explicit `"mig"` pool queries must match MIG-capable devices, not every plain CUDA GPU,
  // even though a `kind: "mig"` device belongs to the `"cuda"` pool.
  if (rawPool === "mig") {
    return (
      rawKind === "mig" ||
      caps.includes("mig") ||
      device.fractionalCapabilities?.migInstance === true ||
      (device.fractionalCapabilities?.modes.includes("mig") ?? false)
    );
  }
  if (kind === target) return true;
  return caps.includes(target);
}

export function machineMatchesDevicePool(
  machine: Pick<MachineState, "devices">,
  pool: string,
): boolean {
  const target = canonicalDevicePool(pool);
  if (!target) return false;
  if (machine.devices.length === 0) return target === "cpu";
  return machine.devices.some((d) => deviceMatchesPool(d, pool));
}

export function getMachineAllocations(
  res?: T.ResourceAllocation,
): readonly T.MachineResourceAllocation[] {
  if (!res) return [];
  if (res.machines?.length) return res.machines;
  if (res.pools?.length) {
    const byMachine = new Map<
      string,
      {
        deviceIds: string[];
        deviceSet: Set<string>;
        cpuCores?: number;
        memoryMb?: number;
        gpuMemoryMb?: number;
      }
    >();
    for (const pool of res.pools) {
      const mid = pool.machineId?.trim();
      if (!mid) continue;
      let entry = byMachine.get(mid);
      if (!entry) {
        entry = { deviceIds: [], deviceSet: new Set<string>() };
        byMachine.set(mid, entry);
      }
      const addDev = (id: string) => {
        if (id && !entry.deviceSet.has(id)) {
          entry.deviceSet.add(id);
          entry.deviceIds.push(id);
        }
      };
      if (pool.deviceIds?.length) for (const id of pool.deviceIds) addDev(id);
      if (pool.devices?.length) for (const d of pool.devices) addDev(d.deviceId);
      if (pool.cpuCores !== undefined) {
        entry.cpuCores =
          entry.cpuCores === undefined ? pool.cpuCores : Math.max(entry.cpuCores, pool.cpuCores);
      }
      if (pool.memoryMb !== undefined) {
        entry.memoryMb =
          entry.memoryMb === undefined ? pool.memoryMb : Math.max(entry.memoryMb, pool.memoryMb);
      }
      if (pool.gpuMemoryMb !== undefined) {
        entry.gpuMemoryMb =
          entry.gpuMemoryMb === undefined
            ? pool.gpuMemoryMb
            : Math.max(entry.gpuMemoryMb, pool.gpuMemoryMb);
      }
    }
    if (byMachine.size > 0) {
      return [...byMachine.entries()].map(([machineId, e]) => ({
        machineId,
        ...(e.cpuCores !== undefined ? { cpuCores: e.cpuCores } : {}),
        ...(e.memoryMb !== undefined ? { memoryMb: e.memoryMb } : {}),
        ...(e.gpuMemoryMb !== undefined ? { gpuMemoryMb: e.gpuMemoryMb } : {}),
        ...(e.deviceIds.length > 0 ? { deviceIds: e.deviceIds } : {}),
      }));
    }
  }
  if (!res.machineId) return [];
  return [
    {
      machineId: res.machineId,
      ...(res.cpuCores !== undefined && { cpuCores: res.cpuCores }),
      ...(res.memoryMb !== undefined && { memoryMb: res.memoryMb }),
      ...(res.gpuCount !== undefined && { gpuCount: res.gpuCount }),
      ...(res.gpuMemoryMb !== undefined && { gpuMemoryMb: res.gpuMemoryMb }),
    },
  ];
}

export function getAllocationForMachine(
  res: T.ResourceAllocation | undefined,
  machineId: string,
): T.MachineResourceAllocation | undefined {
  if (!res) return undefined;
  return getMachineAllocations(res).find((m) => m.machineId === machineId);
}

export type ComputeMachineRef = R<{
  machineId: string;
  name?: string;
  status: T.MachineStatus;
  wallPlugin?: string;
  wallBoundary?: WallBoundary;
  wallPassed?: boolean;
  degraded?: boolean;
  devices: Devs;
}>;
export type ComputeRunRef = R<{
  runId: string;
  status: T.RunStatus;
  resources?: T.ResourceAllocation;
}>;
export type ComputePoolValidationInput = R<{
  mode: T.RunMode;
  device: string;
  resources?: T.ResourceAllocation;
  machines: readonly ComputeMachineRef[];
  runs?: readonly ComputeRunRef[];
  excludeRunId?: string;
  requireAttachedMachine?: boolean;
  modeRequirements?: T.ModeRuntimeRequirements;
  modePlugin?: Readonly<{ runtimeRequirements?: T.ModeRuntimeRequirements }> | null;
}>;
export type ComputePoolValidationResult = R<{
  ok: boolean;
  errors: Strs;
  warnings: Strs;
  matchedMachineIds: Strs;
}>;

const RESEARCH_RUNTIME_REQS: T.ModeRuntimeRequirements = Object.freeze({
  devicePolicy: "none",
  wallPolicy: "none",
  supportsRuntimeConfig: false,
  supportsBootstrapRuntime: false,
  description:
    "Research mode runs on Control with archived web sources and requires no attached devices or container runtime.",
});
const COMPUTE_RUNTIME_REQS: T.ModeRuntimeRequirements = Object.freeze({
  devicePolicy: "optional",
  wallPolicy: "required",
  supportsRuntimeConfig: true,
  supportsBootstrapRuntime: true,
});
const CUSTOM_MODE_DEFAULT_REQS: T.ModeRuntimeRequirements = Object.freeze({
  devicePolicy: "optional",
  wallPolicy: "required",
  supportsRuntimeConfig: true,
});

export function resolveModeRuntimeRequirements(
  mode: string,
  plugin?: Readonly<{ runtimeRequirements?: T.ModeRuntimeRequirements }> | null,
): T.ModeRuntimeRequirements {
  if (plugin?.runtimeRequirements) return plugin.runtimeRequirements;
  if (mode === "research") return RESEARCH_RUNTIME_REQS;
  if (mode === "hill_climb" || mode === "goal") return COMPUTE_RUNTIME_REQS;
  return CUSTOM_MODE_DEFAULT_REQS;
}

function deviceCpuCores(d: T.DeviceInfo): number {
  if (typeof d.cpuCores === "number" && Number.isFinite(d.cpuCores) && d.cpuCores > 0) {
    return d.cpuCores;
  }
  const m = CPU_CORES_RE.exec(d.name);
  const parsed = m ? Number(m[1]) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function machineCapacity(devices: Devs) {
  let cpuCores = 0;
  let ramBytes = 0;
  const gpus: T.DeviceInfo[] = [];
  for (const d of devices) {
    const isGpu =
      canonicalDevicePool(d.kind) !== "cpu" ||
      (d.capabilities?.some((c) => c.trim().toLowerCase() === "gpu") ?? false);
    if (canonicalDevicePool(d.kind) === "cpu") {
      cpuCores += deviceCpuCores(d);
      if (typeof d.memoryBytes === "number" && Number.isFinite(d.memoryBytes) && d.memoryBytes > 0)
        ramBytes += d.memoryBytes;
    }
    if (isGpu) gpus.push(d);
  }
  return { cpuCores, ramMb: ramBytes > 0 ? Math.floor(ramBytes / MIB) : 0, gpus };
}

function isOpenRunStatus(status: T.RunStatus): boolean {
  return (
    status === "running" ||
    status === "paused" ||
    status === "bootstrapping" ||
    status === "awaiting_confirmation"
  );
}

function reservedOnMachine(
  machineId: string,
  isSoleOnline: boolean,
  runs: readonly ComputeRunRef[],
  excludeRunId?: string,
) {
  let cpuCores = 0;
  let memoryMb = 0;
  let gpuCount = 0;
  let gpuMemoryMb = 0;
  for (const r of runs) {
    if (r.runId === excludeRunId || !isOpenRunStatus(r.status) || !r.resources) continue;
    const alloc = getAllocationForMachine(r.resources, machineId);
    const slice =
      alloc ??
      (getMachineAllocations(r.resources).length === 0 && isSoleOnline ? r.resources : undefined);
    if (!slice) continue;
    if (typeof slice.cpuCores === "number" && Number.isFinite(slice.cpuCores) && slice.cpuCores > 0)
      cpuCores += slice.cpuCores;
    if (typeof slice.memoryMb === "number" && Number.isFinite(slice.memoryMb) && slice.memoryMb > 0)
      memoryMb += slice.memoryMb;
    if (typeof slice.gpuCount === "number" && Number.isFinite(slice.gpuCount) && slice.gpuCount > 0)
      gpuCount += slice.gpuCount;
    if (
      typeof slice.gpuMemoryMb === "number" &&
      Number.isFinite(slice.gpuMemoryMb) &&
      slice.gpuMemoryMb > 0
    )
      gpuMemoryMb += slice.gpuMemoryMb;
  }
  return { cpuCores, memoryMb, gpuCount, gpuMemoryMb };
}

function checkSliceAgainstMachine(
  m: ComputeMachineRef,
  label: string,
  pool: string,
  slice: Pick<
    T.MachineResourceAllocation,
    "cpuCores" | "memoryMb" | "gpuCount" | "gpuMemoryMb" | "deviceIds"
  >,
  isSoleOnline: boolean,
  runs?: readonly ComputeRunRef[],
  excludeRunId?: string,
): string[] {
  const errs: string[] = [];
  const gpuPool = isGpuDevicePool(pool);
  const cap = machineCapacity(m.devices);
  const poolGpus = gpuPool ? cap.gpus.filter((d) => deviceMatchesPool(d, pool)) : cap.gpus;
  if (gpuPool && slice.gpuCount === 0) {
    errs.push(`Attached machine "${label}" has 0 GPUs allocated for "${pool}" target pool.`);
    return errs;
  }
  if (slice.deviceIds?.length) {
    const devById = new Map(m.devices.map((d) => [d.id, d]));
    for (const did of slice.deviceIds) {
      const dev = devById.get(did);
      if (!dev) {
        errs.push(`Device "${did}" was not found on machine "${label}".`);
      } else if (gpuPool && !deviceMatchesPool(dev, pool)) {
        errs.push(`Device "${did}" on machine "${label}" does not match target pool "${pool}".`);
      }
    }
  }
  if (slice.cpuCores !== undefined && cap.cpuCores > 0 && slice.cpuCores > cap.cpuCores) {
    errs.push(`Machine "${label}" has ${cap.cpuCores} CPU cores (${slice.cpuCores} requested).`);
  }
  if (slice.memoryMb !== undefined && cap.ramMb > 0 && slice.memoryMb > cap.ramMb) {
    errs.push(`Machine "${label}" has ${cap.ramMb} MiB RAM (${slice.memoryMb} MiB requested).`);
  }
  const needGpuCount = slice.gpuCount !== undefined && slice.gpuCount > 0;
  const needGpuMem = slice.gpuMemoryMb !== undefined && slice.gpuMemoryMb > 0;
  if (needGpuCount || needGpuMem) {
    const reqCount = needGpuCount ? (slice.gpuCount ?? 1) : 1;
    if (poolGpus.length < reqCount) {
      errs.push(
        `Machine "${label}" has ${poolGpus.length} "${pool}" GPU(s) (${reqCount} requested).`,
      );
    } else if (needGpuMem && slice.gpuMemoryMb !== undefined) {
      const topGpus = [...poolGpus]
        .sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0))
        .slice(0, reqCount);
      const totalVramMb = Math.floor(
        topGpus.reduce((sum, d) => sum + (d.memoryBytes ?? 0), 0) / MIB,
      );
      if (totalVramMb > 0 && totalVramMb < slice.gpuMemoryMb) {
        errs.push(
          `Machine "${label}" has ${totalVramMb} MiB "${pool}" VRAM (${slice.gpuMemoryMb} MiB requested).`,
        );
      }
    }
  }
  if (runs && errs.length === 0) {
    const resv = reservedOnMachine(m.machineId, isSoleOnline, runs, excludeRunId);
    const remCpu = Math.max(0, Math.round((cap.cpuCores - resv.cpuCores) * 1e6) / 1e6);
    const remMem = Math.max(0, cap.ramMb - resv.memoryMb);
    const remGpus = Math.max(0, poolGpus.length - resv.gpuCount);
    const poolVramMb = Math.floor(poolGpus.reduce((sum, d) => sum + (d.memoryBytes ?? 0), 0) / MIB);
    const remVram = Math.max(0, poolVramMb - resv.gpuMemoryMb);
    if (slice.cpuCores !== undefined && cap.cpuCores > 0 && slice.cpuCores > remCpu) {
      errs.push(`Not enough free CPU on "${label}" (${slice.cpuCores} requested, ${remCpu} free).`);
    }
    if (slice.memoryMb !== undefined && cap.ramMb > 0 && slice.memoryMb > remMem) {
      errs.push(
        `Not enough free RAM on "${label}" (${slice.memoryMb} MiB requested, ${remMem} MiB free).`,
      );
    }
    if (needGpuCount && (slice.gpuCount ?? 0) > remGpus) {
      errs.push(
        `Not enough free "${pool}" GPUs on "${label}" (${slice.gpuCount} requested, ${remGpus} free).`,
      );
    }
    if (needGpuMem && poolVramMb > 0 && (slice.gpuMemoryMb ?? 0) > remVram) {
      errs.push(
        `Not enough free "${pool}" VRAM on "${label}" (${slice.gpuMemoryMb} MiB requested, ${remVram} MiB free).`,
      );
    }
  }
  return errs;
}

export function validateComputePoolMatch(
  input: ComputePoolValidationInput,
): ComputePoolValidationResult {
  const modeReqs =
    input.modeRequirements ?? resolveModeRuntimeRequirements(input.mode, input.modePlugin);
  if (modeReqs.devicePolicy === "none") {
    return { ok: true, errors: [], warnings: [], matchedMachineIds: [] };
  }
  const pool = (input.device || "cpu").trim() || "cpu";
  const gpuPool = isGpuDevicePool(pool);
  const byId = new Map(input.machines.map((m) => [m.machineId, m]));
  const online = input.machines.filter((m) => m.status === "online" && !m.degraded);
  const soleOnlineId = online.length === 1 ? online[0]?.machineId : undefined;
  const allocs = getMachineAllocations(input.resources);
  const errors: string[] = [];
  const warnings: string[] = [];
  const matchedMachineIds: string[] = [];

  if (allocs.length > 0) {
    const seen = new Set<string>();
    for (const alloc of allocs) {
      if (seen.has(alloc.machineId)) {
        errors.push(`Machine "${alloc.machineId}" is attached more than once.`);
        continue;
      }
      seen.add(alloc.machineId);
      const m = byId.get(alloc.machineId);
      const label = m?.name ? `${m.name} (${alloc.machineId})` : alloc.machineId;
      if (!m) {
        errors.push(`Attached machine "${alloc.machineId}" was not found.`);
        continue;
      }
      if (m.status !== "online") {
        errors.push(`Attached machine "${label}" is ${m.status} (must be online).`);
        continue;
      }
      if (m.degraded) {
        errors.push(`Attached machine "${label}" is degraded and cannot accept jobs.`);
        continue;
      }
      if (!machineMatchesDevicePool(m, pool)) {
        errors.push(`Attached machine "${label}" does not match target device pool "${pool}".`);
        continue;
      }
      const sliceErrs = checkSliceAgainstMachine(
        m,
        label,
        pool,
        alloc,
        soleOnlineId === m.machineId,
        input.runs,
        input.excludeRunId,
      );
      if (sliceErrs.length > 0) {
        errors.push(...sliceErrs);
      } else {
        matchedMachineIds.push(m.machineId);
      }
    }
    return { ok: errors.length === 0, errors, warnings, matchedMachineIds };
  }

  const matchingOnline = online.filter((m) => machineMatchesDevicePool(m, pool));
  matchedMachineIds.push(...matchingOnline.map((m) => m.machineId));

  if (input.requireAttachedMachine) {
    if (matchingOnline.length === 0) {
      errors.push(`No online machines match target device pool "${pool}".`);
    } else {
      errors.push(`Attach at least one online "${pool}" machine before launching.`);
    }
    return { ok: false, errors, warnings, matchedMachineIds };
  }

  if (gpuPool) {
    if (matchingOnline.length === 0) {
      errors.push(`No online machines match target device pool "${pool}".`);
    } else if (input.resources?.gpuCount === 0) {
      errors.push(`Target device pool "${pool}" requires at least 1 GPU (gpuCount cannot be 0).`);
    }
  } else if (online.length > 0 && matchingOnline.length === 0) {
    errors.push(`No online machines match target device pool "${pool}".`);
  } else if (online.length === 0) {
    warnings.push(`No online machines match device "${pool}".`);
  }

  if (errors.length === 0 && input.resources && matchingOnline.length > 0) {
    const res = input.resources;
    const anyFits = matchingOnline.some(
      (m) =>
        checkSliceAgainstMachine(
          m,
          m.name ? `${m.name} (${m.machineId})` : m.machineId,
          pool,
          res,
          soleOnlineId === m.machineId,
          input.runs,
          input.excludeRunId,
        ).length === 0,
    );
    if (!anyFits) {
      errors.push(
        `No online "${pool}" machine has enough capacity or free headroom for the requested compute allocation.`,
      );
    }
  }

  return { ok: errors.length === 0, errors, warnings, matchedMachineIds };
}

const nnInt = (v: number | undefined): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
const finCost = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const hasFin = (v: number | undefined): boolean => typeof v === "number" && Number.isFinite(v);

export const DEFAULT_BUILD_CACHE_MOUNT_PATH = "/var/cache/thermite";

export function buildDefaultBuildCacheEnv(
  cacheRoot = DEFAULT_BUILD_CACHE_MOUNT_PATH,
): Readonly<Record<string, string>> {
  const trimmed = cacheRoot
    .trim()
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  const root =
    trimmed.startsWith("/") && trimmed !== "/" ? trimmed : DEFAULT_BUILD_CACHE_MOUNT_PATH;
  return {
    THERMITE_BUILD_CACHE_DIR: root,
    ZIG_GLOBAL_CACHE_DIR: `${root}/zig`,
    ZIG_LOCAL_CACHE_DIR: `${root}/zig-local`,
    CUDA_CACHE_PATH: `${root}/nv`,
    CCACHE_DIR: `${root}/ccache`,
    CARGO_TARGET_DIR: `${root}/cargo-target`,
    PIP_CACHE_DIR: `${root}/pip`,
    UV_CACHE_DIR: `${root}/uv`,
  };
}

export function addUsage(a?: T.UsageTotals, b?: T.UsageTotals): T.UsageTotals | undefined {
  if (!a && !b) return undefined;
  const [ca, cb] = [finCost(a?.costUsd), finCost(b?.costUsd)];
  const costUsd =
    ca !== null || cb !== null ? Math.round(((ca ?? 0) + (cb ?? 0)) * 1e6) / 1e6 : null;
  const hasR = hasFin(a?.reasoningTokens) || hasFin(b?.reasoningTokens);
  return {
    inputTokens: nnInt(a?.inputTokens) + nnInt(b?.inputTokens),
    outputTokens: nnInt(a?.outputTokens) + nnInt(b?.outputTokens),
    cacheReadTokens: nnInt(a?.cacheReadTokens) + nnInt(b?.cacheReadTokens),
    cacheWriteTokens: nnInt(a?.cacheWriteTokens) + nnInt(b?.cacheWriteTokens),
    ...(hasR ? { reasoningTokens: nnInt(a?.reasoningTokens) + nnInt(b?.reasoningTokens) } : {}),
    costUsd,
    calls: nnInt(a?.calls) + nnInt(b?.calls),
  };
}
