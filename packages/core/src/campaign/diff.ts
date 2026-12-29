import {
  type CampaignEditTier,
  type CampaignRuntimeMount,
  patchRunModelConfig,
  type RunMode,
  type RuntimeMountDeltaEntry,
  toGpuMilliShare,
  WHOLE_GPU_MILLI_SHARE,
} from "../machine/index.ts";
import { type CampaignPlugin, resolveModeRuntimeRequirements } from "../plugin/types.ts";
import { type CampaignManifest, normalizeEditablePaths } from "./yaml.ts";

type R<T> = Readonly<T>;
type Tier = Exclude<CampaignEditTier, "none">;
type Obj = R<Record<string, unknown>>;

export type CampaignFieldDiff = R<{ field: string; tier: Tier; reason: string }>;
export type ClassifyCampaignDiffOptions = R<{
  attemptsCount?: number;
  hasCurrentEpochAttempts?: boolean;
  hasChampion?: boolean;
  prevRaw?: Obj;
  nextRaw?: Obj;
  modePlugin?: Pick<CampaignPlugin, "runtimeRequirements"> | null;
}>;
export type CampaignDiffClassification = R<{
  tier: CampaignEditTier;
  changed: boolean;
  changedFields: readonly string[];
  diff: readonly CampaignFieldDiff[];
  immutableFields: readonly string[];
  judgeFields: readonly string[];
  scopeFields: readonly string[];
  runtimeFields: readonly string[];
  requiresRebaseline: boolean;
  epochBumped: boolean;
  requiresJudgeConfirmation: boolean;
}>;

