import type { Verdict } from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  type AABlock,
  evaluatePairedBlocks,
  runAACalibration,
  type ScoreDirection,
} from "./stats.ts";

export const STATISTICAL_JUDGE_ID = "thermite-stat-judge";
export const STATISTICAL_JUDGE_VERSION = "1.0.0";
type R<T> = Readonly<T>;
type Bks = readonly AABlock[];
type O1 = { direction?: ScoreDirection; minEffect?: number; equivalenceBand?: number };
type O2 = { alpha?: number; looks?: number; maxFalsePositiveRate?: number; maxNoiseFloor?: number };
type O3 = { aaBlocks?: Bks; runAABlocks?: () => Promise<Bks> | Bks };
export type StatisticalJudgeOptions = R<O1 & O2 & O3>;

const IDX_RE = /^([bc])_(\d+)$/;
const inv = (summary: string): Verdict => ({
  outcome: "invalid",
  metricDelta: 0,
  score: 0,
  summary,
});

function extractBlocks(m: R<Record<string, number>> | undefined, pref: "b" | "c"): number[] {
  if (!m) return [];
  const [own, fb]: [[number, number][], [number, number][]] = [[], []];
  for (const [k, v] of Object.entries(m)) {
    const hit = IDX_RE.exec(k);
    if (hit?.[1] === pref) own.push([Number(hit[2]), v]);
    else if (hit?.[1] === "b") fb.push([Number(hit[2]), v]);
  }
  const rows = own.length ? own : fb;
  if (rows.length) return rows.sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return m.primary !== undefined ? [m.primary] : [];
}
function evalHillClimb(ctx: P.JudgeEvalContext, opts?: StatisticalJudgeOptions): Verdict {
  const [base, cand] = [ctx.baselineMetrics, ctx.candidateMetrics];
  if (cand?.heldOutOk === 0) {
    const extra: Record<string, number> = { heldOutOk: 0 };
    if (base?.primary !== undefined && Number.isFinite(base.primary)) {
      extra.baselinePrimary = base.primary;
    }
    const m = { primary: cand.primary, extra };
    const b = { outcome: "regress" as const, metricDelta: 0, score: 0 };
    return { ...b, summary: "Held-out case failed", metrics: m };
  }
  const [bVals, cVals] = [extractBlocks(base, "b"), extractBlocks(cand, "c")];
  if (!bVals.length || bVals.length !== cVals.length)
    return inv(`Mismatched paired samples (b=${bVals.length}, c=${cVals.length})`);
  const dir: ScoreDirection = cand?.direction_max === 1 ? "max" : (opts?.direction ?? "min");
  const me = cand?.min_effect;
  const minEffect = me !== undefined && Number.isFinite(me) && me >= 0 ? me : opts?.minEffect;
  const lk = cand?.looks;
  const looks = lk !== undefined && Number.isFinite(lk) && lk >= 1 ? lk : opts?.looks;
  try {
    const p1 = { baseline: bVals, candidate: cVals, direction: dir, minEffect, looks };
    const p2 = { equivalenceBand: opts?.equivalenceBand, alpha: opts?.alpha };
    const r = evaluatePairedBlocks({ ...p1, ...p2 });
    const baseMean = bVals.reduce((s, v) => s + v, 0) / bVals.length;
    const candMean = cVals.reduce((s, v) => s + v, 0) / cVals.length;
    const e1 = { meanLogRatio: r.mean, pctDelta: r.pctDelta, pValue: r.pValue, ciLow: r.ciLow };
    const extra: Record<string, number> = {
      ...e1,
      ciHigh: r.ciHigh,
      n: r.n,
      heldOutOk: cand?.heldOutOk ?? 1,
      baselinePrimary: baseMean,
    };
    const summary = `${r.outcome} (${r.reason}): delta=${r.pctDelta.toFixed(2)}%, p=${r.pValue.toFixed(4)}, n=${r.n}`;
    const v = { outcome: r.outcome, metricDelta: Number(r.pctDelta.toFixed(4)), score: r.mean };
    return { ...v, summary, metrics: { primary: candMean, values: cVals, extra } };
  } catch (e) {
    return inv(`Invalid samples: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function evalGoal(ctx: P.JudgeEvalContext): Verdict {
  const cm = ctx.candidateMetrics ?? {};
  const [vOk, tOk] = [cm.verifiersPassed === 1, cm.thresholdsPassed === 1];
  const rOk = !(cm.reviewRequired === 1 || cm.reviewPassed !== undefined) || cm.reviewPassed === 1;
  const ok = vOk && tOk && rOk;
  const failed = [!vOk && "verifiers", !tOk && "thresholds", !rOk && "review"].filter(Boolean);
  const extra = { verifiersPassed: +vOk, thresholdsPassed: +tOk, reviewPassed: +rOk };
  const summary = ok ? "All goal checks passed" : `Goal checks failed: ${failed.join(", ")}`;
  const outcome = ok ? ("pass" as const) : ("fail" as const);
  const m = { primary: cm.primary, extra };
  return { outcome, score: +ok, metricDelta: cm.metricDelta ?? +ok, summary, metrics: m };
}
function evalResearch(ctx: P.JudgeEvalContext): Verdict {
  const cm = ctx.candidateMetrics ?? {};
  const [vq, fq, sa] = [cm.verifiedQuotes ?? 0, cm.fabricatedQuotes ?? 0, cm.sourcesArchived ?? 0];
  const ok = vq >= 1 && fq === 0 && sa >= 1;
  const extra = { verifiedQuotes: vq, fabricatedQuotes: fq, sourcesArchived: sa };
  const summary = ok
    ? `Research verified (${vq} quotes across ${sa} sources)`
    : `Research rejected (verified=${vq}, fabricated=${fq}, sources=${sa})`;
  const outcome = ok ? ("pass" as const) : ("fail" as const);
  return { outcome, score: ok ? vq : 0, metricDelta: vq, summary, metrics: { primary: vq, extra } };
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
            ? evalGoal(ctx)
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
