import type { CampaignManifest } from "./yaml.ts";

type R<T> = Readonly<T>;
type Strs = readonly string[];

export const MAX_GLOB_LENGTH = 512 as const;
export const MAX_GLOB_WILDCARDS = 32 as const;

export const DEFAULT_GLOBAL_TRIGGER_PATHS = [
  "CMakeLists.txt",
  "Makefile",
  "meson.build",
  "build.zig",
  "Cargo.toml",
  "pyproject.toml",
  "package.json",
  "Dockerfile*",
  "*.mk",
  "*.cmake",
] as const;

export type GoalSelectionReason =
  | "targeted"
  | "unmet_default"
  | "validation_all"
  | "changed_files_unknown"
  | "global_trigger"
  | "watch_paths_match"
  | "command_or_footprint_match"
  | "conservative_fallback";

export type CarriedForwardGoal = R<{
  goalId: string;
  status: "carried_forward";
  reason: "unaffected_by_diff";
  carriedFromAttemptId?: string;
}>;

export type GoalSelectionResult = R<{
  runBuild: boolean;
  runCheck: boolean;
  targetedGoalIds: Strs;
  regressionGoalIds: Strs;
  selectedGoalIds: Strs;
  carriedForward: readonly CarriedForwardGoal[];
  reasons: Readonly<Record<string, GoalSelectionReason>>;
  globalTriggerMatched: boolean;
  fullRegressionFallback: boolean;
}>;

export type SelectGoalsOptions = R<{
  includeHidden?: boolean;
  carriedFromAttemptId?: string;
  forceAll?: boolean;
}>;

function normalizeRelPath(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  return cleaned;
}

function countWildcards(pattern: string): number {
  let n = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" || ch === "?") n += 1;
  }
  return n;
}

/**
 * Iterative non-backtracking wildcard matcher for a single path segment (`*` and `?`).
 * Guaranteed polynomial O(|pat| * |str|) worst-case with zero regex compilation (ReDoS-proof).
 */
function matchSegment(pat: string, str: string): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === str[si])) {
      pi += 1;
      si += 1;
    } else if (pi < pat.length && pat[pi] === "*") {
      starPi = pi;
      starSi = si;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}

/**
 * Iterative non-backtracking segment matcher supporting `**` (0 or more path segments).
 * Guaranteed O(|patSegs| * |pathSegs|) segment comparisons — immune to ReDoS.
 */
function matchSegments(patSegs: Strs, pathSegs: Strs): boolean {
  let pi = 0;
  let si = 0;
  let dblPi = -1;
  let dblSi = 0;
  while (si < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === "**") {
      dblPi = pi;
      dblSi = si;
      pi += 1;
    } else if (pi < patSegs.length && matchSegment(patSegs[pi] ?? "", pathSegs[si] ?? "")) {
      pi += 1;
      si += 1;
    } else if (dblPi !== -1) {
      pi = dblPi + 1;
      dblSi += 1;
      si = dblSi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && patSegs[pi] === "**") pi += 1;
  return pi === patSegs.length;
}

/**
 * Pure Sans-I/O ReDoS-bounded glob matcher (`*`, `?`, `**`).
 * - Basename patterns without `/` (e.g. `CMakeLists.txt`, `*.cmake`, `Dockerfile*`) match
 *   either at repository root or inside any nested subdirectory.
 * - Patterns with `/` match from repository root.
 * - Rejects patterns/paths exceeding `MAX_GLOB_LENGTH` (512) or `MAX_GLOB_WILDCARDS` (32).
 */
export function matchSafeGlob(pattern: string, filePath: string): boolean {
  if (typeof pattern !== "string" || typeof filePath !== "string") return false;
  if (pattern.length > MAX_GLOB_LENGTH || filePath.length > MAX_GLOB_LENGTH) return false;
  if (countWildcards(pattern) > MAX_GLOB_WILDCARDS) return false;
  const normPat = normalizeRelPath(pattern);
  const normPath = normalizeRelPath(filePath);
  if (!normPat || !normPath) return false;
  if (normPat === "**") return true;

  const rawPatSegs = normPat.split("/");
  const patSegs: string[] = [];
  for (const seg of rawPatSegs) {
    if (seg === "**" && patSegs[patSegs.length - 1] === "**") continue;
    patSegs.push(seg);
  }
  const pathSegs = normPath.split("/");
  if (patSegs.length === 1 && patSegs[0] !== "**") {
    const base = pathSegs[pathSegs.length - 1] ?? "";
    return matchSegment(patSegs[0] ?? "", base);
  }
  return matchSegments(patSegs, pathSegs);
}