export function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v))
    return `[${v.map((x) => (x === undefined ? "null" : stableJson(x))).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableJson(val)}`).join(",")}}`;
}

const optList = <T>(v?: readonly T[]) => (v?.length ? v : null);
const optObj = <T extends Record<string, unknown>>(v?: T) =>
  v && Object.keys(v).length ? v : null;
const effModels = (m: CampaignManifest) =>
  m.model || m.models
    ? (patchRunModelConfig(m.model ? { default: m.model } : undefined, m.models ?? {}) ?? null)
    : null;
const normPaths = (m: CampaignManifest) => {
  const p = normalizeEditablePaths(m.editable_paths);
  return p.length ? p : ["**"];
};
const rawField = (m: CampaignManifest, raw: Obj | undefined, k: string) =>
  raw && Object.hasOwn(raw, k) ? (raw[k] ?? null) : ((m as unknown as Obj)[k] ?? null);

function extractHillClimbJudgeTimingContract(manifest: CampaignManifest): unknown {
  if (manifest.mode !== "hill_climb") return null;
  const allowSharedJudgeTiming = manifest.parallelism?.allowSharedJudgeTiming === true;
  const jd = manifest.parallelism?.judgeDemand ?? manifest.parallelism?.experimentDemand;
  const demandGpuMilli =
    jd?.gpuShare !== undefined ? toGpuMilliShare(jd.gpuShare) : WHOLE_GPU_MILLI_SHARE;
  const demandFractional = demandGpuMilli > 0 && demandGpuMilli < WHOLE_GPU_MILLI_SHARE;
  const demandNonExclusive = jd?.exclusiveDevice === false;
  const judgePools = (manifest.resources?.pools ?? [])
    .filter((p) => p.role === "judge" || p.role === "shared")
    .map((p) => {
      const shareMilli =
        p.gpuShare !== undefined ? toGpuMilliShare(p.gpuShare) : WHOLE_GPU_MILLI_SHARE;
      const fractionalPool = shareMilli > 0 && shareMilli < WHOLE_GPU_MILLI_SHARE;
      const isoPref = p.isolationPreference ?? "auto";
      const deviceTiming = (p.devices ?? [])
        .map((d) => {
          const dm = d.gpuMilliShare ?? toGpuMilliShare(d.gpuShare ?? 1);
          const dip = d.isolationPreference ?? isoPref;
          const isFractional = dm > 0 && dm < WHOLE_GPU_MILLI_SHARE;
          return isFractional || dip !== "auto"
            ? { deviceId: d.deviceId, gpuMilliShare: dm, isolationPreference: dip }
            : null;
        })
        .filter((x) => x !== null);
      const cpuPinning =
        p.cpuSet !== undefined ||
        (p.cpuCoreClass !== undefined && p.cpuCoreClass !== "any") ||
        p.cpuSmtPolicy === "one_thread_per_core";
      if (!fractionalPool && isoPref === "auto" && deviceTiming.length === 0 && !cpuPinning) {
        return null;
      }
      return {
        poolId: p.poolId,
        role: p.role,
        isolationPreference: isoPref,
        ...(fractionalPool ? { gpuMilliShare: shareMilli } : {}),
        ...(deviceTiming.length ? { devices: deviceTiming } : {}),
        ...(p.cpuSet !== undefined ? { cpuSet: p.cpuSet } : {}),
        ...(p.cpuCoreClass !== undefined && p.cpuCoreClass !== "any"
          ? { cpuCoreClass: p.cpuCoreClass }
          : {}),
        ...(p.cpuSmtPolicy === "one_thread_per_core" ? { cpuSmtPolicy: p.cpuSmtPolicy } : {}),
      };
    })
    .filter((x) => x !== null);

  if (!allowSharedJudgeTiming && !demandFractional && !demandNonExclusive && !judgePools.length) {
    return null;
  }
  return {
    allowSharedJudgeTiming,
    ...(demandFractional ? { judgeDemandGpuMilli: demandGpuMilli } : {}),
    ...(demandNonExclusive ? { judgeDemandExclusiveDevice: false } : {}),
    ...(judgePools.length ? { judgePools } : {}),
  };
}

export function canonicalizeJudgeContract(
  manifest: CampaignManifest,
  rawExtra?: Obj,
  modePlugin?: Pick<CampaignPlugin, "runtimeRequirements"> | null,
): string {
  const baseRef = manifest.baseRef ?? rawField(manifest, rawExtra, "base_ref");
  const judgeFiles = rawField(manifest, rawExtra, "judge_files");
  const envVal = rawField(manifest, rawExtra, "env");
  const modeReqs = resolveModeRuntimeRequirements(manifest.mode, modePlugin);
  const hcTiming = extractHillClimbJudgeTimingContract(manifest);
  const scoreContract = {
    metric: manifest.score.metric,
    direction: manifest.score.direction,
    ...(manifest.score.scale !== "ratio" ? { scale: manifest.score.scale } : {}),
    ...(manifest.score.deterministic ? { deterministic: manifest.score.deterministic } : {}),
    ...(manifest.score.target !== undefined ? { target: manifest.score.target } : {}),
    ...(manifest.score.targetOp !== undefined ? { targetOp: manifest.score.targetOp } : {}),
  };
  return stableJson({
    mode: manifest.mode,
    ...(baseRef !== null ? { base_ref: baseRef } : {}),
    build: manifest.build ?? null,
    run: manifest.run ?? null,
    check: manifest.check ?? null,
    ...(manifest.buildWatchPaths?.length ? { buildWatchPaths: manifest.buildWatchPaths } : {}),
    ...(manifest.checkWatchPaths?.length ? { checkWatchPaths: manifest.checkWatchPaths } : {}),
    score: scoreContract,
    ...(manifest.mode === "hill_climb" && manifest.secondaryMetrics?.length
      ? { secondaryMetrics: manifest.secondaryMetrics }
      : {}),
    goals: optList(manifest.goals),
    ...(manifest.goalValidation !== undefined ? { goalValidation: manifest.goalValidation } : {}),
    ...(manifest.globalTriggerPaths?.length
      ? { globalTriggerPaths: manifest.globalTriggerPaths }
      : {}),
    ...(manifest.judge !== undefined ? { judge: manifest.judge } : {}),
    guards: optList(manifest.guards),
    cases: optObj(manifest.cases),
    reviewPanel: manifest.reviewPanel ?? null,
    topic: manifest.topic ?? null,
    ...(manifest.mode === "research" && manifest.objective !== undefined
      ? { objective: manifest.objective }
      : {}),
    ...(manifest.mode === "research" && manifest.thesis !== undefined
      ? { thesis: manifest.thesis }
      : {}),
    questions: optList(manifest.questions),
    ...(manifest.research?.targetGrade !== undefined
      ? { researchTargetGrade: manifest.research.targetGrade }
      : {}),
    ...(manifest.research?.questions?.length
      ? { researchQuestions: manifest.research.questions }
      : {}),
    seeds: optList(manifest.seeds),
    ...(hcTiming !== null ? { hillClimbJudgeTiming: hcTiming } : {}),
    ...(modeReqs.devicePolicy !== "none" ? { device: manifest.device } : {}),
    ...(manifest.runtime !== undefined ? { runtime: manifest.runtime } : {}),
    ...(judgeFiles !== null ? { judge_files: judgeFiles } : {}),
    ...(envVal !== null ? { env: envVal } : {}),
  });
}

type ModePluginRef = Pick<CampaignPlugin, "runtimeRequirements"> | null | undefined;
type FieldRule = readonly [
  field: string,
  tier: Tier | ((mode: RunMode, anyAtt: boolean, modePlugin?: ModePluginRef) => Tier),
  get: (m: CampaignManifest, raw?: Obj) => unknown,
  reason: string,
];

const RULES: readonly FieldRule[] = [
  // Tier 4 — immutable identity
  ["mode", "immutable", (m) => m.mode, "Mode is immutable; clone as a new run."],
  ["repo", "immutable", (m) => m.repo ?? null, "Repo URL is immutable; clone as a new run."],
  ["kit", "immutable", (m) => m.kit ?? null, "Kit is immutable; clone as a new run."],
  [
    "knowledge.collectionId",
    "immutable",
    (m) => m.knowledge?.collectionId ?? null,
    "Primary knowledge collection is immutable.",
  ],
  ["campaignId", "immutable", (m, r) => rawField(m, r, "campaignId"), "Campaign ID is immutable."],
  [
    "repoId",
    "immutable",
    (m, r) => rawField(m, r, "repoId"),
    "Pinned repo mirror ID is immutable.",
  ],
  [
    "base_ref",
    (_, anyAtt) => (anyAtt ? "immutable" : "judge"),
    (m, r) => m.baseRef ?? rawField(m, r, "base_ref"),
    "Changes evaluation baseline ref (immutable once attempts exist).",
  ],
  // Tier 3 — judge / evaluation contract
  ["build", "judge", (m) => m.build ?? null, "Changes build command."],
  ["run", "judge", (m) => m.run ?? null, "Changes evaluation command."],
  ["check", "judge", (m) => m.check ?? null, "Changes correctness check command."],
  [
    "buildWatchPaths",
    "judge",
    (m) => optList(m.buildWatchPaths),
    "Changes build watch paths for conditional build skipping.",
  ],
  [
    "checkWatchPaths",
    "judge",
    (m) => optList(m.checkWatchPaths),
    "Changes check watch paths for conditional check skipping.",
  ],
  ["score.metric", "judge", (m) => m.score.metric, "Changes primary scored metric."],
  ["score.direction", "judge", (m) => m.score.direction, "Changes optimization direction."],
  ["score.scale", "judge", (m) => m.score.scale, "Changes primary score comparison scale."],
  [
    "score.deterministic",
    "judge",
    (m) => m.score.deterministic,
    "Changes deterministic single-pass evaluation mode.",
  ],
  ["score.target", "judge", (m) => m.score.target ?? null, "Changes metric completion target."],
  [
    "score.targetOp",
    "judge",
    (m) => m.score.targetOp ?? null,
    "Changes metric completion target comparator.",
  ],
  ["goals", "judge", (m) => optList(m.goals), "Changes goal verifiers or thresholds."],
  [
    "goalValidation",
    "judge",
    (m) => m.goalValidation ?? null,
    "Changes goal regression validation policy.",
  ],
  [
    "globalTriggerPaths",
    "judge",
    (m) => optList(m.globalTriggerPaths),
    "Changes global goal regression trigger paths.",
  ],
  [
    "judge.hidden",
    "judge",
    (m) => m.judge?.hidden ?? null,
    "Changes hidden judge repository, mounts, or feedback policy.",
  ],
  [
    "judge.system1",
    "judge",
    (m) => m.judge?.system1 ?? null,
    "Changes System-1 decision judge mode, target, or thresholds.",
  ],
  ["guards", "judge", (m) => optList(m.guards), "Changes hard guard constraints."],
  ["cases", "judge", (m) => optObj(m.cases), "Changes visible or held-out cases."],
  ["reviewPanel", "judge", (m) => m.reviewPanel ?? null, "Changes goal review panel policy."],
  [
    "device",
    (mode, _anyAtt, modePlugin) =>
      resolveModeRuntimeRequirements(mode, modePlugin).devicePolicy === "none" ? "scope" : "judge",
    (m) => m.device,
    "Changes target hardware pool.",
  ],
  [
    "runtime",
    "judge",
    (m) => m.runtime ?? null,
    "Changes execution runtime image, mounts, build cache, or limits.",
  ],
  ["topic", "judge", (m) => m.topic ?? null, "Changes research topic."],
  [
    "thesis",
    (mode) => (mode === "research" ? "judge" : "scope"),
    (m) => m.thesis ?? null,
    "Changes research thesis.",
  ],
  ["questions", "judge", (m) => optList(m.questions), "Changes research questions."],
  [
    "research.targetGrade",
    "judge",
    (m) => m.research?.targetGrade ?? null,
    "Changes research target answer grade.",
  ],
  [
    "research.questions",
    "judge",
    (m) => optList(m.research?.questions),
    "Changes structured research questions.",
  ],
  ["seeds", "judge", (m) => optList(m.seeds), "Changes primary research seeds."],
  [
    "hillClimbJudgeTiming",
    "judge",
    (m) => extractHillClimbJudgeTimingContract(m),
    "Changes Hill-Climb Judge hardware timing isolation policy.",
  ],
  ["judge_files", "judge", (m, r) => rawField(m, r, "judge_files"), "Changes judge harness files."],
  ["env", "judge", (m, r) => rawField(m, r, "env"), "Changes evaluation environment variables."],
  // Tier 2 — safe execution scope
  ["editable_paths", "scope", normPaths, "Changes editable file scope."],
  [
    "objective",
    (mode) => (mode === "research" ? "judge" : "scope"),
    (m) => m.objective ?? null,
    "Updates run objective prompt.",
  ],
  ["limits.timeoutMs", "scope", (m) => m.limits?.timeoutMs ?? null, "Updates per-job timeout."],
  ["limits.memoryMb", "scope", (m) => m.limits?.memoryMb ?? null, "Updates memory limit."],
  [
    "secondaryMetrics",
    (mode) => (mode === "hill_climb" ? "judge" : "scope"),
    (m) => optList(m.secondaryMetrics),
    "Updates secondary tiebreak metrics.",
  ],
  [
    "informationalMetrics",
    "scope",
    (m) => optList(m.informationalMetrics ?? m.tertiaryMetrics),
    "Updates informational metrics.",
  ],
  [
    "research.minDurationMs",
    "scope",
    (m) => m.research?.minDurationMs ?? null,
    "Updates research minimum duration.",
  ],
  [
    "research.noProgressCooldownMs",
    "scope",
    (m) => m.research?.noProgressCooldownMs ?? null,
    "Updates research no-progress cooldown.",
  ],
  [
    "research.allowAgentProposedQuestions",
    "scope",
    (m) => m.research?.allowAgentProposedQuestions ?? null,
    "Updates research agent-proposed question policy.",
  ],
  [
    "research.outputKind",
    "scope",
    (m) => m.research?.outputKind ?? null,
    "Updates research output artifact format.",
  ],
  [
    "requireRemotePush",
    "scope",
    (m) => m.requireRemotePush ?? null,
    "Updates remote Git push requirement.",
  ],
  [
    "knowledge.readableCollections",
    "scope",
    (m) => optList(m.knowledge?.readableCollections),
    "Updates readable KB collections.",
  ],
  [
    "knowledge.ownRunOnly",
    "scope",
    (m) => m.knowledge?.ownRunOnly ?? null,
    "Updates run KB isolation.",
  ],
  [
    "knowledge.briefing",
    "scope",
    (m) => optList(m.knowledge?.briefing),
    "Updates knowledge briefing.",
  ],
  [
    "knowledge.briefingItemIds",
    "scope",
    (m) => optList(m.knowledge?.briefingItemIds),
    "Updates briefing item IDs.",
  ],
  ["maxRounds", "scope", (m) => m.maxRounds ?? null, "Updates research round budget."],
  ["name", "scope", (m) => m.name, "Updates campaign display label."],
  ["score.minEffect", "scope", (m) => m.score.minEffect, "Updates statistical min effect hurdle."],
  [
    "score.equivalenceBand",
    "scope",
    (m) => m.score.equivalenceBand ?? null,
    "Updates statistical equivalence band.",
  ],
  [
    "score.maxBlocks",
    "scope",
    (m) => m.score.maxBlocks ?? 4,
    "Updates maximum interleaved evaluation blocks.",
  ],
  [
    "extensions",
    "scope",
    (m) => optObj(m.extensions),
    "Updates campaign plugin extension overrides.",
  ],
  // Tier 1 — hot runtime config
  ["models", "runtime", effModels, "Updates model selection."],
  ["resources", "runtime", (m) => m.resources ?? null, "Updates compute allocation."],
  [
    "parallelism",
    "runtime",
    (m) => m.parallelism ?? null,
    "Updates worker lanes, judge concurrency, or experiment demand.",
  ],
  ["limits.maxTurns", "runtime", (m) => m.limits?.maxTurns ?? null, "Updates turn budget."],
  [
    "limits.maxAttempts",
    "runtime",
    (m) => m.limits?.maxAttempts ?? null,
    "Updates attempt budget.",
  ],
  [
    "limits.maxDurationMs",
    "runtime",
    (m) => m.limits?.maxDurationMs ?? null,
    "Updates duration budget.",
  ],
  ["limits.maxSpendUsd", "runtime", (m) => m.limits?.maxSpendUsd ?? null, "Updates spend budget."],
  [
    "limits.maxFailedAttempts",
    "runtime",
    (m) => m.limits?.maxFailedAttempts ?? null,
    "Updates consecutive failed attempt limit.",
  ],
  ["live", "runtime", (m) => m.live, "Toggles public live streaming."],
  [
    "teacherIntervalMs",
    "runtime",
    (m) => m.teacherIntervalMs ?? null,
    "Updates periodic Teacher cadence.",
  ],
  ["git.onChampion", "runtime", (m) => m.git.onChampion, "Updates champion git sync action."],
  ["git.branch", "runtime", (m) => m.git.branch ?? null, "Updates champion git branch."],
  ["git.base", "runtime", (m) => m.git.base ?? null, "Updates champion git PR base branch."],
];

const resolveTier = (
  t: FieldRule[1],
  mode: RunMode,
  anyAtt: boolean,
  modePlugin?: ModePluginRef,
): Tier => (typeof t === "function" ? t(mode, anyAtt, modePlugin) : t);

export function getCampaignFieldTiers(
  mode: RunMode,
  attemptsCount = 0,
  modePlugin?: ModePluginRef,
) {
  const by: Record<Tier, string[]> = { runtime: [], scope: [], judge: [], immutable: [] };
  for (const [field, t] of RULES)
    by[resolveTier(t, mode, attemptsCount > 0, modePlugin)].push(field);
  return {
    runtimeFields: by.runtime,
    scopeFields: by.scope,
    judgeFields: by.judge,
    immutableFields: by.immutable,
  };
}

export function classifyCampaignDiff(
  prev: CampaignManifest,
  next: CampaignManifest,
  opts?: ClassifyCampaignDiffOptions,
): CampaignDiffClassification {
  const hasAttempts = opts?.hasCurrentEpochAttempts ?? (opts?.attemptsCount ?? 0) > 0;
  const anyAtt = (opts?.attemptsCount ?? 0) > 0 || Boolean(opts?.hasCurrentEpochAttempts);
  const diff: CampaignFieldDiff[] = [];
  for (const [field, t, get, reason] of RULES) {
    const a = get(prev, opts?.prevRaw);
    const b = get(next, opts?.nextRaw);
    if (stableJson(a) !== stableJson(b)) {
      diff.push({ field, tier: resolveTier(t, prev.mode, anyAtt, opts?.modePlugin), reason });
    }
  }
  const by: Record<Tier, string[]> = { runtime: [], scope: [], judge: [], immutable: [] };
  for (const d of diff) by[d.tier].push(d.field);
  const tier: CampaignEditTier = by.immutable.length
    ? "immutable"
    : by.judge.length
      ? "judge"
      : by.scope.length
        ? "scope"
        : by.runtime.length
          ? "runtime"
          : "none";
  const epochBumped = tier === "judge" && Boolean(hasAttempts || opts?.hasChampion);
  return {
    tier,
    changed: diff.length > 0,
    changedFields: diff.map((d) => d.field),
    diff,
    immutableFields: by.immutable,
    judgeFields: by.judge,
    scopeFields: by.scope,
    runtimeFields: by.runtime,
    requiresRebaseline: tier === "judge",
    epochBumped,
    requiresJudgeConfirmation: epochBumped,
  };
}

export const diffCampaignYaml = classifyCampaignDiff;

export function diffRuntimeMounts(
  prevMounts?: readonly CampaignRuntimeMount[],
  nextMounts?: readonly CampaignRuntimeMount[],
): readonly RuntimeMountDeltaEntry[] {
  const prev = prevMounts ?? [];
  const next = nextMounts ?? [];
  const prevCounts = new Map<string, number>();
  const nextCounts = new Map<string, number>();
  for (const m of prev) prevCounts.set(m.artifact, (prevCounts.get(m.artifact) ?? 0) + 1);
  for (const m of next) nextCounts.set(m.artifact, (nextCounts.get(m.artifact) ?? 0) + 1);
  const keyOf = (m: CampaignRuntimeMount) =>
    (prevCounts.get(m.artifact) ?? 0) > 1 || (nextCounts.get(m.artifact) ?? 0) > 1
      ? `${m.artifact}\0${m.target}`
      : m.artifact;

  const prevMap = new Map(prev.map((m) => [keyOf(m), m]));
  const nextMap = new Map(next.map((m) => [keyOf(m), m]));
  const out: RuntimeMountDeltaEntry[] = [];

  for (const [k, pm] of prevMap) {
    const nm = nextMap.get(k);
    if (!nm) {
      out.push({
        artifact: pm.artifact,
        kind: "removed",
        ...(pm.provider !== undefined ? { provider: pm.provider } : {}),
        ...(pm.digest !== undefined ? { prevDigest: pm.digest } : {}),
        ...(pm.revision !== undefined ? { prevRevision: pm.revision } : {}),
      });
    } else if (stableJson(pm) !== stableJson(nm)) {
      const filesChanged = stableJson(pm.files ?? null) !== stableJson(nm.files ?? null);
      const provider = nm.provider ?? pm.provider;
      out.push({
        artifact: nm.artifact,
        kind: "modified",
        ...(provider !== undefined ? { provider } : {}),
        ...(pm.digest !== undefined ? { prevDigest: pm.digest } : {}),
        ...(nm.digest !== undefined ? { nextDigest: nm.digest } : {}),
        ...(pm.revision !== undefined ? { prevRevision: pm.revision } : {}),
        ...(nm.revision !== undefined ? { nextRevision: nm.revision } : {}),
        ...(filesChanged ? { filesChanged: true } : {}),
      });
    }
  }
  for (const [k, nm] of nextMap) {
    if (!prevMap.has(k)) {
      out.push({
        artifact: nm.artifact,
        kind: "added",
        ...(nm.provider !== undefined ? { provider: nm.provider } : {}),
        ...(nm.digest !== undefined ? { nextDigest: nm.digest } : {}),
        ...(nm.revision !== undefined ? { nextRevision: nm.revision } : {}),
      });
    }
  }
  return out;
}
