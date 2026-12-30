import { type IdeaState, pruneTerminalIdeas } from "./ideas.ts";
import type * as S from "./state.ts";
import { ensureLane, put, resolveBreakerConfig } from "./state.ts";
import type * as T from "./types.ts";
import { DEFAULT_GOAL_WIP_REPAIR_LIMIT, GOAL_STAGE_RANK } from "./types.ts";

const PROXIMITY_EPS = 1e-6;

export type GoalProgressVector = Readonly<{
  stage: T.GoalFrontierStage;
  metGoalIds: readonly string[];
  thresholdProximity: number;
}>;

export type GoalProgressCompareReason =
  | "stage_advanced"
  | "goals_advanced"
  | "proximity_advanced"
  | "stage_regressed"
  | "goal_regressed"
  | "unchanged";

export type GoalProgressCompareResult = Readonly<{
  decision: "improved" | "unchanged" | "regressed";
  improved: boolean;
  reason: GoalProgressCompareReason;
  regressedGoals: readonly string[];
}>;

export type GoalFrontierTrackState = Readonly<{
  frontierAttemptId?: string;
  frontierStage?: T.GoalFrontierStage;
  frontierMetMask?: readonly string[];
  frontierProximity?: number;
  wipHeadAttemptId?: string;
  wipStreak?: number;
  noProgressStreak?: number;
}>;

export type GoalFrontierStepResult = Readonly<{
  action: "advance" | "wip_repair" | "rollback";
  comparison: GoalProgressCompareResult;
  rolledBack: boolean;
  next: GoalFrontierTrackState;
}>;

export type GoalCheckVectorInput = Readonly<{
  goalId?: string;
  command?: string;
  passed?: boolean;
  notTargeted?: boolean;
  detail?: string;
  metric?: string;
  op?: T.GuardOp;
  target?: number;
  value?: number;
  actual?: number;
}>;

export function isUsableAttemptBase(
  run: S.RunState,
  att: S.AttemptState | undefined,
  opts?: Readonly<{ requireSameEpoch?: boolean }>,
): att is S.AttemptState {
  if (!att || att.runId !== run.runId) return false;
  if (
    att.status === "invalidated" ||
    att.status === "aborted" ||
    att.status === "declined" ||
    att.status === "held"
  ) {
    return false;
  }
  if (att.pendingNeedId !== undefined) return false;
  if (run.pendingAudits[att.attemptId] !== undefined) return false;
  if (opts?.requireSameEpoch) {
    const effEpoch = att.verdicts.at(-1)?.judgeEpoch ?? att.judgeEpoch ?? 1;
    if (effEpoch !== (run.judgeEpoch ?? 1)) return false;
  }
  return true;
}

export function isGoalFrontierEligibleAttempt(
  run: S.RunState,
  att: S.AttemptState | undefined,
): att is S.AttemptState {
  return isUsableAttemptBase(run, att, { requireSameEpoch: true }) && att.verdict !== undefined;
}

export function isAttemptReferencedByGoalFrontier(run: S.RunState, attemptId: string): boolean {
  if (
    run.frontierAttemptId === attemptId ||
    run.bestFrontierAttemptId === attemptId ||
    run.wipHeadAttemptId === attemptId ||
    run.pinnedBaseAttemptId === attemptId
  ) {
    return true;
  }
  return Object.values(run.lanes).some(
    (l) =>
      l.frontierAttemptId === attemptId ||
      l.wipHeadAttemptId === attemptId ||
      l.pinnedBaseAttemptId === attemptId,
  );
}

export function isGoalFrontierStage(value: unknown): value is T.GoalFrontierStage {
  return (
    value === "build_fail" ||
    value === "build_ok_check_fail" ||
    value === "check_ok_partial_goals" ||
    value === "all_det_pass" ||
    value === "pass"
  );
}

export function goalStageRank(stage: T.GoalFrontierStage | undefined): number {
  return stage === undefined ? -1 : GOAL_STAGE_RANK[stage];
}