const CODE_FILE_EXT_RE =
  /\.(?:c|cc|cpp|cxx|cu|cuh|h|hh|hpp|hxx|py|rs|go|zig|ts|tsx|js|mjs|cjs|sh|bash|metal|wgsl|cl|glsl|hlsl|ml|java|kt|swift)$/i;
const SHELL_TOKEN_SPLIT_RE = /[\s"'`=;,()|&<>]+/;

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx <= 0 ? "" : relPath.slice(0, idx);
}

export function extractCommandPathHints(command: string): Strs {
  const hints = new Set<string>();
  for (const raw of command.split(SHELL_TOKEN_SPLIT_RE)) {
    const tok = raw.trim();
    if (!tok || tok.startsWith("-") || tok.includes("://")) continue;
    if (tok.startsWith("/") || tok.startsWith("$") || tok.includes("..")) continue;
    const norm = normalizeRelPath(tok);
    if (!norm) continue;
    if (norm.includes("/") || CODE_FILE_EXT_RE.test(norm)) {
      hints.add(norm);
    }
  }
  return [...hints];
}

function fileMatchesHint(changedFile: string, hint: string): boolean {
  const normHint = normalizeRelPath(hint);
  if (!normHint) return false;
  if (normHint.includes("*") || normHint.includes("?")) {
    return matchSafeGlob(normHint, changedFile);
  }
  if (changedFile === normHint) return true;
  if (changedFile.startsWith(`${normHint}/`)) return true;
  const dir = parentDirOf(normHint);
  if (dir && (changedFile === dir || changedFile.startsWith(`${dir}/`))) return true;
  return false;
}

/**
 * Pure Sans-I/O Goal selector for targetable 1-to-Many Goals and affected-only regression validation (REQ-095):
 * 1. Always runs `build` + `check` cascade gates when defined.
 * 2. Runs targeted set `T` (`targetGoalIds` when provided, else all currently-unmet visible goals).
 * 3. Computes affected regression set `R ⊆ M \ T` (where `M` = currently-met frontier goals):
 *    - If `forceAll` or `goalValidation === "all"`, selects all `M \ T`.
 *    - If `changedFiles` is empty/unknown or matches `globalTriggerPaths`, selects all `M \ T` (conservative fallback).
 *    - Else if `g.watchPaths?.length`, selects `g` iff any changed file matches `g.watchPaths`.
 *    - Else matches `changedFiles` against paths referenced in `g.run` + persisted `goalFootprints[g.id]`;
 *      if neither is known, fails safe conservatively by including `g` in `R`.
 * 4. Stamps every unrun met goal as `status: "carried_forward"` (`reason: "unaffected_by_diff"`).
 */
