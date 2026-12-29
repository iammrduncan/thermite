import type {
  GoalFrontierStage,
  GuardMetric,
  GuardOp,
  JobOutcome,
  MetricSpec,
  Verdict,
} from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  type AABlock,
  computeScaledPctDelta,
  evaluateDeterministicPair,
  evaluatePairedBlocks,
  pairedEffects,
  runAACalibration,
  type ScoreDirection,
  type ScoreScale,
} from "./stats.ts";

export const STATISTICAL_JUDGE_ID = "thermite-stat-judge";
export const STATISTICAL_JUDGE_VERSION = "1.0.0";
type R<T> = Readonly<T>;
type Bks = readonly AABlock[];
type O1 = {
  direction?: ScoreDirection;
  scale?: ScoreScale;
  deterministic?: boolean;
  minEffect?: number;
  equivalenceBand?: number;
};
type O2 = { alpha?: number; looks?: number; maxFalsePositiveRate?: number; maxNoiseFloor?: number };
type O3 = { aaBlocks?: Bks; runAABlocks?: () => Promise<Bks> | Bks };
type O4 = {
  scale?: ScoreScale;
  deterministic?: boolean;
  guards?: readonly GuardMetric[];
  secondaryMetrics?: readonly MetricSpec[];
  tertiaryMetrics?: readonly MetricSpec[];
  informationalMetrics?: readonly MetricSpec[];
};
export type GoalCheckOutcome = R<{
  goalId: string;
  command: string;
  jobOutcome: JobOutcome | "skipped";
  passed: boolean;
  notTargeted?: boolean;
  metric?: string;
  op?: GuardOp;
  target?: number;
  actual?: number;
  detail?: string;
  hidden?: boolean;
  carriedForward?: boolean;
  carriedFromAttemptId?: string;
}>;
export type ResearchVerdictDetails = R<{
  topic?: string;
  reportRef?: string;
  archived: readonly R<{
    sourceId: string;
    title: string;
    url: string;
    sha256Short: string;
    bytes: number;
  }>[];
  blocked: readonly R<{ url: string; reason: string }>[];
  verifiedCitations: readonly R<{
    sourceId: string;
    title: string;
    url: string;
    quote: string;
    claim?: string;
  }>[];
  rejectedCitations: readonly R<{ sourceId: string; quote: string; reason: string }>[];
}>;
type O5 = {
  goalChecks?: readonly GoalCheckOutcome[];
  reviewRequired?: boolean;
  reviewStatus?: "passed" | "failed" | "pending" | "skipped";
  reviewFindingSummary?: string;
  reviewGoalIds?: readonly string[];
  buildPassed?: boolean;
  checkPassed?: boolean;
  blockedByBuild?: boolean;
  goalStage?: GoalFrontierStage;
  passedGoalIds?: readonly string[];
  carriedForwardGoalIds?: readonly string[];
  cleanRoomVerified?: boolean;
  cleanRoomDiverged?: boolean;
  hiddenPassed?: boolean;
  hiddenGoalIds?: readonly string[];
  hiddenFeedbackSummary?: string;
  thresholdProximity?: number;
  researchDetails?: ResearchVerdictDetails;
};
export type JudgeEvalExtras = R<O4 & O5>;
export type StatisticalJudgeOptions = R<O1 & O2 & O3 & O4>;
export type GuardViolation = R<{
  metric: string;
  label?: string;
  op: GuardOp;
  expected: number;
  actual?: number;
  reason: string;
}>;
export type GuardEvaluationResult = R<{
  ok: boolean;
  violations: readonly GuardViolation[];
  checked: R<Record<string, number>>;
}>;

const IDX_RE = /^([bc])_(\d+)$/;
const inv = (summary: string): Verdict => ({
  outcome: "invalid",
  metricDelta: 0,
  score: 0,
  summary,
});

