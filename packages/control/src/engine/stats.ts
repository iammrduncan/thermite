export type ScoreDirection = "min" | "max";
export type ScoreScale = "ratio" | "diff";
export type PairedBlocksOutcome = "improve" | "regress" | "neutral";
type R<T> = Readonly<T>;
type Nums = readonly number[];
type PIn = {
  baseline: Nums;
  candidate: Nums;
  direction: ScoreDirection;
  scale?: ScoreScale;
  minEffect?: number;
};
export type PairedBlocksInput = R<
  PIn & { equivalenceBand?: number; alpha?: number; looks?: number }
>;
export type DeterministicPairInput = R<{
  baseline: number;
  candidate: number;
  direction: ScoreDirection;
  scale?: ScoreScale;
  minEffect?: number;
  equivalenceBand?: number;
}>;
type PO1 = { outcome: PairedBlocksOutcome; n: number; mean: number; sd: number; se: number };
type PO2 = { tStat: number; df: number; pValue: number; ciLow: number; ciHigh: number };
type PO3 = { pctDelta: number; alphaAdjusted: number; reason: string; meanDiff?: number };
export type PairedBlocksResult = R<PO1 & PO2 & PO3>;
export type Block2OffRampResult = R<{
  stop: boolean;
  outcome?: "regress" | "neutral";
  reason: string;
  result: PairedBlocksResult;
}>;
export type AABlock = R<{ a1: Nums; a2: Nums }>;
type AO = {
  alpha?: number;
  maxFalsePositiveRate?: number;
  maxNoiseFloor?: number;
  scale?: ScoreScale;
};
export type AACalibrationOptions = R<AO & { minBlocks?: number }>;
type AR = { ok: boolean; sampleCount: number; falsePositiveRate: number; noiseFloor: number };
export type AACalibrationResult = R<AR & { detail: string }>;

const INF = Number.POSITIVE_INFINITY;
const LANCZOS_P = [
  0.9999999999998099, 676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
  12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
] as const;