export function selectGoalsForAttempt(
  manifest: Pick<
    CampaignManifest,
    "build" | "check" | "goals" | "goalValidation" | "globalTriggerPaths"
  >,
  frontierMetGoalIds: Strs,
  targetGoalIds?: Strs,
  changedFiles?: Strs,
  goalFootprints?: Readonly<Record<string, Strs>>,
  opts?: SelectGoalsOptions,
): GoalSelectionResult {
  const runBuild = Boolean(manifest.build?.trim());
  const runCheck = Boolean(manifest.check?.trim());
  const allGoals = manifest.goals ?? [];
  const visibleGoals = opts?.includeHidden ? allGoals : allGoals.filter((g) => g.hidden !== true);

  const visibleIds = new Set(visibleGoals.map((g) => g.id));
  const metSet = new Set<string>();
  for (const id of frontierMetGoalIds) {
    if (visibleIds.has(id)) metSet.add(id);
  }

  const reasons: Record<string, GoalSelectionReason> = {};
  const targetedSet = new Set<string>();
  const targetedGoalIds: string[] = [];

  if (opts?.forceAll) {
    for (const g of visibleGoals) {
      targetedSet.add(g.id);
      targetedGoalIds.push(g.id);
      reasons[g.id] = "validation_all";
    }
    return {
      runBuild,
      runCheck,
      targetedGoalIds,
      regressionGoalIds: [],
      selectedGoalIds: targetedGoalIds,
      carriedForward: [],
      reasons,
      globalTriggerMatched: false,
      fullRegressionFallback: true,
    };
  }

  if (targetGoalIds && targetGoalIds.length > 0) {
    const reqSet = new Set(targetGoalIds);
    for (const g of visibleGoals) {
      if (reqSet.has(g.id)) {
        targetedSet.add(g.id);
        targetedGoalIds.push(g.id);
        reasons[g.id] = "targeted";
      }
    }
  } else {
    for (const g of visibleGoals) {
      if (!metSet.has(g.id)) {
        targetedSet.add(g.id);
        targetedGoalIds.push(g.id);
        reasons[g.id] = "unmet_default";
      }
    }
  }

  const metCandidates = visibleGoals.filter((g) => metSet.has(g.id) && !targetedSet.has(g.id));
  const normChanged = (changedFiles ?? []).map(normalizeRelPath).filter(Boolean);
  const triggers = manifest.globalTriggerPaths?.length
    ? manifest.globalTriggerPaths
    : DEFAULT_GLOBAL_TRIGGER_PATHS;

  const globalTriggerMatched =
    normChanged.length > 0 &&
    normChanged.some((f) => triggers.some((pat) => matchSafeGlob(pat, f)));

  const validationAll = manifest.goalValidation === "all";
  const unknownChanged = normChanged.length === 0;
  const fullRegressionFallback = validationAll || unknownChanged || globalTriggerMatched;

  const regressionSet = new Set<string>();
  const regressionGoalIds: string[] = [];
  const carriedForward: CarriedForwardGoal[] = [];

  for (const g of metCandidates) {
    if (validationAll) {
      regressionSet.add(g.id);
      regressionGoalIds.push(g.id);
      reasons[g.id] = "validation_all";
      continue;
    }
    if (unknownChanged) {
      regressionSet.add(g.id);
      regressionGoalIds.push(g.id);
      reasons[g.id] = "changed_files_unknown";
      continue;
    }
    if (globalTriggerMatched) {
      regressionSet.add(g.id);
      regressionGoalIds.push(g.id);
      reasons[g.id] = "global_trigger";
      continue;
    }
    if (g.watchPaths && g.watchPaths.length > 0) {
      const hit = normChanged.some((f) => g.watchPaths?.some((wp) => matchSafeGlob(wp, f)));
      if (hit) {
        regressionSet.add(g.id);
        regressionGoalIds.push(g.id);
        reasons[g.id] = "watch_paths_match";
      } else {
        carriedForward.push({
          goalId: g.id,
          status: "carried_forward",
          reason: "unaffected_by_diff",
          ...(opts?.carriedFromAttemptId !== undefined
            ? { carriedFromAttemptId: opts.carriedFromAttemptId }
            : {}),
        });
      }
      continue;
    }

    const cmdHints = extractCommandPathHints(g.run);
    const footprintHints = (goalFootprints?.[g.id] ?? []).map(normalizeRelPath).filter(Boolean);
    const combinedHints = [...new Set([...cmdHints, ...footprintHints])];
    if (combinedHints.length === 0) {
      regressionSet.add(g.id);
      regressionGoalIds.push(g.id);
      reasons[g.id] = "conservative_fallback";
      continue;
    }
    const hit = normChanged.some((f) => combinedHints.some((h) => fileMatchesHint(f, h)));
    if (hit) {
      regressionSet.add(g.id);
      regressionGoalIds.push(g.id);
      reasons[g.id] = "command_or_footprint_match";
    } else {
      carriedForward.push({
        goalId: g.id,
        status: "carried_forward",
        reason: "unaffected_by_diff",
        ...(opts?.carriedFromAttemptId !== undefined
          ? { carriedFromAttemptId: opts.carriedFromAttemptId }
          : {}),
      });
    }
  }

  const selectedGoalIds = visibleGoals
    .filter((g) => targetedSet.has(g.id) || regressionSet.has(g.id))
    .map((g) => g.id);

  return {
    runBuild,
    runCheck,
    targetedGoalIds,
    regressionGoalIds,
    selectedGoalIds,
    carriedForward,
    reasons,
    globalTriggerMatched,
    fullRegressionFallback,
  };
}

export type GoalLaneSelectionGoal = R<{
  id: string;
  run?: string;
  dependsOn?: Strs;
  hidden?: boolean;
  review?: boolean;
}>;

export type SelectNextGoalForLaneInput = R<{
  goals: readonly GoalLaneSelectionGoal[];
  metGoalIds: Strs;
  laneId: string;
  activeLaneGoals: Readonly<Record<string, string>>;
  blockedGoalIds?: Strs;
  preferredGoalIds?: Strs;
  /**
   * When `false` (e.g. `frontierStage !== "pass"`), `review: true` goals remain selectable for
   * review refinement once all deterministic public goals are met even if already in `metGoalIds`.
   */
  reviewCleared?: boolean;
}>;