export function canonicalizeGoalMask(goalIds?: readonly string[]): readonly string[] {
  if (!goalIds?.length) return [];
  const unique = new Set<string>();
  for (const raw of goalIds) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function isGoalSuperset(candidate: readonly string[], baseline: readonly string[]): boolean {
  if (baseline.length === 0) return true;
  if (candidate.length < baseline.length) return false;
  const set = new Set(candidate);
  for (const id of baseline) {
    if (!set.has(id)) return false;
  }
  return true;
}

function singleThresholdProximity(check: GoalCheckVectorInput): number | null {
  const target = check.target ?? check.value;
  if (check.op === undefined || typeof target !== "number" || !Number.isFinite(target)) {
    return null;
  }
  if (check.passed === true) return 1;
  if (typeof check.actual !== "number" || !Number.isFinite(check.actual)) return 0;
  let gap = 0;
  switch (check.op) {
    case ">":
    case ">=":
      gap = Math.max(0, target - check.actual);
      break;
    case "<":
    case "<=":
      gap = Math.max(0, check.actual - target);
      break;
    case "==":
      gap = Math.abs(check.actual - target);
      break;
  }
  const scale = Math.max(Math.abs(target), 1);
  // Strictly monotonic in (0, 1) as actual approaches target; never reaches 1 when unmet.
  const raw = 1 / (1 + gap / scale);
  return Math.min(0.999999, Math.max(0, raw));
}

export function computeGoalThresholdProximity(
  goalChecks: readonly GoalCheckVectorInput[] | undefined,
): number {
  if (!goalChecks?.length) return 0;
  let sum = 0;
  for (const check of goalChecks) {
    const p = singleThresholdProximity(check);
    if (p !== null) sum += p;
  }
  return Math.round(sum * 1e6) / 1e6;
}

const NOT_TARGETED_DETAIL = "Not targeted in this attempt";

function isCheckNotTargeted(check: GoalCheckVectorInput): boolean {
  return check.notTargeted === true || check.detail?.trim() === NOT_TARGETED_DETAIL;
}

function asGoalChecks(raw: unknown): readonly GoalCheckVectorInput[] {
  if (!Array.isArray(raw)) return [];
  const out: GoalCheckVectorInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const goalId = typeof obj.goalId === "string" ? obj.goalId : undefined;
    const command = typeof obj.command === "string" ? obj.command : undefined;
    const passed = typeof obj.passed === "boolean" ? obj.passed : undefined;
    const notTargeted = obj.notTargeted === true || obj.jobOutcome === "skipped" ? true : undefined;
    const detail = typeof obj.detail === "string" ? obj.detail : undefined;
    const metric = typeof obj.metric === "string" ? obj.metric : undefined;
    const op =
      obj.op === "<" || obj.op === "<=" || obj.op === ">" || obj.op === ">=" || obj.op === "=="
        ? obj.op
        : undefined;
    const target = typeof obj.target === "number" ? obj.target : undefined;
    const value = typeof obj.value === "number" ? obj.value : undefined;
    const actual = typeof obj.actual === "number" ? obj.actual : undefined;
    out.push({
      ...(goalId !== undefined ? { goalId } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(passed !== undefined ? { passed } : {}),
      ...(notTargeted !== undefined ? { notTargeted } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(metric !== undefined ? { metric } : {}),
      ...(op !== undefined ? { op } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(actual !== undefined ? { actual } : {}),
    });
  }
  return out;
}

export function extractGoalProgressVector(
  verdict: T.Verdict,
  stepResults?: readonly T.JobStepResult[],
): GoalProgressVector {
  const details = verdict.details ?? {};
  const checks = asGoalChecks(details.goalChecks);
  const explicitStage = details.goalStage ?? details.frontierStage ?? details.stage;
  const buildStep = stepResults?.find((sr) => sr.kind === "build");
  const checkStep = stepResults?.find((sr) => sr.kind === "check");
  const buildFailed =
    explicitStage === "build_fail" ||
    details.buildPassed === false ||
    details.blockedByBuild === true ||
    (buildStep !== undefined && buildStep.outcome !== "ok");
  const checkFailed =
    !buildFailed &&
    (explicitStage === "build_ok_check_fail" ||
      details.checkPassed === false ||
      (checkStep !== undefined && checkStep.outcome !== "ok"));
  const preGateFailed = buildFailed || checkFailed;

  const detPassedCmdIds = new Set<string>();
  for (const c of checks) {
    if (
      c.goalId &&
      c.passed === true &&
      !isCheckNotTargeted(c) &&
      typeof c.command === "string" &&
      c.command.trim().length > 0
    ) {
      detPassedCmdIds.add(c.goalId);
    }
  }

  const reviewStatus = typeof details.reviewStatus === "string" ? details.reviewStatus : undefined;
  const reviewGoalIds = Array.isArray(details.reviewGoalIds)
    ? new Set(details.reviewGoalIds.filter((x): x is string => typeof x === "string"))
    : undefined;
  const cleanDetOk =
    !preGateFailed && details.cleanRoomDiverged !== true && details.hiddenPassed !== false;
  const reviewPassed =
    cleanDetOk &&
    (reviewStatus === "passed" ||
      (reviewStatus === undefined &&
        (details.reviewPassed === true || verdict.metrics?.extra?.reviewPassed === 1)));
  const keepDetDuringReview =
    cleanDetOk &&
    (reviewStatus === "skipped" || reviewStatus === "failed" || reviewStatus === "pending");
  const includeGoalId = (id: string): boolean => {
    if (reviewPassed) return true;
    if (keepDetDuringReview) {
      if (reviewGoalIds && reviewGoalIds.size > 0) {
        return !reviewGoalIds.has(id) || detPassedCmdIds.has(id);
      }
      if (details.reviewRequired === true) {
        return detPassedCmdIds.has(id);
      }
      return true;
    }
    if (reviewGoalIds && reviewGoalIds.size > 0) return !reviewGoalIds.has(id);
    if (details.reviewRequired === true && reviewStatus !== undefined) return false;
    return true;
  };
  const basePassedIds = Array.isArray(details.passedGoalIds)
    ? details.passedGoalIds.filter((x): x is string => typeof x === "string")
    : checks
        .filter((c) => c.passed === true && !isCheckNotTargeted(c) && typeof c.goalId === "string")
        .map((c) => c.goalId as string);
  const candidatePassedIds =
    keepDetDuringReview && detPassedCmdIds.size > 0
      ? [
          ...basePassedIds,
          ...[...detPassedCmdIds].filter(
            (gid) => Boolean(reviewGoalIds?.has(gid)) || details.reviewRequired === true,
          ),
        ]
      : basePassedIds;
  const rawPassedIds = candidatePassedIds.filter(includeGoalId);
  const metGoalIds = canonicalizeGoalMask(rawPassedIds);

  const thresholdProximity =
    typeof details.thresholdProximity === "number" && Number.isFinite(details.thresholdProximity)
      ? Math.round(details.thresholdProximity * 1e6) / 1e6
      : computeGoalThresholdProximity(checks);

  if (verdict.outcome === "pass") {
    return { stage: "pass", metGoalIds, thresholdProximity };
  }

  if (isGoalFrontierStage(explicitStage)) {
    const clamped: T.GoalFrontierStage = explicitStage === "pass" ? "all_det_pass" : explicitStage;
    return { stage: clamped, metGoalIds, thresholdProximity };
  }

  if (buildFailed) {
    return { stage: "build_fail", metGoalIds: [], thresholdProximity: 0 };
  }

  if (checkFailed) {
    return { stage: "build_ok_check_fail", metGoalIds: [], thresholdProximity: 0 };
  }

  const extra = verdict.metrics?.extra;
  const allDetByExtra = extra?.verifiersPassed === 1 && extra?.thresholdsPassed === 1;
  const allDetByChecks = checks.length > 0 && checks.every((c) => c.passed === true);
  if (allDetByExtra || allDetByChecks) {
    return { stage: "all_det_pass", metGoalIds, thresholdProximity };
  }

  const checkOrBuildPassed =
    details.checkPassed === true ||
    details.buildPassed === true ||
    buildStep?.outcome === "ok" ||
    checkStep?.outcome === "ok" ||
    metGoalIds.length > 0 ||
    checks.length > 0;
  if (checkOrBuildPassed) {
    return { stage: "check_ok_partial_goals", metGoalIds, thresholdProximity };
  }

  return { stage: "build_fail", metGoalIds, thresholdProximity };
}

const UNSEEDED_BASELINE_VECTOR: GoalProgressVector = {
  stage: "build_fail",
  metGoalIds: [],
  thresholdProximity: 0,
};

/**
 * Pure lexicographic Judge progress comparator for Goal mode:
 * 1. Strict monotonic non-regression on met goals (`candidate.metGoalIds ⊇ current.metGoalIds`).
 * 2. Strict stage progression (`build_fail < build_ok_check_fail < check_ok_partial_goals < all_det_pass < pass`).
 * 3. Strictly more met goals at equal stage (already guaranteed superset).
 * 4. Strictly higher threshold proximity at equal stage & identical met goals.
 */
export function compareGoalProgress(
  candidate: GoalProgressVector,
  current?: GoalProgressVector,
): GoalProgressCompareResult {
  const base = current ?? UNSEEDED_BASELINE_VECTOR;
  const candMask = canonicalizeGoalMask(candidate.metGoalIds);
  const baseMask = canonicalizeGoalMask(base.metGoalIds);

  if (!isGoalSuperset(candMask, baseMask)) {
    const candSet = new Set(candMask);
    const regressedGoals = baseMask.filter((id) => !candSet.has(id));
    return {
      decision: "regressed",
      improved: false,
      reason: "goal_regressed",
      regressedGoals,
    };
  }

  const candRank = goalStageRank(candidate.stage);
  const baseRank = goalStageRank(base.stage);
  if (candRank < baseRank) {
    return {
      decision: "regressed",
      improved: false,
      reason: "stage_regressed",
      regressedGoals: [],
    };
  }
  if (candRank > baseRank) {
    return {
      decision: "improved",
      improved: true,
      reason: "stage_advanced",
      regressedGoals: [],
    };
  }

  if (candMask.length > baseMask.length) {
    return {
      decision: "improved",
      improved: true,
      reason: "goals_advanced",
      regressedGoals: [],
    };
  }

  const candProx = Number.isFinite(candidate.thresholdProximity) ? candidate.thresholdProximity : 0;
  const baseProx = Number.isFinite(base.thresholdProximity) ? base.thresholdProximity : 0;
  if (candProx > baseProx + PROXIMITY_EPS) {
    return {
      decision: "improved",
      improved: true,
      reason: "proximity_advanced",
      regressedGoals: [],
    };
  }

  return {
    decision: "unchanged",
    improved: false,
    reason: "unchanged",
    regressedGoals: [],
  };
}

/**
 * Evaluates a single Goal attempt against a frontier/WIP track with bounded K-step WIP repair
 * and automatic rollback to the frontier (or epoch base) when `wipStreak >= K`.
 */
export function evaluateGoalFrontierStep(
  current: GoalFrontierTrackState,
  candidate: Readonly<{ attemptId: string; progress: GoalProgressVector }>,
  opts?: Readonly<{ maxWipStreak?: number }>,
): GoalFrontierStepResult {
  const maxWipRaw = opts?.maxWipStreak ?? DEFAULT_GOAL_WIP_REPAIR_LIMIT;
  const maxWip = Number.isFinite(maxWipRaw)
    ? Math.max(0, Math.trunc(maxWipRaw))
    : DEFAULT_GOAL_WIP_REPAIR_LIMIT;

  const baseVec: GoalProgressVector = {
    stage: current.frontierStage ?? "build_fail",
    metGoalIds: current.frontierMetMask ?? [],
    thresholdProximity: current.frontierProximity ?? 0,
  };
  const comparison = compareGoalProgress(candidate.progress, baseVec);
  if (comparison.improved) {
    const metMask = canonicalizeGoalMask(candidate.progress.metGoalIds);
    return {
      action: "advance",
      comparison,
      rolledBack: false,
      next: {
        frontierAttemptId: candidate.attemptId,
        frontierStage: candidate.progress.stage,
        frontierMetMask: metMask,
        frontierProximity: candidate.progress.thresholdProximity,
        wipHeadAttemptId: undefined,
        wipStreak: 0,
        noProgressStreak: 0,
      },
    };
  }

  const nextNoProgress = (current.noProgressStreak ?? 0) + 1;
  const keepFrontier: GoalFrontierTrackState = {
    ...(current.frontierAttemptId !== undefined
      ? { frontierAttemptId: current.frontierAttemptId }
      : {}),
    ...(current.frontierStage !== undefined ? { frontierStage: current.frontierStage } : {}),
    ...(current.frontierMetMask !== undefined ? { frontierMetMask: current.frontierMetMask } : {}),
    ...(current.frontierProximity !== undefined
      ? { frontierProximity: current.frontierProximity }
      : {}),
  };

  // Review/polish iterations that stay cleanly at all_det_pass (zero deterministic regressions)
  // accumulate as WIP refinements instead of triggering K-step rollback back to an older commit.
  if (
    comparison.decision === "unchanged" &&
    current.frontierStage === "all_det_pass" &&
    candidate.progress.stage === "all_det_pass"
  ) {
    return {
      action: "wip_repair",
      comparison,
      rolledBack: false,
      next: {
        ...keepFrontier,
        wipHeadAttemptId: candidate.attemptId,
        wipStreak: 0,
        noProgressStreak: nextNoProgress,
      },
    };
  }

  const nextWipStreak = (current.wipStreak ?? 0) + 1;
  if (maxWip <= 0 || nextWipStreak >= maxWip) {
    return {
      action: "rollback",
      comparison,
      rolledBack: true,
      next: {
        ...keepFrontier,
        wipHeadAttemptId: undefined,
        wipStreak: 0,
        noProgressStreak: nextNoProgress,
      },
    };
  }

  return {
    action: "wip_repair",
    comparison,
    rolledBack: false,
    next: {
      ...keepFrontier,
      wipHeadAttemptId: candidate.attemptId,
      wipStreak: nextWipStreak,
      noProgressStreak: nextNoProgress,
    },
  };
}

function trackFromRun(run: S.RunState): GoalFrontierTrackState {
  return {
    ...(run.frontierAttemptId !== undefined ? { frontierAttemptId: run.frontierAttemptId } : {}),
    ...(run.frontierStage !== undefined ? { frontierStage: run.frontierStage } : {}),
    ...(run.frontierMetMask !== undefined ? { frontierMetMask: run.frontierMetMask } : {}),
    ...(run.frontierProximity !== undefined ? { frontierProximity: run.frontierProximity } : {}),
    ...(run.wipHeadAttemptId !== undefined ? { wipHeadAttemptId: run.wipHeadAttemptId } : {}),
    ...(run.wipStreak !== undefined ? { wipStreak: run.wipStreak } : {}),
    ...(run.noProgressStreak !== undefined ? { noProgressStreak: run.noProgressStreak } : {}),
  };
}

function trackFromLane(lane: S.LaneState, run: S.RunState): GoalFrontierTrackState {
  // Decision 1A: collapse per-lane shadow frontiers into ONE shared run frontier;
  // honor lane-local frontier fields strictly when an operator explicitly pinned this lane.
  const hasLanePin =
    lane.pinnedBaseAttemptId !== undefined &&
    (lane.frontierAttemptId !== undefined ||
      lane.frontierStage !== undefined ||
      lane.frontierMetMask !== undefined);
  return {
    ...(hasLanePin
      ? {
          ...(lane.frontierAttemptId !== undefined
            ? { frontierAttemptId: lane.frontierAttemptId }
            : {}),
          ...(lane.frontierStage !== undefined ? { frontierStage: lane.frontierStage } : {}),
          ...(lane.frontierMetMask !== undefined ? { frontierMetMask: lane.frontierMetMask } : {}),
          ...(lane.frontierProximity !== undefined
            ? { frontierProximity: lane.frontierProximity }
            : {}),
        }
      : {
          ...(run.frontierAttemptId !== undefined
            ? { frontierAttemptId: run.frontierAttemptId }
            : {}),
          ...(run.frontierStage !== undefined ? { frontierStage: run.frontierStage } : {}),
          ...(run.frontierMetMask !== undefined ? { frontierMetMask: run.frontierMetMask } : {}),
          ...(run.frontierProximity !== undefined
            ? { frontierProximity: run.frontierProximity }
            : {}),
        }),
    ...(lane.wipHeadAttemptId !== undefined ? { wipHeadAttemptId: lane.wipHeadAttemptId } : {}),
    ...(lane.wipStreak !== undefined ? { wipStreak: lane.wipStreak } : {}),
    ...(lane.noProgressStreak !== undefined ? { noProgressStreak: lane.noProgressStreak } : {}),
  };
}

function withLaneGoalTrack(
  lane: S.LaneState,
  next: GoalFrontierTrackState,
  opts?: Readonly<{ preserveLaneFrontier?: boolean }>,
): S.LaneState {
  const {
    frontierAttemptId: _fa,
    frontierStage: _fs,
    frontierMetMask: _fm,
    frontierProximity: _fp,
    wipHeadAttemptId: _wh,
    wipStreak: _ws,
    noProgressStreak: _np,
    ...rest
  } = lane;
  return {
    ...rest,
    ...(opts?.preserveLaneFrontier
      ? {
          ...(next.frontierAttemptId !== undefined
            ? { frontierAttemptId: next.frontierAttemptId }
            : {}),
          ...(next.frontierStage !== undefined ? { frontierStage: next.frontierStage } : {}),
          ...(next.frontierMetMask !== undefined ? { frontierMetMask: next.frontierMetMask } : {}),
          ...(next.frontierProximity !== undefined
            ? { frontierProximity: next.frontierProximity }
            : {}),
        }
      : {}),
    ...(next.wipHeadAttemptId !== undefined ? { wipHeadAttemptId: next.wipHeadAttemptId } : {}),
    wipStreak: next.wipStreak ?? 0,
    noProgressStreak: next.noProgressStreak ?? 0,
  };
}

function withRunGoalTrack(
  run: S.RunState,
  next: GoalFrontierTrackState,
  extra?: Readonly<{
    frontierGeneration?: number;
    frontierPinGeneration?: number;
    frontierAdvanceSeq?: number;
    bestFrontierAttemptId?: string;
    lanes?: S.RunState["lanes"];
  }>,
): S.RunState {
  const {
    frontierAttemptId: _fa,
    frontierStage: _fs,
    frontierMetMask: _fm,
    frontierProximity: _fp,
    wipHeadAttemptId: _wh,
    wipStreak: _ws,
    noProgressStreak: _np,
    bestFrontierAttemptId: _bf,
    ...rest
  } = run;
  const bestId =
    extra && "bestFrontierAttemptId" in extra
      ? extra.bestFrontierAttemptId
      : (next.frontierAttemptId ?? run.bestFrontierAttemptId);
  return {
    ...rest,
    ...(extra?.lanes ? { lanes: extra.lanes } : {}),
    ...(next.frontierAttemptId !== undefined ? { frontierAttemptId: next.frontierAttemptId } : {}),
    ...(next.frontierStage !== undefined ? { frontierStage: next.frontierStage } : {}),
    ...(next.frontierMetMask !== undefined ? { frontierMetMask: next.frontierMetMask } : {}),
    ...(next.frontierProximity !== undefined ? { frontierProximity: next.frontierProximity } : {}),
    ...(extra?.frontierGeneration !== undefined
      ? { frontierGeneration: extra.frontierGeneration }
      : {}),
    ...(extra?.frontierPinGeneration !== undefined
      ? { frontierPinGeneration: extra.frontierPinGeneration }
      : {}),
    ...(extra?.frontierAdvanceSeq !== undefined
      ? { frontierAdvanceSeq: extra.frontierAdvanceSeq }
      : {}),
    ...(next.wipHeadAttemptId !== undefined ? { wipHeadAttemptId: next.wipHeadAttemptId } : {}),
    wipStreak: next.wipStreak ?? 0,
    noProgressStreak: next.noProgressStreak ?? 0,
    ...(bestId !== undefined ? { bestFrontierAttemptId: bestId } : {}),
  };
}

export type GoalJudgedRunOutcome = Readonly<{
  run: S.RunState;
  rolledBack: boolean;
  laneNoProgressStreak: number;
  runNoProgressStreak: number;
}>;

function updateGoalFootprints(
  prevFootprints: Readonly<Record<string, readonly string[]>> | undefined,
  prevMetMask: readonly string[] | undefined,
  nextMetMask: readonly string[],
  changedFiles: readonly string[] | undefined,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!changedFiles?.length || !nextMetMask.length) return prevFootprints;
  const prevSet = new Set(prevMetMask ?? []);
  let updated: Record<string, readonly string[]> | undefined;
  for (const gid of nextMetMask) {
    if (!prevSet.has(gid) || !prevFootprints?.[gid]?.length) {
      if (!updated) updated = { ...(prevFootprints ?? {}) };
      updated[gid] = [...changedFiles];
    }
  }
  return updated ?? prevFootprints;
}

/**
 * Evaluates a judged Goal attempt verdict against both per-lane and run-wide Goal frontier / WIP state,
 * respecting operator `pinnedBaseAttemptId` + `frontierGeneration` anti-clobber and updating `goalFootprints`.
 */
export function evaluateGoalJudgedOnRun(
  run: S.RunState,
  attempt: S.AttemptState,
  verdict: T.Verdict,
  stepResults?: readonly T.JobStepResult[],
): GoalJudgedRunOutcome {
  if (run.mode !== "goal") {
    return {
      run,
      rolledBack: false,
      laneNoProgressStreak: 0,
      runNoProgressStreak: run.noProgressStreak ?? 0,
    };
  }
  // Block stale pre-pin in-flight attempts from clobbering an explicit operator frontier pin.
  const curGen = run.frontierGeneration ?? 0;
  if (
    run.pinnedBaseAttemptId !== undefined &&
    attempt.frontierGeneration !== undefined &&
    attempt.frontierGeneration < curGen
  ) {
    const lane = run.lanes[attempt.laneId];
    return {
      run,
      rolledBack: false,
      laneNoProgressStreak: lane?.noProgressStreak ?? 0,
      runNoProgressStreak: run.noProgressStreak ?? 0,
    };
  }

  const maxWipStreak = resolveBreakerConfig(run.config).goalWipRepairLimit;
  const progress = extractGoalProgressVector(verdict, stepResults);
  const nextFootprints = updateGoalFootprints(
    run.goalFootprints,
    run.frontierMetMask,
    progress.metGoalIds,
    attempt.changedFiles,
  );

  const runStep = evaluateGoalFrontierStep(
    trackFromRun(run),
    { attemptId: attempt.attemptId, progress },
    { maxWipStreak },
  );

  const curLane = ensureLane(run, attempt.laneId);
  const laneStep = evaluateGoalFrontierStep(
    trackFromLane(curLane, run),
    { attemptId: attempt.attemptId, progress },
    { maxWipStreak },
  );

  const lanePinnedAndNotAdvanced =
    curLane.pinnedBaseAttemptId !== undefined && laneStep.action !== "advance";
  let updatedLane = withLaneGoalTrack(curLane, laneStep.next, {
    preserveLaneFrontier: lanePinnedAndNotAdvanced,
  });
  if (laneStep.action === "advance" && updatedLane.pinnedBaseAttemptId !== undefined) {
    const { pinnedBaseAttemptId: _clearLanePin, ...laneRest } = updatedLane;
    updatedLane = laneRest;
  }
  const lanes = put(run.lanes, attempt.laneId, updatedLane);
  const nextGeneration = runStep.action === "advance" ? curGen + 1 : run.frontierGeneration;
  const nextAdvanceSeq =
    runStep.action === "advance" ? (run.frontierAdvanceSeq ?? curGen) + 1 : run.frontierAdvanceSeq;
  const nextPinGeneration =
    runStep.rolledBack || laneStep.rolledBack
      ? (run.frontierPinGeneration ?? 0) + 1
      : run.frontierPinGeneration;
  const bestFrontierAttemptId =
    runStep.action === "advance"
      ? attempt.attemptId
      : (run.bestFrontierAttemptId ?? runStep.next.frontierAttemptId);

  const baseForTrack =
    runStep.action === "advance" && run.pinnedBaseAttemptId !== undefined
      ? (() => {
          const { pinnedBaseAttemptId: _clearPin, ...rest } = run;
          return rest;
        })()
      : run;

  const builtRun = withRunGoalTrack(baseForTrack, runStep.next, {
    ...(nextGeneration !== undefined ? { frontierGeneration: nextGeneration } : {}),
    ...(nextPinGeneration !== undefined ? { frontierPinGeneration: nextPinGeneration } : {}),
    ...(nextAdvanceSeq !== undefined ? { frontierAdvanceSeq: nextAdvanceSeq } : {}),
    bestFrontierAttemptId,
    lanes,
  });
  const nextRun: S.RunState =
    nextFootprints !== undefined ? { ...builtRun, goalFootprints: nextFootprints } : builtRun;

  return {
    run: nextRun,
    rolledBack: laneStep.rolledBack,
    laneNoProgressStreak: updatedLane.noProgressStreak ?? 0,
    runNoProgressStreak: nextRun.noProgressStreak ?? 0,
  };
}

/**
 * Applies a judged Goal attempt verdict to both per-lane and run-wide Goal frontier / WIP state.
 */
export function applyGoalJudgedToRun(
  run: S.RunState,
  attempt: S.AttemptState,
  verdict: T.Verdict,
  stepResults?: readonly T.JobStepResult[],
): S.RunState {
  return evaluateGoalJudgedOnRun(run, attempt, verdict, stepResults).run;
}

/**
 * Applies an explicit `run.frontier_updated` pin/advance/revert without ever triggering
 * `attempt.promoted`, `championAttemptId`, or `goal_achieved` (REQ-095).
 */
export function applyGoalFrontierPin(
  state: S.ControlState,
  run: S.RunState,
  opts: Readonly<{ attemptId: string | null; laneId?: string }>,
): S.RunState | null {
  const nextGen = (run.frontierGeneration ?? 0) + 1;
  const nextPinGen = (run.frontierPinGeneration ?? 0) + 1;
  const curEpoch = run.judgeEpoch ?? 1;
  const baseline =
    run.epochBaseline &&
    run.epochBaseline.judgeEpoch === curEpoch &&
    run.epochBaseline.status === "measured"
      ? run.epochBaseline
      : undefined;

  if (opts.attemptId === null) {
    const baseStage = baseline?.stage;
    const baseMask =
      baseline?.passedGoalIds !== undefined ? canonicalizeGoalMask(baseline.passedGoalIds) : [];
    const baseTrack: GoalFrontierTrackState = {
      ...(baseStage !== undefined ? { frontierStage: baseStage } : {}),
      frontierMetMask: baseMask,
      wipHeadAttemptId: undefined,
      wipStreak: 0,
      noProgressStreak: 0,
    };
    if (opts.laneId !== undefined) {
      const curLane = ensureLane(run, opts.laneId);
      const { pinnedBaseAttemptId: _lp, ...laneBase } = withLaneGoalTrack(curLane, {
        wipHeadAttemptId: undefined,
        wipStreak: 0,
        noProgressStreak: 0,
      });
      return {
        ...run,
        lanes: put(run.lanes, opts.laneId, laneBase),
        frontierGeneration: nextGen,
        frontierPinGeneration: nextPinGen,
      };
    }
    const { pinnedBaseAttemptId: _rp, ...runNoPin } = run;
    let lanes = run.lanes;
    for (const [lid, lane] of Object.entries(run.lanes)) {
      const { pinnedBaseAttemptId: _lp, ...laneBase } = withLaneGoalTrack(lane, {
        wipHeadAttemptId: undefined,
        wipStreak: 0,
        noProgressStreak: 0,
      });
      lanes = put(lanes, lid, laneBase);
    }
    return withRunGoalTrack(runNoPin, baseTrack, {
      frontierGeneration: nextGen,
      frontierPinGeneration: nextPinGen,
      bestFrontierAttemptId: undefined,
      lanes,
    });
  }

  const att = state.attempts[opts.attemptId];
  if (
    !att ||
    att.runId !== run.runId ||
    att.status === "invalidated" ||
    att.status === "aborted" ||
    att.status === "held" ||
    att.pendingNeedId !== undefined ||
    run.pendingAudits[att.attemptId] !== undefined
  ) {
    return null;
  }
  const rawVec = att.verdict
    ? extractGoalProgressVector(
        att.verdict,
        findGoalAttemptStepResults(state, run.runId, att.attemptId),
      )
    : { stage: "build_fail" as const, metGoalIds: [], thresholdProximity: 0 };
  const clampedStage: T.GoalFrontierStage = rawVec.stage === "pass" ? "all_det_pass" : rawVec.stage;
  const metMask = canonicalizeGoalMask(rawVec.metGoalIds);
  const pinTrack: GoalFrontierTrackState = {
    frontierAttemptId: att.attemptId,
    frontierStage: clampedStage,
    frontierMetMask: metMask,
    frontierProximity: rawVec.thresholdProximity,
    wipHeadAttemptId: undefined,
    wipStreak: 0,
    noProgressStreak: 0,
  };

  if (opts.laneId !== undefined) {
    const curLane = ensureLane(run, opts.laneId);
    const nextLane: S.LaneState = {
      ...withLaneGoalTrack(curLane, pinTrack, { preserveLaneFrontier: true }),
      pinnedBaseAttemptId: att.attemptId,
    };
    return {
      ...run,
      lanes: put(run.lanes, opts.laneId, nextLane),
      frontierGeneration: nextGen,
      frontierPinGeneration: nextPinGen,
    };
  }

  let lanes = run.lanes;
  for (const [lid, lane] of Object.entries(run.lanes)) {
    const { pinnedBaseAttemptId: _lp, ...laneBase } = withLaneGoalTrack(lane, {
      wipHeadAttemptId: undefined,
      wipStreak: 0,
      noProgressStreak: 0,
    });
    lanes = put(lanes, lid, laneBase);
  }
  const updated = withRunGoalTrack(run, pinTrack, {
    frontierGeneration: nextGen,
    frontierPinGeneration: nextPinGen,
    bestFrontierAttemptId: att.attemptId,
    lanes,
  });
  return { ...updated, pinnedBaseAttemptId: att.attemptId };
}

/**
 * Seeds `frontierStage` and `frontierMetMask` on `RunState` from a measured epoch baseline
 * when no candidate attempt has yet advanced the frontier in the current epoch.
 */
export function seedGoalFrontierFromBaseline(
  run: S.RunState,
  baseline: Readonly<{ stage?: T.GoalFrontierStage; passedGoalIds?: readonly string[] }>,
): S.RunState {
  if (baseline.stage === undefined && baseline.passedGoalIds === undefined) return run;
  if (run.frontierAttemptId !== undefined) return run;
  const nextMask =
    baseline.passedGoalIds !== undefined
      ? canonicalizeGoalMask(baseline.passedGoalIds)
      : run.frontierMetMask;
  const nextStage =
    baseline.stage ??
    run.frontierStage ??
    (nextMask && nextMask.length > 0 ? "check_ok_partial_goals" : undefined);
  return {
    ...run,
    ...(nextStage !== undefined ? { frontierStage: nextStage } : {}),
    ...(nextMask !== undefined ? { frontierMetMask: nextMask } : {}),
    frontierGeneration: (run.frontierGeneration ?? 0) + 1,
    frontierAdvanceSeq: (run.frontierAdvanceSeq ?? run.frontierGeneration ?? 0) + 1,
  };
}

/**
 * Clears all run-wide and per-lane Goal frontier / WIP / pinned refs on `epochBumped`
 * and increments `frontierGeneration`.
 */
export function clearGoalFrontierForEpochBump(run: S.RunState): S.RunState {
  const {
    frontierAttemptId: _fa,
    frontierStage: _fs,
    frontierMetMask: _fm,
    frontierProximity: _fp,
    wipHeadAttemptId: _wh,
    wipStreak: _ws,
    noProgressStreak: _np,
    bestFrontierAttemptId: _bf,
    pinnedBaseAttemptId: _pb,
    goalFootprints: _gf,
    ...rest
  } = run;
  let lanes = run.lanes;
  for (const [lid, lane] of Object.entries(run.lanes)) {
    const {
      frontierAttemptId: _lfa,
      frontierStage: _lfs,
      frontierMetMask: _lfm,
      frontierProximity: _lfp,
      pinnedBaseAttemptId: _lpb,
      wipHeadAttemptId: _lwh,
      wipStreak: _lws,
      noProgressStreak: _lnp,
      ...lRest
    } = lane;
    lanes = put(lanes, lid, lRest);
  }
  return {
    ...rest,
    lanes,
    frontierGeneration: (run.frontierGeneration ?? 0) + 1,
    frontierPinGeneration: (run.frontierPinGeneration ?? 0) + 1,
  };
}

/**
 * Clears/recomputes Goal frontier, WIP, and pinned base refs after an attempt is
 * invalidated, held, or declined and increments `frontierGeneration`.
 */
export function recomputeGoalFrontierAfterInvalidation(
  state: S.ControlState,
  run: S.RunState,
  invalidatedAttemptId: string,
  opts?: Readonly<{ onlyIfReferenced?: boolean }>,
): S.RunState {
  const affectedRunRef =
    run.frontierAttemptId === invalidatedAttemptId ||
    run.bestFrontierAttemptId === invalidatedAttemptId ||
    run.wipHeadAttemptId === invalidatedAttemptId ||
    run.pinnedBaseAttemptId === invalidatedAttemptId;
  const affectedLaneRef = Object.values(run.lanes).some(
    (l) =>
      l.frontierAttemptId === invalidatedAttemptId ||
      l.wipHeadAttemptId === invalidatedAttemptId ||
      l.pinnedBaseAttemptId === invalidatedAttemptId,
  );
  if (opts?.onlyIfReferenced && !affectedRunRef && !affectedLaneRef) return run;
  if (run.mode !== "goal" && !affectedRunRef && !affectedLaneRef) return run;

  const curEpoch = run.judgeEpoch ?? 1;
  const baseline =
    run.epochBaseline &&
    run.epochBaseline.judgeEpoch === curEpoch &&
    run.epochBaseline.status === "measured"
      ? run.epochBaseline
      : undefined;
  const baseStage = baseline?.stage;
  const baseMask =
    baseline?.passedGoalIds !== undefined
      ? canonicalizeGoalMask(baseline.passedGoalIds)
      : undefined;

  const surviving = Object.values(state.attempts).filter(
    (a) => a.attemptId !== invalidatedAttemptId && isGoalFrontierEligibleAttempt(run, a),
  );

  // Deterministic total ranking across incomparable surviving branches:
  // (goalStageRank DESC, metGoalIds.length DESC, thresholdProximity DESC, latestJudgedAt DESC, attemptId ASC).
  const bestFor = (pool: readonly S.AttemptState[]): GoalFrontierTrackState => {
    const baseVec: GoalProgressVector = {
      stage: baseStage ?? "build_fail",
      metGoalIds: baseMask ?? [],
      thresholdProximity: 0,
    };
    const ranked: Array<{
      att: S.AttemptState;
      vec: GoalProgressVector;
      judgedAt: number;
    }> = [];
    for (const att of pool) {
      if (!att.verdict) continue;
      const vec = extractGoalProgressVector(
        att.verdict,
        findGoalAttemptStepResults(state, run.runId, att.attemptId),
      );
      if (!compareGoalProgress(vec, baseVec).improved) continue;
      const judgedAt = att.verdicts.at(-1)?.judgedAt ?? 0;
      ranked.push({ att, vec, judgedAt });
    }
    if (ranked.length === 0) {
      return {
        ...(baseStage !== undefined ? { frontierStage: baseStage } : {}),
        ...(baseMask !== undefined ? { frontierMetMask: baseMask } : {}),
      };
    }
    ranked.sort((a, b) => {
      const stageDiff = goalStageRank(b.vec.stage) - goalStageRank(a.vec.stage);
      if (stageDiff !== 0) return stageDiff;
      const maskDiff = b.vec.metGoalIds.length - a.vec.metGoalIds.length;
      if (maskDiff !== 0) return maskDiff;
      const proxDiff = b.vec.thresholdProximity - a.vec.thresholdProximity;
      if (Math.abs(proxDiff) > PROXIMITY_EPS) return proxDiff > 0 ? 1 : -1;
      const timeDiff = b.judgedAt - a.judgedAt;
      if (timeDiff !== 0) return timeDiff;
      return a.att.attemptId < b.att.attemptId ? -1 : a.att.attemptId > b.att.attemptId ? 1 : 0;
    });
    const top = ranked[0]!;
    return {
      frontierAttemptId: top.att.attemptId,
      frontierStage: top.vec.stage,
      frontierMetMask: canonicalizeGoalMask(top.vec.metGoalIds),
      frontierProximity: top.vec.thresholdProximity,
    };
  };

  const recomputedRun = bestFor(surviving);
  const keepWip =
    !affectedRunRef &&
    run.wipHeadAttemptId !== undefined &&
    run.wipHeadAttemptId !== invalidatedAttemptId;
  const nextRunTrack: GoalFrontierTrackState = {
    ...recomputedRun,
    ...(keepWip
      ? {
          wipHeadAttemptId: run.wipHeadAttemptId,
          wipStreak: run.wipStreak ?? 0,
          noProgressStreak: run.noProgressStreak ?? 0,
        }
      : { wipHeadAttemptId: undefined, wipStreak: 0, noProgressStreak: 0 }),
  };

  let lanes = run.lanes;
  for (const [lid, lane] of Object.entries(run.lanes)) {
    const laneAffected =
      lane.frontierAttemptId === invalidatedAttemptId ||
      lane.wipHeadAttemptId === invalidatedAttemptId ||
      lane.pinnedBaseAttemptId === invalidatedAttemptId;
    if (!laneAffected && !affectedRunRef) continue;
    const keepLaneWip =
      lane.wipHeadAttemptId !== undefined && lane.wipHeadAttemptId !== invalidatedAttemptId;
    const { pinnedBaseAttemptId: prevLanePin, ...laneNoPin } = lane;
    const keepPin = prevLanePin !== undefined && prevLanePin !== invalidatedAttemptId;
    const cleanedLane: S.LaneState = keepPin
      ? { ...laneNoPin, pinnedBaseAttemptId: prevLanePin }
      : laneNoPin;
    lanes = put(
      lanes,
      lid,
      withLaneGoalTrack(
        cleanedLane,
        {
          ...(keepPin && lane.frontierAttemptId !== undefined
            ? {
                frontierAttemptId: lane.frontierAttemptId,
                ...(lane.frontierStage !== undefined ? { frontierStage: lane.frontierStage } : {}),
                ...(lane.frontierMetMask !== undefined
                  ? { frontierMetMask: lane.frontierMetMask }
                  : {}),
                ...(lane.frontierProximity !== undefined
                  ? { frontierProximity: lane.frontierProximity }
                  : {}),
              }
            : {}),
          ...(keepLaneWip
            ? {
                wipHeadAttemptId: lane.wipHeadAttemptId,
                wipStreak: lane.wipStreak ?? 0,
                noProgressStreak: lane.noProgressStreak ?? 0,
              }
            : { wipHeadAttemptId: undefined, wipStreak: 0, noProgressStreak: 0 }),
        },
        { preserveLaneFrontier: keepPin },
      ),
    );
  }

  const { pinnedBaseAttemptId: prevPin, ...runBase } = run;
  const cleanedRun: S.RunState = {
    ...runBase,
    ...(prevPin !== undefined && prevPin !== invalidatedAttemptId
      ? { pinnedBaseAttemptId: prevPin }
      : {}),
  };

  return withRunGoalTrack(cleanedRun, nextRunTrack, {
    frontierGeneration: (run.frontierGeneration ?? 0) + 1,
    frontierPinGeneration: (run.frontierPinGeneration ?? 0) + 1,
    bestFrontierAttemptId: recomputedRun.frontierAttemptId,
    lanes,
  });
}

/**
 * Resolves the working base attempt ID for the next Goal attempt on an optional lane:
 * - explicit operator pin (`pinnedBaseAttemptId`)
 * - when `laneId` is specified: lane WIP head -> shared run best/frontier -> epoch base
 *   (Decision 1A: never falls back to a stale shadow `lane.frontierAttemptId` or another lane's WIP head)
 * - when `laneId` is omitted: run WIP head -> run best/frontier -> epoch base
 */
export function resolveGoalBaseAttemptId(run: S.RunState, laneId?: string): string | undefined {
  if (laneId !== undefined) {
    const lane = run.lanes[laneId];
    if (lane?.pinnedBaseAttemptId !== undefined) return lane.pinnedBaseAttemptId;
    if (run.pinnedBaseAttemptId !== undefined) return run.pinnedBaseAttemptId;
    if (lane?.wipHeadAttemptId !== undefined) return lane.wipHeadAttemptId;
    return run.bestFrontierAttemptId ?? run.frontierAttemptId ?? run.epochBaseAttemptId;
  }
  if (run.pinnedBaseAttemptId !== undefined) return run.pinnedBaseAttemptId;
  return (
    run.wipHeadAttemptId ??
    run.bestFrontierAttemptId ??
    run.frontierAttemptId ??
    run.epochBaseAttemptId
  );
}

/**
 * Resolves the concrete git commit ref to branch from for the next Goal attempt.
 */
export function resolveGoalBaseCommitRef(
  state: S.ControlState,
  run: S.RunState,
  laneId?: string,
): string {
  const aid = resolveGoalBaseAttemptId(run, laneId);
  if (aid) {
    const att = state.attempts[aid];
    const isExplicitPin =
      aid === run.pinnedBaseAttemptId ||
      (laneId !== undefined && aid === run.lanes[laneId]?.pinnedBaseAttemptId);
    const usable = isExplicitPin
      ? Boolean(
          att &&
            att.runId === run.runId &&
            att.status !== "invalidated" &&
            att.status !== "aborted" &&
            att.status !== "held" &&
            att.pendingNeedId === undefined &&
            run.pendingAudits[att.attemptId] === undefined,
        )
      : isUsableAttemptBase(run, att);
    if (usable && att?.commitRef) {
      return att.commitRef;
    }
  }
  return run.epochBaseCommitRef ?? "HEAD";
}

export type GoalExecutionBaseSource =
  "pinned" | "idea_forced" | "wip_head" | "idea_base" | "frontier" | "epoch_base";

export type GoalExecutionBase = Readonly<{
  baseCommitRef: string;
  baseAttemptId?: string;
  source: GoalExecutionBaseSource;
  ignoredIdeaBaseAttemptId?: string;
}>;

export function findGoalAttemptStepResults(
  state: S.ControlState,
  runId: string,
  attemptId: string,
): readonly T.JobStepResult[] | undefined {
  return Object.values(state.jobs).find(
    (j) =>
      j.runId === runId &&
      j.attemptId === attemptId &&
      j.rejudgeOf === undefined &&
      j.kind !== "worker_preview" &&
      j.executionRole !== "worker_preview" &&
      j.stepResults !== undefined,
  )?.stepResults;
}

/**
 * Resolves the concrete Goal execution base (commit ref + parent attempt ID) for a lane,
 * protecting active cumulative WIP chains and verified frontiers from stale non-forced
 * idea `baseAttemptId` overrides:
 * 1. Explicit operator pin (`lane.pinnedBaseAttemptId` / `run.pinnedBaseAttemptId`) always wins.
 * 2. Active WIP repair head (`lane.wipHeadAttemptId` when `laneId` given, else `run.wipHeadAttemptId`)
 *    is preserved unless the claimed Goal idea explicitly sets `forceBase: true` with a valid `baseAttemptId`.
 * 3. When no active WIP head exists (fresh lane, post-rollback, or right after frontier advance),
 *    a valid `idea.payload.baseAttemptId` is honored if `forceBase: true` or it is not strictly behind
 *    the current verified frontier.
 * 4. Otherwise falls back to `resolveGoalBaseAttemptId` / `resolveGoalBaseCommitRef`.
 */
export function resolveGoalExecutionBase(
  state: S.ControlState,
  run: S.RunState,
  opts?: Readonly<{
    laneId?: string;
    idea?: IdeaState;
    judgeEpoch?: number;
  }>,
): GoalExecutionBase {
  const laneId = opts?.laneId;
  const lane = laneId !== undefined ? run.lanes[laneId] : undefined;
  const judgeEpoch = opts?.judgeEpoch ?? run.judgeEpoch ?? 1;
  const epochBaseCommitRef = run.epochBaseCommitRef ?? "HEAD";

  const resolveValidAttempt = (
    attemptId: string | undefined,
    requireSameEpoch: boolean,
    allowDeclinedPin = false,
  ): S.AttemptState | undefined => {
    if (!attemptId) return undefined;
    const att = state.attempts[attemptId];
    if (!att || att.runId !== run.runId) return undefined;
    if (!att.commitRef) return undefined;
    if (allowDeclinedPin) {
      if (
        att.status === "invalidated" ||
        att.status === "aborted" ||
        att.status === "held" ||
        att.pendingNeedId !== undefined ||
        run.pendingAudits[att.attemptId] !== undefined
      ) {
        return undefined;
      }
      if (
        requireSameEpoch &&
        (att.verdicts.at(-1)?.judgeEpoch ?? att.judgeEpoch ?? 1) !== judgeEpoch
      ) {
        return undefined;
      }
      return att;
    }
    if (!isUsableAttemptBase(run, att)) return undefined;
    if (
      requireSameEpoch &&
      (att.verdicts.at(-1)?.judgeEpoch ?? att.judgeEpoch ?? 1) !== judgeEpoch
    ) {
      return undefined;
    }
    return att;
  };

  const goalPayload = opts?.idea?.payload.mode === "goal" ? opts.idea.payload : undefined;
  const ideaBaseAtt = resolveValidAttempt(goalPayload?.baseAttemptId, true);
  const forceBase = goalPayload?.forceBase === true;

  // 1. Explicit operator frontier pin always wins over WIP heads and idea overrides.
  const pinnedId = lane?.pinnedBaseAttemptId ?? run.pinnedBaseAttemptId;
  if (pinnedId !== undefined) {
    const pinnedAtt = resolveValidAttempt(pinnedId, false, true);
    return {
      baseCommitRef: pinnedAtt?.commitRef ?? epochBaseCommitRef,
      ...(pinnedAtt ? { baseAttemptId: pinnedAtt.attemptId } : {}),
      source: pinnedAtt ? "pinned" : "epoch_base",
      ...(ideaBaseAtt && ideaBaseAtt.attemptId !== pinnedAtt?.attemptId
        ? { ignoredIdeaBaseAttemptId: ideaBaseAtt.attemptId }
        : {}),
    };
  }

  // 2. Preserve an active cumulative Goal WIP chain unless explicitly forced (`forceBase: true`).
  const activeWipId = laneId !== undefined ? lane?.wipHeadAttemptId : run.wipHeadAttemptId;
  const activeWipAtt = resolveValidAttempt(activeWipId, true);
  if (activeWipAtt !== undefined) {
    if (forceBase && ideaBaseAtt !== undefined) {
      return {
        baseCommitRef: ideaBaseAtt.commitRef,
        baseAttemptId: ideaBaseAtt.attemptId,
        source: "idea_forced",
      };
    }
    return {
      baseCommitRef: activeWipAtt.commitRef,
      baseAttemptId: activeWipAtt.attemptId,
      source: "wip_head",
      ...(ideaBaseAtt && ideaBaseAtt.attemptId !== activeWipAtt.attemptId
        ? { ignoredIdeaBaseAttemptId: ideaBaseAtt.attemptId }
        : {}),
    };
  }

  // 3. No active WIP head (fresh lane, post-rollback, or right after frontier advance).
  if (ideaBaseAtt !== undefined) {
    if (forceBase) {
      return {
        baseCommitRef: ideaBaseAtt.commitRef,
        baseAttemptId: ideaBaseAtt.attemptId,
        source: "idea_forced",
      };
    }
    const track = lane !== undefined ? trackFromLane(lane, run) : trackFromRun(run);
    const hasFrontierSignal =
      track.frontierAttemptId !== undefined ||
      track.frontierStage !== undefined ||
      (track.frontierMetMask?.length ?? 0) > 0;
    let staleBehindFrontier = false;
    if (
      hasFrontierSignal &&
      ideaBaseAtt.attemptId !== track.frontierAttemptId &&
      ideaBaseAtt.verdict !== undefined
    ) {
      const frontierVec: GoalProgressVector = {
        stage: track.frontierStage ?? "build_fail",
        metGoalIds: track.frontierMetMask ?? [],
        thresholdProximity: track.frontierProximity ?? 0,
      };
      const ideaVec = extractGoalProgressVector(
        ideaBaseAtt.verdict,
        findGoalAttemptStepResults(state, run.runId, ideaBaseAtt.attemptId),
      );
      if (compareGoalProgress(frontierVec, ideaVec).improved) {
        staleBehindFrontier = true;
      }
    }
    if (!staleBehindFrontier) {
      return {
        baseCommitRef: ideaBaseAtt.commitRef,
        baseAttemptId: ideaBaseAtt.attemptId,
        source: "idea_base",
      };
    }
  }

  // 4. Default Goal base resolution (lane frontier -> run best/frontier -> epoch base).
  const fallbackAid = resolveGoalBaseAttemptId(run, laneId);
  const fallbackAtt = resolveValidAttempt(fallbackAid, false);
  if (fallbackAtt !== undefined) {
    const isEpochBase =
      fallbackAid === run.epochBaseAttemptId &&
      fallbackAid !== run.bestFrontierAttemptId &&
      fallbackAid !== run.frontierAttemptId;
    return {
      baseCommitRef: fallbackAtt.commitRef,
      baseAttemptId: fallbackAtt.attemptId,
      source: isEpochBase ? "epoch_base" : "frontier",
      ...(ideaBaseAtt && ideaBaseAtt.attemptId !== fallbackAtt.attemptId
        ? { ignoredIdeaBaseAttemptId: ideaBaseAtt.attemptId }
        : {}),
    };
  }
  return {
    baseCommitRef: epochBaseCommitRef,
    source: "epoch_base",
    ...(ideaBaseAtt ? { ignoredIdeaBaseAttemptId: ideaBaseAtt.attemptId } : {}),
  };
}

export function autoSupersedeMetGoalIdeas(
  ideas: Readonly<Record<string, IdeaState>>,
  run: S.RunState,
  verdict: T.Verdict | undefined,
  now: number,
): Readonly<Record<string, IdeaState>> {
  if (run.mode !== "goal") return ideas;
  const metMask = run.frontierMetMask ?? [];
  if (metMask.length === 0) return ideas;
  const metSet = new Set(metMask);
  const reviewCleared = run.frontierStage === "pass";
  const rawRevIds =
    verdict?.details && typeof verdict.details === "object"
      ? (verdict.details as { reviewGoalIds?: unknown }).reviewGoalIds
      : undefined;
  const unreviewedGoalSet = new Set<string>(
    !reviewCleared && Array.isArray(rawRevIds)
      ? rawRevIds.filter((x): x is string => typeof x === "string")
      : [],
  );
  let next = ideas;
  let changed = false;
  for (const idea of Object.values(ideas)) {
    if (idea.runId !== run.runId || idea.status !== "queued") continue;
    if (idea.payload.mode !== "goal" || !idea.payload.targetGoalIds?.length) continue;
    const allSatisfied = idea.payload.targetGoalIds.every(
      (gid) => metSet.has(gid) && !unreviewedGoalSet.has(gid),
    );
    if (!allSatisfied) continue;
    changed = true;
    next = put(next, idea.ideaId, {
      ...idea,
      status: "superseded",
      dismissedReason: "target_goals_met_on_frontier",
      dismissedAt: now,
      updatedAt: now,
    });
  }
  return changed ? pruneTerminalIdeas(next, run.runId) : ideas;
}