export function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const w = z - 1;
  let x = LANCZOS_P[0];
  for (let i = 1; i < LANCZOS_P.length; i += 1) x += (LANCZOS_P[i] ?? 0) / (w + i);
  const t = w + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (w + 0.5) * Math.log(t) - t + Math.log(x);
}
function betaCf(x: number, a: number, b: number): number {
  const clamp = (v: number) => (Math.abs(v) < 1e-30 ? 1e-30 : v);
  const [qab, qap, qam] = [a + b, a + 1, a - 1];
  let [c, d] = [1, 1 / clamp(1 - (qab * x) / qap)];
  let h = d;
  const step = (aa: number) => {
    [d, c] = [1 / clamp(1 + aa * d), clamp(1 + aa / c)];
    h *= d * c;
    return d * c;
  };
  for (let m = 1; m <= 200; m += 1) {
    const m2 = 2 * m;
    step((m * (b - m) * x) / ((qam + m2) * (a + m2)));
    if (Math.abs(step(-((a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))) - 1) < 3e-12) break;
  }
  return h;
}
export function regIncBeta(x: number, a: number, b: number): number {
  if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1;
  const lg = logGamma(a + b) - logGamma(a) - logGamma(b);
  const bt = Math.exp(lg + a * Math.log(x) + b * Math.log(1 - x));
  const ok = x < (a + 1) / (a + b + 2);
  return ok ? (bt * betaCf(x, a, b)) / a : 1 - (bt * betaCf(1 - x, b, a)) / b;
}
export function twoSidedPValue(t: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0 || Number.isNaN(t)) return 1;
  if (!Number.isFinite(t)) return 0;
  return t === 0 ? 1 : Math.min(1, Math.max(0, regIncBeta(df / (df + t * t), df / 2, 0.5)));
}
export function studentTCritical(df: number, alpha = 0.05): number {
  if (!Number.isFinite(df) || df < 1) throw new RangeError(`Invalid df: ${df}`);
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) throw new RangeError("Invalid alpha");
  let [lo, hi] = [0, 1];
  while (twoSidedPValue(hi, df) > alpha && hi < 1e9) hi *= 2;
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (twoSidedPValue(mid, df) > alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
export function pairedEffects(
  bArr: Nums,
  cArr: Nums,
  dir: ScoreDirection,
  scale: ScoreScale = "ratio",
): number[] {
  if (!bArr.length || bArr.length !== cArr.length)
    throw new RangeError("Baseline and candidate arrays must have equal non-zero length");
  return bArr.map((b, i) => {
    const c = cArr[i] ?? Number.NaN;
    if (scale === "diff") {
      if (!Number.isFinite(b) || !Number.isFinite(c))
        throw new RangeError(`Non-finite sample at index ${i}`);
      return dir === "min" ? b - c : c - b;
    }
    if (!Number.isFinite(b) || b <= 0 || !Number.isFinite(c) || c <= 0)
      throw new RangeError(`Non-positive or non-finite sample at index ${i}`);
    return dir === "min" ? Math.log(b / c) : Math.log(c / b);
  });
}
export function pairedLogRatios(bArr: Nums, cArr: Nums, dir: ScoreDirection): number[] {
  return pairedEffects(bArr, cArr, dir, "ratio");
}
export function computeScaledPctDelta(
  baselineMean: number,
  meanEffect: number,
  scale: ScoreScale = "ratio",
): number {
  if (scale === "diff") {
    if (!Number.isFinite(baselineMean) || !Number.isFinite(meanEffect)) return 0;
    return Math.abs(baselineMean) > 1e-9 ? (meanEffect / Math.abs(baselineMean)) * 100 : 0;
  }
  return Math.expm1(meanEffect) * 100;
}
export function evaluateDeterministicPair(input: DeterministicPairInput): PairedBlocksOutcome {
  const scale: ScoreScale = input.scale ?? "ratio";
  const minE = input.minEffect ?? 0.03;
  const eq = input.equivalenceBand ?? 0;
  if (!Number.isFinite(minE) || minE < 0) throw new RangeError("Invalid minEffect");
  if (!Number.isFinite(eq) || eq < 0) throw new RangeError("Invalid equivalenceBand");
  const [effect = Number.NaN] = pairedEffects(
    [input.baseline],
    [input.candidate],
    input.direction,
    scale,
  );
  if (effect > 0 && effect >= minE) return "improve";
  if (effect < -eq) return "regress";
  return "neutral";
}
export function evaluatePairedBlocks(input: PairedBlocksInput): PairedBlocksResult {
  const scale: ScoreScale = input.scale ?? "ratio";
  const [minE, eq] = [input.minEffect ?? 0.03, input.equivalenceBand ?? 0.01];
  const [alpha, looks] = [input.alpha ?? 0.05, input.looks ?? 1];
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) throw new RangeError("Invalid alpha");
  if (!Number.isFinite(looks) || looks < 1) throw new RangeError("Invalid looks");
  const alphaAdjusted = alpha / Math.floor(looks);
  const effects = pairedEffects(input.baseline, input.candidate, input.direction, scale);
  const n = effects.length;
  const mean = effects.reduce((acc, v) => acc + v, 0) / n;
  const baselineMean = input.baseline.reduce((acc, v) => acc + v, 0) / n;
  const pctDelta = computeScaledPctDelta(baselineMean, mean, scale);
  const diffExtra = scale === "diff" ? { meanDiff: mean } : {};
  if (n < 2) {
    const a = { outcome: "neutral" as const, n, mean, sd: 0, se: INF, tStat: 0, df: 0, pValue: 1 };
    const b = { ciLow: -INF, ciHigh: INF, pctDelta, alphaAdjusted };
    return { ...a, ...b, ...diffExtra, reason: "insufficient_samples" };
  }
  const df = n - 1;
  const sd = Math.sqrt(effects.reduce((acc, v) => acc + (v - mean) ** 2, 0) / df);
  const se = sd / Math.sqrt(n);
  const tStat = se === 0 ? (mean === 0 ? 0 : Math.sign(mean) * INF) : mean / se;
  const pValue = se === 0 ? (mean === 0 ? 1 : 0) : twoSidedPValue(tStat, df);
  const half = se === 0 ? 0 : studentTCritical(df, alphaAdjusted) * se;
  const [ciLow, ciHigh] = [mean - half, mean + half];
  let [outcome, reason]: [PairedBlocksOutcome, string] = ["neutral", "inconclusive"];
  if (ciLow > 0 && mean >= minE) [outcome, reason] = ["improve", "significant_improvement"];
  else if (ciHigh < 0) [outcome, reason] = ["regress", "significant_regression"];
  else if (ciLow >= -eq && ciHigh <= eq) [outcome, reason] = ["neutral", "within_equivalence_band"];
  const s = { outcome, n, mean, sd, se, tStat, df, pValue };
  return { ...s, ciLow, ciHigh, pctDelta, alphaAdjusted, ...diffExtra, reason };
}
export function computeHillClimbLooks(maxBlocks: number): number {
  if (!Number.isFinite(maxBlocks) || maxBlocks <= 4) return 1;
  return Math.max(1, Math.floor((Math.trunc(maxBlocks) - 2) / 2));
}
export function evaluateBlock2OffRamp(input: PairedBlocksInput): Block2OffRampResult {
  const scale: ScoreScale = input.scale ?? "ratio";
  const result = evaluatePairedBlocks({ ...input, scale, looks: 1 });
  if (result.n < 2) return { stop: false, reason: "insufficient_samples", result };
  const effects = pairedEffects(input.baseline, input.candidate, input.direction, scale);
  const [r0 = 0, r1 = 0] = effects;
  const minE = input.minEffect ?? 0.03;
  const eq = input.equivalenceBand ?? 0.01;
  if ((r0 < 0 && r1 < 0) || result.ciHigh < 0) {
    return { stop: true, outcome: "regress", reason: "early_stop_block2_regress", result };
  }
  if (result.reason === "within_equivalence_band" || (r0 <= eq && r1 <= eq && result.mean < minE)) {
    return { stop: true, outcome: "neutral", reason: "early_stop_block2_futile", result };
  }
  return { stop: false, reason: "continue", result };
}
const median = (xs: Nums) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return !s.length ? 0 : s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};
export function runAACalibration(blocks: readonly AABlock[], opts?: AACalibrationOptions) {
  const [alpha, maxFpr] = [opts?.alpha ?? 0.05, opts?.maxFalsePositiveRate ?? 0.1];
  const [maxNoise, minB, n] = [opts?.maxNoiseFloor ?? 0.25, opts?.minBlocks ?? 3, blocks.length];
  const scale: ScoreScale = opts?.scale ?? "ratio";
  const f0 = { ok: false, sampleCount: n, falsePositiveRate: 1, noiseFloor: INF };
  const fail = (detail: string): AACalibrationResult => ({ ...f0, detail });
  if (n < minB) return fail(`Need >= ${minB} A/A blocks (got ${n})`);
  let fp = 0;
  const [absMeans, halfWidths]: [number[], number[]] = [[], []];
  for (let i = 0; i < n; i += 1) {
    const blk = blocks[i];
    if (!blk || blk.a1.length < 2 || blk.a1.length !== blk.a2.length)
      return fail(`A/A block ${i} must have >= 2 paired samples`);
    try {
      const a = {
        baseline: blk.a1,
        candidate: blk.a2,
        direction: "min" as const,
        scale,
        minEffect: 0,
      };
      const r = evaluatePairedBlocks({ ...a, alpha });
      if (r.pValue < alpha) fp += 1;
      absMeans.push(Math.abs(r.mean));
      halfWidths.push(Number.isFinite(r.ciHigh - r.mean) ? r.ciHigh - r.mean : 0);
    } catch (e) {
      return fail(`A/A block ${i} invalid: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const [falsePositiveRate, noiseFloor] = [
    fp / n,
    Math.max(Math.max(...absMeans), median(halfWidths)),
  ];
  const ok = falsePositiveRate <= maxFpr && noiseFloor <= maxNoise;
  const [fS, nS] = [falsePositiveRate.toFixed(3), noiseFloor.toFixed(4)];
  const msg = ok ? `calibrated (${n} blocks)` : `failed (max FPR=${maxFpr}, noise=${maxNoise})`;
  const detail = `A/A ${msg}: FPR=${fS}, noise=${nS}`;
  return { ok, sampleCount: n, falsePositiveRate, noiseFloor, detail };
}