function checkGuardOp(actual: number, op: GuardOp, expected: number): boolean {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (op === "<") return actual < expected;
  if (op === "<=") return actual <= expected;
  if (op === ">") return actual > expected;
  return op === ">=" ? actual >= expected : actual === expected;
}

export function evaluateGuards(
  guards: readonly GuardMetric[],
  metrics: R<Record<string, number>> | undefined,
): GuardEvaluationResult {
  const violations: GuardViolation[] = [];
  const checked: Record<string, number> = {};
  for (const g of guards) {
    const name = g.label?.trim() || g.metric;
    const actual = metrics?.[g.metric];
    if (actual === undefined || !Number.isFinite(actual)) {
      violations.push({
        metric: g.metric,
        ...(g.label ? { label: g.label } : {}),
        op: g.op,
        expected: g.value,
        reason: `Guard "${name}" failed: missing numeric metric "${g.metric}" (required ${g.op} ${g.value})`,
      });
      continue;
    }
    checked[g.metric] = actual;
    if (!checkGuardOp(actual, g.op, g.value)) {
      violations.push({
        metric: g.metric,
        ...(g.label ? { label: g.label } : {}),
        op: g.op,
        expected: g.value,
        actual,
        reason: `Guard "${name}" violated: ${g.metric}=${actual} (required ${g.op} ${g.value})`,
      });
    }
  }
  return { ok: violations.length === 0, violations, checked };
}

export function extractExtraMetrics(
  specs: readonly MetricSpec[] | undefined,
  metrics: R<Record<string, number>> | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!specs?.length || !metrics) return out;
  for (const s of specs) {
    const val = metrics[s.metric];
    if (val !== undefined && Number.isFinite(val)) out[s.metric] = val;
  }
  return out;
}

function extractBlocks(m: R<Record<string, number>> | undefined, pref: "b" | "c"): number[] {
  if (!m) return [];
  const own: [number, number][] = [];
  for (const [k, v] of Object.entries(m)) {
    const hit = IDX_RE.exec(k);
    if (hit?.[1] === pref) own.push([Number(hit[2]), v]);
  }
  if (own.length) return own.sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return m.primary !== undefined ? [m.primary] : [];
}
function findSecondaryTiebreakWinner(
  secondarySpecs: readonly MetricSpec[] | undefined,
  base: R<Record<string, number>> | undefined,
  cand: R<Record<string, number>> | undefined,
): string | undefined {
  if (!secondarySpecs?.length) return undefined;
  for (const spec of secondarySpecs) {
    const bVal = base?.[spec.metric];
    const cVal = cand?.[spec.metric];
    if (
      bVal === undefined ||
      cVal === undefined ||
      !Number.isFinite(bVal) ||
      !Number.isFinite(cVal)
    ) {
      continue;
    }
    const sDir = spec.direction ?? "min";
    const improved = sDir === "min" ? cVal < bVal : cVal > bVal;
    const regressed = sDir === "min" ? cVal > bVal : cVal < bVal;
    if (improved) return spec.metric;
    // Higher-priority secondary metric regressed; do not override with lower-priority tiebreakers.
    if (regressed) return undefined;
  }
  return undefined;
}