export type SelectNextGoalForLaneResult = R<{
  goalId: string;
  competing: boolean;
  readyGoalIds: Strs;
}>;

/**
 * Pure Sans-I/O single-goal lane selector (REQ-113, REQ-169):
 * - Excludes met, `hidden: true`, and `blockedGoalIds` goals (except unreviewed `review: true`
 *   goals when all deterministic public goals are met and `reviewCleared === false`).
 * - Defers empty-run review-only goals (`review: true` without a deterministic `run` command)
 *   until all deterministic public goals are met; deterministic+review goals schedule normally
 *   so arbitrary `dependsOn` DAGs never deadlock.
 * - Enforces prerequisite ordering (`dependsOn ⊆ metGoalIds`).
 * - Prefers unclaimed `preferredGoalIds`, then first unclaimed eligible goal (`competing: false`),
 *   falling back to `competing: true` only when every eligible goal is already claimed by other lanes.
 */
export function selectNextGoalForLane(
  input: SelectNextGoalForLaneInput,
): SelectNextGoalForLaneResult | null {
  const metSet = new Set(input.metGoalIds);
  const blockedSet = new Set(input.blockedGoalIds ?? []);
  const publicGoals = input.goals.filter((g) => g.hidden !== true);
  const isEmptyReviewOnly = (g: GoalLaneSelectionGoal): boolean =>
    g.review === true && (g.run === undefined || g.run.trim().length === 0);
  const allDetPublicMet = publicGoals
    .filter((g) => !isEmptyReviewOnly(g))
    .every((g) => metSet.has(g.id));
  const needsReviewRefinement = allDetPublicMet && input.reviewCleared === false;

  const readyGoalIds: string[] = [];
  for (const g of publicGoals) {
    if (blockedSet.has(g.id)) continue;
    const alreadyMet = metSet.has(g.id);
    if (alreadyMet && !(needsReviewRefinement && g.review === true)) continue;
    if (isEmptyReviewOnly(g) && !allDetPublicMet) continue;
    const depsOk = (g.dependsOn ?? []).every((depId) => metSet.has(depId));
    if (!depsOk) continue;
    readyGoalIds.push(g.id);
  }
  if (readyGoalIds.length === 0) return null;

  const readySet = new Set(readyGoalIds);
  const claimedByOtherLanes = new Set<string>();
  for (const [otherLaneId, assignedGoalId] of Object.entries(input.activeLaneGoals)) {
    if (otherLaneId !== input.laneId && assignedGoalId) {
      claimedByOtherLanes.add(assignedGoalId);
    }
  }

  for (const prefId of input.preferredGoalIds ?? []) {
    if (readySet.has(prefId) && !claimedByOtherLanes.has(prefId)) {
      return { goalId: prefId, competing: false, readyGoalIds };
    }
  }
  for (const gid of readyGoalIds) {
    if (!claimedByOtherLanes.has(gid)) {
      return { goalId: gid, competing: false, readyGoalIds };
    }
  }
  for (const prefId of input.preferredGoalIds ?? []) {
    if (readySet.has(prefId)) {
      return { goalId: prefId, competing: true, readyGoalIds };
    }
  }
  const fallback = readyGoalIds[0];
  return fallback !== undefined ? { goalId: fallback, competing: true, readyGoalIds } : null;
}

export type WatchPathSkipInput = R<{
  watchPaths?: Strs;
  changedFiles?: Strs;
  baseStepPassed: boolean;
  cleanRoom?: boolean;
}>;

/**
 * Pure Sans-I/O opt-in `buildWatchPaths` / `checkWatchPaths` guard (REQ-114):
 * - ALWAYS returns `false` when `cleanRoom === true` (final promotion unconditionally runs full build + check).
 * - ALWAYS returns `false` when `watchPaths` is omitted/empty, `baseStepPassed !== true`,
 *   `changedFiles` is empty/unknown, or ANY changed file matches a watch path glob.
 */
export function shouldSkipBuildOrCheckByWatchPaths(input: WatchPathSkipInput): boolean {
  if (input.cleanRoom === true) return false;
  if (!input.watchPaths || input.watchPaths.length === 0) return false;
  if (input.baseStepPassed !== true) return false;
  const normChanged = (input.changedFiles ?? []).map(normalizeRelPath).filter(Boolean);
  if (normChanged.length === 0) return false;
  const watchPaths = input.watchPaths;
  return !normChanged.some((file) => watchPaths.some((pat) => matchSafeGlob(pat, file)));
}