function evalHillClimb(
  ctx: P.JudgeEvalContext & JudgeEvalExtras,
  opts?: StatisticalJudgeOptions,
): Verdict {
  const [base, cand] = [ctx.baselineMetrics, ctx.candidateMetrics];
  const guards = ctx.guards ?? opts?.guards;
  const secondarySpecs = ctx.secondaryMetrics ?? opts?.secondaryMetrics;
  const informationalSpecs =
    ctx.informationalMetrics ??
    opts?.informationalMetrics ??
    ctx.tertiaryMetrics ??
    opts?.tertiaryMetrics;
  const secondaryReadings = extractExtraMetrics(secondarySpecs, cand);
  const informationalReadings = extractExtraMetrics(informationalSpecs, cand);
  const extraReadings = {
    ...secondaryReadings,
    ...informationalReadings,
  };
  if (cand?.heldOutOk === 0) {
    const extra: Record<string, number> = { ...extraReadings, heldOutOk: 0 };
    if (base?.primary !== undefined && Number.isFinite(base.primary)) {
      extra.baselinePrimary = base.primary;
    }
    const m = { primary: cand.primary, extra };
    const b = { outcome: "regress" as const, metricDelta: 0, score: 0 };
    return { ...b, summary: "Held-out case failed", metrics: m };
  }
  let guardChecked: R<Record<string, number>> = {};
  if (guards?.length) {
    const gRes = evaluateGuards(guards, cand);
    guardChecked = gRes.checked;
    if (!gRes.ok) {
      const extra: Record<string, number> = {
        ...extraReadings,
        ...guardChecked,
        guardsOk: 0,
        heldOutOk: cand?.heldOutOk ?? 1,
      };
      if (base?.primary !== undefined && Number.isFinite(base.primary)) {
        extra.baselinePrimary = base.primary;
      }
      const summary = gRes.violations.map((v) => v.reason).join("; ");
      return {
        outcome: "regress",
        metricDelta: 0,
        score: 0,
        summary,
        metrics: { primary: cand?.primary, extra },
      };
    }
  } else if (cand?.guardsOk === 0) {
    const extra: Record<string, number> = {
      ...extraReadings,
      guardsOk: 0,
      heldOutOk: cand?.heldOutOk ?? 1,
    };
    if (base?.primary !== undefined && Number.isFinite(base.primary)) {
      extra.baselinePrimary = base.primary;
    }
    return {
      outcome: "regress",
      metricDelta: 0,
      score: 0,
      summary: "Guard metric check failed",
      metrics: { primary: cand.primary, extra },
    };
  }
  const [bVals, cVals] = [extractBlocks(base, "b"), extractBlocks(cand, "c")];
  const dir: ScoreDirection = cand?.direction_max === 1 ? "max" : (opts?.direction ?? "min");
  const scale: ScoreScale =
    ctx.scale ?? (cand?.scale_diff === 1 ? "diff" : (opts?.scale ?? "ratio"));
  const deterministic =
    ctx.deterministic ?? (cand?.deterministic === 1 ? true : (opts?.deterministic ?? false));
  const me = cand?.min_effect;
  const minEffect = me !== undefined && Number.isFinite(me) && me >= 0 ? me : opts?.minEffect;
  const eb = cand?.equivalence_band;
  const equivalenceBand =
    eb !== undefined && Number.isFinite(eb) && eb >= 0 ? eb : opts?.equivalenceBand;

  if (deterministic) {
    if (!bVals.length || !cVals.length) {
      return inv(`Missing deterministic samples (b=${bVals.length}, c=${cVals.length})`);
    }
    try {
      const baseMean = bVals.reduce((s, v) => s + v, 0) / bVals.length;
      const candMean = cVals.reduce((s, v) => s + v, 0) / cVals.length;
      const [effect = Number.NaN] = pairedEffects([baseMean], [candMean], dir, scale);
      const detEq = equivalenceBand ?? 0;
      let outcome = evaluateDeterministicPair({
        baseline: baseMean,
        candidate: candMean,
        direction: dir,
        scale,
        minEffect,
        equivalenceBand: detEq,
      });
      let reason =
        outcome === "improve"
          ? "deterministic_improvement"
          : outcome === "regress"
            ? "deterministic_regression"
            : Math.abs(effect) <= detEq
              ? "within_equivalence_band"
              : "below_min_effect";
      let secondaryTiebreakMetric: string | undefined;
      if (
        outcome === "neutral" &&
        secondarySpecs?.length &&
        (reason === "within_equivalence_band" || effect >= -detEq)
      ) {
        const winner = findSecondaryTiebreakWinner(secondarySpecs, base, cand);
        if (winner) {
          outcome = "improve";
          reason = `secondary_tiebreak:${winner}`;
          secondaryTiebreakMetric = winner;
        }
      }
      const pctDelta = computeScaledPctDelta(baseMean, effect, scale);
      const scaleExtra: Record<string, number> =
        scale === "diff" ? { meanDiff: effect } : { meanLogRatio: effect };
      const extra: Record<string, number> = {
        ...extraReadings,
        ...guardChecked,
        ...scaleExtra,
        pctDelta,
        n: cVals.length,
        deterministic: 1,
        blocksExecuted: cVals.length,
        heldOutOk: cand?.heldOutOk ?? 1,
        baselinePrimary: baseMean,
        ...(guards?.length || cand?.guardsOk !== undefined ? { guardsOk: 1 } : {}),
      };
      const summary =
        scale === "diff"
          ? `${outcome} (${reason}): diff=${effect >= 0 ? "+" : ""}${effect.toFixed(4)} (${pctDelta.toFixed(2)}%), deterministic, n=${cVals.length}`
          : `${outcome} (${reason}): delta=${pctDelta.toFixed(2)}%, deterministic, n=${cVals.length}`;
      const v = { outcome, metricDelta: Number(pctDelta.toFixed(4)), score: effect };
      const details: Record<string, unknown> = {
        reason,
        deterministic: true,
        scale,
        ...(secondaryTiebreakMetric ? { secondaryTiebreakMetric } : {}),
        ...(Object.keys(informationalReadings).length > 0
          ? { informationalMetrics: informationalReadings }
          : {}),
      };
      return { ...v, summary, metrics: { primary: candMean, values: cVals, extra }, details };
    } catch (e) {
      return inv(`Invalid samples: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (!bVals.length || bVals.length !== cVals.length)
    return inv(`Mismatched paired samples (b=${bVals.length}, c=${cVals.length})`);
  const lk = cand?.looks;
  const looks = lk !== undefined && Number.isFinite(lk) && lk >= 1 ? lk : opts?.looks;
  const minBlocksToPromote =
    cand?.min_blocks_to_promote !== undefined &&
    Number.isFinite(cand.min_blocks_to_promote) &&
    cand.min_blocks_to_promote > 0
      ? Math.trunc(cand.min_blocks_to_promote)
      : undefined;
  const maxBlocks =
    cand?.max_blocks !== undefined && Number.isFinite(cand.max_blocks) && cand.max_blocks > 0
      ? Math.trunc(cand.max_blocks)
      : undefined;
  const earlyStoppedAtBlock =
    cand?.early_stopped_at_block !== undefined &&
    Number.isFinite(cand.early_stopped_at_block) &&
    cand.early_stopped_at_block > 0
      ? Math.trunc(cand.early_stopped_at_block)
      : undefined;
  const earlyStopOutcome =
    cand?.early_stop_regress === 1
      ? ("regress" as const)
      : cand?.early_stop_futile === 1
        ? ("neutral" as const)
        : undefined;
  try {
    const p1 = { baseline: bVals, candidate: cVals, direction: dir, scale, minEffect, looks };
    const p2 = { equivalenceBand, alpha: opts?.alpha };
    const r = evaluatePairedBlocks({ ...p1, ...p2 });
    let outcome = r.outcome;
    let reason = r.reason;
    let secondaryTiebreakMetric: string | undefined;
    if (earlyStoppedAtBlock !== undefined && earlyStopOutcome !== undefined) {
      outcome = earlyStopOutcome;
      reason =
        earlyStopOutcome === "regress" ? "early_stop_block2_regress" : "early_stop_block2_futile";
    } else if (
      outcome === "improve" &&
      minBlocksToPromote !== undefined &&
      r.n < minBlocksToPromote
    ) {
      outcome = "neutral";
      reason = "below_min_blocks_to_promote";
    } else if (
      outcome === "neutral" &&
      secondarySpecs?.length &&
      (r.reason === "within_equivalence_band" || r.ciLow >= -(equivalenceBand ?? 0.01))
    ) {
      // REQ-099: Ordered secondaryMetrics tiebreakers apply strictly when primary is
      // statistically neutral (within equivalence band or ciLow >= -equivalenceBand)
      // and guards + held-out checks already passed above.
      const winner = findSecondaryTiebreakWinner(secondarySpecs, base, cand);
      if (winner) {
        outcome = "improve";
        reason = `secondary_tiebreak:${winner}`;
        secondaryTiebreakMetric = winner;
      }
    }
    const baseMean = bVals.reduce((s, v) => s + v, 0) / bVals.length;
    const candMean = cVals.reduce((s, v) => s + v, 0) / cVals.length;
    const scaleExtra: Record<string, number> =
      scale === "diff" ? { meanDiff: r.mean } : { meanLogRatio: r.mean };
    const e1 = { ...scaleExtra, pctDelta: r.pctDelta, pValue: r.pValue, ciLow: r.ciLow };
    const extra: Record<string, number> = {
      ...extraReadings,
      ...guardChecked,
      ...e1,
      ciHigh: r.ciHigh,
      n: r.n,
      looks: Math.floor(looks ?? 1),
      alphaAdjusted: r.alphaAdjusted,
      blocksExecuted: r.n,
      ...(maxBlocks !== undefined ? { maxBlocks } : {}),
      ...(earlyStoppedAtBlock !== undefined ? { earlyStoppedAtBlock } : {}),
      heldOutOk: cand?.heldOutOk ?? 1,
      baselinePrimary: baseMean,
      ...(guards?.length || cand?.guardsOk !== undefined ? { guardsOk: 1 } : {}),
    };
    const summary =
      scale === "diff"
        ? `${outcome} (${reason}): diff=${r.mean >= 0 ? "+" : ""}${r.mean.toFixed(4)} (${r.pctDelta.toFixed(2)}%), p=${r.pValue.toFixed(4)}, n=${r.n}`
        : `${outcome} (${reason}): delta=${r.pctDelta.toFixed(2)}%, p=${r.pValue.toFixed(4)}, n=${r.n}`;
    const v = { outcome, metricDelta: Number(r.pctDelta.toFixed(4)), score: r.mean };
    const details: Record<string, unknown> = {
      reason,
      ...(scale === "diff" ? { scale } : {}),
      ...(secondaryTiebreakMetric ? { secondaryTiebreakMetric } : {}),
      ...(Object.keys(informationalReadings).length > 0
        ? { informationalMetrics: informationalReadings }
        : {}),
    };
    return { ...v, summary, metrics: { primary: candMean, values: cVals, extra }, details };
  } catch (e) {
    return inv(`Invalid samples: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function evalGoal(
  ctx: P.JudgeEvalContext & JudgeEvalExtras,
  opts?: StatisticalJudgeOptions,
): Verdict {
  const cm = ctx.candidateMetrics ?? {};
  const [vOk, tOk] = [cm.verifiersPassed === 1, cm.thresholdsPassed === 1];
  const revReq = ctx.reviewRequired ?? (cm.reviewRequired === 1 || cm.reviewPassed !== undefined);
  const rOk = !revReq || cm.reviewPassed === 1;
  const crOk = ctx.cleanRoomDiverged !== true && ctx.hiddenPassed !== false;
  const guards = ctx.guards ?? opts?.guards;
  let guardChecked: R<Record<string, number>> = {};
  let guardViolations: readonly GuardViolation[] = [];
  let gOk = true;
  if (guards?.length) {
    const gRes = evaluateGuards(guards, cm);
    guardChecked = gRes.checked;
    guardViolations = gRes.violations;
    gOk = gRes.ok;
  } else if (cm.guardsOk === 0) {
    gOk = false;
  }
  const ok = vOk && tOk && rOk && crOk && gOk;
  const failed = [
    !vOk && "verifiers",
    !tOk && "thresholds",
    !gOk && "guards",
    !rOk && "review",
    ctx.cleanRoomDiverged === true && "clean_room",
    ctx.hiddenPassed === false && "hidden",
  ].filter(Boolean);
  const extra: Record<string, number> = {
    ...guardChecked,
    verifiersPassed: +vOk,
    thresholdsPassed: +tOk,
    reviewPassed: +rOk,
    ...(guards?.length || cm.guardsOk !== undefined ? { guardsOk: +gOk } : {}),
    ...(ctx.cleanRoomVerified !== undefined ? { cleanRoomVerified: +ctx.cleanRoomVerified } : {}),
    ...(ctx.hiddenPassed !== undefined ? { hiddenPassed: +ctx.hiddenPassed } : {}),
  };
  const cs = ctx.goalChecks?.slice(0, 50);
  const evalChecks = (cs ?? []).filter(
    (c) =>
      c.notTargeted !== true &&
      c.jobOutcome !== "skipped" &&
      c.detail?.trim() !== "Not targeted in this attempt",
  );
  const notTargetedCount = (cs?.length ?? 0) - evalChecks.length;
  const evalFailedIds = evalChecks.filter((c) => !c.passed).map((c) => c.goalId);
  const passedCount = (cs ?? []).filter((c) => c.passed).length;
  const summary = ok
    ? "All goal checks passed"
    : !gOk && guardViolations.length > 0
      ? `Goal guards violated: ${guardViolations.map((v) => v.reason).join("; ")}`
      : ctx.hiddenPassed === false && ctx.hiddenFeedbackSummary
        ? ctx.hiddenFeedbackSummary
        : ctx.cleanRoomDiverged === true
          ? "Goal checks failed: clean_room"
          : ctx.blockedByBuild === true || ctx.buildPassed === false
            ? "Build failed"
            : ctx.checkPassed === false
              ? "Check gate failed"
              : notTargetedCount > 0 &&
                  evalChecks.length > 0 &&
                  evalFailedIds.length === 0 &&
                  ctx.reviewStatus !== "failed"
                ? `Targeted goals passed (${passedCount}/${cs?.length ?? 0} met; ${notTargetedCount} not yet targeted)`
                : `Goal checks failed: ${failed.join(", ")}`;
  const details =
    cs || guardViolations.length > 0
      ? {
          ...(cs
            ? {
                goalChecks: cs,
                metCount: cs.filter((c) => c.passed).length,
                totalCount: cs.length,
                reviewRequired: revReq,
                reviewPassed: rOk,
                ...(ctx.reviewStatus ? { reviewStatus: ctx.reviewStatus } : {}),
                ...(ctx.reviewFindingSummary
                  ? { reviewFindingSummary: ctx.reviewFindingSummary }
                  : {}),
                ...(ctx.reviewGoalIds ? { reviewGoalIds: [...ctx.reviewGoalIds] } : {}),
                ...(ctx.buildPassed !== undefined ? { buildPassed: ctx.buildPassed } : {}),
                ...(ctx.checkPassed !== undefined ? { checkPassed: ctx.checkPassed } : {}),
                ...(ctx.blockedByBuild !== undefined ? { blockedByBuild: ctx.blockedByBuild } : {}),
                ...(ctx.goalStage !== undefined ? { goalStage: ctx.goalStage } : {}),
                ...(ctx.passedGoalIds !== undefined
                  ? { passedGoalIds: [...ctx.passedGoalIds] }
                  : {}),
                ...(ctx.carriedForwardGoalIds?.length
                  ? { carriedForwardGoalIds: [...ctx.carriedForwardGoalIds] }
                  : {}),
                ...(ctx.cleanRoomVerified !== undefined
                  ? { cleanRoomVerified: ctx.cleanRoomVerified }
                  : {}),
                ...(ctx.cleanRoomDiverged !== undefined
                  ? { cleanRoomDiverged: ctx.cleanRoomDiverged }
                  : {}),
                ...(ctx.hiddenPassed !== undefined ? { hiddenPassed: ctx.hiddenPassed } : {}),
                ...(ctx.hiddenGoalIds?.length ? { hiddenGoalIds: [...ctx.hiddenGoalIds] } : {}),
                ...(ctx.hiddenFeedbackSummary !== undefined
                  ? { hiddenFeedbackSummary: ctx.hiddenFeedbackSummary }
                  : {}),
                ...(ctx.thresholdProximity !== undefined
                  ? { thresholdProximity: ctx.thresholdProximity }
                  : {}),
              }
            : {}),
          ...(guardViolations.length > 0 ? { guardViolations } : {}),
        }
      : undefined;
  return {
    outcome: ok ? ("pass" as const) : ("fail" as const),
    score: +ok,
    ...(cm.metricDelta !== undefined ? { metricDelta: cm.metricDelta } : {}),
    summary,
    metrics: { primary: cm.primary, extra },
    ...(details ? { details } : {}),
  };
}
function evalResearch(ctx: P.JudgeEvalContext & JudgeEvalExtras): Verdict {
  const cm = ctx.candidateMetrics ?? {};
  const [vq, fq, sa] = [cm.verifiedQuotes ?? 0, cm.fabricatedQuotes ?? 0, cm.sourcesArchived ?? 0];
  const ok = vq >= 1 && fq === 0 && sa >= 1;
  const extra = { verifiedQuotes: vq, fabricatedQuotes: fq, sourcesArchived: sa };
  const summary = ok
    ? `Research verified (${vq} quotes across ${sa} sources)`
    : `Research rejected (verified=${vq}, fabricated=${fq}, sources=${sa})`;
  const outcome = ok ? ("pass" as const) : ("fail" as const);
  const det = ctx.researchDetails ? { details: { research: ctx.researchDetails } } : {};
  return { outcome, score: ok ? vq : 0, summary, metrics: { primary: vq, extra }, ...det };
}
export function createStatisticalJudgePlugin(opts?: StatisticalJudgeOptions): P.JudgePlugin {
  const [id, version] = [STATISTICAL_JUDGE_ID, STATISTICAL_JUDGE_VERSION];
  return {
    id,
    version,
    async calibrateAA(): Promise<P.JudgeCalibrationReport> {
      const blocks = opts?.runAABlocks ? await opts.runAABlocks() : (opts?.aaBlocks ?? []);
      const c1 = { alpha: opts?.alpha, maxFalsePositiveRate: opts?.maxFalsePositiveRate };
      const cal = runAACalibration(blocks, { ...c1, maxNoiseFloor: opts?.maxNoiseFloor });
      const { ok, sampleCount, falsePositiveRate, detail } = cal;
      return { ok, judgePlugin: id, judgeVersion: version, sampleCount, falsePositiveRate, detail };
    },
    async evaluate(ctx: P.JudgeEvalContext) {
      const m = ctx.mode;
      const verdict =
        m === "hill_climb"
          ? evalHillClimb(ctx, opts)
          : m === "goal"
            ? evalGoal(ctx, opts)
            : evalResearch(ctx);
      return { verdict, judgePlugin: id, judgeVersion: version };
    },
  };
}
export async function registerDefaultJudge(
  pluginHost: P.PluginHost,
  opts?: StatisticalJudgeOptions,
) {
  const judge = createStatisticalJudgePlugin(opts);
  const manifest = {
    name: STATISTICAL_JUDGE_ID,
    version: STATISTICAL_JUDGE_VERSION,
    description: "Default paired-block statistical judge with A/A calibration.",
    license: "Apache-2.0",
    extensions: { "com.usethermite": { minThermite: "1.0.0" } },
  };
  await pluginHost.load({ manifest, setup: (t) => t.registerJudge(judge) });
  return pluginHost.verifyJudge(judge.id);
}
