import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isPathBlockedByRuntime,
  parseCampaignYaml,
  selectGoalsForAttempt,
  selectNextGoalForLane,
  shouldSkipBuildOrCheckByWatchPaths,
} from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import type { ActorRef } from "@thermite/core/policy";
import { DEFAULT_STALL_MS } from "@thermite/harness-libfx";
import type { ControlRecord } from "../record/index.ts";
import {
  checkpointWorktreeToRef,
  computeWorktreeTreeState,
  isInsideRoot,
  matchesEditablePaths,
  rebaseWorktreeOntoCommit,
  resetWorktreeToCommit,
  runAttemptRefName,
  runShelvedWipRefName,
  runWipDraftRefName,
  runWipPreviewRefName,
  shelveWorktreeToRef,
  snapshotWorktreeToRef,
  type WorktreeManager,
} from "../walls/index.ts";
import {
  extractSafeManifestMeta,
  type GetAgentExtensionApprovalsFn,
  type GetCampaignExtensionsFn,
  type IsOfflineModeFn,
  resolveSessionAgentExtensions,
} from "./agent-extensions.ts";
import { sanitizeJobStepResults } from "./diagnostics.ts";
import {
  createJudgeGeneratorModelCaller,
  extractPublicMetrics,
  findEnabledHiddenInputGenerators,
  type JudgeGeneratorModelCaller,
  runDynamicHiddenStage,
} from "./dynamic-hidden.ts";
import {
  evaluateGuards,
  type GoalCheckOutcome,
  type JudgeEvalExtras,
  type ResearchVerdictDetails,
  STATISTICAL_JUDGE_ID,
} from "./judge.ts";
import * as Res from "./research.ts";
import {
  createSessionContextTracker,
  type PriorSessionCompactionState,
  type SessionRotateReason,
} from "./session-context-health.ts";
import {
  computeHillClimbLooks,
  evaluateBlock2OffRamp,
  evaluateDeterministicPair,
  evaluatePairedBlocks,
  type ScoreDirection,
  type ScoreScale,
} from "./stats.ts";

type R<T> = Readonly<T>;
type Strs = readonly string[];
type Obj = Record<string, unknown>;
export type BlockOrder = "AB" | "BA";
export type ThresholdOp = "<" | "<=" | ">" | ">=" | "==";

/**
 * Returns true only when a run explicitly opted into automatic stall-pause limits
 * (`goalStallLimit >= 1` or `identicalBuildLimit >= 1`). In default autonomous mode
 * this is false, so workers do not get an `escalate_blocker` self-bail escape hatch.
 */
export function hasExplicitStallPauseLimit(config?: M.RunConfig): boolean {
  return (
    (config?.goalStallLimit !== undefined &&
      Number.isFinite(config.goalStallLimit) &&
      Math.trunc(config.goalStallLimit) >= 1) ||
    (config?.identicalBuildLimit !== undefined &&
      Number.isFinite(config.identicalBuildLimit) &&
      Math.trunc(config.identicalBuildLimit) >= 1)
  );
}

/**
 * Decision 2A (REQ-171): Reviewer blocks promotion ONLY on `gaming` or `medium`/`high`/`critical`
 * in-scope `defect` (or unrated `defect`). `clean`, `note`, and `low`-severity `defect` stay advisory.
 */
export class ControlShutdownDetachError extends Error {
  readonly jobId: string;
  constructor(jobId: string) {
    super(`Detached durable job "${jobId}" during graceful Control shutdown.`);
    this.name = "ControlShutdownDetachError";
    this.jobId = jobId;
  }
}

export function isReviewerFindingApproved(finding: M.AuditFinding | undefined): boolean {
  if (!finding) return false;
  if (finding.kind === "clean" || finding.kind === "note") return true;
  if (finding.kind === "defect" && finding.severity === "low") return true;
  return false;
}
type Role = "baseline" | "candidate" | "held_out" | "goal_check" | "rejudge" | "worker_preview";
type JC1 = { snapshotDir?: string; worktreeDir?: string; commitRef?: string; role?: Role };
type JC2 = { blockOrder?: BlockOrder; blockIndex?: number; goalId?: string; command?: string };
type JC3 = {
  caseName?: string;
  rejudgeOf?: string;
  steps?: readonly M.JobStepSpec[];
  runtime?: M.CampaignRuntimeSpec;
  timeoutMs?: number;
  executionRole?: M.ExecutionRole;
  cleanRoom?: boolean;
  includeHidden?: boolean;
  hiddenFiles?: readonly M.JobHiddenFileSpec[];
  resourceLease?: M.ResourceLease;
  runSignal?: AbortSignal;
  rawCommand?: boolean;
  captureOutput?: boolean;
  skipBuild?: boolean;
  skipCheck?: boolean;
  /** Pin execution to the passed `machineId` (e.g. Hill-Climb paired AB/BA series or rejudge). */
  pinMachine?: boolean;
  /** Placeholder jobId (e.g. `rejudge:*`) to ignore in admission/concurrency counts. */
  excludeJobId?: string;
};
export type JobRunContext = R<JC1 & JC2 & JC3>;
type JR1 = { outcome: M.JobOutcome; errorHash?: string; error?: string; metrics?: M.MetricSamples };
type JR2 = {
  artifactsDigest?: string;
  passed?: boolean;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly M.JobStepResult[];
  exitCode?: number;
  durationMs?: number;
  output?: string;
  truncated?: boolean;
  uploadedArtifacts?: readonly M.UploadedAttemptArtifact[];
  artifactWarnings?: readonly string[];
  hiddenFeedbackCategory?: string;
};
export type JobRunResult = R<JR1 & JR2>;
export type JobRunner = (job: M.JobSpec, ctx: JobRunContext) => Promise<JobRunResult>;
export type AdvisorEffect = Extract<M.Effect, { readonly kind: "trigger_advisor" }>;
type AdvOut = {
  finding?: M.AuditFinding;
  directives?: readonly M.ScopedDirective[];
  answerGrade?: M.AnswerGrade;
  sessionId?: string;
  sessionIds?: readonly string[];
  skipped?: boolean;
  skipReason?: string;
};
export type AdvisorOutput = R<AdvOut>;
type AdvRet = AdvisorOutput | null | undefined;
export type AdvisorHandler = (
  ef: AdvisorEffect,
  s: M.ControlState,
  signal?: AbortSignal,
) => Promise<AdvRet> | AdvRet;
type MC1 = { model: P.HarnessSessionSpec["model"]; provider: P.HarnessSessionSpec["provider"] };
type MC2 = {
  credentials: P.HarnessSessionSpec["credentials"];
  onCredentials?: P.HarnessSessionSpec["onCredentials"];
  refreshLock?: P.HarnessSessionSpec["refreshLock"];
  limits?: P.TurnLimits;
};
export type HarnessModelConfig = R<MC1 & MC2>;
type MR1 = {
  runId: string;
  role: M.ModelRole;
  laneId?: string;
  attemptId: string;
  specOverride?: M.ModelSpec;
};
export type ModelResolveRequest = R<MR1>;
type RAM = { config: HarnessModelConfig; provenance: M.AttemptModelProvenance };
export type ResolvedAttemptModel = R<RAM>;
type MRes = Promise<ResolvedAttemptModel> | ResolvedAttemptModel;
export type ModelConfigResolver = (req: ModelResolveRequest) => MRes;
export type EngineKbRole = M.ModelRole | M.AdvisorRole | "combiner";
export type EngineKbContext = R<{
  run: M.RunState;
  role: EngineKbRole;
  laneId?: string;
  attemptId?: string;
}>;
export type EngineKbToolsFn = (
  ctx: EngineKbContext,
) => Promise<readonly P.HarnessTool[]> | readonly P.HarnessTool[];
export type EngineKbBriefFn = (
  ctx: EngineKbContext,
) => Promise<string | undefined> | string | undefined;
export type RecordVerdictHookInput = R<{
  runId: string;
  attemptId: string;
  laneId?: string;
  verdict: M.Verdict;
  promoted: boolean;
  held: boolean;
  rejudgeOf?: string;
}>;
export type RecordAdvisorHookInput = R<{
  runId: string;
  role: M.AdvisorRole;
  targetId?: string;
  reason: string;
  finding?: M.AuditFinding;
  directives?: readonly M.ScopedDirective[];
}>;
export type RecordResearchHookInput = R<{
  runId: string;
  attemptId: string;
  topic: string;
  archived: readonly Res.ArchivedSource[];
  verifiedCitations: readonly Res.VerifiedCitation[];
  report: ReturnType<typeof Res.synthesizeResearchReport>;
  verdict: M.Verdict;
}>;
export type ActiveHarnessSessionEntry = R<{
  runId: string;
  sessionId: string;
  laneId?: string;
  role: P.HarnessSessionSpec["role"];
  attemptId?: string;
  session: P.HarnessSession;
}>;
export type PendingSteer = R<{
  data: string;
  actor: string;
  atMs: number;
  laneId?: string;
}>;
export type SteerDelivery = "live" | "queued";
export type SteerRunInput = R<{
  runId: string;
  laneId?: string;
  data: string;
  actor: string;
  runStatus: M.RunStatus;
  knownLaneIds?: readonly string[];
  nowMs?: number;
}>;
export type SteerRunResult = R<{
  delivery: SteerDelivery;
  liveCount: number;
  queued: boolean;
}>;
type InternalPendingSteer = {
  data: string;
  actor: string;
  atMs: number;
  laneId?: string;
  deliveredLaneIds: Set<string>;
};
const MAX_PENDING_STEERS_PER_RUN = 32;
const NON_WORKER_STEER_ROLES: ReadonlySet<string> = new Set([
  "advisor",
  "teacher",
  "reviewer",
  "auditor",
  "combiner",
  "bootstrap",
  "planner",
  "judge_generator",
]);

function isNonWorkerSteerRole(role: string | undefined): boolean {
  return role !== undefined && NON_WORKER_STEER_ROLES.has(role);
}

export class RunSteeringRegistry {
  readonly #sessionsByRun = new Map<string, Map<string, ActiveHarnessSessionEntry>>();
  readonly #pendingByRun = new Map<string, InternalPendingSteer[]>();
  readonly #knownLanesByRun = new Map<string, Set<string>>();

  #rememberLane(runId: string, laneId?: string): void {
    const clean = laneId?.trim();
    if (!clean) return;
    let set = this.#knownLanesByRun.get(runId);
    if (!set) {
      set = new Set();
      this.#knownLanesByRun.set(runId, set);
    }
    set.add(clean);
  }

  #enqueue(runId: string, item: InternalPendingSteer): void {
    let list = this.#pendingByRun.get(runId);
    if (!list) {
      list = [];
      this.#pendingByRun.set(runId, list);
    }
    list.push(item);
    if (list.length > MAX_PENDING_STEERS_PER_RUN) {
      list.splice(0, list.length - MAX_PENDING_STEERS_PER_RUN);
    }
  }

  registerSession(entry: ActiveHarnessSessionEntry): void {
    let map = this.#sessionsByRun.get(entry.runId);
    if (!map) {
      map = new Map();
      this.#sessionsByRun.set(entry.runId, map);
    }
    map.set(entry.sessionId, entry);
    if (entry.laneId && !isNonWorkerSteerRole(entry.role)) {
      this.#rememberLane(entry.runId, entry.laneId);
    }
  }

  unregisterSession(runId: string, sessionId: string): void {
    const map = this.#sessionsByRun.get(runId);
    if (!map) return;
    map.delete(sessionId);
    if (map.size === 0) this.#sessionsByRun.delete(runId);
  }

  listActiveSessions(runId: string): readonly ActiveHarnessSessionEntry[] {
    return [...(this.#sessionsByRun.get(runId)?.values() ?? [])];
  }

  peekPendingSteers(runId: string): readonly PendingSteer[] {
    return (this.#pendingByRun.get(runId) ?? []).map((item) => ({
      data: item.data,
      actor: item.actor,
      atMs: item.atMs,
      ...(item.laneId !== undefined ? { laneId: item.laneId } : {}),
    }));
  }

  queuePendingSteer(
    runId: string,
    input: {
      readonly data: string;
      readonly laneId?: string;
      readonly actor?: ActorRef | string;
      readonly atMs?: number;
    },
  ): void {
    const targetLane = input.laneId?.trim() || undefined;
    const actorStr =
      typeof input.actor === "string" ? input.actor : (input.actor?.principalId ?? "operator");
    this.#enqueue(runId, {
      data: input.data,
      actor: actorStr,
      atMs: input.atMs ?? Date.now(),
      ...(targetLane !== undefined ? { laneId: targetLane } : {}),
      deliveredLaneIds: new Set(),
    });
  }

  async steer(input: SteerRunInput): Promise<SteerRunResult> {
    if (input.runStatus === "completed" || input.runStatus === "closed") {
      throw new ThermiteError(
        "CONFLICT",
        `Run "${input.runId}" is ${input.runStatus} and cannot receive steering input.`,
      );
    }
    for (const lid of input.knownLaneIds ?? []) {
      if (!isNonWorkerSteerRole(lid)) this.#rememberLane(input.runId, lid);
    }
    const targetLane = input.laneId?.trim() || undefined;
    const atMs = input.nowMs ?? Date.now();

    if (input.runStatus !== "running") {
      this.#enqueue(input.runId, {
        data: input.data,
        actor: input.actor,
        atMs,
        ...(targetLane !== undefined ? { laneId: targetLane } : {}),
        deliveredLaneIds: new Set(),
      });
      return { delivery: "queued", liveCount: 0, queued: true };
    }

    const activeAll = this.listActiveSessions(input.runId);
    if (targetLane !== undefined) {
      const targets = activeAll.filter(
        (s) => !isNonWorkerSteerRole(s.role) && s.laneId === targetLane,
      );
      if (isNonWorkerSteerRole(targetLane) && targets.length === 0) {
        return { delivery: "queued", liveCount: 0, queued: false };
      }
      let deliveredAny = false;
      let liveCount = 0;
      for (const entry of targets) {
        try {
          const res = await entry.session.steer(input.data);
          deliveredAny = true;
          if (res.mode === "live") liveCount += 1;
        } catch {
          // Session closed or failed mid-steer; fall back to queueing if no active target succeeded.
        }
      }
      if (!deliveredAny) {
        this.#enqueue(input.runId, {
          data: input.data,
          actor: input.actor,
          atMs,
          laneId: targetLane,
          deliveredLaneIds: new Set(),
        });
        return { delivery: "queued", liveCount: 0, queued: true };
      }
      return { delivery: liveCount > 0 ? "live" : "queued", liveCount, queued: liveCount === 0 };
    }

    // "All lanes" broadcast: steer every active worker/research lane live and queue 1 turn for idle lanes.
    const activeLanes = activeAll.filter((s) => !isNonWorkerSteerRole(s.role));
    const deliveredLanes = new Set<string>();
    let liveCount = 0;
    let deliveredAnyCount = 0;
    const settled = await Promise.allSettled(
      activeLanes.map(async (entry) => ({ entry, res: await entry.session.steer(input.data) })),
    );
    for (const r of settled) {
      if (r.status !== "fulfilled") continue;
      deliveredAnyCount += 1;
      if (r.value.entry.laneId) deliveredLanes.add(r.value.entry.laneId);
      if (r.value.res.mode === "live") liveCount += 1;
    }

    const known = new Set<string>(this.#knownLanesByRun.get(input.runId) ?? []);
    for (const entry of activeLanes) {
      if (entry.laneId) known.add(entry.laneId);
    }
    const idleLanes = [...known].filter((lid) => !deliveredLanes.has(lid));
    let queued = false;
    if (idleLanes.length > 0) {
      for (const lid of idleLanes) {
        this.#enqueue(input.runId, {
          data: input.data,
          actor: input.actor,
          atMs,
          laneId: lid,
          deliveredLaneIds: new Set(),
        });
      }
      queued = true;
    } else if (deliveredAnyCount === 0) {
      this.#enqueue(input.runId, {
        data: input.data,
        actor: input.actor,
        atMs,
        deliveredLaneIds: new Set(),
      });
      queued = true;
    }
    return { delivery: liveCount > 0 ? "live" : "queued", liveCount, queued };
  }

  consumePendingSteers(runId: string, laneId?: string): PendingSteer[] {
    const queue = this.#pendingByRun.get(runId);
    if (!queue?.length) return [];
    const key = laneId?.trim() || "default";
    const known = this.#knownLanesByRun.get(runId);
    const consumed: PendingSteer[] = [];
    const remaining: InternalPendingSteer[] = [];
    for (const item of queue) {
      if (item.laneId !== undefined) {
        if (laneId !== undefined && item.laneId === laneId) {
          consumed.push({
            data: item.data,
            actor: item.actor,
            atMs: item.atMs,
            laneId: item.laneId,
          });
        } else {
          remaining.push(item);
        }
        continue;
      }
      if (!item.deliveredLaneIds.has(key)) {
        consumed.push({ data: item.data, actor: item.actor, atMs: item.atMs });
        item.deliveredLaneIds.add(key);
      }
      const hasUnreachedKnownLane =
        known !== undefined &&
        known.size > 0 &&
        [...known].some((lid) => !item.deliveredLaneIds.has(lid));
      if (hasUnreachedKnownLane) remaining.push(item);
    }
    if (remaining.length > 0) this.#pendingByRun.set(runId, remaining);
    else this.#pendingByRun.delete(runId);
    return consumed;
  }

  requeuePendingSteers(runId: string, steers: readonly PendingSteer[]): void {
    if (!steers.length) return;
    const existing = this.#pendingByRun.get(runId) ?? [];
    const restored: InternalPendingSteer[] = steers.map((s) => ({
      data: s.data,
      actor: s.actor,
      atMs: s.atMs,
      ...(s.laneId !== undefined ? { laneId: s.laneId } : {}),
      deliveredLaneIds: new Set(),
    }));
    const merged = [...restored, ...existing];
    if (merged.length > MAX_PENDING_STEERS_PER_RUN) {
      merged.splice(0, merged.length - MAX_PENDING_STEERS_PER_RUN);
    }
    this.#pendingByRun.set(runId, merged);
  }

  clearRun(runId: string): void {
    this.#sessionsByRun.delete(runId);
    this.#pendingByRun.delete(runId);
    this.#knownLanesByRun.delete(runId);
  }

  clearAll(): void {
    this.#sessionsByRun.clear();
    this.#pendingByRun.clear();
    this.#knownLanesByRun.clear();
  }
}

function appendPendingSteers(baseInstr: string, steers: readonly PendingSteer[]): string {
  if (!steers.length) return baseInstr;
  const lines = steers.map((s) => `- ${s.data.trim()}`);
  const block = `Operator Steering (for this turn only):\n${lines.join("\n")}`;
  return baseInstr ? `${baseInstr.trimEnd()}\n\n${block}` : block;
}

type D1 = { record: ControlRecord; pluginHost: P.PluginHost; harness: P.HarnessPlugin };
type D2 = { wall: P.WallPlugin; worktrees: WorktreeManager; runJob: JobRunner };
type MCfg = HarnessModelConfig | ModelConfigResolver;
type D3 = {
  modelConfig: MCfg;
  scratchRoot: string;
  onAdvisor?: AdvisorHandler;
  onGitSync?: (ef: Extract<M.Effect, { kind: "sync_git" }>, state: M.ControlState) => Promise<void>;
};
type D4 = {
  actor?: ActorRef;
  now?: () => number;
  judgeId?: string;
  runSignal?: AbortSignal;
  previewReconnectGraceMs?: number;
  drainGraceMs?: number;
};
type TurnSigFn = (runId: string, laneId?: string) => AbortSignal | undefined;
export type JudgeCandidate = R<{
  machineId: string;
  deviceIds: readonly string[];
  resourceLease?: M.ResourceLease;
  poolId?: string;
  warmCache?: boolean;
}>;
export type ResolveJudgeCandidates = (
  req: R<{
    runId: string;
    laneId: string;
    executionRole: "judge" | "clean_room";
    cleanRoom?: boolean;
    preferredMachineId?: string;
    excludeJobId?: string;
  }>,
) => readonly JudgeCandidate[];
export type JudgeWaitEntry = R<{
  machineId: string;
  deviceIds: readonly string[];
  poolId?: string;
  cpusetOnly: boolean;
}>;
export type PendingJudgeWaitsMap = Map<symbol, readonly JudgeWaitEntry[]>;
type D5 = {
  getTurnSignal?: TurnSigFn;
  onTurnDone?: (runId: string, laneId?: string, signal?: AbortSignal) => void;
  steering?: RunSteeringRegistry;
  effectsManagedByRecord?: boolean;
  awaitPendingAudit?: (runId: string, attemptId: string) => Promise<void>;
  awaitPendingAdvisor?: (runId: string, role: M.AdvisorRole, targetId: string) => Promise<void>;
  resolveJudgeCandidates?: ResolveJudgeCandidates;
  pendingJudgeWaits?: PendingJudgeWaitsMap;
};
export type ReadAttemptDiffInput = R<{
  runId: string;
  attemptId: string;
  compareTo?: "parent" | "epoch_base";
}>;
export type ReadAttemptLogsInput = R<{
  runId: string;
  attemptId: string;
  stepId?: string;
  stream?: "stdout" | "stderr";
  tailLines?: number;
  excludeHiddenSteps?: boolean;
}>;
export type EngineAuditEntry = R<{
  action: string;
  capability: string;
  principalId: string;
  principalKind: string;
  grantId?: string | null;
  ok: boolean;
  errorCode?: string | null;
  scope?: Readonly<Record<string, unknown>>;
}>;
export type SubmitNotReadyReasonCode =
  | "NO_CHANGES"
  | "OUT_OF_SCOPE_FILES"
  | "STALE_OR_MISSING_PREVIEW"
  | "TARGET_MISMATCH"
  | "PREVIEW_BUILD_OR_CHECK_FAILED"
  | "CHECK_NOT_VERIFIED"
  | "TARGET_GOAL_FAILED"
  | "PREVIEW_METRIC_OR_GUARD_FAILED"
  | "WORKER_REGRESSION"
  | "REBASE_CONFLICT"
  | "POST_REBASE_PREVIEW_FAILED"
  | "GOAL_ALREADY_MET_BY_FRONTIER";
export type SubmitNotReady = R<{
  ok: false;
  code: "NOT_READY";
  reasonCode: SubmitNotReadyReasonCode;
  detail: string;
  nextAction: string;
  meta?: Readonly<Record<string, unknown>>;
}>;
type D6 = {
  kbToolsForRole?: EngineKbToolsFn;
  kbBriefForRole?: EngineKbBriefFn;
  onRecordVerdict?: (input: RecordVerdictHookInput) => Promise<void> | void;
  onRecordAdvisor?: (input: RecordAdvisorHookInput) => Promise<void> | void;
  onRecordResearch?: (input: RecordResearchHookInput) => Promise<void> | void;
  readAttemptDiff?: (input: ReadAttemptDiffInput) => Promise<unknown>;
  readAttemptLogs?: (input: ReadAttemptLogsInput) => Promise<unknown>;
  recordAudit?: (entry: EngineAuditEntry) => Promise<void> | void;
  getAgentExtensionApprovals?: GetAgentExtensionApprovalsFn;
  isOfflineMode?: IsOfflineModeFn;
  getCampaignExtensions?: GetCampaignExtensionsFn;
  listAttemptArtifacts?: (
    runId: string,
    attemptId: string,
  ) => Promise<readonly P.HiddenInputPublicArtifact[]>;
  callJudgeGeneratorModel?: JudgeGeneratorModelCaller;
};
export type CampaignEngineDeps = R<D1 & D2 & D3 & D4 & D5 & D6>;
type TB1 = { runId: string; laneId: string; attemptId: string; repoId: string; baseRef?: string };
type TB2 = { parentId?: string; machineId: string; deviceIds?: Strs; editablePaths?: Strs };
type TB3 = { instructions: string; prompt: string; commitMessage?: string; judgeId?: string };
type EpochProv = {
  campaignRevision?: number;
  judgeEpoch?: number;
  judgeDigest?: string;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
};
type TrialBase = TB1 &
  TB2 &
  TB3 &
  EpochProv & {
    turnSignal?: AbortSignal;
    runSignal?: AbortSignal;
    specOverride?: M.ModelSpec;
    runtime?: M.CampaignRuntimeSpec;
    timeoutMs?: number;
    ideaId?: string;
    ideaClaimToken?: number;
    targetGoalIds?: Strs;
    frontierGeneration?: number;
    forceBase?: boolean;
    sessionId?: string;
    resumeSession?: boolean;
    enableWorkerPreview?: boolean;
    hasWorkerPreviewDevice?: boolean;
    workerDeviceLabel?: string;
    judgeDeviceLabel?: string;
    build?: string;
    check?: string;
    buildWatchPaths?: Strs;
    checkWatchPaths?: Strs;
    scoreMetric?: string;
    asyncJudge?: boolean;
    visibleCases?: Strs;
    resourceLease?: M.ResourceLease;
    workerPreviewLease?: M.ResourceLease;
    workerPreviewMachineId?: string;
    campaignExtensions?: P.CampaignExtensions;
    heldOutCases?: Strs;
    hasHiddenJudge?: boolean;
    priorSessionCompaction?: PriorSessionCompactionState;
  };
type MS1 = {
  snapshotDir: string;
  direction?: ScoreDirection;
  scale?: ScoreScale;
  deterministic?: boolean;
  minEffect?: number;
  equivalenceBand?: number;
  baselinePrimary?: number;
  baselineExtras?: R<Record<string, number>>;
};
type MSpec = MS1 & {
  blocks?: number;
  maxBlocks?: number;
  scoreMetric?: string;
  heldOutCases?: Strs;
  hasHiddenJudge?: boolean;
  hiddenFeedback?: "binary" | "category";
  guards?: readonly M.GuardMetric[];
  secondaryMetrics?: readonly M.MetricSpec[];
  tertiaryMetrics?: readonly M.MetricSpec[];
  informationalMetrics?: readonly M.MetricSpec[];
  runtime?: M.CampaignRuntimeSpec;
  timeoutMs?: number;
  resourceLease?: M.ResourceLease;
};
export type HillClimbAttemptRequest = R<TrialBase & MSpec>;
type RJ1 = { runId: string; attemptId: string; reason: string; baselineCommitRef?: string };
export type RejudgeAttemptRequest = R<
  RJ1 & MSpec & EpochProv & { actor?: ActorRef; judgeId?: string }
>;
type GC1 = { id: string; run: string; metric?: string; op?: ThresholdOp };
export type GoalCheckSpec = R<
  GC1 & {
    value?: number;
    review?: boolean;
    hidden?: boolean;
    dependsOn?: Strs;
    watchPaths?: Strs;
    timeoutMs?: number;
    continueOnFail?: boolean;
  }
>;
type GA1 = {
  snapshotDir?: string;
  goals: readonly GoalCheckSpec[];
  guards?: readonly M.GuardMetric[];
  reviewPanel?: boolean;
  build?: string;
  check?: string;
  goalValidation?: "affected" | "all";
  globalTriggerPaths?: Strs;
  hiddenFeedback?: "binary" | "category";
};
export type GoalAttemptRequest = R<TrialBase & GA1>;
type RP1 = { hypothesisId: string; decision: M.ResearchDecision; certainty: M.Certainty };
type RP2 = { summary: string; citations?: readonly Res.ResearchCitation[] };
export type ResearchRoundPlan = R<RP1 & RP2>;
type RS1 = {
  runId: string;
  topic: string;
  thesis?: string;
  questions: readonly (string | M.ResearchQuestionSpec)[];
  seeds: Strs;
  instructions: string;
};
type RS2 = { prompt: string; rounds: readonly ResearchRoundPlan[] };
type RS3 = {
  fetchOptions?: Res.FetchSeedsOptions;
  preArchivedSeeds?: R<{
    archived: readonly Res.ArchivedSource[];
    blocked: readonly Res.BlockedSeed[];
  }>;
  attemptId?: string;
  laneId?: string;
  turnSignal?: AbortSignal;
  runSignal?: AbortSignal;
  specOverride?: M.ModelSpec;
  campaignExtensions?: P.CampaignExtensions;
  archiveSource?: Res.ResearchArchiveSourceFn;
};
export type ResearchSessionRequest = R<RS1 & RS2 & RS3 & EpochProv & { judgeId?: string }>;
export type ResearchLaneRequest = R<
  {
    runId: string;
    topic: string;
    thesis?: string;
    lane: Res.ResearchLanePlan;
    archived: readonly Res.ArchivedSource[];
    instructions: string;
    maxRounds?: number;
    allowAgentProposedQuestions?: boolean;
    turnSignal?: AbortSignal;
    runSignal?: AbortSignal;
    specOverride?: M.ModelSpec;
    campaignExtensions?: P.CampaignExtensions;
    archiveSource?: Res.ResearchArchiveSourceFn;
    onCitation?: (citation: Res.ResearchCitation, hypothesisId: string) => void;
    shouldStop?: () => Promise<boolean> | boolean;
  } & EpochProv
>;
export type ResearchSynthesisRequest = R<
  {
    runId: string;
    topic: string;
    thesis?: string;
    questions: readonly (string | M.ResearchQuestionSpec)[];
    archived: readonly Res.ArchivedSource[];
    blocked: readonly Res.BlockedSeed[];
    citations: readonly Res.ResearchCitation[];
    instructions?: string;
    attemptId?: string;
    turnSignal?: AbortSignal;
    runSignal?: AbortSignal;
    specOverride?: M.ModelSpec;
    campaignExtensions?: P.CampaignExtensions;
    archiveSource?: Res.ResearchArchiveSourceFn;
    judgeId?: string;
    handoff?: M.CampaignHandoffV1;
    commitFilesToRunRepo?: (
      files: R<Record<string, string>>,
      message: string,
    ) => Promise<string | null>;
  } & EpochProv
>;
type M1 = { runId: string; attemptId: string; laneId: string; machineId: string; deviceIds: Strs };
type MeasureOpts = M1 &
  MSpec & { baselineRef: string; candidateRef: string; rejudgeOf?: string; excludeJobId?: string };
type TR1 = MR1 & {
  sid: string;
  instr: string;
  prompt: string;
  ws?: string;
  resume?: boolean;
  turnId?: string;
  priorSessionCompaction?: PriorSessionCompactionState;
};
type Sigs = { turnSignal?: AbortSignal; runSignal?: AbortSignal };
type TurnReq = TR1 &
  Sigs & { tools: readonly P.HarnessTool[]; preResolvedModel?: ResolvedAttemptModel };
type JobIn = Omit<M.JobSpec, "jobId" | "deadlineAt"> & { customJobId?: string };
type JCtx = P.JudgeEvalContext;
type DispEf = Extract<M.Effect, { kind: "dispatch_job" }>;

const ENGINE_ACTOR: ActorRef = { principalId: "control-engine", principalKind: "operator_token" };
const str = (v: unknown) => (typeof v === "string" ? v : "");
const conflict = (m: string) => new ThermiteError("CONFLICT", m);
const avg = (xs: number[]) => xs.reduce((s, v) => s + v, 0) / xs.length;
const of = (v: unknown) => v as Obj;
async function real(p: string): Promise<string> {
  const abs = path.resolve(p);
  try {
    return await fs.realpath(abs);
  } catch {
    const par = path.dirname(abs);
    return par === abs ? abs : path.join(await real(par), path.basename(abs));
  }
}
const safeSid = (...ps: string[]) =>
  ps
    .join("-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 255);

export function isNonExclusiveFractionalLease(lease?: M.ResourceLease): boolean {
  if (!lease || lease.gpuMilliShare <= 0) return false;
  if (lease.exclusive === true) return false;
  if (lease.isolationMode === "exclusive" || lease.isolationMode === "mig") return false;
  return lease.exclusive === false || lease.gpuMilliShare < M.WHOLE_GPU_MILLI_SHARE;
}

export function hasUnpinnedCpuWorkloadOnMachine(
  state: M.ControlState,
  machineId: string,
  excludeJobId?: string,
  externalLeases?: readonly M.ExternalMachineLease[],
): boolean {
  const machine = state.machines[machineId];
  for (const job of Object.values(state.jobs)) {
    if (job.machineId !== machineId) continue;
    if (job.status !== "running" && job.status !== "cancelling") continue;
    if (excludeJobId && job.jobId === excludeJobId) continue;
    if (M.isControlPlaceholderJobId(job.jobId)) continue;
    const lease = job.resourceLease;
    if (lease) {
      if (lease.gpuMilliShare === 0 && !lease.cpusetCpus) return true;
    } else {
      const usesCpu =
        job.deviceIds.length === 0 ||
        job.deviceIds.some((id) => {
          const dev = machine?.devices.find((d) => d.id === id);
          return dev ? M.canonicalDevicePool(dev.kind) === "cpu" : id.startsWith("cpu");
        });
      if (usesCpu) return true;
    }
  }
  const stateExt = (
    state as M.ControlState & {
      readonly externalLeases?:
        | Readonly<Record<string, M.ExternalMachineLease>>
        | readonly M.ExternalMachineLease[];
    }
  ).externalLeases;
  const extList: M.ExternalMachineLease[] = [
    ...(externalLeases ?? []),
    ...(Array.isArray(stateExt) ? stateExt : stateExt ? Object.values(stateExt) : []),
  ];
  for (const ext of extList) {
    if (ext.machineId !== machineId) continue;
    if (ext.resourceLease.gpuMilliShare === 0 && !ext.resourceLease.cpusetCpus) {
      return true;
    }
  }
  return false;
}

function isDisjointCpuPinnedLease(
  state: M.ControlState,
  machineId: string,
  lease?: M.ResourceLease,
  runId?: string,
): boolean {
  if (!lease || lease.gpuMilliShare > 0) return false;
  if (lease.cpusetCpus !== undefined) return true;
  if (!runId || !lease.poolId) return false;
  const m = state.machines[machineId];
  if (M.getMachineCpuTopology(m)?.cpusetEnforceable !== true) return false;
  const pool = state.runs[runId]?.config.resources?.pools?.find((p) => p.poolId === lease.poolId);
  if (!pool) return false;
  return (
    pool.cpuSet !== undefined ||
    pool.cpuCoreClass === "p_core" ||
    pool.cpuCoreClass === "e_core" ||
    pool.cpuSmtPolicy === "one_thread_per_core"
  );
}

function findUndrainedDevice(
  state: M.ControlState,
  machineId: string,
  deviceIds: Strs,
  lease?: M.ResourceLease,
  runId?: string,
  opts?: Readonly<{
    excludeJobId?: string;
    externalLeases?: readonly M.ExternalMachineLease[];
  }>,
): string | null {
  const m = state.machines[machineId];
  if (!m) return null;
  // Skip strict device drain check for non-exclusive fractional GPU jobs (REQ-097); keep strict drain for exclusive/MIG jobs.
  if (isNonExclusiveFractionalLease(lease)) return null;
  // Skip whole-socket CPU drain check when physical-core isolation is enforced via disjoint cpusetCpus / pinned CPU pools
  // AND no unpinned CPU workload is currently active on the machine.
  if (
    isDisjointCpuPinnedLease(state, machineId, lease, runId) &&
    !hasUnpinnedCpuWorkloadOnMachine(state, machineId, opts?.excludeJobId, opts?.externalLeases)
  ) {
    return null;
  }
  for (const id of deviceIds.length ? deviceIds : m.telemetry.map((t) => t.id)) {
    const tel = m.telemetry.find((t) => t.id === id);
    if (tel && tel.drained === false) return id;
  }
  return null;
}

function hasActiveThermiteWorkloadOnDevice(
  state: M.ControlState,
  machineId: string,
  deviceId: string,
  excludeJobId?: string,
  externalLeases?: readonly M.ExternalMachineLease[],
): boolean {
  if (externalLeases?.length) {
    for (const ext of externalLeases) {
      if (ext.machineId !== machineId) continue;
      const extIds = ext.resourceLease.deviceIds ?? [];
      if (extIds.length === 0 || extIds.includes(deviceId)) return true;
    }
  }
  for (const job of Object.values(state.jobs)) {
    if (
      job.machineId !== machineId ||
      job.status === "finished" ||
      job.jobId === excludeJobId ||
      M.isControlPlaceholderJobId(job.jobId)
    ) {
      continue;
    }
    const jobIds = job.resourceLease?.deviceIds?.length
      ? job.resourceLease.deviceIds
      : job.deviceIds;
    if (jobIds.length === 0 || jobIds.includes(deviceId)) return true;
  }
  const m = state.machines[machineId];
  if (m) {
    for (const activeId of m.activeJobs) {
      if (activeId === excludeJobId || M.isControlPlaceholderJobId(activeId)) continue;
      if (!state.jobs[activeId]) return true;
    }
  }
  return false;
}

function hasActiveThermiteWorkloadOnMachine(
  state: M.ControlState,
  machineId: string,
  excludeJobId?: string,
  externalLeases?: readonly M.ExternalMachineLease[],
): boolean {
  if (externalLeases && externalLeases.length > 0) return true;
  const m = state.machines[machineId];
  if (m?.activeJobs.some((id) => id !== excludeJobId && !M.isControlPlaceholderJobId(id))) {
    return true;
  }
  for (const job of Object.values(state.jobs)) {
    if (
      job.machineId === machineId &&
      job.status !== "finished" &&
      job.jobId !== excludeJobId &&
      !M.isControlPlaceholderJobId(job.jobId)
    ) {
      return true;
    }
  }
  return false;
}

function isExternalUndrainedNow(
  state: M.ControlState,
  machineId: string,
  excludeJobId?: string,
  externalLeases?: readonly M.ExternalMachineLease[],
): boolean {
  if (hasActiveThermiteWorkloadOnMachine(state, machineId, excludeJobId, externalLeases)) {
    return false;
  }
  const m = state.machines[machineId];
  if (!m) return false;
  if ((m.reportedActiveJobs?.length ?? 0) > 0) return false;
  let latestFinishedAt = 0;
  for (const j of Object.values(state.jobs)) {
    if (
      j.machineId === machineId &&
      j.status === "finished" &&
      !M.isControlPlaceholderJobId(j.jobId) &&
      j.finishedAt !== undefined &&
      j.finishedAt > latestFinishedAt
    ) {
      latestFinishedAt = j.finishedAt;
    }
  }
  if (latestFinishedAt > 0 && (m.lastHeartbeatAt ?? 0) < latestFinishedAt) {
    return false;
  }
  return true;
}

export function assertDevicesDrained(
  state: M.ControlState,
  machineId: string,
  deviceIds: Strs,
  lease?: M.ResourceLease,
  runId?: string,
  opts?: Readonly<{
    excludeJobId?: string;
    externalLeases?: readonly M.ExternalMachineLease[];
  }>,
) {
  const m = state.machines[machineId];
  if (!M.isMachineEligible(m)) throw conflict(`Machine "${machineId}" is not eligible`);
  const undrainedId = findUndrainedDevice(state, machineId, deviceIds, lease, runId, opts);
  if (undrainedId !== null) {
    throw conflict(`Device "${undrainedId}" on "${machineId}" not drained`);
  }
}
export function scheduleInterleavedBlocks(count: number): BlockOrder[] {
  if (!Number.isInteger(count) || count < 1)
    throw new ThermiteError("VALIDATION_ERROR", `Block count must be positive: ${count}`);
  return Array.from({ length: count }, (_, i) => (i % 2 === 0 ? "AB" : "BA"));
}
export const MAX_CONTROL_INSTRUCTIONS_BYTES = 60 * 1024;
export const MAX_DIRECTIVES_SECTION_BYTES = 16 * 1024;

export function truncateUtf8Text(
  text: string,
  maxBytes: number,
  suffix = "\n… [truncated]",
): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = suffix ? Buffer.byteLength(suffix, "utf8") : 0;
  const budget = suffixBytes < maxBytes ? maxBytes - suffixBytes : maxBytes;
  let used = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + charBytes > budget) break;
    used += charBytes;
    i += step;
    end = i;
  }
  const head = text.slice(0, end).trimEnd();
  return suffixBytes < maxBytes ? `${head}${suffix}` : head;
}

function capInstructionsHeadTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const rawBytes = Buffer.byteLength(text, "utf8");
  const marker = `\n… [instructions capped at ${maxBytes} UTF-8 bytes; original was ${rawBytes} bytes] …\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const avail = maxBytes - markerBytes;
  if (avail < 128) return truncateUtf8Text(text, maxBytes, "");
  const headBudget = Math.floor(avail * 0.65);
  const tailBudget = Math.max(0, avail - headBudget);
  const head = truncateUtf8Text(text, headBudget, "");
  const buf = Buffer.from(text, "utf8");
  let start = Math.max(0, buf.byteLength - tailBudget);
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start).toString("utf8");
  return `${head}${marker}${tail}`;
}

export function formatBoundedDirectivesSection(
  dirs: readonly M.ScopedDirective[],
  opts?: R<{
    laneId?: string;
    maxBytes?: number;
    header?: string;
    includeMeta?: boolean;
  }>,
): string {
  if (!dirs.length) return "";
  const header = opts?.header ?? "Active Directives:";
  const maxBytes = Math.max(256, opts?.maxBytes ?? MAX_DIRECTIVES_SECTION_BYTES);
  const headerBytes = Buffer.byteLength(`${header}\n`, "utf8");
  const formatRow = (d: M.ScopedDirective) => {
    if (opts?.includeMeta) {
      const src = d.sourceRole ? `, source=${d.sourceRole}` : "";
      const lane = d.laneId ? `, lane=${d.laneId}` : "";
      return `- [${d.id}] (${d.kind}${src}${lane}) ${d.instruction}`;
    }
    const ps = [d.pathPattern && `path=${d.pathPattern}`, d.condition && `when=${d.condition}`];
    const sc = ps.filter(Boolean).join(", ");
    return `- [${d.kind.toUpperCase()}${sc ? ` (${sc})` : ""}] ${d.instruction}`;
  };
  const allRows = dirs.map(formatRow);
  const full = `${header}\n${allRows.join("\n")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;

  // Priority: (1) owner directives in original order, (2) newest lane-scoped directives,
  // (3) newest run-wide non-owner directives. Kept directives render in their original order.
  const laneId = opts?.laneId;
  const indexed = dirs.map((d, idx) => ({ d, idx, row: allRows[idx] ?? "" }));
  const ownerItems = indexed.filter((x) => x.d.sourceRole === "owner");
  const laneItems = indexed
    .filter((x) => x.d.sourceRole !== "owner" && laneId && x.d.laneId === laneId)
    .reverse();
  const otherItems = indexed
    .filter((x) => x.d.sourceRole !== "owner" && (!laneId || x.d.laneId !== laneId))
    .reverse();
  const ordered = [...ownerItems, ...laneItems, ...otherItems];

  const footerReserve = Buffer.byteLength(
    `\n- … (${dirs.length} older directive(s) omitted to stay within prompt budget)`,
    "utf8",
  );
  let used = headerBytes;
  const kept = new Map<number, string>();
  for (const item of ordered) {
    const rowBytes = Buffer.byteLength(item.row, "utf8") + (kept.size > 0 ? 1 : 0);
    const needFooter = kept.size + 1 < dirs.length ? footerReserve : 0;
    if (used + rowBytes + needFooter <= maxBytes) {
      kept.set(item.idx, item.row);
      used += rowBytes;
    }
  }
  if (kept.size === 0 && ordered[0]) {
    const avail = Math.max(64, maxBytes - headerBytes - footerReserve);
    kept.set(ordered[0].idx, truncateUtf8Text(ordered[0].row, avail, "…"));
  }
  const keptRows = [...kept.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
  const omitted = dirs.length - keptRows.length;
  if (omitted > 0) {
    keptRows.push(`- … (${omitted} older directive(s) omitted to stay within prompt budget)`);
  }
  return `${header}\n${keptRows.join("\n")}`;
}

export function composeBoundedInstructions(
  parts: R<{
    core: string;
    kbBrief?: string;
    extensionPrompt?: string;
    steering?: string;
    maxBytes?: number;
  }>,
): string {
  const maxBytes = Math.max(
    512,
    Math.min(MAX_CONTROL_INSTRUCTIONS_BYTES, parts.maxBytes ?? MAX_CONTROL_INSTRUCTIONS_BYTES),
  );
  const coreTrim = parts.core.trimEnd();
  const steerTrim = parts.steering?.trim() ?? "";
  let out = coreTrim;
  if (steerTrim) {
    out = out ? `${out}\n\n${steerTrim}` : steerTrim;
  }
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    return capInstructionsHeadTail(out, maxBytes);
  }
  const optionalBlocks = [parts.kbBrief?.trim() ?? "", parts.extensionPrompt?.trim() ?? ""].filter(
    Boolean,
  );
  for (const block of optionalBlocks) {
    const curBytes = Buffer.byteLength(out, "utf8");
    const sep = out ? "\n\n" : "";
    const sepBytes = sep.length;
    const rem = maxBytes - curBytes - sepBytes;
    if (rem < 64) break;
    const fitted = Buffer.byteLength(block, "utf8") <= rem ? block : truncateUtf8Text(block, rem);
    if (fitted) out = `${out}${sep}${fitted}`;
  }
  return Buffer.byteLength(out, "utf8") <= maxBytes ? out : capInstructionsHeadTail(out, maxBytes);
}

export function buildTurnInstructions(
  base: string,
  run: M.RunState,
  laneId: string,
  now: number,
  editablePaths?: Strs,
) {
  let out = base.trimEnd();
  if (editablePaths !== undefined) {
    const allowedDesc = editablePaths.length ? editablePaths.join(", ") : "(none)";
    const scopeNote = `Allowed editable_paths: ${allowedDesc}. You may inspect any workspace file with read_file/list_files, but write_file and edit_file are restricted to paths matching these patterns.`;
    if (!out.includes(`Allowed editable_paths: ${allowedDesc}`)) {
      out = out ? `${out}\n\n${scopeNote}` : scopeNote;
    }
  }
  const rawDismissed = (run.config as Record<string, unknown>).dismissedDirectiveIds;
  const dismissed = Array.isArray(rawDismissed)
    ? new Set(rawDismissed.filter((x): x is string => typeof x === "string"))
    : null;
  const dirs = M.selectActiveDirectives(run, laneId, now).filter((d) => !dismissed?.has(d.id));
  if (!dirs.length) {
    const plain = editablePaths === undefined ? base : out;
    return Buffer.byteLength(plain, "utf8") <= MAX_CONTROL_INSTRUCTIONS_BYTES
      ? plain
      : capInstructionsHeadTail(plain, MAX_CONTROL_INSTRUCTIONS_BYTES);
  }
  const baseBytes = Buffer.byteLength(out, "utf8");
  const ownerBytes = dirs
    .filter((d) => d.sourceRole === "owner")
    .reduce((acc, d) => acc + Buffer.byteLength(d.instruction, "utf8") + 32, 0);
  const availForDirs = Math.max(0, MAX_CONTROL_INSTRUCTIONS_BYTES - baseBytes - 2);
  const dirBudget = Math.min(
    availForDirs,
    Math.max(MAX_DIRECTIVES_SECTION_BYTES, ownerBytes + 256),
  );
  const section =
    dirBudget >= 256 ? formatBoundedDirectivesSection(dirs, { laneId, maxBytes: dirBudget }) : "";
  const combined = section ? `${out}\n\n${section}` : out;
  return Buffer.byteLength(combined, "utf8") <= MAX_CONTROL_INSTRUCTIONS_BYTES
    ? combined
    : capInstructionsHeadTail(combined, MAX_CONTROL_INSTRUCTIONS_BYTES);
}
export function evaluateThreshold(actual: number, op: ThresholdOp, expected: number): boolean {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (op === "<") return actual < expected;
  if (op === "<=") return actual <= expected;
  if (op === ">") return actual > expected;
  return op === ">=" ? actual >= expected : actual === expected;
}
export type EvaluateGoalStepsInput = R<{
  goals: readonly GoalCheckSpec[];
  build?: string;
  check?: string;
  reviewPanel?: boolean;
}>;
export type EvaluatedGoalSteps = R<{
  vOk: 0 | 1;
  tOk: 0 | 1;
  primary?: number;
  goalChecks: GoalCheckOutcome[];
  passedGoalIds: readonly string[];
  buildPassed?: boolean;
  checkPassed?: boolean;
  blockedByBuild: boolean;
  stage: M.GoalFrontierStage;
  thresholdProximity: number;
  stepAbortedOutcome?: Exclude<M.JobOutcome, "ok" | "invalid">;
  reviewRequired: boolean;
  reviewGoalIds: readonly string[];
  collectedMetrics?: R<Record<string, number>>;
}>;
export function buildGoalStepSpecs(
  req: R<{ build?: string; check?: string; goals: readonly GoalCheckSpec[] }>,
): M.JobStepSpec[] {
  const buildCmd = req.build?.trim() || "";
  const checkCmd = req.check?.trim() || "";
  return [
    ...(buildCmd ? [{ id: "build", kind: "build" as const, command: ["sh", "-c", buildCmd] }] : []),
    ...(checkCmd ? [{ id: "check", kind: "check" as const, command: ["sh", "-c", checkCmd] }] : []),
    ...req.goals
      .filter((g) => g.run.trim().length > 0)
      .map((g) => ({
        id: g.id,
        kind: "goal" as const,
        command: ["sh", "-c", g.run],
        ...(g.metric ? { metric: g.metric } : {}),
        ...(g.timeoutMs !== undefined ? { timeoutMs: g.timeoutMs } : {}),
        ...(g.continueOnFail !== undefined ? { continueOnFail: g.continueOnFail } : {}),
      })),
  ];
}
export function evaluateGoalSteps(
  req: EvaluateGoalStepsInput,
  res: JobRunResult,
): EvaluatedGoalSteps {
  let vOk: 0 | 1 = 1;
  let tOk: 0 | 1 = 1;
  let primary: number | undefined;
  const collectedMetrics: Record<string, number> = {};
  if (res.metrics?.extra) {
    for (const [k, v] of Object.entries(res.metrics.extra)) {
      if (typeof v === "number" && Number.isFinite(v)) collectedMetrics[k] = v;
    }
  }
  const goalChecks: GoalCheckOutcome[] = [];
  const passedGoalIds: string[] = [];
  const stepResults = res.stepResults;
  const buildStep = stepResults?.find((sr) => sr.kind === "build");
  const checkStep = stepResults?.find((sr) => sr.kind === "check");
  const buildPassed = buildStep !== undefined ? buildStep.outcome === "ok" : undefined;
  const checkPassed = checkStep !== undefined ? checkStep.outcome === "ok" : undefined;
  const blockedByBuild = buildPassed === false;
  const abortedStep = stepResults?.find(
    (sr) => sr.outcome === "crash_infra" || sr.outcome === "cancelled" || sr.outcome === "timeout",
  );
  const stepAbortedOutcome = abortedStep
    ? (abortedStep.outcome as Exclude<M.JobOutcome, "ok" | "invalid">)
    : undefined;

  if (stepResults?.length) {
    const failedPre =
      buildStep && buildStep.outcome !== "ok"
        ? buildStep
        : checkStep && checkStep.outcome !== "ok"
          ? checkStep
          : undefined;
    if (failedPre) vOk = 0;
    const byGoalId = new Map<string, M.JobStepResult>();
    for (const sr of stepResults) {
      if (sr.kind === "goal") byGoalId.set(sr.id, sr);
      if (sr.metrics?.extra) {
        for (const [k, v] of Object.entries(sr.metrics.extra)) {
          if (typeof v === "number" && Number.isFinite(v)) collectedMetrics[k] = v;
        }
      }
    }
    for (const g of req.goals) {
      if (!g.run.trim()) {
        const isReviewOnly = Boolean(g.review) || Boolean(req.reviewPanel);
        const detOk = !failedPre;
        // Never mark unreviewed review-only (empty-run) goals as deterministically passed before reviewer runs.
        if (!isReviewOnly && detOk) passedGoalIds.push(g.id);
        if (goalChecks.length < 50) {
          goalChecks.push({
            goalId: g.id,
            command: "",
            jobOutcome: detOk ? "ok" : "invalid",
            passed: detOk,
            ...(g.hidden ? { hidden: true } : {}),
            detail: isReviewOnly
              ? detOk
                ? "Review-only goal (evaluated by reviewer)"
                : `Skipped: ${failedPre?.kind ?? "build"} failed`
              : undefined,
          });
        }
        continue;
      }
      const sr = byGoalId.get(g.id);
      let passed = false;
      let actual: number | undefined;
      let detail: string | undefined;
      let jobOutcome: M.JobOutcome = res.outcome;
      if (!sr) {
        vOk = 0;
        jobOutcome = failedPre ? "invalid" : res.outcome;
        const preErr = failedPre ? M.sanitizeJobError(failedPre.error, 120) : undefined;
        detail = failedPre
          ? `Skipped: ${failedPre.kind} failed${preErr ? ` (${preErr})` : ""}`.slice(0, 200)
          : `Job ${res.outcome}`.slice(0, 200);
      } else if (sr.outcome === "skipped") {
        vOk = 0;
        jobOutcome = "invalid";
        const preErr = failedPre
          ? M.sanitizeJobError(failedPre.error, 140)
          : M.sanitizeJobError(res.error, 140);
        detail = failedPre
          ? `Skipped: ${failedPre.kind} failed${preErr ? ` (${preErr})` : ""}`.slice(0, 220)
          : (sr.detail ?? `Skipped: build/check failed${preErr ? ` (${preErr})` : ""}`).slice(
              0,
              220,
            );
      } else {
        jobOutcome = sr.outcome;
        const vPass = sr.outcome === "ok";
        if (!vPass) vOk = 0;
        let tPass = true;
        if (g.metric && g.op && g.value !== undefined) {
          const val = sr.metrics?.extra?.[g.metric] ?? sr.metrics?.primary ?? Number.NaN;
          if (Number.isFinite(val)) {
            actual = val;
            if (primary === undefined) primary = val;
          }
          tPass = evaluateThreshold(val, g.op, g.value);
          if (!tPass) tOk = 0;
        }
        passed = vPass && tPass;
        const errText = M.sanitizeJobError(sr.error, 140);
        const hashTag = sr.errorHash
          ? ` (${errText && sr.errorHash.length > 16 ? sr.errorHash.slice(0, 12) : sr.errorHash})`
          : "";
        detail = !vPass
          ? (sr.detail ?? `Step ${sr.outcome}${errText ? `: ${errText}` : ""}${hashTag}`).slice(
              0,
              200,
            )
          : !tPass
            ? `${g.metric}=${actual ?? "missing"} failed ${g.op} ${g.value}`.slice(0, 200)
            : undefined;
      }
      if (passed) passedGoalIds.push(g.id);
      if (goalChecks.length < 50) {
        goalChecks.push({
          goalId: g.id,
          command: g.run.slice(0, 200),
          jobOutcome,
          passed,
          ...(g.metric ? { metric: g.metric } : {}),
          ...(g.op ? { op: g.op } : {}),
          ...(g.value !== undefined ? { target: g.value } : {}),
          ...(actual !== undefined ? { actual } : {}),
          ...(detail ? { detail } : {}),
          ...(g.hidden ? { hidden: true } : {}),
        });
      }
    }
  } else {
    // Backwards-compatible mapping when a test mock runJob returns flat JobRunResult without stepResults.
    const vPass = res.outcome === "ok" && res.passed !== false;
    if (!vPass) vOk = 0;
    const errText = M.sanitizeJobError(res.error, 140);
    const hashTag = res.errorHash
      ? ` (${errText && res.errorHash.length > 16 ? res.errorHash.slice(0, 12) : res.errorHash})`
      : "";
    for (const g of req.goals) {
      if (!g.run.trim()) {
        const isReviewOnly = Boolean(g.review) || Boolean(req.reviewPanel);
        if (!isReviewOnly && vPass) passedGoalIds.push(g.id);
        if (goalChecks.length < 50) {
          goalChecks.push({
            goalId: g.id,
            command: "",
            jobOutcome: res.outcome,
            passed: vPass,
            ...(g.hidden ? { hidden: true } : {}),
            detail: isReviewOnly ? "Review-only goal (evaluated by reviewer)" : undefined,
          });
        }
        continue;
      }
      let [actual, tPass] = [undefined as number | undefined, true];
      if (g.metric && g.op && g.value !== undefined) {
        const val = res.metrics?.extra?.[g.metric] ?? res.metrics?.primary ?? Number.NaN;
        if (Number.isFinite(val)) {
          actual = val;
          if (primary === undefined) primary = val;
        }
        tPass = evaluateThreshold(val, g.op, g.value);
        if (!tPass) tOk = 0;
      }
      const passed = vPass && tPass;
      if (passed) passedGoalIds.push(g.id);
      const detail = !vPass
        ? `Job ${res.outcome}${errText ? `: ${errText}` : ""}${hashTag}`.slice(0, 200)
        : !tPass
          ? `${g.metric}=${actual ?? "missing"} failed ${g.op} ${g.value}`.slice(0, 200)
          : undefined;
      if (goalChecks.length < 50) {
        goalChecks.push({
          goalId: g.id,
          command: g.run.slice(0, 200),
          jobOutcome: res.outcome,
          passed,
          ...(g.metric ? { metric: g.metric } : {}),
          ...(g.op ? { op: g.op } : {}),
          ...(g.value !== undefined ? { target: g.value } : {}),
          ...(actual !== undefined ? { actual } : {}),
          ...(detail ? { detail } : {}),
          ...(g.hidden ? { hidden: true } : {}),
        });
      }
      if (
        res.outcome === "crash_infra" ||
        res.outcome === "cancelled" ||
        res.outcome === "timeout"
      ) {
        break;
      }
    }
  }

  const canonicalPassed = M.canonicalizeGoalMask(passedGoalIds);
  const thresholdProximity = M.computeGoalThresholdProximity(goalChecks);
  const stage: M.GoalFrontierStage = blockedByBuild
    ? "build_fail"
    : checkPassed === false
      ? "build_ok_check_fail"
      : vOk === 1 && tOk === 1 && req.goals.length > 0
        ? "all_det_pass"
        : "check_ok_partial_goals";
  const reviewGoalIds = req.reviewPanel
    ? req.goals.map((g) => g.id)
    : req.goals.filter((g) => g.review).map((g) => g.id);
  const reviewRequired = reviewGoalIds.length > 0;

  return {
    vOk,
    tOk,
    ...(primary !== undefined ? { primary } : {}),
    goalChecks,
    passedGoalIds: canonicalPassed,
    ...(buildPassed !== undefined ? { buildPassed } : {}),
    ...(checkPassed !== undefined ? { checkPassed } : {}),
    blockedByBuild,
    stage,
    thresholdProximity,
    ...(stepAbortedOutcome !== undefined ? { stepAbortedOutcome } : {}),
    reviewRequired,
    reviewGoalIds,
    ...(Object.keys(collectedMetrics).length > 0 ? { collectedMetrics } : {}),
  };
}
function filterPassedGoalIdsForReview(
  passedIds: readonly string[],
  goals: readonly GoalCheckSpec[],
  reviewGoalIds: readonly string[],
  reviewStatus: "passed" | "failed" | "pending" | "skipped" | undefined,
  reviewPanel: boolean | undefined,
  detPreOk: boolean,
): readonly string[] {
  if (reviewGoalIds.length === 0) return M.canonicalizeGoalMask(passedIds);
  if (reviewStatus === "passed") {
    const reviewOnlyPassed = detPreOk
      ? goals
          .filter((g) => !g.run.trim() && (Boolean(g.review) || Boolean(reviewPanel)))
          .map((g) => g.id)
      : [];
    return M.canonicalizeGoalMask([...passedIds, ...reviewOnlyPassed]);
  }
  const reviewSet = new Set(reviewGoalIds);
  if (
    detPreOk &&
    (reviewStatus === "skipped" || reviewStatus === "failed" || reviewStatus === "pending")
  ) {
    // Keep deterministic+review goals (non-empty `run`) whose automated check passed so they
    // advance the frontier, unlock downstream `depends_on`, and stay non-regressing at `all_det_pass`
    // across review iterations. Empty-run review-only goals stay excluded until review passes.
    const detCmdGoalIds = new Set(goals.filter((g) => g.run.trim().length > 0).map((g) => g.id));
    return M.canonicalizeGoalMask(
      passedIds.filter((id) => !reviewSet.has(id) || detCmdGoalIds.has(id)),
    );
  }
  return M.canonicalizeGoalMask(passedIds.filter((id) => !reviewSet.has(id)));
}
function extractManifestTimeoutMs(campaignYaml: string | undefined): number | undefined {
  if (!campaignYaml) return undefined;
  try {
    const t = parseCampaignYaml(campaignYaml).manifest?.limits?.timeoutMs;
    return typeof t === "number" && Number.isFinite(t) && t > 0 ? Math.round(t) : undefined;
  } catch {
    return undefined;
  }
}
export function aggregateModelUsage(events: readonly P.HarnessEvent[]): M.UsageTotals | undefined {
  let total: M.UsageTotals | undefined;
  for (const ev of events) {
    if (ev.type !== "model_usage") continue;
    const u = ev.usage;
    const calls =
      typeof u.calls === "number" && Number.isFinite(u.calls) && u.calls >= 0
        ? Math.trunc(u.calls)
        : 1;
    const hasR = typeof u.reasoning === "number" && Number.isFinite(u.reasoning);
    const costUsd =
      typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0
        ? u.costUsd
        : null;
    total = M.addUsage(total, {
      inputTokens: u.tokensIn,
      outputTokens: u.tokensOut,
      cacheReadTokens: u.cachedIn ?? 0,
      cacheWriteTokens: u.cacheWriteIn ?? 0,
      ...(hasR ? { reasoningTokens: u.reasoning as number } : {}),
      costUsd,
      calls,
    });
  }
  return total;
}
type ToolDef = [string, string, Strs, Strs, boolean, P.HarnessTool["execute"]];
const mkTool = ([name, description, keys, req, writes, execute]: ToolDef): P.HarnessTool => {
  const properties = Object.fromEntries(keys.map((k) => [k, { type: "string" }]));
  const inputSchema = { type: "object", properties, ...(req.length ? { required: [...req] } : {}) };
  return { name, description, inputSchema, idempotent: !writes, writes, execute };
};
type RuntimeManifestRef = R<{ runtime?: M.CampaignRuntimeSpec }> | null;
const toRuntimeBlockArg = (m?: RuntimeManifestRef) =>
  m?.runtime?.dockerfile
    ? {
        runtime: {
          dockerfile: m.runtime.dockerfile,
          tmpfsMb: m.runtime.tmpfsMb,
          tmpfsExec: m.runtime.tmpfsExec,
          maxProcs: m.runtime.maxProcs,
          prepareTimeoutMs: m.runtime.prepareTimeoutMs,
        },
      }
    : undefined;

async function assertEditableToolPath(
  workspaceDir: string,
  rawPath: string,
  editablePaths: Strs,
  manifest?: RuntimeManifestRef,
): Promise<void> {
  const rtArg = toRuntimeBlockArg(manifest);
  const allowedDesc = editablePaths.length ? `[${editablePaths.join(", ")}]` : "[] (none)";
  const deny = (label: string): never => {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Cannot modify "${label}": path is outside the campaign's allowed editable_paths ${allowedDesc}. Only files matching editable_paths may be written or edited.`,
      { path: label, editablePaths: [...editablePaths] },
    );
  };
  const denyRuntimeDockerfile = (label: string): never => {
    const df = manifest?.runtime?.dockerfile ?? label;
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Cannot modify "${label}": runtime.dockerfile ("${df}") is Judge-snapshotted and read-only to workers.`,
      { path: label, runtimeDockerfile: df, editablePaths: [...editablePaths] },
    );
  };
  if (!rawPath || rawPath.includes("\0")) deny(rawPath);
  let rel = rawPath;
  const wsReal = workspaceDir ? await real(workspaceDir) : "";
  if (wsReal && path.isAbsolute(rawPath)) {
    const wsRaw = path.resolve(workspaceDir);
    const abs = path.resolve(rawPath);
    if (isInsideRoot(wsReal, abs)) {
      rel = path.relative(wsReal, abs).replaceAll(path.sep, "/");
    } else if (isInsideRoot(wsRaw, abs)) {
      rel = path.relative(wsRaw, abs).replaceAll(path.sep, "/");
    } else {
      deny(rawPath);
    }
  }
  if (isPathBlockedByRuntime(rel, rtArg)) denyRuntimeDockerfile(rawPath);
  if (!matchesEditablePaths(rel, editablePaths)) deny(rawPath);
  if (wsReal) {
    // Also verify the resolved target path (following existing symlinks) stays inside editablePaths.
    const resolvedTarget = await real(path.resolve(wsReal, rel));
    if (!isInsideRoot(wsReal, resolvedTarget)) deny(rawPath);
    const targetRel = path.relative(wsReal, resolvedTarget).replaceAll(path.sep, "/");
    if (targetRel && isPathBlockedByRuntime(targetRel, rtArg)) denyRuntimeDockerfile(rawPath);
    if (!targetRel || !matchesEditablePaths(targetRel, editablePaths)) deny(rawPath);
  }
}

export function buildReadOnlyWorkspaceTools(z: P.Zone): P.HarnessTool[] {
  const readTool: P.HarnessTool = {
    name: "read_file",
    description: "Read worktree file (supports optional 0-based line offset and line limit).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["path"],
    },
    idempotent: true,
    writes: false,
    execute(i) {
      const o = of(i);
      const offset =
        typeof o.offset === "number" && Number.isFinite(o.offset) && o.offset >= 0
          ? Math.trunc(o.offset)
          : undefined;
      const limit =
        typeof o.limit === "number" && Number.isFinite(o.limit) && o.limit >= 1
          ? Math.trunc(o.limit)
          : undefined;
      if (offset !== undefined || limit !== undefined) {
        return z.readFile(str(o.path), {
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }
      return z.readFile(str(o.path));
    },
  };
  const listTool: P.HarnessTool = {
    name: "list_files",
    description: "List worktree files (accepts a directory or single file path).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
    },
    idempotent: true,
    writes: false,
    execute: (i) => z.listFiles(str(of(i)?.path) || "."),
  };
  const searchTool: P.HarnessTool = {
    name: "search_files",
    description:
      "Search worktree files matching a regular expression pattern (path may be a directory or single file).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
      },
      required: ["pattern"],
    },
    idempotent: true,
    writes: false,
    execute: (i) => {
      const o = of(i);
      return z.searchFiles(str(o.pattern), str(o.path) || ".");
    },
  };
  return [readTool, listTool, searchTool];
}

export function buildZoneTools(
  z: P.Zone,
  editablePaths: Strs = ["**"],
  manifest?: RuntimeManifestRef,
): P.HarnessTool[] {
  const ed = ["path", "old_text", "new_text"];
  const allowedDesc = editablePaths.length ? editablePaths.join(", ") : "(none)";
  const writeTool: P.HarnessTool = {
    name: "write_file",
    description: `Write worktree file (allowed editable_paths: ${allowedDesc}; pass executable: true to persist as 100755 or false for 100644).`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        executable: {
          type: "boolean",
          description:
            "Optional POSIX executable bit: true sets executable (100755 in Git), false clears execute bits (100644). Omit to preserve an existing file's mode (new files default to 100644).",
        },
      },
      required: ["path", "content"],
    },
    idempotent: false,
    writes: true,
    execute: async (i) => {
      const o = of(i);
      const fp = str(o.path);
      await assertEditableToolPath(z.workspaceDir, fp, editablePaths, manifest);
      const executable = typeof o.executable === "boolean" ? o.executable : undefined;
      await z.writeFile(fp, str(o.content), executable !== undefined ? { executable } : undefined);
      return `wrote ${fp}${executable === true ? " (executable)" : executable === false ? " (non-executable)" : ""}`;
    },
  };
  const edFn: P.HarnessTool["execute"] = async (i) => {
    const o = of(i);
    const fp = str(o.path);
    await assertEditableToolPath(z.workspaceDir, fp, editablePaths, manifest);
    return { replacements: await z.editFile(fp, str(o.old_text), str(o.new_text)) };
  };
  const writeDefs: ToolDef[] = [
    [
      "edit_file",
      `Edit worktree file (allowed editable_paths: ${allowedDesc}).`,
      ed,
      ed,
      true,
      edFn,
    ],
  ];
  if (z.exec) {
    const ex = z.exec;
    const assertWritePath = (relPath: string) =>
      assertEditableToolPath(z.workspaceDir, relPath, editablePaths, manifest);
    const sh: P.HarnessTool["execute"] = (i, c) =>
      ex(["sh", "-c", str(of(i).command)], { signal: c.signal, assertWritePath });
    writeDefs.push([
      "bash",
      `Run jailed command (only modify files matching editable_paths: ${allowedDesc}; supports chmod, ls -l, test -x, and text utilities).`,
      ["command"],
      ["command"],
      true,
      sh,
    ]);
  }
  return [...buildReadOnlyWorkspaceTools(z), writeTool, ...writeDefs.map(mkTool)];
}

export type BuildIdeaQueueToolsOptions = R<{
  run: M.RunState;
  producerKind: "worker" | "teacher" | "reviewer" | "auditor";
  producerId: string;
  laneId?: string;
  sourceAttemptId?: string;
  getState: () => M.ControlState;
  dispatch: (ev: M.DomainEvent) => Promise<M.ReduceResult>;
  onIdeaSelfClaimed?: (idea: M.IdeaState) => void;
}>;

const IDEA_PRIORITIES_SET = new Set<M.IdeaPriority>(["urgent", "high", "normal", "low"]);
const RESEARCH_STANCES_SET = new Set<M.IdeaResearchStance>([
  "support",
  "refute",
  "explore",
  "verify",
]);

function parseIdeaStringArray(raw: unknown, max = 64): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim())
    .slice(0, max);
  return out.length ? [...new Set(out)] : undefined;
}

function buildIdeaPayloadForMode(mode: M.RunMode, o: Obj): M.IdeaPayload {
  if (mode === "goal") {
    const targetGoalIds = parseIdeaStringArray(o.targetGoalIds ?? o.target_goal_ids, 64);
    const filesHint = parseIdeaStringArray(o.filesHint ?? o.files_hint, 64);
    const baseAttemptId = str(o.baseAttemptId ?? o.base_attempt_id).trim() || undefined;
    const forceBase = o.forceBase === true || o.force_base === true ? true : undefined;
    const strategyTag = str(o.strategyTag ?? o.strategy_tag).trim() || undefined;
    return {
      mode: "goal",
      ...(targetGoalIds ? { targetGoalIds } : {}),
      ...(baseAttemptId ? { baseAttemptId } : {}),
      ...(forceBase ? { forceBase } : {}),
      ...(filesHint ? { filesHint } : {}),
      ...(strategyTag ? { strategyTag } : {}),
    };
  }
  if (mode === "hill_climb") {
    const hypothesis = str(o.hypothesis).trim().slice(0, 2_000) || undefined;
    const dirRaw = str(o.expectedDirection ?? o.expected_direction).trim();
    const expectedDirection = dirRaw === "min" || dirRaw === "max" ? dirRaw : undefined;
    const baseAttemptId = str(o.baseAttemptId ?? o.base_attempt_id).trim() || undefined;
    const filesHint = parseIdeaStringArray(o.filesHint ?? o.files_hint, 64);
    return {
      mode: "hill_climb",
      ...(hypothesis ? { hypothesis } : {}),
      ...(expectedDirection ? { expectedDirection } : {}),
      ...(baseAttemptId ? { baseAttemptId } : {}),
      ...(filesHint ? { filesHint } : {}),
    };
  }
  const questionId = str(o.questionId ?? o.question_id).trim() || undefined;
  const hypothesisId = str(o.hypothesisId ?? o.hypothesis_id).trim() || undefined;
  const researchPath =
    str(o.researchPath ?? o.research_path)
      .trim()
      .slice(0, 2_000) || undefined;
  const seedUrls = parseIdeaStringArray(o.seedUrls ?? o.seed_urls, 32);
  const stanceRaw = str(o.stance).trim();
  const stance = RESEARCH_STANCES_SET.has(stanceRaw as M.IdeaResearchStance)
    ? (stanceRaw as M.IdeaResearchStance)
    : undefined;
  return {
    mode: "research",
    ...(questionId ? { questionId } : {}),
    ...(hypothesisId ? { hypothesisId } : {}),
    ...(researchPath ? { researchPath } : {}),
    ...(seedUrls ? { seedUrls } : {}),
    ...(stance ? { stance } : {}),
  };
}

/**
 * In-process Priority Idea Queue harness tools (REQ-094).
 * - Server-stamps provenance (`producerKind`, `producerId`, `sourceAttemptId`) — never trusting LLM input.
 * - Clamps worker-submitted priorities via `M.clampWorkerIdeaPriority` (workers can never enqueue `"urgent"`).
 * - Exposes queue curation tools (`list_ideas`, `update_idea`, `dismiss_idea`) exclusively to `teacher`.
 */
export function buildIdeaQueueTools(opts: BuildIdeaQueueToolsOptions): P.HarnessTool[] {
  const { run, producerKind, producerId, sourceAttemptId, getState, dispatch } = opts;
  const proposeTool: P.HarnessTool = {
    name: "propose_idea",
    description:
      producerKind === "worker"
        ? "Enqueue a follow-up idea onto the run's Priority Idea Queue (priority clamped: normal default, high for blockers, never urgent)."
        : "Enqueue a prioritized idea onto the run's Priority Idea Queue (set novel: true for an unexplored direction).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        body: { type: "string", maxLength: 8000 },
        priority: { type: "string", enum: ["urgent", "high", "normal", "low"] },
        isBlocker: { type: "boolean" },
        score: { type: "number", minimum: 0, maximum: 1000 },
        laneId: { type: "string" },
        targetGoalIds: { type: "array", items: { type: "string" } },
        baseAttemptId: {
          type: "string",
          description:
            "Optional base attempt ID. In Goal mode, omit this to continue the active WIP repair chain (or frontier after rollback); a non-forced baseAttemptId never overrides an active Goal wipHeadAttemptId.",
        },
        forceBase: {
          type: "boolean",
          description:
            "Goal mode only: set true with baseAttemptId to intentionally reset/branch from an older attempt even when an active Goal WIP repair head exists.",
        },
        filesHint: { type: "array", items: { type: "string" } },
        strategyTag: { type: "string" },
        hypothesis: { type: "string" },
        expectedDirection: { type: "string", enum: ["min", "max"] },
        questionId: { type: "string" },
        hypothesisId: { type: "string" },
        researchPath: { type: "string" },
        seedUrls: { type: "array", items: { type: "string" } },
        stance: { type: "string", enum: ["support", "refute", "explore", "verify"] },
        novel: { type: "boolean" },
        ...(producerKind === "worker"
          ? {
              claimForSelf: {
                type: "boolean",
                description:
                  "When true and this lane has no active claimed idea, atomically claim the newly registered idea for this lane in-turn (required before run_experiment/submit_attempt on an empty Hill-Climb queue).",
              },
            }
          : {}),
      },
      required: ["title"],
    },
    idempotent: false,
    writes: true,
    async execute(input) {
      const o = of(input);
      const title = str(o.title).trim().slice(0, M.MAX_IDEA_TITLE_CHARS);
      if (!title) throw new ThermiteError("VALIDATION_ERROR", "title is required.");
      const body = str(o.body).trim().slice(0, M.MAX_IDEA_BODY_CHARS) || undefined;
      const rawPri = str(o.priority).trim();
      const requestedPri: M.IdeaPriority = IDEA_PRIORITIES_SET.has(rawPri as M.IdeaPriority)
        ? (rawPri as M.IdeaPriority)
        : "normal";
      const priority: M.IdeaPriority =
        producerKind === "worker"
          ? M.clampWorkerIdeaPriority(requestedPri, o.isBlocker === true)
          : requestedPri;
      const score =
        typeof o.score === "number" && Number.isFinite(o.score) && o.score >= 0 && o.score <= 1000
          ? o.score
          : undefined;
      const laneId = str(o.laneId).trim() || undefined;
      const payload = buildIdeaPayloadForMode(run.mode, o);
      const dedupeKey = M.computeIdeaDedupeKey(run.mode, title, payload);
      const curStateBefore = getState();
      const existingBefore = Object.values(curStateBefore.ideas).find(
        (cur) =>
          cur.runId === run.runId &&
          cur.dedupeKey === dedupeKey &&
          (cur.status === "queued" || cur.status === "claimed"),
      );
      const wantSelfClaim =
        producerKind === "worker" && (o.claimForSelf === true || o.claim_for_self === true);
      const selfClaimLaneId = opts.laneId?.trim() || producerId;
      const existingLaneClaim = wantSelfClaim
        ? Object.values(curStateBefore.ideas).find(
            (cur) =>
              cur.runId === run.runId &&
              cur.status === "claimed" &&
              cur.claimedByLaneId === selfClaimLaneId,
          )
        : undefined;
      const claimForLaneId = wantSelfClaim && !existingLaneClaim ? selfClaimLaneId : undefined;
      const provenance: M.IdeaProvenance = {
        producerKind,
        producerId,
        ...(sourceAttemptId ? { sourceAttemptId } : {}),
        ...(o.novel === true ? { novel: true } : {}),
      };
      const res = await dispatch({
        type: "idea.enqueued",
        runId: run.runId,
        title,
        ...(body !== undefined ? { body } : {}),
        priority,
        ...(score !== undefined ? { score } : {}),
        ...(laneId !== undefined ? { laneId } : {}),
        ...(claimForLaneId !== undefined ? { claimForLaneId } : {}),
        payload,
        provenance,
        dedupeKey,
      });
      const idea =
        (existingBefore ? res.state.ideas[existingBefore.ideaId] : undefined) ??
        Object.values(res.state.ideas).find(
          (cur) =>
            cur.runId === run.runId &&
            cur.dedupeKey === dedupeKey &&
            (cur.status === "queued" || cur.status === "claimed"),
        );
      const claimed = Boolean(
        claimForLaneId &&
          idea &&
          idea.status === "claimed" &&
          idea.claimedByLaneId === claimForLaneId,
      );
      if (claimed && idea) {
        opts.onIdeaSelfClaimed?.(idea);
      }
      return {
        ok: true,
        ideaId: idea?.ideaId ?? null,
        priority: idea?.priority ?? priority,
        deduplicated: Boolean(existingBefore),
        ...(wantSelfClaim ? { claimed } : {}),
        ...(wantSelfClaim && existingLaneClaim
          ? {
              note: `Lane already holds claimed idea "${existingLaneClaim.ideaId}"; enqueued without switching active idea.`,
            }
          : {}),
      };
    },
  };

  if (producerKind !== "teacher") return [proposeTool];

  const listTool: P.HarnessTool = {
    name: "list_ideas",
    description: "List ideas on this run's Priority Idea Queue.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "claimed", "completed", "dismissed", "superseded", "stalled"],
        },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
    idempotent: true,
    writes: false,
    async execute(input) {
      const o = of(input ?? {});
      const status = str(o.status).trim() || undefined;
      const limit =
        typeof o.limit === "number" && Number.isFinite(o.limit)
          ? Math.min(50, Math.max(1, Math.trunc(o.limit)))
          : 25;
      const items = Object.values(getState().ideas)
        .filter((i) => i.runId === run.runId && (!status || i.status === status))
        .sort(
          (a, b) =>
            M.IDEA_PRIORITY_RANK[b.priority] - M.IDEA_PRIORITY_RANK[a.priority] ||
            (b.score ?? -1) - (a.score ?? -1) ||
            a.enqueuedAt - b.enqueuedAt,
        )
        .slice(0, limit)
        .map((i) => ({
          ideaId: i.ideaId,
          title: i.title,
          priority: i.priority,
          status: i.status,
          producerKind: i.provenance.producerKind,
          endorsements: i.endorsements,
          payload: i.payload,
          ...(i.claimedByLaneId ? { claimedByLaneId: i.claimedByLaneId } : {}),
        }));
      return { ideas: items };
    },
  };

  const updateTool: P.HarnessTool = {
    name: "update_idea",
    description: "Reprioritize or refine a queued idea on the Priority Idea Queue.",
    inputSchema: {
      type: "object",
      properties: {
        ideaId: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        priority: { type: "string", enum: ["urgent", "high", "normal", "low"] },
        score: { type: "number", minimum: 0, maximum: 1000 },
        targetGoalIds: { type: "array", items: { type: "string" } },
        filesHint: { type: "array", items: { type: "string" } },
      },
      required: ["ideaId"],
    },
    idempotent: true,
    writes: true,
    async execute(input) {
      const o = of(input);
      const ideaId = str(o.ideaId).trim();
      const prev = getState().ideas[ideaId];
      if (!prev || prev.runId !== run.runId) {
        throw new ThermiteError("NOT_FOUND", `Idea "${ideaId}" not found.`);
      }
      if (prev.status !== "queued") {
        throw new ThermiteError("CONFLICT", `Idea "${ideaId}" is ${prev.status}, not queued.`);
      }
      const rawPri = str(o.priority).trim();
      const priority = IDEA_PRIORITIES_SET.has(rawPri as M.IdeaPriority)
        ? (rawPri as M.IdeaPriority)
        : undefined;
      const title = str(o.title).trim().slice(0, M.MAX_IDEA_TITLE_CHARS) || undefined;
      const body =
        typeof o.body === "string" ? o.body.trim().slice(0, M.MAX_IDEA_BODY_CHARS) : undefined;
      const score =
        typeof o.score === "number" && Number.isFinite(o.score) && o.score >= 0 && o.score <= 1000
          ? o.score
          : undefined;
      const targetGoalIds = parseIdeaStringArray(o.targetGoalIds, 64);
      const filesHint = parseIdeaStringArray(o.filesHint, 64);
      let payload: M.IdeaPayload | undefined;
      if (prev.payload.mode === "goal" && (targetGoalIds || filesHint)) {
        payload = {
          ...prev.payload,
          ...(targetGoalIds ? { targetGoalIds } : {}),
          ...(filesHint ? { filesHint } : {}),
        };
      } else if (prev.payload.mode === "hill_climb" && filesHint) {
        payload = { ...prev.payload, filesHint };
      }
      const res = await dispatch({
        type: "idea.updated",
        runId: run.runId,
        ideaId,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(score !== undefined ? { score } : {}),
        ...(payload !== undefined ? { payload } : {}),
      });
      const updated = res.state.ideas[ideaId];
      return { ok: true, ideaId, priority: updated?.priority ?? prev.priority };
    },
  };

  const dismissTool: P.HarnessTool = {
    name: "dismiss_idea",
    description: "Dismiss or supersede a stale or redundant idea on the Priority Idea Queue.",
    inputSchema: {
      type: "object",
      properties: {
        ideaId: { type: "string" },
        reason: { type: "string" },
        supersededByIdeaId: { type: "string" },
      },
      required: ["ideaId", "reason"],
    },
    idempotent: true,
    writes: true,
    async execute(input) {
      const o = of(input);
      const ideaId = str(o.ideaId).trim();
      const reason = str(o.reason).trim() || "dismissed_by_teacher";
      const supersededByIdeaId = str(o.supersededByIdeaId).trim() || undefined;
      const prev = getState().ideas[ideaId];
      if (!prev || prev.runId !== run.runId) {
        throw new ThermiteError("NOT_FOUND", `Idea "${ideaId}" not found.`);
      }
      if (M.isTerminalIdeaStatus(prev.status)) {
        return { ok: true, ideaId, status: prev.status };
      }
      await dispatch({
        type: "idea.dismissed",
        runId: run.runId,
        ideaId,
        reason: reason.slice(0, 500),
        ...(supersededByIdeaId ? { supersededByIdeaId } : {}),
      });
      return { ok: true, ideaId, status: supersededByIdeaId ? "superseded" : "dismissed" };
    },
  };

  return [proposeTool, listTool, updateTool, dismissTool];
}
export function buildReadOnlyResearchSourceTools(
  sources: readonly Res.ArchivedSource[],
): readonly P.HarnessTool[] {
  const findById = (id: string) => sources.find((s) => s.sourceId === id);
  const sid = ["sourceId"];
  const read: P.HarnessTool["execute"] = async (i) => {
    const targetId = str(of(i).sourceId);
    const s = findById(targetId);
    if (!s) throw new ThermiteError("NOT_FOUND", `Unknown sourceId: ${targetId}`);
    return s.text;
  };
  const list = async () => sources.map(({ sourceId, title, url }) => ({ sourceId, title, url }));
  const defs: ToolDef[] = [
    ["list_sources", "List Control-archived primary sources.", [], [], false, list],
    ["read_source", "Read Control-archived primary source text.", sid, sid, false, read],
  ];
  return defs.map(mkTool);
}

function buildResearchTools(
  sources: readonly Res.ArchivedSource[],
  out: Res.ResearchCitation[],
  opts?: R<{ onCitation?: (citation: Res.ResearchCitation) => void }>,
) {
  const findById = (id: string) => sources.find((s) => s.sourceId === id);
  const [ck, cr] = [
    ["sourceId", "quote", "claim"],
    ["sourceId", "quote"],
  ];
  const cite: P.HarnessTool["execute"] = async (i) => {
    const o = of(i);
    const claim = typeof o.claim === "string" ? o.claim : undefined;
    const c: Res.ResearchCitation = { sourceId: str(o.sourceId), quote: str(o.quote), claim };
    out.push(c);
    opts?.onCitation?.(c);
    const s = findById(c.sourceId);
    if (!s) {
      return {
        verified: false,
        reason: `Unknown sourceId "${c.sourceId}". Call list_sources to inspect archived sourceIds.`,
      };
    }
    const normQuote = c.quote.replace(/\s+/g, " ").trim();
    if (normQuote.length < 8) {
      return {
        verified: false,
        reason: "Quote must be at least 8 characters long after whitespace normalization.",
      };
    }
    if (!Res.verifyQuote(s.text, c.quote)) {
      return {
        verified: false,
        reason: `Quote did not match verbatim in archived source "${c.sourceId}". Copy an exact contiguous substring from read_source without "..." ellipses or paraphrasing (split disjoint excerpts into separate record_citation calls).`,
      };
    }
    return { verified: true, sourceId: s.sourceId, url: s.url };
  };
  return [
    ...buildReadOnlyResearchSourceTools(sources),
    mkTool([
      "record_citation",
      "Record a verbatim contiguous quote from an archived source (exact substring of read_source output, no '...' ellipses).",
      ck,
      cr,
      true,
      cite,
    ]),
  ];
}
const MAX_HYPOTHESIS_ROUND_SUMMARY_CHARS = 8_000;
const MAX_ROUND_VERIFIED_CITATIONS = 24;
const MAX_ROUND_CITATION_QUOTE_CHARS = 1_200;
const MAX_ROUND_CITATION_CLAIM_CHARS = 300;
const RESEARCH_DECISIONS = new Set<M.ResearchDecision>([
  "support",
  "refute",
  "inconclusive",
  "pivot",
  "continue",
]);
const RESEARCH_CERTAINTIES = new Set<M.Certainty>(["low", "medium", "high", "verified"]);
type CapturedHypothesisRound = R<{
  decision: M.ResearchDecision;
  certainty: M.Certainty;
  summary: string;
  settled?: boolean;
}>;
function parseHypothesisRoundPayload(raw: unknown): CapturedHypothesisRound | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Obj;
  const dec = str(o.decision).trim();
  const cert = str(o.certainty).trim();
  const summary = str(o.summary).trim();
  if (
    !RESEARCH_DECISIONS.has(dec as M.ResearchDecision) ||
    !RESEARCH_CERTAINTIES.has(cert as M.Certainty) ||
    !summary
  ) {
    return null;
  }
  return {
    decision: dec as M.ResearchDecision,
    certainty: cert as M.Certainty,
    summary: summary.slice(0, MAX_HYPOTHESIS_ROUND_SUMMARY_CHARS),
    ...(o.settled === true ? { settled: true } : {}),
  };
}
function parseHypothesisRoundFromText(text: string): CapturedHypothesisRound | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const cand = fenced?.[1]?.trim() || trimmed;
  try {
    return parseHypothesisRoundPayload(JSON.parse(cand));
  } catch {
    return null;
  }
}
function buildRecordHypothesisRoundTool(
  onCapture: (round: CapturedHypothesisRound) => void,
): P.HarnessTool {
  return {
    name: "record_hypothesis_round",
    description:
      "Record the structured outcome of this research round (decision, certainty, summary up to 8000 chars). Independent Reviewer grades this summary alongside your verified record_citation quotes — workers cannot self-settle questions.",
    inputSchema: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          enum: ["support", "refute", "inconclusive", "pivot", "continue"],
        },
        certainty: {
          type: "string",
          enum: ["low", "medium", "high", "verified"],
        },
        summary: { type: "string" },
      },
      required: ["decision", "certainty", "summary"],
    },
    idempotent: true,
    writes: true,
    async execute(input) {
      const parsed = parseHypothesisRoundPayload(input);
      if (!parsed) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "record_hypothesis_round requires valid decision, certainty, and non-empty summary.",
        );
      }
      // Strip worker self-settling flag (REQ-099): only Reviewer AnswerGrade or owner dismiss settles questions.
      const cleanRound: CapturedHypothesisRound = {
        decision: parsed.decision,
        certainty: parsed.certainty,
        summary: parsed.summary,
      };
      onCapture(cleanRound);
      return { ok: true, ...cleanRound };
    },
  };
}

const QUESTION_KINDS = new Set<M.ResearchQuestionKind>(["question", "hypothesis", "claim"]);
const ANSWER_GRADE_SET = new Set<M.AnswerGrade>([
  "unanswered",
  "minimal",
  "solid",
  "thorough",
  "verified",
]);

export function buildProposeResearchQuestionTool(opts: {
  runId: string;
  proposedBy: string;
  dispatch: (ev: M.DomainEvent) => Promise<M.ReduceResult>;
  getState: () => M.ControlState;
}): P.HarnessTool {
  let seq = 0;
  return {
    name: "propose_research_question",
    description:
      "Propose a new follow-up research question, hypothesis, or claim for owner approval (opens a non-blocking research_question_proposal Need).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Optional short slug ID (auto-generated if omitted).",
        },
        text: {
          type: "string",
          description: "Concrete research question, hypothesis, or claim text.",
        },
        kind: {
          type: "string",
          enum: ["question", "hypothesis", "claim"],
        },
        targetGrade: {
          type: "string",
          enum: ["unanswered", "minimal", "solid", "thorough", "verified"],
        },
        summary: {
          type: "string",
          description: "Why this question matters for the campaign objective.",
        },
      },
      required: ["text"],
    },
    idempotent: true,
    writes: true,
    async execute(input) {
      const o = of(input);
      const text = str(o.text).trim();
      if (!text) {
        throw new ThermiteError("VALIDATION_ERROR", "propose_research_question requires text.");
      }
      const rawKind = str(o.kind).trim() as M.ResearchQuestionKind;
      const kind: M.ResearchQuestionKind = QUESTION_KINDS.has(rawKind) ? rawKind : "question";
      const rawTarget = str(o.targetGrade ?? o.target_grade).trim() as M.AnswerGrade;
      const targetGrade = ANSWER_GRADE_SET.has(rawTarget) ? rawTarget : undefined;
      const rawId = str(o.id)
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
      const existingIds = new Set(
        (opts.getState().runs[opts.runId]?.researchQuestions ?? []).map((q) => q.id),
      );
      let qid = rawId || `q-prop-${++seq}-${Res.slugifyResearchSegment(text, "q").slice(0, 20)}`;
      while (existingIds.has(qid)) {
        qid = `${rawId || "q-prop"}-${++seq}`;
      }
      const question: M.ResearchQuestionSpec = {
        id: qid,
        text: text.slice(0, 500),
        kind,
        ...(targetGrade ? { targetGrade } : {}),
        grade: "unanswered",
        proposedBy: opts.proposedBy,
      };
      const summary = str(o.summary).trim() || `Proposed ${kind} (${qid}): ${question.text}`;
      await opts.dispatch({
        type: "research.question_proposed",
        runId: opts.runId,
        question,
        summary: summary.slice(0, 400),
      });
      return { ok: true, question, nonBlockingNeedOpened: true };
    },
  };
}
const RESERVED_METRIC_KEYS = new Set([
  "primary",
  "heldOutOk",
  "direction_max",
  "min_effect",
  "equivalence_band",
  "looks",
  "min_blocks_to_promote",
  "max_blocks",
  "early_stopped_at_block",
  "early_stop_regress",
  "early_stop_futile",
]);
const BLOCK_KEY_RE = /^[bc]_\d+$/;
function avgBuckets(buckets: Map<string, number[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, vals] of buckets.entries()) {
    if (!vals.length || RESERVED_METRIC_KEYS.has(k) || BLOCK_KEY_RE.test(k)) continue;
    out[k] = avg(vals);
  }
  return out;
}
type PackSeqMeta = R<{
  looks?: number;
  minBlocksToPromote?: number;
  maxBlocks?: number;
  earlyStoppedAtBlock?: number;
  earlyStopOutcome?: "regress" | "neutral";
}>;
function packMetrics(
  b: number[],
  c: number[],
  heldOutOk: number,
  o: R<MS1>,
  baseExtras?: R<Record<string, number>>,
  candExtras?: R<Record<string, number>>,
  seqMeta?: PackSeqMeta,
) {
  const baselineMetrics: Record<string, number> = { ...baseExtras, primary: avg(b) };
  const candidateMetrics: Record<string, number> = { ...candExtras, primary: avg(c), heldOutOk };
  if (o.direction === "max") candidateMetrics.direction_max = 1;
  if (o.scale === "diff") candidateMetrics.scale_diff = 1;
  if (o.deterministic) candidateMetrics.deterministic = 1;
  if (o.minEffect !== undefined) candidateMetrics.min_effect = o.minEffect;
  if (o.equivalenceBand !== undefined) candidateMetrics.equivalence_band = o.equivalenceBand;
  if (seqMeta?.looks !== undefined) candidateMetrics.looks = seqMeta.looks;
  if (seqMeta?.minBlocksToPromote !== undefined)
    candidateMetrics.min_blocks_to_promote = seqMeta.minBlocksToPromote;
  if (seqMeta?.maxBlocks !== undefined) candidateMetrics.max_blocks = seqMeta.maxBlocks;
  if (seqMeta?.earlyStoppedAtBlock !== undefined)
    candidateMetrics.early_stopped_at_block = seqMeta.earlyStoppedAtBlock;
  if (seqMeta?.earlyStopOutcome === "regress") candidateMetrics.early_stop_regress = 1;
  else if (seqMeta?.earlyStopOutcome === "neutral") candidateMetrics.early_stop_futile = 1;
  for (let i = 0; i < b.length; i += 1) baselineMetrics[`b_${i}`] = b[i] ?? 0;
  for (let i = 0; i < c.length; i += 1) candidateMetrics[`c_${i}`] = c[i] ?? 0;
  return { baselineMetrics, candidateMetrics };
}

const PROBE_MAX_OUTPUT_BYTES = 60 * 1024;
const PROBE_DEFAULT_TIMEOUT_MS = 120_000;
const PROBE_MAX_TIMEOUT_MS = 300_000;
const BLOCKER_CATEGORIES_SET = new Set<M.BlockerCategory>([
  "missing_asset",
  "env_broken",
  "impossible_spec",
  "toolchain_error",
  "external_dependency",
  "other",
]);
const NON_OS_WALL_PLUGINS = new Set(["wall-host", "host", "wall-tools"]);

function capUtf8Bytes(
  raw: string,
  maxBytes = PROBE_MAX_OUTPUT_BYTES,
): R<{
  output: string;
  truncated: boolean;
}> {
  if (!raw) return { output: "", truncated: false };
  const buf = Buffer.from(raw, "utf8");
  if (buf.byteLength <= maxBytes) return { output: raw, truncated: false };
  const clipped = buf
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  return { output: clipped, truncated: true };
}

function formatDeviceLabel(machineId: string, deviceIds?: Strs): string {
  const devs = (deviceIds ?? []).map((d) => d.trim()).filter(Boolean);
  return devs.length > 0 ? `${machineId} · ${devs.join(",")}` : machineId;
}

function isOsWalledPreviewMachine(machine: M.MachineState | undefined): boolean {
  if (!machine) return false;
  const wall = machine.wallPlugin.trim().toLowerCase();
  return wall.length > 0 && !NON_OS_WALL_PLUGINS.has(wall);
}

function buildActiveLaneGoalsMap(
  run: M.RunState | undefined,
  excludeLaneId?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!run) return out;
  for (const [lid, lane] of Object.entries(run.lanes)) {
    if (lid === excludeLaneId) continue;
    if (lane.status === "paused") continue;
    if (lane.activeGoalId) out[lid] = lane.activeGoalId;
  }
  return out;
}

function computePreviewErrorHash(parts: readonly (string | undefined)[]): string {
  const cleaned = parts
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter(Boolean)
    .join("\n")
    .slice(0, 4_096);
  return createHash("sha256")
    .update(cleaned || "preview_failed")
    .digest("hex")
    .slice(0, 16);
}

function resolveBaseStepStatus(
  run: M.RunState | undefined,
  baseAtt: M.AttemptState | undefined,
  baseCommitRef: string,
): R<{ buildPassed: boolean; checkPassed: boolean }> {
  if (!run) return { buildPassed: false, checkPassed: false };
  if (baseAtt?.verdict) {
    if (run.mode === "goal") {
      const det =
        baseAtt.verdict.details && typeof baseAtt.verdict.details === "object"
          ? (baseAtt.verdict.details as Record<string, unknown>)
          : undefined;
      const buildPassed =
        det?.buildPassed === true ||
        (det?.blockedByBuild === false && det?.goalStage !== "build_fail");
      const checkPassed =
        det?.checkPassed === true ||
        (buildPassed &&
          det?.goalStage !== "build_fail" &&
          det?.goalStage !== "build_ok_check_fail" &&
          det?.checkPassed !== false);
      return { buildPassed, checkPassed };
    }
    const ok = baseAtt.verdict.outcome !== "invalid";
    return { buildPassed: ok, checkPassed: ok };
  }
  const eb = run.epochBaseline;
  if (
    eb &&
    eb.judgeEpoch === (run.judgeEpoch ?? 1) &&
    eb.status === "measured" &&
    (!eb.baseCommitRef || eb.baseCommitRef === "HEAD" || eb.baseCommitRef === baseCommitRef)
  ) {
    if (run.mode === "goal") {
      const buildPassed = eb.stage !== "build_fail";
      const checkPassed = buildPassed && eb.stage !== "build_ok_check_fail";
      return { buildPassed, checkPassed };
    }
    return { buildPassed: true, checkPassed: true };
  }
  return { buildPassed: false, checkPassed: false };
}

export function buildAttemptInspectionTools(
  opts: R<{
    runId: string;
    getState: () => M.ControlState;
    readAttemptDiff?: (input: ReadAttemptDiffInput) => Promise<unknown>;
    readAttemptLogs?: (input: ReadAttemptLogsInput) => Promise<unknown>;
  }>,
): P.HarnessTool[] {
  const { runId, getState, readAttemptDiff, readAttemptLogs } = opts;
  const resolveAttemptIdOrThrow = (rawId: string): string => {
    const trimmed = rawId.trim();
    if (!trimmed) throw new ThermiteError("VALIDATION_ERROR", "attemptId is required.");
    const resolved = M.resolveAttemptIdPrefix(getState(), runId, trimmed);
    if (resolved.kind === "found") return resolved.attempt.attemptId;
    if (resolved.kind === "ambiguous") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Ambiguous attemptId prefix "${trimmed}". Matches: ${resolved.matches.join(", ")}. Pass a longer prefix or full attemptId from list_attempts.`,
        { matches: resolved.matches },
      );
    }
    throw new ThermiteError(
      "NOT_FOUND",
      `Attempt "${trimmed}" not found (${resolved.reason ?? "not_found"}). Call list_attempts to inspect valid attempt IDs.`,
    );
  };

  const tools: P.HarnessTool[] = [
    {
      name: "list_attempts",
      description:
        "List recent submitted/judged attempts in this run with short IDs, verdicts, metrics, and goal frontier stages.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 50 },
          laneId: { type: "string" },
          status: {
            type: "string",
            enum: ["submitted", "judged", "held", "promoted", "declined", "invalidated", "aborted"],
          },
        },
      },
      idempotent: true,
      writes: false,
      async execute(input) {
        const o = of(input ?? {});
        const limit =
          typeof o.limit === "number" && Number.isFinite(o.limit)
            ? Math.min(50, Math.max(1, Math.trunc(o.limit)))
            : 20;
        const filterLane = str(o.laneId).trim() || undefined;
        const filterStatus = str(o.status).trim() || undefined;
        const attempts = Object.values(getState().attempts)
          .filter(
            (a) =>
              a.runId === runId &&
              (!filterLane || a.laneId === filterLane) &&
              (!filterStatus || a.status === filterStatus),
          )
          .slice(-limit)
          .reverse()
          .map((a) => {
            const det =
              a.verdict?.details && typeof a.verdict.details === "object"
                ? (a.verdict.details as Record<string, unknown>)
                : undefined;
            const passedGoalIds = Array.isArray(det?.passedGoalIds)
              ? det.passedGoalIds.filter((x): x is string => typeof x === "string")
              : undefined;
            const frontierStage = typeof det?.goalStage === "string" ? det.goalStage : undefined;
            const primary = a.verdict?.metrics?.primary;
            const metricDelta = a.metricDelta ?? a.verdict?.metricDelta;
            const judgedAt = a.verdicts.at(-1)?.judgedAt;
            return {
              attemptId: a.attemptId,
              shortId: a.attemptId.slice(0, 12),
              laneId: a.laneId,
              status: a.status,
              summary: a.summary.slice(0, 200),
              ...(a.verdict?.outcome ? { outcome: a.verdict.outcome } : {}),
              ...(primary !== undefined ? { primary } : {}),
              ...(metricDelta !== undefined ? { metricDelta } : {}),
              ...(passedGoalIds ? { passedGoalIds } : {}),
              ...(frontierStage ? { frontierStage } : {}),
              ...(judgedAt !== undefined ? { createdAt: judgedAt } : {}),
            };
          });
        return { attempts };
      },
    },
  ];

  if (readAttemptDiff) {
    tools.push({
      name: "read_attempt_diff",
      description:
        "Read the git diff for an earlier attempt in this run (accepts full attemptId or unique >= 6-char prefix; compareTo: 'parent' or 'epoch_base').",
      inputSchema: {
        type: "object",
        properties: {
          attemptId: { type: "string" },
          compareTo: { type: "string", enum: ["parent", "epoch_base"] },
        },
        required: ["attemptId"],
      },
      idempotent: true,
      writes: false,
      async execute(input) {
        const o = of(input);
        const aid = resolveAttemptIdOrThrow(str(o.attemptId));
        const cmp = o.compareTo === "epoch_base" ? "epoch_base" : "parent";
        return readAttemptDiff({ runId, attemptId: aid, compareTo: cmp });
      },
    });
  }
  if (readAttemptLogs) {
    tools.push({
      name: "read_attempt_logs",
      description:
        "Read bounded stdout/stderr diagnostics for an earlier attempt in this run (accepts full attemptId or unique >= 6-char prefix; public steps only).",
      inputSchema: {
        type: "object",
        properties: {
          attemptId: { type: "string" },
          stepId: { type: "string" },
          stream: { type: "string", enum: ["stdout", "stderr"] },
          tailLines: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["attemptId"],
      },
      idempotent: true,
      writes: false,
      async execute(input) {
        const o = of(input);
        const aid = resolveAttemptIdOrThrow(str(o.attemptId));
        const stepId = str(o.stepId).trim() || undefined;
        const stream = o.stream === "stdout" || o.stream === "stderr" ? o.stream : undefined;
        const tailLines =
          typeof o.tailLines === "number" && Number.isFinite(o.tailLines)
            ? Math.min(500, Math.max(1, Math.trunc(o.tailLines)))
            : 120;
        return readAttemptLogs({
          runId,
          attemptId: aid,
          ...(stepId ? { stepId } : {}),
          ...(stream ? { stream } : {}),
          tailLines,
          excludeHiddenSteps: true,
        });
      },
    });
  }
  return tools;
}

export function createCampaignEngine(deps: CampaignEngineDeps) {
  const [now, actor] = [deps.now ?? (() => Date.now()), deps.actor ?? ENGINE_ACTOR];
  const defJudge = deps.judgeId ?? STATISTICAL_JUDGE_ID;
  const st = () => deps.record.getState();
  let jobSeq = 0;
  let previewSeq = 0;
  const promotionSweepLocks = new Map<string, Promise<void>>();
  const withPromotionSweepLock = async <T>(runId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = promotionSweepLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    promotionSweepLocks.set(runId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (promotionSweepLocks.get(runId) === tail) {
        promotionSweepLocks.delete(runId);
      }
    }
  };
  const clipHeadTail = (text: string, maxChars = 4_096): string => {
    if (text.length <= maxChars) return text;
    const half = Math.max(128, Math.floor((maxChars - 40) / 2));
    return `${text.slice(0, half)}\n... [${text.length - half * 2} chars omitted] ...\n${text.slice(-half)}`;
  };

  let researchReqSeq = 0;

  async function processEffects(effects: readonly M.Effect[], depth: number): Promise<void> {
    for (const ef of effects) {
      if (ef.kind === "persist_pg")
        for (const s of ef.events) await deps.pluginHost.emitEvent(s.event);
      else if (ef.kind === "sync_git" && deps.onGitSync) {
        await deps.onGitSync(ef, st());
      } else if (ef.kind === "trigger_advisor" && deps.onAdvisor && depth < 3) {
        const advRun = st().runs[ef.runId];
        if (advRun?.status !== "running" || advRun.advisorsPaused) continue;
        const out = await deps.onAdvisor(ef, st());
        if (!out) continue;
        if (out.skipped) {
          if (ef.role === "teacher") {
            const latestTeacherRun = st().runs[ef.runId]?.teacherRun;
            if (latestTeacherRun) {
              await dispatch(
                {
                  type: "teacher.timed_out",
                  runId: ef.runId,
                  token: latestTeacherRun.token,
                  reason: out.skipReason ?? "hook_skipped",
                },
                depth + 1,
              );
            }
          }
          continue;
        }
        const { runId, role, targetId } = ef;
        await dispatch({ type: "advisor.completed", runId, role, targetId, ...out }, depth + 1);
        if (role === "reviewer" && advRun.mode === "research" && targetId && out.answerGrade) {
          await dispatch(
            {
              type: "research.grade_updated",
              runId,
              questionId: targetId,
              grade: out.answerGrade,
              ...(out.finding?.summary ? { rationale: out.finding.summary } : {}),
              judgePlugin: "reviewer",
            },
            depth + 1,
          );
          const curResRun = st().runs[runId];
          const hypIdx = /^hyp-(\d+)$/.exec(targetId)?.[1];
          if (
            hypIdx &&
            curResRun?.researchQuestions?.some((q) => q.id === `q${hypIdx}`) &&
            !curResRun.researchQuestions.some((q) => q.id === targetId)
          ) {
            await dispatch(
              {
                type: "research.grade_updated",
                runId,
                questionId: `q${hypIdx}`,
                grade: out.answerGrade,
                ...(out.finding?.summary ? { rationale: out.finding.summary } : {}),
                judgePlugin: "reviewer",
              },
              depth + 1,
            );
          }
        }
        if (deps.onRecordAdvisor) {
          await Promise.resolve(
            deps.onRecordAdvisor({
              runId,
              role,
              targetId,
              reason: ef.reason,
              finding: out.finding,
              directives: out.directives,
            }),
          ).catch(() => undefined);
        }
      }
    }
  }

  async function dispatch(event: M.DomainEvent, depth = 0): Promise<M.ReduceResult> {
    const res = await deps.record.dispatch(event);
    if (deps.effectsManagedByRecord) return res;
    await processEffects(res.effects, depth);
    return res;
  }
  const requireJudge = (judgeId?: string) => {
    const id = judgeId ?? defJudge;
    const j = deps.pluginHost.getVerifiedJudge(id);
    if (!j) throw conflict(`Judge "${id}" is not calibrated/verified`);
    return j;
  };
  const requireActiveRun = (runId: string, laneId?: string): M.RunState => {
    const run = st().runs[runId];
    if (!run) throw new ThermiteError("NOT_FOUND", `Run "${runId}" not found`);
    if (run.status !== "running") throw conflict(`Run "${runId}" is ${run.status}`);
    if (laneId && run.lanes[laneId]?.status === "paused") throw conflict(`Lane "${laneId}" paused`);
    return run;
  };
  type TurnEndEvent = Extract<P.HarnessEvent, { type: "turn_end" }>;
  const resolveModel = async (req: ModelResolveRequest): Promise<ResolvedAttemptModel> => {
    if (typeof deps.modelConfig === "function") return await deps.modelConfig(req);
    const c = deps.modelConfig;
    const ef = c.model.effort ? { effort: c.model.effort } : {};
    const prov = {
      providerId: c.provider.id,
      modelId: c.model.id,
      ...ef,
      harness: deps.harness.id,
    };
    return { config: c, provenance: prov };
  };
  async function recordUsage(params: {
    runId: string;
    attemptId?: string;
    laneId?: string;
    role: M.ModelRole;
    model: M.AttemptModelProvenance;
    usage?: M.UsageTotals;
  }) {
    if (!params.usage || params.usage.calls <= 0) return;
    await dispatch({
      type: "usage.recorded",
      runId: params.runId,
      ...(params.attemptId ? { attemptId: params.attemptId } : {}),
      ...(params.laneId ? { laneId: params.laneId } : {}),
      role: params.role,
      model: params.model,
      usage: params.usage,
    });
  }
  async function resolveTurnExtensions(params: {
    run: M.RunState;
    role: P.AgentExtensionRole;
    stage: P.AgentExtensionStage;
    laneId?: string;
    attemptId?: string;
    objective?: string;
    explicitCampaignExtensions?: P.CampaignExtensions;
    baseTools: readonly P.HarnessTool[];
  }) {
    const meta = extractSafeManifestMeta(params.run.campaignYaml);
    const campaignExtensions =
      params.explicitCampaignExtensions ??
      meta.extensions ??
      (await deps.getCampaignExtensions?.(params.run));
    return await resolveSessionAgentExtensions({
      pluginHost: deps.pluginHost,
      runId: params.run.runId,
      campaignId: params.run.campaignId,
      mode: params.run.mode,
      role: params.role,
      stage: params.stage,
      nowMs: now(),
      ...(params.laneId !== undefined ? { laneId: params.laneId } : {}),
      ...(params.attemptId !== undefined ? { attemptId: params.attemptId } : {}),
      ...(meta.device ? { device: meta.device } : {}),
      ...(params.run.remoteUrl || meta.repoUrl
        ? { repoUrl: params.run.remoteUrl ?? meta.repoUrl }
        : {}),
      ...((params.objective ?? meta.objective)
        ? { objective: params.objective ?? meta.objective }
        : {}),
      ...(campaignExtensions ? { campaignExtensions } : {}),
      ...(deps.getAgentExtensionApprovals
        ? { getAgentExtensionApprovals: deps.getAgentExtensionApprovals }
        : {}),
      ...(deps.isOfflineMode ? { isOfflineMode: deps.isOfflineMode } : {}),
      additionalReservedToolNames: params.baseTools.map((t) => t.name),
    });
  }
  async function runTurn(t: TurnReq) {
    const { config, provenance } = t.preResolvedModel ?? (await resolveModel(t));
    const { model, provider, credentials, onCredentials, refreshLock, limits } = config;
    const turnSig = t.turnSignal ?? deps.getTurnSignal?.(t.runId, t.laneId);
    const outerSig = t.runSignal ?? deps.runSignal;
    const sig = outerSig && turnSig ? AbortSignal.any([outerSig, turnSig]) : (outerSig ?? turnSig);
    const sw = (e?: TurnEndEvent) =>
      Boolean(turnSig?.aborted && !outerSig?.aborted && e?.stopReason !== "end_turn");
    const getTurnAbortReason = (): string | undefined => {
      if (!turnSig?.aborted || outerSig?.aborted) return undefined;
      return typeof turnSig.reason === "string" ? turnSig.reason : undefined;
    };
    const oc = onCredentials ? { onCredentials } : {};
    const rl = refreshLock ? { refreshLock } : {};
    const s1 = {
      sessionId: t.sid,
      role: t.role,
      ...(t.laneId !== undefined ? { laneId: t.laneId } : {}),
      ...(t.attemptId !== undefined ? { attemptId: t.attemptId } : {}),
      model,
      provider,
      credentials,
      ...oc,
      ...rl,
    };
    const events: P.HarnessEvent[] = [];
    let text = "";
    let turnEnd: TurnEndEvent | undefined;
    let session: P.HarnessSession | null = null;
    let thrown: unknown;
    let hasThrown = false;
    const consumedSteers: PendingSteer[] = [];
    const ctxTracker =
      t.role === "worker" && t.resume === true
        ? createSessionContextTracker({
            ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
            modelId: model.id,
            ...(t.priorSessionCompaction ? { priorSession: t.priorSessionCompaction } : {}),
          })
        : null;
    let compactionThrashCancelled = false;
    const onAbort = () => {
      void session?.cancel("abort").catch(() => {
        // Session may already have completed or closed when abort fires; cancellation is best-effort.
        return undefined;
      });
    };
    sig?.addEventListener("abort", onAbort, { once: true });
    try {
      if (!sw()) {
        const queuedSteers = deps.steering?.consumePendingSteers(t.runId, t.laneId) ?? [];
        consumedSteers.push(...queuedSteers);
        const rawInstr = appendPendingSteers(t.instr, queuedSteers);
        const instr =
          Buffer.byteLength(rawInstr, "utf8") <= MAX_CONTROL_INSTRUCTIONS_BYTES
            ? rawInstr
            : capInstructionsHeadTail(rawInstr, MAX_CONTROL_INSTRUCTIONS_BYTES);
        const s2 = { instructions: instr, tools: t.tools, workspaceDir: t.ws };
        session = await deps.harness.openSession({ ...s1, ...s2 });
        deps.steering?.registerSession({
          runId: t.runId,
          sessionId: session.sessionId,
          ...(t.laneId !== undefined ? { laneId: t.laneId } : {}),
          role: t.role,
          ...(t.attemptId !== undefined ? { attemptId: t.attemptId } : {}),
          session,
        });
        const racedSteers = deps.steering?.consumePendingSteers(t.runId, t.laneId) ?? [];
        consumedSteers.push(...racedSteers);
        for (const rs of racedSteers) {
          await session.steer(rs.data).catch(() => undefined);
        }
        if (!sw()) {
          const effLimits: P.TurnLimits =
            limits?.stallMs !== undefined
              ? limits
              : { ...(limits ?? {}), stallMs: DEFAULT_STALL_MS };
          const to = {
            limits: effLimits,
            ...(sig ? { signal: sig } : {}),
            ...(t.resume === true ? { resume: true } : {}),
            ...(t.turnId !== undefined ? { turnId: t.turnId } : {}),
          };
          for await (const ev of session.runTurn(t.prompt, to)) {
            events.push(ev);
            if (ev.type === "text_delta") text += ev.delta;
            else if (ev.type === "turn_end") turnEnd = ev;
            const health = ctxTracker?.observe(ev);
            if (health?.shouldCancelMidTurn && !compactionThrashCancelled) {
              compactionThrashCancelled = true;
              void session.cancel("handoff").catch(() => {
                // Best-effort mid-turn cancel when native compaction is thrashing.
                return undefined;
              });
            }
          }
        }
      }
    } catch (err) {
      if (!sw(turnEnd) && !compactionThrashCancelled) {
        thrown = err;
        hasThrown = true;
      }
    } finally {
      sig?.removeEventListener("abort", onAbort);
      if (session) {
        deps.steering?.unregisterSession(t.runId, session.sessionId);
        await session.close();
      }
      const abortReasonStr = getTurnAbortReason();
      const skipRequeue =
        abortReasonStr === "lane_reset_discard" || abortReasonStr === "lane_reset_pause";
      if (
        consumedSteers.length > 0 &&
        !skipRequeue &&
        (sw(turnEnd) || (outerSig?.aborted && turnEnd?.stopReason !== "end_turn"))
      ) {
        deps.steering?.requeuePendingSteers(t.runId, consumedSteers);
      }
      deps.onTurnDone?.(t.runId, t.laneId, turnSig);
    }
    const usage = aggregateModelUsage(events);
    if (hasThrown) {
      await recordUsage({
        runId: t.runId,
        attemptId: t.attemptId,
        laneId: t.laneId,
        role: t.role,
        model: provenance,
        usage,
      }).catch(() => {
        // Best-effort usage accounting must not mask the original turn failure.
        return undefined;
      });
      throw thrown;
    }
    const ctxHealth = ctxTracker?.snapshot();
    const cancelRotateReason: SessionRotateReason = ctxHealth?.rotateReason ?? "compaction_thrash";
    const effectiveTurnEnd: TurnEndEvent | undefined = compactionThrashCancelled
      ? {
          ...(turnEnd ?? { type: "turn_end" as const }),
          stopReason: "context_full",
          error:
            cancelRotateReason === "tool_loop"
              ? "Repeated read-only tool loop detected; rotating to a fresh WIP handoff session."
              : "Session compaction thrash detected; rotating to a fresh WIP handoff session.",
        }
      : turnEnd;
    const sessionRotateNeeded = Boolean(
      compactionThrashCancelled || ctxHealth?.shouldRotateSession,
    );
    const sessionRotateReason: SessionRotateReason | undefined = compactionThrashCancelled
      ? cancelRotateReason
      : (ctxHealth?.rotateReason ?? undefined);
    const turnAbortReason = getTurnAbortReason();
    return {
      events,
      text,
      turnEnd: effectiveTurnEnd,
      provenance,
      usage,
      abortedBySwitch: sw(effectiveTurnEnd),
      ...(turnAbortReason !== undefined ? { turnAbortReason } : {}),
      turnCompactions: ctxHealth?.compactions ?? 0,
      sessionRotateNeeded,
      ...(sessionRotateReason ? { sessionRotateReason } : {}),
    };
  }
  async function abortIfSubmitted(
    runId: string,
    attemptId: string | undefined,
    laneId: string | undefined,
    outcome: Exclude<M.JobOutcome, "ok" | "invalid">,
    reason: string,
    jobId?: string,
  ) {
    if (!attemptId) return;
    const att = st().attempts[attemptId];
    if (!att || att.runId !== runId || att.status !== "submitted") return;
    await dispatch({
      type: "attempt.aborted",
      runId,
      attemptId,
      laneId: laneId ?? att.laneId,
      ...(jobId !== undefined ? { jobId } : {}),
      outcome,
      reason,
    });
  }
  const resolveJobCpuPool = (
    curRun: M.RunState,
    machineId: string,
    isPreviewJob: boolean,
    laneId: string | undefined,
    poolId: string | undefined,
  ): { pools: readonly M.ResourcePoolEntry[]; pool?: M.ResourcePoolEntry } => {
    let pools = curRun.config.resources?.pools ?? [];
    if (pools.length === 0 && curRun.campaignYaml) {
      try {
        const parsed = parseCampaignYaml(curRun.campaignYaml);
        pools = parsed.manifest?.resources?.pools ?? [];
      } catch {
        pools = [];
      }
    }
    if (pools.length === 0) return { pools };
    const ordered = M.resolvePoolPrecedence(
      pools,
      isPreviewJob ? { role: "worker", laneId } : { role: "judge" },
    );
    const hasDedicatedJudge = !isPreviewJob && ordered.some((p) => p.role === "judge");
    const pool =
      (poolId
        ? ordered.find(
            (p) =>
              p.poolId === poolId &&
              (!p.machineId || p.machineId === machineId) &&
              (!hasDedicatedJudge || p.role === "judge"),
          )
        : undefined) ??
      ordered.find((p) => p.machineId === machineId) ??
      ordered.find((p) => !p.machineId) ??
      ordered[0];
    return { pools, pool };
  };
  const resolveNeededCpuCoresForPool = (
    pool: M.ResourcePoolEntry,
    pools: readonly M.ResourcePoolEntry[],
    curRun: M.RunState,
    machine: M.MachineState,
    isPreviewJob: boolean,
    baseLease: M.ResourceLease | undefined,
  ): number => {
    if (baseLease?.cpuCores !== undefined && baseLease.cpuCores > 0) {
      return baseLease.cpuCores;
    }
    const par = curRun.config.parallelism;
    const demand = isPreviewJob
      ? (par?.workerDemand ?? par?.experimentDemand)
      : (par?.judgeDemand ?? par?.experimentDemand);
    if (demand?.cpuCores !== undefined && demand.cpuCores > 0) {
      return demand.cpuCores;
    }
    const topo = M.getMachineCpuTopology(machine);
    const resolved = M.resolvePoolCpuSet(pool, topo);
    const resolvedCount =
      resolved.smtExclusive && topo ? resolved.physicalCores : resolved.cpus.length;
    const budget =
      pool.cpuCores !== undefined
        ? resolvedCount > 0
          ? Math.min(pool.cpuCores, resolvedCount)
          : pool.cpuCores
        : resolvedCount > 0
          ? resolvedCount
          : 1;
    let concurrency = 1;
    if (!isPreviewJob && pool.role === "judge") {
      concurrency = Math.max(1, par?.judgeConcurrency ?? 1);
    } else if (M.isLanePoolRole(pool.role)) {
      concurrency = 1;
    } else if (pool.role === "worker") {
      const workerPools = Math.max(
        1,
        pools.filter(
          (p) => p.role === "worker" && (!p.machineId || p.machineId === machine.machineId),
        ).length,
      );
      concurrency = Math.max(1, Math.ceil((par?.workerLanes ?? 1) / workerPools));
    } else {
      concurrency = Math.max(1, (par?.workerLanes ?? 1) + (par?.judgeConcurrency ?? 1));
    }
    return Math.max(1, Math.floor(budget / concurrency));
  };
  const pendingJudgeWaits: PendingJudgeWaitsMap = deps.pendingJudgeWaits ?? new Map();
  const hasPendingJudgeWait = (
    machineId: string,
    deviceIds: readonly string[],
    poolId?: string,
    cpusetOnly?: boolean,
  ): boolean => {
    for (const entries of pendingJudgeWaits.values()) {
      for (const w of entries) {
        if (w.machineId !== machineId) continue;
        // Disjoint CPU-pinned pools (e.g. Worker E-cores vs Judge P-cores) do not preempt each other.
        if (w.cpusetOnly && cpusetOnly && w.poolId && poolId && w.poolId !== poolId) continue;
        if (
          w.deviceIds.length === 0 ||
          deviceIds.length === 0 ||
          deviceIds.some((id) => w.deviceIds.includes(id))
        ) {
          return true;
        }
      }
    }
    return false;
  };
  const isTransientAdmissionReason = (
    reason: string | undefined,
    hasActiveJobs: boolean,
    transient?: boolean,
  ) => {
    if (transient === true) return true;
    if (!reason) return false;
    if (
      reason.startsWith("device_exclusively_leased:") ||
      reason.startsWith("device_busy_for_exclusive_lease:") ||
      reason.startsWith("insufficient_device_milli_share:") ||
      reason.startsWith("device_not_drained:") ||
      reason === "judge_waiting_for_device" ||
      reason === "runner_max_ack_pending_reached" ||
      reason === "judge_concurrency_busy" ||
      reason === "cpuset_unpinned_conflict"
    ) {
      return true;
    }
    return (
      hasActiveJobs &&
      (reason === "insufficient_cpu_cores" ||
        reason === "insufficient_memory_mb" ||
        reason === "cpuset_collision" ||
        reason === "cpuset_smt_sibling_collision" ||
        reason === "pool_cpu_capacity_exhausted" ||
        reason.startsWith("insufficient_disjoint_cpus:"))
    );
  };
  const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  async function execJob(
    rawSpec: JobIn,
    machineId: string,
    ctx: JobRunContext,
    execOpts?: R<{ onDispatched?: () => void }>,
  ) {
    const { customJobId, ...spec } = rawSpec;
    let jobId = customJobId || `job:${spec.runId}:${++jobSeq}`;
    while (st().jobs[jobId]) {
      jobId = customJobId ? `${customJobId}_${++jobSeq}` : `job:${spec.runId}:${++jobSeq}`;
    }
    const run = st().runs[spec.runId];
    const manifestTimeoutMs = extractManifestTimeoutMs(run?.campaignYaml);
    const rawTimeoutMs =
      ctx.timeoutMs ??
      manifestTimeoutMs ??
      run?.config.defaultJobTimeoutMs ??
      M.DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
    const timeoutMs =
      typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? Math.round(rawTimeoutMs)
        : M.DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
    const effectiveLease = spec.resourceLease ?? ctx.resourceLease;
    const resolvedDeviceIds = effectiveLease?.deviceIds?.length
      ? [...effectiveLease.deviceIds]
      : spec.deviceIds;
    const isPreviewJob = spec.kind === "worker_preview" || spec.executionRole === "worker_preview";
    const isCleanRoomJob =
      spec.cleanRoom === true ||
      ctx.cleanRoom === true ||
      spec.executionRole === "clean_room" ||
      ctx.executionRole === "clean_room";
    const judgeConcurrencyLimit = !isPreviewJob
      ? run?.config.parallelism?.judgeConcurrency
      : undefined;
    const specWithLease =
      effectiveLease !== undefined
        ? { ...spec, deviceIds: resolvedDeviceIds, resourceLease: effectiveLease }
        : { ...spec, deviceIds: resolvedDeviceIds };
    const { hiddenFiles: _dropSpecHiddenFiles, ...dispatchableSpec } = specWithLease;

    const previewSlotWaitDeadline = now() + Math.max(timeoutMs, 60_000);
    const reconnectGraceMs = Math.max(0, deps.previewReconnectGraceMs ?? 30_000);
    const reconnectGraceDeadline = now() + reconnectGraceMs;
    const previewReconnectDeadline = Math.min(previewSlotWaitDeadline, reconnectGraceDeadline);
    const drainGraceMs = Math.max(0, deps.drainGraceMs ?? 15_000);
    const drainWaitStartedAtByDevice = new Map<string, number>();
    const clearDrainWaitsForMachine = (mid: string, devIds?: readonly string[]) => {
      if (devIds && devIds.length > 0) {
        for (const id of devIds) drainWaitStartedAtByDevice.delete(`${mid}:${id}`);
        return;
      }
      const pfx = `${mid}:`;
      for (const k of drainWaitStartedAtByDevice.keys()) {
        if (k.startsWith(pfx)) drainWaitStartedAtByDevice.delete(k);
      }
    };
    const judgeWaitToken = !isPreviewJob ? Symbol(jobId) : undefined;
    const isTransientReconnectable = (m: M.MachineState | undefined): boolean =>
      m !== undefined &&
      (m.status === "offline" || m.status === "draining") &&
      !m.degraded &&
      m.wallPassed;
    const filterRejudgeJobsFromState = (s: M.ControlState): M.ControlState => {
      if (!ctx.excludeJobId && !spec.rejudgeOf) return s;
      const filteredJobs: Record<string, M.JobState> = {};
      for (const [id, j] of Object.entries(s.jobs)) {
        if (id === ctx.excludeJobId || M.isControlPlaceholderJobId(id)) continue;
        filteredJobs[id] = j;
      }
      return { ...s, jobs: filteredJobs };
    };
    let deadlineAt = now() + timeoutMs;
    let dispatchedJobId: string | undefined;
    let dispatchedMachineId: string = machineId;
    let dispatchedDeviceIds: readonly string[] = resolvedDeviceIds;
    let dispatchedLease: M.ResourceLease | undefined = effectiveLease;

    try {
      for (;;) {
        if (ctx.runSignal?.aborted) {
          const reason = "Run cancelled while waiting for compute slot";
          if (!spec.rejudgeOf && !isPreviewJob) {
            await abortIfSubmitted(spec.runId, spec.attemptId, spec.laneId, "cancelled", reason);
          }
          return { outcome: "cancelled" as const, passed: false, error: reason };
        }
        const curState = st();
        const curRun = curState.runs[spec.runId];
        if (!curRun || (curRun.status !== "running" && !spec.rejudgeOf)) {
          const reason = `Run "${spec.runId}" is ${curRun?.status ?? "missing"} while waiting for compute slot`;
          if (!spec.rejudgeOf && !isPreviewJob) {
            await abortIfSubmitted(spec.runId, spec.attemptId, spec.laneId, "cancelled", reason);
          }
          return { outcome: "cancelled" as const, passed: false, error: reason };
        }
        const admissionState = filterRejudgeJobsFromState(curState);

        // Dynamic multi-pool Judge/Clean-Room candidate resolution (REQ-170):
        // Build machine-specific (machineId, deviceIds, resourceLease) candidates at dispatch time.
        const dynamicCandidates =
          !isPreviewJob && !ctx.pinMachine && deps.resolveJudgeCandidates
            ? deps.resolveJudgeCandidates({
                runId: spec.runId,
                laneId: spec.laneId ?? "",
                executionRole: isCleanRoomJob ? "clean_room" : "judge",
                cleanRoom: isCleanRoomJob,
                preferredMachineId: machineId,
                ...(ctx.excludeJobId ? { excludeJobId: ctx.excludeJobId } : {}),
              })
            : [];
        const candidates: readonly JudgeCandidate[] =
          dynamicCandidates.length > 0
            ? dynamicCandidates
            : [
                {
                  machineId,
                  deviceIds: resolvedDeviceIds,
                  ...(effectiveLease !== undefined ? { resourceLease: effectiveLease } : {}),
                },
              ];

        // Check run-level judgeConcurrencyLimit ONCE (excluding rejudge:* placeholder jobs!).
        let judgeConcurrencyBusy = false;
        if (
          judgeConcurrencyLimit !== undefined &&
          judgeConcurrencyLimit > 0 &&
          !spec.rejudgeOf &&
          !isPreviewJob
        ) {
          const activeRunJudges = Object.values(curState.jobs).filter(
            (j) =>
              j.runId === spec.runId &&
              j.status !== "finished" &&
              j.kind !== "worker_preview" &&
              j.executionRole !== "worker_preview" &&
              j.laneId !== "prepare-runtime" &&
              !M.isControlPlaceholderJobId(j.jobId) &&
              j.jobId !== ctx.excludeJobId,
          ).length;
          if (activeRunJudges >= judgeConcurrencyLimit) {
            judgeConcurrencyBusy = true;
          }
        }

        // Only register Judge preemption when this Judge is eligible to dispatch (not capped by
        // judgeConcurrencyLimit), so a concurrency-capped Judge never starves idle GPUs in
        // multi-GPU shared pools.
        if (judgeWaitToken) {
          if (judgeConcurrencyBusy) {
            pendingJudgeWaits.delete(judgeWaitToken);
          } else {
            pendingJudgeWaits.set(
              judgeWaitToken,
              candidates.map((c) => {
                const cDevIds = c.resourceLease?.deviceIds?.length
                  ? [...c.resourceLease.deviceIds]
                  : [...c.deviceIds];
                const cPoolId = c.resourceLease?.poolId ?? c.poolId;
                return {
                  machineId: c.machineId,
                  deviceIds: cDevIds,
                  ...(cPoolId !== undefined ? { poolId: cPoolId } : {}),
                  cpusetOnly: isDisjointCpuPinnedLease(
                    curState,
                    c.machineId,
                    c.resourceLease,
                    spec.runId,
                  ),
                };
              }),
            );
          }
        }

        let anyTransientBusy = false;
        let lastBusyReason: string | undefined = judgeConcurrencyBusy
          ? "judge_concurrency_busy"
          : undefined;
        let anyHealthyOrReconnecting = false;
        let firstPermanentError: string | undefined;

        if (judgeConcurrencyBusy) {
          anyTransientBusy = true;
          anyHealthyOrReconnecting = candidates.some((c) => {
            const m = curState.machines[c.machineId];
            return (
              M.isMachineEligible(m) ||
              (isTransientReconnectable(m) && now() < reconnectGraceDeadline)
            );
          });
        } else {
          for (const cand of candidates) {
            const candMachineId = cand.machineId;
            const candBaseLease = cand.resourceLease;
            const candDeviceIds = candBaseLease?.deviceIds?.length
              ? [...candBaseLease.deviceIds]
              : [...cand.deviceIds];
            const targetMachine = curState.machines[candMachineId];
            if (!targetMachine) {
              if (!firstPermanentError) {
                firstPermanentError = `Machine "${candMachineId}" is not enrolled`;
              }
              continue;
            }
            const isHealthy =
              targetMachine.status === "online" &&
              targetMachine.wallPassed &&
              !targetMachine.degraded;
            const isReconnecting =
              !isHealthy &&
              isTransientReconnectable(targetMachine) &&
              now() < (isPreviewJob ? previewReconnectDeadline : reconnectGraceDeadline);
            if (isHealthy || isReconnecting) anyHealthyOrReconnecting = true;
            const externalLeases = deps.pluginHost.getExternalMachineLeases?.(candMachineId) ?? [];
            const activeMachineJobs = Object.values(admissionState.jobs).filter(
              (j) =>
                j.machineId === candMachineId &&
                j.status !== "finished" &&
                !M.isControlPlaceholderJobId(j.jobId),
            ).length;
            const hasActiveMachineJobs =
              activeMachineJobs > 0 ||
              targetMachine.activeJobs.some(
                (id) => id !== ctx.excludeJobId && !M.isControlPlaceholderJobId(id),
              ) ||
              externalLeases.length > 0;

            let candBusyReason: string | undefined;
            let candAttemptLease: M.ResourceLease | undefined = candBaseLease;
            if (candBaseLease?.cpusetCpus === undefined) {
              const { pools: runPools, pool: matchedCpuPool } = resolveJobCpuPool(
                curRun,
                candMachineId,
                isPreviewJob,
                spec.laneId,
                candBaseLease?.poolId ?? cand.poolId,
              );
              const hasExplicitCpuSet = matchedCpuPool?.cpuSet !== undefined;
              const hasCoreClass =
                matchedCpuPool?.cpuCoreClass === "p_core" ||
                matchedCpuPool?.cpuCoreClass === "e_core";
              const explicitPinRequested = hasExplicitCpuSet || hasCoreClass;
              const machineTopo = M.getMachineCpuTopology(targetMachine);
              const wantsPoolCpuPin =
                matchedCpuPool !== undefined &&
                (explicitPinRequested ||
                  (matchedCpuPool.cpuSmtPolicy === "one_thread_per_core" &&
                    machineTopo?.cpusetEnforceable === true));
              if (wantsPoolCpuPin && matchedCpuPool) {
                const cpuVal = M.validateMachineCpuPools(runPools, targetMachine, {
                  mode: curRun.mode,
                });
                if (cpuVal.errors.length > 0) {
                  if (!firstPermanentError) {
                    firstPermanentError = `CPU core pinning rejected on "${candMachineId}": ${cpuVal.errors.join(" ")}`;
                  }
                  continue;
                }
                const neededCpuCores = resolveNeededCpuCoresForPool(
                  matchedCpuPool,
                  runPools,
                  curRun,
                  targetMachine,
                  isPreviewJob,
                  candBaseLease,
                );
                const alloc = M.allocateCpuSetForJob({
                  pool: matchedCpuPool,
                  machine: targetMachine,
                  cpuCores: neededCpuCores,
                  state: admissionState,
                  externalLeases,
                });
                if (!alloc.ok) {
                  if (
                    isTransientAdmissionReason(alloc.reason, hasActiveMachineJobs, alloc.transient)
                  ) {
                    candBusyReason = alloc.reason;
                  } else {
                    if (!firstPermanentError) {
                      firstPermanentError = `CPU core pinning rejected on "${candMachineId}": ${alloc.reason}`;
                    }
                    continue;
                  }
                } else {
                  const baseLease = candBaseLease ?? {
                    gpuMilliShare: 0,
                    ...(candDeviceIds.length > 0 ? { deviceIds: [...candDeviceIds] } : {}),
                  };
                  candAttemptLease = {
                    ...baseLease,
                    ...(matchedCpuPool.poolId && !candBaseLease?.poolId
                      ? { poolId: matchedCpuPool.poolId }
                      : {}),
                    ...(candBaseLease?.cpuCores === undefined
                      ? { cpuCores: alloc.cpus.length }
                      : {}),
                    ...(baseLease.gpuMilliShare === 0 ? { exclusive: false } : {}),
                    cpusetCpus: alloc.cpusetCpus,
                    cpuSmtExclusive: alloc.cpuSmtExclusive,
                  };
                }
              }
            }
            if (isPreviewJob && !candBusyReason) {
              const candPoolId = candAttemptLease?.poolId ?? cand.poolId;
              const candCpusetOnly = isDisjointCpuPinnedLease(
                curState,
                candMachineId,
                candAttemptLease,
                spec.runId,
              );
              if (hasPendingJudgeWait(candMachineId, candDeviceIds, candPoolId, candCpusetOnly)) {
                candBusyReason = "judge_waiting_for_device";
              }
            }
            if (!candBusyReason) {
              const gpuDevIds = candDeviceIds.filter((id) => {
                const dev = targetMachine.devices.find((d) => d.id === id);
                return dev ? dev.kind !== "cpu" : true;
              });
              const admissionLease: M.ResourceLease | undefined =
                candAttemptLease ??
                (externalLeases.length > 0 && gpuDevIds.length > 0
                  ? {
                      gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE * gpuDevIds.length,
                      deviceIds: gpuDevIds,
                      exclusive: true,
                    }
                  : undefined);
              if (admissionLease !== undefined) {
                const admission = M.canAdmitJobOnMachine(
                  admissionState,
                  targetMachine,
                  admissionLease,
                  externalLeases,
                );
                if (!admission.ok) {
                  if (admission.reason === "machine_ineligible" && isReconnecting) {
                    candBusyReason = "machine_ineligible";
                  } else if (
                    isTransientAdmissionReason(
                      admission.reason,
                      hasActiveMachineJobs,
                      admission.transient,
                    )
                  ) {
                    candBusyReason = admission.reason;
                  } else {
                    if (!firstPermanentError) {
                      firstPermanentError = `Fractional admission rejected on "${candMachineId}": ${admission.reason ?? "capacity_exceeded"}`;
                    }
                    continue;
                  }
                }
              } else if (!isHealthy) {
                if (isReconnecting) {
                  candBusyReason = "machine_ineligible";
                } else {
                  if (!firstPermanentError) {
                    firstPermanentError = targetMachine.degraded
                      ? `Machine "${candMachineId}" is degraded`
                      : !targetMachine.wallPassed
                        ? `Machine "${candMachineId}" wall self-test has not passed`
                        : `Machine "${candMachineId}" is ${targetMachine.status}`;
                  }
                  continue;
                }
              }
            }
            // Active Thermite sibling jobs on THIS candidate's device(s) do not consume drain grace,
            // while unrelated jobs on sibling GPUs (e.g. worker_preview on cuda-1) never reset cuda-0's grace timer.
            if (candBusyReason) {
              clearDrainWaitsForMachine(candMachineId, candDeviceIds);
            }
            if (!candBusyReason && !isPreviewJob) {
              const undrainedId = findUndrainedDevice(
                curState,
                candMachineId,
                candDeviceIds,
                candAttemptLease,
                spec.runId,
                {
                  ...(ctx.excludeJobId ? { excludeJobId: ctx.excludeJobId } : {}),
                  externalLeases,
                },
              );
              if (undrainedId !== null) {
                const drainKey = `${candMachineId}:${undrainedId}`;
                const deviceHasActiveJob = hasActiveThermiteWorkloadOnDevice(
                  curState,
                  candMachineId,
                  undrainedId,
                  ctx.excludeJobId,
                  externalLeases,
                );
                if (deviceHasActiveJob) {
                  drainWaitStartedAtByDevice.delete(drainKey);
                  candBusyReason = `device_not_drained:${undrainedId}`;
                } else {
                  let waitStart = drainWaitStartedAtByDevice.get(drainKey);
                  if (waitStart === undefined) {
                    waitStart = now();
                    drainWaitStartedAtByDevice.set(drainKey, waitStart);
                  }
                  if (drainGraceMs > 0 && now() - waitStart < drainGraceMs) {
                    candBusyReason = `device_not_drained:${undrainedId}`;
                  } else {
                    if (!firstPermanentError) {
                      firstPermanentError = `Device "${undrainedId}" on "${candMachineId}" not drained`;
                    }
                    continue;
                  }
                }
              } else {
                clearDrainWaitsForMachine(candMachineId, candDeviceIds);
              }
            }
            if (candBusyReason) {
              anyTransientBusy = true;
              lastBusyReason = candBusyReason;
              continue;
            }

            // Candidate is admissible right now: start deadlineAt at dispatch time (REQ-170)!
            const attemptDispatchableSpec =
              candAttemptLease !== undefined
                ? {
                    ...dispatchableSpec,
                    deviceIds: candDeviceIds,
                    resourceLease: candAttemptLease,
                  }
                : { ...dispatchableSpec, deviceIds: candDeviceIds };
            deadlineAt = now() + timeoutMs;
            const dispRes = await dispatch({
              type: "job.dispatched",
              jobId,
              machineId: candMachineId,
              ...attemptDispatchableSpec,
              deadlineAt,
            });
            const dispEf = dispRes.effects.find((ef): ef is DispEf => ef.kind === "dispatch_job");
            dispatchedJobId = dispEf?.job.jobId;
            if (dispatchedJobId && dispRes.state.jobs[dispatchedJobId]) {
              dispatchedMachineId = candMachineId;
              dispatchedDeviceIds = candDeviceIds;
              dispatchedLease =
                dispRes.state.jobs[dispatchedJobId]?.resourceLease ?? candAttemptLease;
              execOpts?.onDispatched?.();
              break;
            }
            const m = dispRes.state.machines[candMachineId];
            const postRun = dispRes.state.runs[spec.runId];
            const retryAdmissionState = filterRejudgeJobsFromState(dispRes.state);
            const retryExternalLeases =
              deps.pluginHost.getExternalMachineLeases?.(candMachineId) ?? [];
            const retryGpuDevIds = m
              ? candDeviceIds.filter((id) => {
                  const dev = m.devices.find((d) => d.id === id);
                  return dev ? dev.kind !== "cpu" : true;
                })
              : [];
            const retryAdmissionLease: M.ResourceLease | undefined =
              candAttemptLease ??
              (retryExternalLeases.length > 0 && retryGpuDevIds.length > 0
                ? {
                    gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE * retryGpuDevIds.length,
                    deviceIds: retryGpuDevIds,
                    exclusive: true,
                  }
                : undefined);
            const retryAdmission =
              retryAdmissionLease !== undefined &&
              postRun?.status === "running" &&
              m &&
              M.isMachineEligible(m)
                ? M.canAdmitJobOnMachine(
                    retryAdmissionState,
                    m,
                    retryAdmissionLease,
                    retryExternalLeases,
                  )
                : null;
            const retryActive =
              m !== undefined &&
              (m.activeJobs.some(
                (id) => id !== ctx.excludeJobId && !M.isControlPlaceholderJobId(id),
              ) ||
                retryExternalLeases.length > 0 ||
                Object.values(retryAdmissionState.jobs).some(
                  (j) =>
                    j.machineId === candMachineId &&
                    j.status !== "finished" &&
                    !M.isControlPlaceholderJobId(j.jobId),
                ));
            const retryReconnecting =
              isTransientReconnectable(m) &&
              now() < (isPreviewJob ? previewReconnectDeadline : reconnectGraceDeadline);
            if (
              retryReconnecting ||
              (retryAdmission &&
                !retryAdmission.ok &&
                isTransientAdmissionReason(
                  retryAdmission.reason,
                  retryActive,
                  retryAdmission.transient,
                ))
            ) {
              anyTransientBusy = true;
              lastBusyReason = retryAdmission?.reason ?? "machine_ineligible";
              if (M.isMachineEligible(m) || retryReconnecting) anyHealthyOrReconnecting = true;
              continue;
            }
            if (!firstPermanentError) {
              firstPermanentError = !postRun
                ? `Run "${spec.runId}" is not available for job dispatch`
                : !m
                  ? `Machine "${candMachineId}" is not enrolled`
                  : m.degraded
                    ? `Machine "${candMachineId}" is degraded`
                    : !m.wallPassed
                      ? `Machine "${candMachineId}" wall self-test has not passed`
                      : m.status !== "online"
                        ? `Machine "${candMachineId}" is ${m.status}`
                        : `Job "${jobId}" dispatch rejected`;
            }
          }
        }
        if (dispatchedJobId) break;

        if (anyTransientBusy) {
          if (isPreviewJob && now() >= previewSlotWaitDeadline) {
            const reason = `Timed out waiting for compute slot on "${machineId}": ${lastBusyReason ?? "busy"}`;
            return { outcome: "timeout" as const, passed: false, error: reason };
          }
          if (!isPreviewJob && !anyHealthyOrReconnecting && now() >= reconnectGraceDeadline) {
            const reason =
              firstPermanentError ??
              `No eligible Judge machine available while waiting for slot (${lastBusyReason ?? "busy"})`;
            if (!spec.rejudgeOf) {
              await abortIfSubmitted(
                spec.runId,
                spec.attemptId,
                spec.laneId,
                "crash_infra",
                reason,
              );
            }
            return { outcome: "crash_infra" as const, passed: false, error: reason };
          }
          await sleepWithSignal(75, ctx.runSignal);
          continue;
        }

        const reason = firstPermanentError ?? `Job "${jobId}" dispatch rejected`;
        if (!spec.rejudgeOf && !isPreviewJob) {
          await abortIfSubmitted(spec.runId, spec.attemptId, spec.laneId, "crash_infra", reason);
        }
        return { outcome: "crash_infra" as const, passed: false, error: reason };
      }
    } finally {
      if (judgeWaitToken) pendingJudgeWaits.delete(judgeWaitToken);
    }
    const base = {
      type: "job.finished" as const,
      jobId,
      machineId: dispatchedMachineId,
      runId: spec.runId,
    };
    const finalDispatchSpec =
      dispatchedLease !== undefined
        ? { ...dispatchableSpec, deviceIds: dispatchedDeviceIds, resourceLease: dispatchedLease }
        : { ...dispatchableSpec, deviceIds: dispatchedDeviceIds };
    const finalCtx =
      dispatchedLease !== undefined ? { ...ctx, resourceLease: dispatchedLease } : ctx;
    let res: JobRunResult;
    try {
      res = await deps.runJob({ ...finalDispatchSpec, jobId, deadlineAt }, finalCtx);
    } catch (err) {
      if (err instanceof ControlShutdownDetachError) {
        // Leave durable job running on the runner & in Postgres for Control restart re-attachment.
        throw err;
      }
      if (st().jobs[jobId]?.status !== "finished") {
        const errText = M.sanitizeJobError(err instanceof Error ? err.message : String(err));
        await dispatch({
          ...base,
          outcome: "cancelled",
          ...(errText !== undefined ? { error: errText } : {}),
        });
      }
      throw err;
    }
    const {
      outcome,
      errorHash,
      metrics,
      artifactsDigest,
      runtimeImageDigest,
      runtimeCacheHit,
      stepResults: rawStepResults,
      uploadedArtifacts,
      artifactWarnings,
    } = res;
    const rawError = M.sanitizeJobError(res.error);
    const error =
      ctx.hiddenFiles?.length && outcome !== "ok" ? "Dynamic hidden verification failed" : rawError;
    const stepResults = sanitizeJobStepResults(rawStepResults);
    if (st().jobs[jobId]?.status !== "finished") {
      await dispatch({
        ...base,
        outcome,
        errorHash,
        ...(error !== undefined ? { error } : {}),
        metrics,
        artifactsDigest,
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
        ...(stepResults !== undefined ? { stepResults } : {}),
        ...(uploadedArtifacts?.length ? { uploadedArtifacts } : {}),
        ...(artifactWarnings?.length ? { artifactWarnings } : {}),
      });
    }
    return {
      ...res,
      ...(error !== undefined ? { error } : {}),
      ...(stepResults !== undefined ? { stepResults } : {}),
    };
  }
  async function runWorkerTrial(
    req: TrialBase & {
      snapshotDir?: string;
      build?: string;
      check?: string;
      goals?: readonly GoalCheckSpec[];
      guards?: readonly M.GuardMetric[];
      direction?: ScoreDirection;
      reviewPanel?: boolean;
    },
  ) {
    const { runId, laneId, attemptId, repoId, baseRef, parentId, editablePaths } = req;
    const run = requireActiveRun(runId, laneId);
    const resolvedModel = await resolveModel({
      runId,
      role: "worker",
      laneId,
      attemptId,
      specOverride: req.specOverride,
    });
    const curLaneInit = run.lanes[laneId];
    const draftRefName = runWipDraftRefName(runId, laneId);
    let checkoutRef = baseRef;
    let resumedWip = false;
    let initWipBaseCommitRef: string | undefined;
    let initWipBaseAttemptId: string | undefined = parentId;
    if (
      (run.mode === "goal" || run.mode === "hill_climb") &&
      curLaneInit?.wipCommitRef &&
      curLaneInit.wipBaseCommitRef
    ) {
      const existingDraft = deps.worktrees.readWipDraftRef
        ? await deps.worktrees.readWipDraftRef(repoId, runId, laneId).catch(() => null)
        : null;
      checkoutRef = existingDraft?.commitRef ?? curLaneInit.wipCommitRef;
      resumedWip = true;
      initWipBaseCommitRef = curLaneInit.wipBaseCommitRef;
      initWipBaseAttemptId = curLaneInit.wipBaseAttemptId ?? parentId;
    }
    let wt: Awaited<ReturnType<WorktreeManager["createTrialWorktree"]>>;
    try {
      wt = await deps.worktrees.createTrialWorktree({
        repoId,
        trialId: attemptId,
        ref: checkoutRef,
      });
    } catch (err) {
      if (!resumedWip) throw err;
      resumedWip = false;
      initWipBaseCommitRef = undefined;
      initWipBaseAttemptId = parentId;
      wt = await deps.worktrees.createTrialWorktree({ repoId, trialId: attemptId, ref: baseRef });
    }
    let wipBaseCommitRef = initWipBaseCommitRef ?? wt.baseCommit;
    let wipBaseAttemptId = initWipBaseAttemptId;
    let activeIdeaId: string | undefined =
      req.ideaId ??
      curLaneInit?.activeIdeaId ??
      Object.values(st().ideas).find(
        (i) => i.runId === runId && i.status === "claimed" && i.claimedByLaneId === laneId,
      )?.ideaId;
    let activeIdeaClaimToken: number | undefined =
      req.ideaClaimToken ?? (activeIdeaId ? st().ideas[activeIdeaId]?.claimToken : undefined);

    const previewDeviceIds = req.workerPreviewLease?.deviceIds?.length
      ? [...req.workerPreviewLease.deviceIds]
      : (req.deviceIds ?? []);
    const previewMachineId = req.workerPreviewMachineId ?? req.machineId;
    const hasWorkerPreviewDevice =
      req.hasWorkerPreviewDevice ?? Boolean(req.enableWorkerPreview && previewMachineId);
    const workerDeviceLabel =
      req.workerDeviceLabel ?? formatDeviceLabel(previewMachineId, previewDeviceIds);
    const judgeDeviceLabel =
      req.judgeDeviceLabel ?? formatDeviceLabel(req.machineId, req.deviceIds ?? []);
    const resolvePreviewComparability = (stateSnap: M.ControlState) => {
      const liveRun = stateSnap.runs[runId];
      const pools = liveRun?.config.resources?.pools ?? [];
      const workerPool = req.workerPreviewLease?.poolId
        ? pools.find((p) => p.poolId === req.workerPreviewLease?.poolId)
        : pools.length > 0
          ? M.resolvePoolPrecedence(pools, { role: "worker", laneId })[0]
          : undefined;
      const judgePool = req.resourceLease?.poolId
        ? pools.find((p) => p.poolId === req.resourceLease?.poolId)
        : pools.length > 0
          ? M.resolvePoolPrecedence(pools, { role: "judge" })[0]
          : undefined;
      return M.classifyWorkerPreviewComparability({
        workerMachineId: previewMachineId,
        judgeMachineId: req.machineId,
        workerDeviceIds: previewDeviceIds,
        judgeDeviceIds: req.deviceIds,
        workerLease: req.workerPreviewLease,
        judgeLease: req.resourceLease,
        workerPool,
        judgePool,
        workerMachine: stateSnap.machines[previewMachineId],
        judgeMachine: stateSnap.machines[req.machineId],
        workerLanes: liveRun?.config.parallelism?.workerLanes,
      });
    };

    type AcceptedSubmission = {
      commit: R<{ commitRef: string; treeHash: string; changedFiles: string[]; patch: string }>;
      summary: string;
      baseCommitRef: string;
      baseAttemptId?: string;
      targetGoalIds?: readonly string[];
      ideaId?: string;
      ideaClaimToken?: number;
    };
    type TurnAction =
      | { kind: "submitted"; submission: AcceptedSubmission }
      | {
          kind: "discarded";
          shelvedRef?: string;
          resetToCommitRef: string;
          resetToAttemptId?: string;
        }
      | { kind: "escalated"; needId: string; deduplicated: boolean };

    let turnAction: TurnAction | undefined;
    let turn: Awaited<ReturnType<typeof runTurn>> | undefined;
    let usageAccounted = false;

    const renewActiveIdea = async () => {
      if (!activeIdeaId) return;
      const liveIdea = st().ideas[activeIdeaId];
      const token = activeIdeaClaimToken ?? liveIdea?.claimToken;
      if (
        liveIdea?.status !== "claimed" ||
        liveIdea.claimedByLaneId !== laneId ||
        token === undefined
      ) {
        return;
      }
      await dispatch({
        type: "idea.renewed",
        runId,
        ideaId: activeIdeaId,
        laneId,
        claimToken: token,
      }).catch(() => undefined);
    };

    const releaseActiveIdea = async (reason: string, infra: boolean) => {
      if (!activeIdeaId) return;
      const liveIdea = st().ideas[activeIdeaId];
      if (liveIdea?.status !== "claimed" || liveIdea.claimedByLaneId !== laneId) {
        activeIdeaId = undefined;
        activeIdeaClaimToken = undefined;
        return;
      }
      const token = activeIdeaClaimToken ?? liveIdea.claimToken;
      await dispatch({
        type: "idea.released",
        runId,
        ideaId: activeIdeaId,
        ...(token !== undefined ? { claimToken: token } : {}),
        reason: reason.slice(0, 200),
        infra,
      }).catch(() => undefined);
      activeIdeaId = undefined;
      activeIdeaClaimToken = undefined;
    };

    const findBaseAttemptForWip = (
      stateSnap: M.ControlState,
      baseCommit: string,
      baseAttId?: string,
    ) => {
      const r = stateSnap.runs[runId];
      if (!r) return undefined;
      const ok = (a: M.AttemptState | undefined): a is M.AttemptState =>
        M.isUsableAttemptBase(r, a, { requireSameEpoch: true });
      if (baseAttId) {
        const direct = stateSnap.attempts[baseAttId];
        if (ok(direct)) return direct;
      }
      return Object.values(stateSnap.attempts).find(
        (a) => ok(a) && a.commitRef === baseCommit && a.verdict !== undefined,
      );
    };

    const notReady = (
      reasonCode: SubmitNotReadyReasonCode,
      detail: string,
      nextAction: string,
      meta?: Readonly<Record<string, unknown>>,
    ): SubmitNotReady => ({
      ok: false,
      code: "NOT_READY",
      reasonCode,
      detail,
      nextAction,
      ...(meta ? { meta } : {}),
    });

    try {
      if (req.snapshotDir) {
        const [wtR, snapR] = [await real(wt.worktreeDir), await real(req.snapshotDir)];
        if (isInsideRoot(wtR, snapR) || isInsideRoot(snapR, wtR))
          throw new ThermiteError("FORBIDDEN", "Judge snapshot overlaps worker worktree");
      }
      const allowedPaths = editablePaths ?? ["**"];
      const runtimeManifest = req.runtime ? { runtime: req.runtime } : undefined;
      const publicGoals = (req.goals ?? []).filter((g) => g.hidden !== true);
      const hiddenGoalIds = new Set(
        (req.goals ?? []).filter((g) => g.hidden === true).map((g) => g.id),
      );
      const visibleCasesSet = req.visibleCases ? new Set(req.visibleCases) : null;
      const preTurnTreeState = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: allowedPaths,
        baseCommitRef: wipBaseCommitRef,
        includePatch: false,
        ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
      }).catch(() => null);
      const preTurnTreeHash = preTurnTreeState?.treeHash;
      let remoteExecCalls = 0;

      await dispatch({
        type: "lane.wip_updated",
        runId,
        laneId,
        workingPhase: "working",
        workerDeviceLabel,
        judgeDeviceLabel,
        wipBaseCommitRef,
        ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
      }).catch(() => undefined);

      const executeGoalPreview = async (
        pOpts: R<{
          goal: GoalCheckSpec;
          runBuildArg: boolean;
          runCheckArg: boolean;
          commitRefOverride?: string;
          treeHashOverride?: string;
          changedFilesOverride?: string[];
          dirtyOverride?: boolean;
        }>,
      ) => {
        const pSeq = ++previewSeq;
        let commitRef: string;
        let treeHash: string;
        let changedFiles: string[];
        let dirty: boolean;
        if (pOpts.commitRefOverride && pOpts.treeHashOverride) {
          commitRef = pOpts.commitRefOverride;
          treeHash = pOpts.treeHashOverride;
          changedFiles = pOpts.changedFilesOverride ?? [];
          dirty = pOpts.dirtyOverride ?? changedFiles.length > 0;
        } else {
          const wipRef = runWipPreviewRefName(runId, laneId, pSeq);
          const snap = await snapshotWorktreeToRef(wt.worktreeDir, wipRef, {
            editablePaths: allowedPaths,
            baseCommitRef: wipBaseCommitRef,
            message: `Preview ${attemptId} #${pSeq}`,
            ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
          });
          commitRef = snap.commitRef;
          treeHash = snap.treeHash;
          changedFiles = snap.changedFiles;
          dirty = snap.dirty;
          if (dirty) {
            const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
              editablePaths: allowedPaths,
              baseCommitRef: wipBaseCommitRef,
              message: `Preview draft ${attemptId} #${pSeq}`,
              ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
            });
            await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
          }
        }
        const liveState = st();
        const liveRun = liveState.runs[runId];
        const baseAtt = findBaseAttemptForWip(liveState, wipBaseCommitRef, wipBaseAttemptId);
        const baseSteps = resolveBaseStepStatus(liveRun, baseAtt, wipBaseCommitRef);
        const skipBuildByWatch = shouldSkipBuildOrCheckByWatchPaths({
          watchPaths: req.buildWatchPaths,
          changedFiles,
          baseStepPassed: baseSteps.buildPassed,
          cleanRoom: false,
        });
        const skipCheckByWatch = shouldSkipBuildOrCheckByWatchPaths({
          watchPaths: req.checkWatchPaths,
          changedFiles,
          baseStepPassed: baseSteps.checkPassed,
          cleanRoom: false,
        });
        const hasBuildCmd = Boolean(req.build?.trim());
        const hasCheckCmd = Boolean(req.check?.trim());
        const wantBuild = pOpts.runBuildArg && hasBuildCmd && !skipBuildByWatch;
        const wantCheck = pOpts.runCheckArg && hasCheckCmd && !skipCheckByWatch;
        const steps = buildGoalStepSpecs({
          build: wantBuild ? req.build : undefined,
          check: wantCheck ? req.check : undefined,
          goals: [pOpts.goal],
        });
        await dispatch({
          type: "lane.wip_updated",
          runId,
          laneId,
          workingPhase: "previewing",
          workerDeviceLabel,
          judgeDeviceLabel,
          ...(dirty ? { wipRef: draftRefName, wipCommitRef: commitRef } : {}),
          wipTreeHash: treeHash,
          wipBaseCommitRef,
          ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
        }).catch(() => undefined);

        const previewJobId = `preview:${runId}:${laneId}:${pSeq}`;
        remoteExecCalls += 1;
        const res = await execJob(
          {
            customJobId: previewJobId,
            runId,
            laneId,
            deviceIds: previewDeviceIds,
            kind: "worker_preview",
            commitRef,
            executionRole: "worker_preview",
            cleanRoom: false,
            ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
          },
          previewMachineId,
          {
            snapshotDir: req.snapshotDir,
            worktreeDir: wt.worktreeDir,
            commitRef,
            role: "worker_preview",
            executionRole: "worker_preview",
            cleanRoom: false,
            includeHidden: false,
            ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
            ...(steps.length ? { steps } : {}),
            ...(req.runtime ? { runtime: req.runtime } : {}),
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            ...(req.runSignal ? { runSignal: req.runSignal } : {}),
          },
        );
        const evalRes = evaluateGoalSteps(
          {
            goals: [pOpts.goal],
            build: wantBuild ? req.build : undefined,
            check: wantCheck ? req.check : undefined,
            reviewPanel: req.reviewPanel,
          },
          res,
        );
        const buildPassed: boolean | undefined = wantBuild
          ? (evalRes.buildPassed ?? res.outcome === "ok")
          : skipBuildByWatch
            ? true
            : !hasBuildCmd
              ? true
              : undefined;
        const checkPassed: boolean | undefined = wantCheck
          ? (evalRes.checkPassed ?? (res.outcome === "ok" && buildPassed !== false))
          : skipCheckByWatch
            ? true
            : !hasCheckCmd
              ? true
              : undefined;
        const isDetGoal = pOpts.goal.run.trim().length > 0;
        const goalPassed = !isDetGoal || evalRes.passedGoalIds.includes(pOpts.goal.id);
        const passedGoalIds = evalRes.passedGoalIds;
        const failedGoalIds = isDetGoal && !goalPassed ? [pOpts.goal.id] : [];
        const checkItems: boolean[] = [
          ...(hasBuildCmd ? [buildPassed === true] : []),
          ...(hasCheckCmd ? [checkPassed === true] : []),
          ...(isDetGoal ? [goalPassed] : []),
        ];
        const checksTotal = checkItems.length;
        const checksPassed = checkItems.filter(Boolean).length;
        const previewFailed =
          res.outcome !== "ok" ||
          buildPassed === false ||
          checkPassed === false ||
          failedGoalIds.length > 0;
        const firstFailedStep = (res.stepResults ?? []).find(
          (sr) => sr.outcome !== "ok" && sr.outcome !== "skipped",
        );
        const previewErrorHash = previewFailed
          ? res.errorHash?.trim() ||
            firstFailedStep?.errorHash?.trim() ||
            computePreviewErrorHash([
              res.error,
              firstFailedStep?.error,
              firstFailedStep?.detail,
              evalRes.goalChecks.find((c) => !c.passed)?.detail,
              `goal:${pOpts.goal.id}:${res.outcome}`,
            ])
          : undefined;
        const rawPreviewErr =
          firstFailedStep?.error?.trim() ||
          firstFailedStep?.detail?.trim() ||
          evalRes.goalChecks.find((c) => !c.passed)?.detail?.trim() ||
          res.error?.trim() ||
          "";
        const previewError =
          previewFailed && rawPreviewErr ? M.sanitizeJobExcerpt(rawPreviewErr, 600) : undefined;
        const previewFailedStepId = previewFailed
          ? (firstFailedStep?.id ?? failedGoalIds[0])
          : undefined;
        const readyToSubmit =
          !previewFailed &&
          (!hasBuildCmd || buildPassed === true) &&
          (!hasCheckCmd || checkPassed === true) &&
          goalPassed &&
          changedFiles.length > 0;

        const lastPreview: M.LaneLastPreview = {
          treeHash,
          commitRef,
          targetGoalId: pOpts.goal.id,
          outcome: res.outcome,
          ...(buildPassed !== undefined ? { buildPassed } : {}),
          ...(checkPassed !== undefined ? { checkPassed } : {}),
          passedGoalIds,
          failedGoalIds,
          checksPassed,
          checksTotal,
          machineId: previewMachineId,
          deviceLabel: workerDeviceLabel,
          ...(previewErrorHash ? { errorHash: previewErrorHash } : {}),
          ...(previewError ? { error: previewError } : {}),
          ...(previewFailedStepId ? { failedStepId: previewFailedStepId } : {}),
          at: now(),
        };
        const wipRes = await dispatch({
          type: "lane.wip_updated",
          runId,
          laneId,
          workingPhase: readyToSubmit ? "ready" : "working",
          workerDeviceLabel,
          judgeDeviceLabel,
          ...(dirty ? { wipRef: draftRefName, wipCommitRef: commitRef } : {}),
          wipTreeHash: treeHash,
          wipBaseCommitRef,
          ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
          lastPreview,
          ...(previewErrorHash ? { previewErrorHash } : {}),
        });
        const laneAfter = wipRes.state.runs[runId]?.lanes[laneId];
        const laneBlocked = laneAfter?.workingPhase === "blocked" || laneAfter?.status === "paused";
        const stepSummaries = (res.stepResults ?? []).map((sr) => ({
          id: sr.id,
          kind: sr.kind,
          outcome: sr.outcome,
          ...(sr.exitCode !== undefined ? { exitCode: sr.exitCode } : {}),
          ...(sr.durationMs !== undefined ? { durationMs: sr.durationMs } : {}),
          ...(sr.metrics ? { metrics: sr.metrics } : {}),
          ...(sr.error ? { error: clipHeadTail(sr.error, 2_048) } : {}),
          ...(sr.detail ? { detail: clipHeadTail(sr.detail, 2_048) } : {}),
        }));
        return {
          lastPreview,
          readyToSubmit,
          previewFailed,
          laneBlocked,
          skipBuildByWatch,
          skipCheckByWatch,
          changedFiles,
          res,
          stepSummaries,
        };
      };

      const scratchDir = path.join(deps.scratchRoot, `${runId}-${attemptId}`);
      const limits = { memoryMb: 512, diskMb: 256, timeoutMs: 30_000 };
      const zSpec: P.ZoneSpec = {
        runId,
        laneId,
        workspaceDir: wt.worktreeDir,
        scratchDir,
        limits,
        assertWritePath: (relPath) =>
          assertEditableToolPath(wt.worktreeDir, relPath, allowedPaths, runtimeManifest),
      };
      const zone = await deps.wall.createZone(zSpec);
      try {
        const kbCtx: EngineKbContext = { run, role: "worker", laneId, attemptId };
        const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
        const kbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
        const ideaTools = buildIdeaQueueTools({
          run,
          producerKind: "worker",
          producerId: laneId,
          laneId,
          sourceAttemptId: attemptId,
          getState: st,
          dispatch,
          onIdeaSelfClaimed: (claimed) => {
            activeIdeaId = claimed.ideaId;
            activeIdeaClaimToken = claimed.claimToken;
          },
        });
        const inspectionTools = buildAttemptInspectionTools({
          runId,
          getState: st,
          readAttemptDiff: deps.readAttemptDiff,
          readAttemptLogs: deps.readAttemptLogs,
        });
        const extraTools: P.HarnessTool[] = [...ideaTools, ...inspectionTools];

        // 1. checkpoint_wip (M1)
        if (run.mode === "goal" || run.mode === "hill_climb") {
          extraTools.push({
            name: "checkpoint_wip",
            description:
              "Persist current editable worktree changes onto this lane's working draft ref (draft/<laneId>) without dispatching Judge. Safe on zero-diff (returns noop: true).",
            inputSchema: {
              type: "object",
              properties: {
                summary: { type: "string", minLength: 1, maxLength: 300 },
                notes: { type: "string", maxLength: 2000 },
              },
              required: ["summary"],
            },
            idempotent: true,
            writes: true,
            async execute(input) {
              const cur = st().runs[runId];
              if (cur?.status !== "running") {
                throw new ThermiteError("CONFLICT", `Run "${runId}" is not running.`);
              }
              const o = of(input ?? {});
              const summary = str(o.summary).trim().slice(0, 300) || "WIP checkpoint";
              const treeState = await computeWorktreeTreeState(wt.worktreeDir, {
                editablePaths: allowedPaths,
                baseCommitRef: wipBaseCommitRef,
                includePatch: false,
                ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
              });
              if (!treeState.ok) {
                return notReady(
                  "OUT_OF_SCOPE_FILES",
                  `Disallowed edits outside editable_paths: ${treeState.disallowedFiles.join(", ")}`,
                  "Revert or remove edits outside editable_paths before checkpointing.",
                  { disallowedFiles: treeState.disallowedFiles },
                );
              }
              const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
                editablePaths: allowedPaths,
                baseCommitRef: wipBaseCommitRef,
                message: summary,
                ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
              });
              if (cp.changedFiles.length > 0) {
                await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
              }
              const wipRes = await dispatch({
                type: "lane.wip_updated",
                runId,
                laneId,
                workingPhase: "working",
                workerDeviceLabel,
                judgeDeviceLabel,
                wipRef: draftRefName,
                wipCommitRef: cp.changedFiles.length > 0 ? cp.commitRef : null,
                wipTreeHash: cp.treeHash,
                wipBaseCommitRef,
                ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
                wipSummary: summary,
                ...(!cp.noop ? { incrementWipTurns: true } : {}),
              });
              await renewActiveIdea();
              return {
                ok: true,
                noop: cp.noop,
                commitRef: cp.commitRef,
                treeHash: cp.treeHash,
                changedFiles: cp.changedFiles,
                wipTurns: wipRes.state.runs[runId]?.lanes[laneId]?.wipTurns ?? 0,
              };
            },
          });

          // 2. run_experiment (M1 + M2 + M3 tightened)
          if (req.enableWorkerPreview && hasWorkerPreviewDevice) {
            extraTools.push({
              name: "run_experiment",
              description:
                run.mode === "goal"
                  ? "Run an in-turn preview on the worker/shared device (public only, --network=none, warm cache, 0 Judge cost) binding lane.lastPreview to (treeHash, goalId). goalId is REQUIRED and must match your assigned activeGoalId. build and check default to true."
                  : "Run an in-turn preview on the worker/shared device (public only, --network=none, warm cache, 0 Judge cost) binding lane.lastPreview to (treeHash, ideaId) and computing signed relativeDeltaPct against the lazily cached worker-device champion baseline. ideaId is REQUIRED and must match your lane's claimed activeIdeaId.",
              inputSchema: {
                type: "object",
                properties: {
                  ...(run.mode === "goal"
                    ? {
                        goalId: {
                          type: "string",
                          description:
                            "Required public goal ID to verify (must match this lane's activeGoalId when assigned).",
                        },
                        build: {
                          type: "boolean",
                          description: "Run the build step (defaults to true).",
                        },
                        check: {
                          type: "boolean",
                          description:
                            "Run the check step (defaults to true; pass check: false during fast build/runtime debugging iterations, then run check: true right before submit_attempt, which requires checkPassed === true when campaign defines check).",
                        },
                      }
                    : {
                        ideaId: {
                          type: "string",
                          description:
                            "Required claimed ideaId for this lane (call propose_idea with claimForSelf: true first if none is claimed).",
                        },
                        caseName: {
                          type: "string",
                          description: "Optional visible public benchmark case name.",
                        },
                        build: {
                          type: "boolean",
                          description: "Run the build step (defaults to true).",
                        },
                        check: {
                          type: "boolean",
                          description:
                            "Run the check step (defaults to true; pass check: false during fast build/runtime debugging iterations, then run check: true right before submit_attempt, which requires checkPassed === true when campaign defines check).",
                        },
                        refreshBaseline: {
                          type: "boolean",
                          description:
                            "Re-measure the cached worker-device champion baseline before running this candidate preview (useful if host load or thermal state shifted).",
                        },
                      }),
                },
                required: [run.mode === "goal" ? "goalId" : "ideaId"],
              },
              idempotent: false,
              writes: false,
              async execute(input) {
                if (turnAction?.kind === "escalated") {
                  return {
                    ok: false,
                    code: "LANE_BLOCKED",
                    detail:
                      "Lane is paused pending worker_blocked Need resolution. End your turn now.",
                  };
                }
                const cur = st().runs[runId];
                if (cur?.status !== "running") {
                  throw new ThermiteError("CONFLICT", `Run "${runId}" is not running.`);
                }
                await renewActiveIdea();
                const o = of(input ?? {});

                if (run.mode === "goal") {
                  const rawGoalId = str(o.goalId).trim();
                  if (!rawGoalId) {
                    return notReady(
                      "TARGET_MISMATCH",
                      "goalId is required for run_experiment in goal mode.",
                      "Pass goalId matching your assigned activeGoalId.",
                    );
                  }
                  if (hiddenGoalIds.has(rawGoalId)) {
                    throw new ThermiteError(
                      "FORBIDDEN",
                      "Hidden goals cannot be invoked from worker preview.",
                    );
                  }
                  const targetGoal = publicGoals.find((g) => g.id === rawGoalId);
                  if (!targetGoal) {
                    throw new ThermiteError(
                      "VALIDATION_ERROR",
                      `Unknown public goalId "${rawGoalId}". Valid public goals: ${publicGoals.map((g) => g.id).join(", ")}`,
                    );
                  }
                  const liveLane = st().runs[runId]?.lanes[laneId];
                  if (liveLane?.activeGoalId && rawGoalId !== liveLane.activeGoalId) {
                    return notReady(
                      "TARGET_MISMATCH",
                      `Lane "${laneId}" is assigned activeGoalId "${liveLane.activeGoalId}", not "${rawGoalId}".`,
                      `Call run_experiment({ goalId: "${liveLane.activeGoalId}", check: true }) instead of cherry-picking another goal.`,
                      { activeGoalId: liveLane.activeGoalId, requestedGoalId: rawGoalId },
                    );
                  }
                  const preTree = await computeWorktreeTreeState(wt.worktreeDir, {
                    editablePaths: allowedPaths,
                    baseCommitRef: wipBaseCommitRef,
                    includePatch: false,
                    ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                  });
                  if (!preTree.ok) {
                    return notReady(
                      "OUT_OF_SCOPE_FILES",
                      `Disallowed edits outside editable_paths: ${preTree.disallowedFiles.join(", ")}`,
                      "Revert out-of-scope edits before running run_experiment.",
                      { disallowedFiles: preTree.disallowedFiles },
                    );
                  }
                  const out = await executeGoalPreview({
                    goal: targetGoal,
                    runBuildArg: o.build !== false,
                    runCheckArg: o.check !== false,
                  });
                  await renewActiveIdea();
                  return {
                    advisory: true,
                    treeHash: out.lastPreview.treeHash,
                    targetGoalId: targetGoal.id,
                    outcome: out.lastPreview.outcome,
                    ...(out.lastPreview.buildPassed !== undefined
                      ? { buildPassed: out.lastPreview.buildPassed }
                      : {}),
                    ...(out.lastPreview.checkPassed !== undefined
                      ? { checkPassed: out.lastPreview.checkPassed }
                      : {}),
                    passedGoalIds: out.lastPreview.passedGoalIds ?? [],
                    failedGoalIds: out.lastPreview.failedGoalIds ?? [],
                    checksPassed: out.lastPreview.checksPassed,
                    checksTotal: out.lastPreview.checksTotal,
                    changedFiles: out.changedFiles,
                    ...(out.res.metrics ? { metrics: out.res.metrics } : {}),
                    ...(out.res.error ? { error: clipHeadTail(out.res.error, 4_096) } : {}),
                    ...(out.stepSummaries.length ? { steps: out.stepSummaries } : {}),
                    ...(out.skipBuildByWatch ? { buildSkippedByWatchPaths: true } : {}),
                    ...(out.skipCheckByWatch ? { checkSkippedByWatchPaths: true } : {}),
                    gateStatus: out.readyToSubmit ? "ready" : "not_ready",
                    ...(out.laneBlocked ? { lanePaused: true } : {}),
                    note: out.laneBlocked
                      ? "Stagnation breaker paused this lane due to repeated identical preview failures. End your turn now."
                      : out.readyToSubmit
                        ? `Preview passed on worker device (${workerDeviceLabel}). Call submit_attempt({ goalId: "${targetGoal.id}", summary }) without further edits to submit to Judge.`
                        : "Preview failed or incomplete. Fix issues and re-run run_experiment before calling submit_attempt.",
                  };
                }

                // Hill-Climb mode run_experiment
                const liveActiveIdeaId =
                  activeIdeaId ?? st().runs[runId]?.lanes[laneId]?.activeIdeaId;
                if (!liveActiveIdeaId) {
                  return {
                    ok: false,
                    code: "NOT_READY",
                    reasonCode: "TARGET_MISMATCH",
                    detail:
                      "This lane has no claimed ideaId yet. Every Hill-Climb experiment and submission must be bound to a real claimed ideaId.",
                    nextAction:
                      "Call propose_idea({ title, hypothesis, claimForSelf: true }) first to register and claim an ideaId for this lane, then call run_experiment({ ideaId }) with the returned ideaId.",
                  };
                }
                const rawIdeaId = str(o.ideaId).trim();
                if (!rawIdeaId || rawIdeaId !== liveActiveIdeaId) {
                  return notReady(
                    "TARGET_MISMATCH",
                    rawIdeaId
                      ? `ideaId "${rawIdeaId}" does not match this lane's claimed activeIdeaId "${liveActiveIdeaId}".`
                      : `ideaId is required in hill_climb mode (your lane's claimed activeIdeaId is "${liveActiveIdeaId}").`,
                    `Call run_experiment({ ideaId: "${liveActiveIdeaId}" }).`,
                    { activeIdeaId: liveActiveIdeaId, requestedIdeaId: rawIdeaId || null },
                  );
                }
                const rawCase = str(o.caseName).trim() || undefined;
                if (rawCase && visibleCasesSet && !visibleCasesSet.has(rawCase)) {
                  throw new ThermiteError(
                    "FORBIDDEN",
                    `Case "${rawCase}" is not a visible public case.`,
                  );
                }
                const caseName = rawCase ?? req.visibleCases?.[0];
                const preTree = await computeWorktreeTreeState(wt.worktreeDir, {
                  editablePaths: allowedPaths,
                  baseCommitRef: wipBaseCommitRef,
                  includePatch: false,
                  ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                });
                if (!preTree.ok) {
                  return notReady(
                    "OUT_OF_SCOPE_FILES",
                    `Disallowed edits outside editable_paths: ${preTree.disallowedFiles.join(", ")}`,
                    "Revert out-of-scope edits before running run_experiment.",
                    { disallowedFiles: preTree.disallowedFiles },
                  );
                }
                const pSeq = ++previewSeq;
                const wipRef = runWipPreviewRefName(runId, laneId, pSeq);
                const snap = await snapshotWorktreeToRef(wt.worktreeDir, wipRef, {
                  editablePaths: allowedPaths,
                  baseCommitRef: wipBaseCommitRef,
                  message: `Preview ${attemptId} #${pSeq}`,
                  ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                });
                if (snap.dirty) {
                  const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
                    editablePaths: allowedPaths,
                    baseCommitRef: wipBaseCommitRef,
                    message: `Preview draft ${attemptId} #${pSeq}`,
                    ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                  });
                  await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
                }

                // Lazy worker-device champion baseline measurement & cache (M2)
                const liveStateForBase = st();
                const liveRunForBase = liveStateForBase.runs[runId];
                const curEpoch = liveRunForBase?.judgeEpoch ?? 1;
                const champCommitRef =
                  (liveRunForBase?.championAttemptId
                    ? liveStateForBase.attempts[liveRunForBase.championAttemptId]?.commitRef
                    : undefined) ??
                  wipBaseCommitRef ??
                  liveRunForBase?.epochBaseCommitRef ??
                  "HEAD";
                const baseCacheKey = M.workerBaselineCacheKey({
                  judgeEpoch: curEpoch,
                  championCommitRef: champCommitRef,
                  machineId: previewMachineId,
                  deviceIds: previewDeviceIds,
                  ...(caseName ? { caseName } : {}),
                });
                const refreshBaseline = o.refreshBaseline === true;
                let baselineEntry = refreshBaseline
                  ? undefined
                  : liveRunForBase?.workerBaselines?.[baseCacheKey];
                if (!baselineEntry) {
                  const bSeq = ++previewSeq;
                  const baseJobId = `preview-base:${runId}:${laneId}:${bSeq}`;
                  const baseRes = await execJob(
                    {
                      customJobId: baseJobId,
                      runId,
                      laneId,
                      deviceIds: previewDeviceIds,
                      kind: "worker_preview",
                      commitRef: champCommitRef,
                      executionRole: "worker_preview",
                      cleanRoom: false,
                      ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                    },
                    previewMachineId,
                    {
                      snapshotDir: req.snapshotDir,
                      commitRef: champCommitRef,
                      role: "worker_preview",
                      executionRole: "worker_preview",
                      cleanRoom: false,
                      includeHidden: false,
                      ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                      ...(caseName ? { caseName } : {}),
                      ...(req.runtime ? { runtime: req.runtime } : {}),
                      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
                      ...(req.runSignal ? { runSignal: req.runSignal } : {}),
                    },
                  );
                  if (
                    baseRes.outcome === "ok" &&
                    typeof baseRes.metrics?.primary === "number" &&
                    Number.isFinite(baseRes.metrics.primary)
                  ) {
                    const baseExtra: Record<string, number> = {};
                    for (const [k, v] of Object.entries(baseRes.metrics.extra ?? {})) {
                      if (typeof v === "number" && Number.isFinite(v)) baseExtra[k] = v;
                    }
                    const recRes = await dispatch({
                      type: "run.worker_baseline_recorded",
                      runId,
                      judgeEpoch: curEpoch,
                      championCommitRef: champCommitRef,
                      machineId: previewMachineId,
                      deviceIds: previewDeviceIds,
                      ...(caseName ? { caseName } : {}),
                      primary: baseRes.metrics.primary,
                      ...(Object.keys(baseExtra).length ? { metrics: baseExtra } : {}),
                    });
                    baselineEntry = recRes.state.runs[runId]?.workerBaselines?.[baseCacheKey];
                  }
                }

                const baseAtt = findBaseAttemptForWip(st(), wipBaseCommitRef, wipBaseAttemptId);
                const baseStepSt = resolveBaseStepStatus(
                  st().runs[runId],
                  baseAtt,
                  wipBaseCommitRef,
                );
                const baseBuildOk = baseStepSt.buildPassed || baselineEntry !== undefined;
                const baseCheckOk = baseStepSt.checkPassed || baselineEntry !== undefined;
                const skipBuildByWatch = shouldSkipBuildOrCheckByWatchPaths({
                  watchPaths: req.buildWatchPaths,
                  changedFiles: snap.changedFiles,
                  baseStepPassed: baseBuildOk,
                  cleanRoom: false,
                });
                const skipCheckByWatch = shouldSkipBuildOrCheckByWatchPaths({
                  watchPaths: req.checkWatchPaths,
                  changedFiles: snap.changedFiles,
                  baseStepPassed: baseCheckOk,
                  cleanRoom: false,
                });
                const hasBuildCmd = Boolean(req.build?.trim());
                const hasCheckCmd = Boolean(req.check?.trim());
                const skipBuild = o.build === false || skipBuildByWatch;
                const skipCheck = o.check === false || skipCheckByWatch;

                await dispatch({
                  type: "lane.wip_updated",
                  runId,
                  laneId,
                  workingPhase: "previewing",
                  workerDeviceLabel,
                  judgeDeviceLabel,
                  ...(snap.dirty ? { wipRef: draftRefName, wipCommitRef: snap.commitRef } : {}),
                  wipTreeHash: snap.treeHash,
                  wipBaseCommitRef,
                  ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
                }).catch(() => undefined);

                const previewJobId = `preview:${runId}:${laneId}:${pSeq}`;
                remoteExecCalls += 1;
                const res = await execJob(
                  {
                    customJobId: previewJobId,
                    runId,
                    laneId,
                    deviceIds: previewDeviceIds,
                    kind: "worker_preview",
                    commitRef: snap.commitRef,
                    executionRole: "worker_preview",
                    cleanRoom: false,
                    ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                  },
                  previewMachineId,
                  {
                    snapshotDir: req.snapshotDir,
                    worktreeDir: wt.worktreeDir,
                    commitRef: snap.commitRef,
                    role: "worker_preview",
                    executionRole: "worker_preview",
                    cleanRoom: false,
                    includeHidden: false,
                    ...(skipBuild ? { skipBuild: true } : {}),
                    ...(skipCheck ? { skipCheck: true } : {}),
                    ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                    ...(caseName ? { caseName } : {}),
                    ...(req.runtime ? { runtime: req.runtime } : {}),
                    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
                    ...(req.runSignal ? { runSignal: req.runSignal } : {}),
                  },
                );
                await renewActiveIdea();

                const buildStep = res.stepResults?.find((sr) => sr.kind === "build");
                const checkStep = res.stepResults?.find((sr) => sr.kind === "check");
                const buildPassed: boolean | undefined = buildStep
                  ? buildStep.outcome === "ok"
                  : skipBuildByWatch
                    ? true
                    : o.build === false
                      ? undefined
                      : !hasBuildCmd
                        ? true
                        : res.outcome === "ok";
                const checkPassed: boolean | undefined = checkStep
                  ? checkStep.outcome === "ok"
                  : skipCheckByWatch
                    ? true
                    : o.check === false
                      ? undefined
                      : !hasCheckCmd
                        ? true
                        : res.outcome === "ok" && buildPassed !== false;

                const primary =
                  typeof res.metrics?.primary === "number" && Number.isFinite(res.metrics.primary)
                    ? res.metrics.primary
                    : undefined;
                let guardsOk: boolean | undefined;
                let guardViolations: readonly { metric: string; reason: string }[] | undefined;
                if (req.guards?.length) {
                  if (res.outcome === "ok") {
                    const metricMap: Record<string, number> = {};
                    for (const [k, v] of Object.entries(res.metrics?.extra ?? {})) {
                      if (typeof v === "number" && Number.isFinite(v)) metricMap[k] = v;
                    }
                    if (primary !== undefined) {
                      metricMap.primary = primary;
                      if (req.scoreMetric && metricMap[req.scoreMetric] === undefined) {
                        metricMap[req.scoreMetric] = primary;
                      }
                    }
                    const curRunForPreview = st().runs[runId];
                    const previewExt =
                      req.campaignExtensions ??
                      (curRunForPreview && deps.getCampaignExtensions
                        ? await deps.getCampaignExtensions(curRunForPreview)
                        : undefined);
                    const hasDeferredHiddenGuards =
                      req.hasHiddenJudge === true ||
                      Boolean(req.heldOutCases?.length) ||
                      findEnabledHiddenInputGenerators(deps.pluginHost, previewExt).length > 0;
                    const guardsToCheck = hasDeferredHiddenGuards
                      ? req.guards.filter((g) => metricMap[g.metric] !== undefined)
                      : req.guards;
                    const gEval = evaluateGuards(guardsToCheck, metricMap);
                    guardsOk = gEval.ok;
                    if (!gEval.ok) guardViolations = gEval.violations;
                  } else {
                    guardsOk = false;
                  }
                } else if (res.outcome === "ok") {
                  guardsOk = true;
                }

                const direction: M.MetricDirection = req.direction ?? "min";
                const baselinePrimary = baselineEntry?.primary;
                const relativeDeltaPct =
                  baselinePrimary !== undefined && primary !== undefined
                    ? M.computeRelativeDeltaPct(baselinePrimary, primary, direction)
                    : undefined;
                const comparability = resolvePreviewComparability(st());
                const explicitMaxRegress =
                  st().runs[runId]?.config.parallelism?.workerMaxRegressionPct;
                const enforceRegressionGuard =
                  comparability.comparable || explicitMaxRegress !== undefined;
                const maxRegressFrac = explicitMaxRegress ?? M.DEFAULT_WORKER_MAX_REGRESSION_PCT;
                const maxRegressPctPts = maxRegressFrac * 100;
                const regressionSoftBlocked =
                  enforceRegressionGuard &&
                  relativeDeltaPct !== undefined &&
                  relativeDeltaPct < -maxRegressPctPts;
                const baselineCaveat = !comparability.comparable
                  ? (comparability.caveat ??
                    `Worker preview pool is non-comparable to Judge (${comparability.reasons.join(", ")}); cached worker baseline delta is advisory only and paired Judge AB/BA decides promotion.`)
                  : undefined;
                const previewFailed =
                  res.outcome !== "ok" ||
                  buildPassed === false ||
                  checkPassed === false ||
                  primary === undefined ||
                  guardsOk === false;
                const firstFailedStep = (res.stepResults ?? []).find(
                  (sr) => sr.outcome !== "ok" && sr.outcome !== "skipped",
                );
                const previewErrorHash = previewFailed
                  ? res.errorHash?.trim() ||
                    firstFailedStep?.errorHash?.trim() ||
                    computePreviewErrorHash([
                      res.error,
                      firstFailedStep?.error,
                      guardViolations?.map((v) => v.reason).join("; "),
                      `hc:${liveActiveIdeaId}:${res.outcome}`,
                    ])
                  : undefined;
                const rawPreviewErr =
                  firstFailedStep?.error?.trim() ||
                  firstFailedStep?.detail?.trim() ||
                  guardViolations?.map((v) => v.reason).join("; ") ||
                  res.error?.trim() ||
                  "";
                const previewError =
                  previewFailed && rawPreviewErr
                    ? M.sanitizeJobExcerpt(rawPreviewErr, 600)
                    : undefined;
                const previewFailedStepId = previewFailed ? firstFailedStep?.id : undefined;
                const readyToSubmit =
                  !previewFailed &&
                  (!hasBuildCmd || buildPassed === true) &&
                  (!hasCheckCmd || checkPassed === true) &&
                  !regressionSoftBlocked &&
                  snap.changedFiles.length > 0;

                const lastPreview: M.LaneLastPreview = {
                  treeHash: snap.treeHash,
                  commitRef: snap.commitRef,
                  targetIdeaId: liveActiveIdeaId,
                  outcome: res.outcome,
                  ...(buildPassed !== undefined ? { buildPassed } : {}),
                  ...(checkPassed !== undefined ? { checkPassed } : {}),
                  ...(primary !== undefined ? { primary } : {}),
                  ...(baselinePrimary !== undefined ? { baselinePrimary } : {}),
                  ...(relativeDeltaPct !== undefined ? { relativeDeltaPct } : {}),
                  ...(baselineCaveat !== undefined ? { baselineCaveat } : {}),
                  ...(guardsOk !== undefined ? { guardsOk } : {}),
                  ...(caseName ? { caseName } : {}),
                  machineId: previewMachineId,
                  deviceLabel: workerDeviceLabel,
                  ...(previewErrorHash ? { errorHash: previewErrorHash } : {}),
                  ...(previewError ? { error: previewError } : {}),
                  ...(previewFailedStepId ? { failedStepId: previewFailedStepId } : {}),
                  at: now(),
                };
                const wipRes = await dispatch({
                  type: "lane.wip_updated",
                  runId,
                  laneId,
                  workingPhase: readyToSubmit ? "ready" : "working",
                  workerDeviceLabel,
                  judgeDeviceLabel,
                  ...(snap.dirty ? { wipRef: draftRefName, wipCommitRef: snap.commitRef } : {}),
                  wipTreeHash: snap.treeHash,
                  wipBaseCommitRef,
                  ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
                  lastPreview,
                  ...(previewErrorHash ? { previewErrorHash } : {}),
                });
                const laneAfter = wipRes.state.runs[runId]?.lanes[laneId];
                const laneBlocked =
                  laneAfter?.workingPhase === "blocked" || laneAfter?.status === "paused";
                const stepSummaries = (res.stepResults ?? []).map((sr) => ({
                  id: sr.id,
                  kind: sr.kind,
                  outcome: sr.outcome,
                  ...(sr.exitCode !== undefined ? { exitCode: sr.exitCode } : {}),
                  ...(sr.durationMs !== undefined ? { durationMs: sr.durationMs } : {}),
                  ...(sr.metrics ? { metrics: sr.metrics } : {}),
                  ...(sr.error ? { error: clipHeadTail(sr.error, 2_048) } : {}),
                  ...(sr.detail ? { detail: clipHeadTail(sr.detail, 2_048) } : {}),
                }));
                return {
                  advisory: true,
                  treeHash: snap.treeHash,
                  targetIdeaId: liveActiveIdeaId,
                  outcome: res.outcome,
                  ...(buildPassed !== undefined ? { buildPassed } : {}),
                  ...(checkPassed !== undefined ? { checkPassed } : {}),
                  ...(primary !== undefined ? { primary } : {}),
                  ...(baselinePrimary !== undefined
                    ? { workerBaselinePrimary: baselinePrimary }
                    : {}),
                  ...(relativeDeltaPct !== undefined ? { relativeDeltaPct } : {}),
                  previewComparability: {
                    comparable: comparability.comparable,
                    asymmetricPool: comparability.asymmetricPool,
                    sharedPool: comparability.sharedPool,
                    reasons: [...comparability.reasons],
                  },
                  ...(baselineCaveat !== undefined ? { baselineCaveat } : {}),
                  ...(refreshBaseline ? { baselineRefreshed: true } : {}),
                  ...(guardsOk !== undefined ? { guardsOk } : {}),
                  ...(guardViolations?.length ? { guardViolations } : {}),
                  changedFiles: snap.changedFiles,
                  ...(res.metrics ? { metrics: res.metrics } : {}),
                  ...(res.error ? { error: clipHeadTail(res.error, 4_096) } : {}),
                  ...(stepSummaries.length ? { steps: stepSummaries } : {}),
                  ...(skipBuildByWatch ? { buildSkippedByWatchPaths: true } : {}),
                  ...(skipCheckByWatch ? { checkSkippedByWatchPaths: true } : {}),
                  gateStatus: readyToSubmit
                    ? "ready"
                    : regressionSoftBlocked
                      ? "regression_soft_blocked"
                      : "not_ready",
                  ...(laneBlocked ? { lanePaused: true } : {}),
                  note: laneBlocked
                    ? "Stagnation breaker paused this lane due to repeated identical preview failures. End your turn now."
                    : regressionSoftBlocked
                      ? `Worker preview regressed by ${Math.abs(relativeDeltaPct ?? 0).toFixed(2)}% vs cached worker baseline (>${maxRegressPctPts.toFixed(1)}%). Iterate, call discard_wip, pass refreshBaseline: true if host load drifted, or pass allowRegressionOverride: true with overrideReason (>= 16 chars) on submit_attempt.`
                      : readyToSubmit
                        ? baselineCaveat
                          ? `Preview passed public checks on worker device (${workerDeviceLabel}). ${baselineCaveat} Call submit_attempt({ ideaId: "${liveActiveIdeaId}", summary }) without further edits to measure on the paired Judge (or re-run with refreshBaseline: true to refresh the worker baseline).`
                          : `Preview verified on worker device (${workerDeviceLabel}). Call submit_attempt({ ideaId: "${liveActiveIdeaId}", summary }) without further edits to submit to Judge.`
                        : "Preview did not pass all checks. Fix issues and re-run run_experiment before calling submit_attempt.",
                };
              },
            });

            // 3. run_probe (M2 — walled worker-device diagnostic, NEVER updates lastPreview!)
            const previewMachineAtStart = st().machines[previewMachineId];
            if (
              run.config.parallelism?.workerProbe !== false &&
              isOsWalledPreviewMachine(previewMachineAtStart)
            ) {
              extraTools.push({
                name: "run_probe",
                description:
                  "Run a walled offline diagnostic command inside the remote worker container (--network=none, public mounts only, zero hidden tests/mounts). Use local search_files/read_file for code search instead of run_probe; use run_probe for remote compiler/toolchain/GPU checks (e.g. compiling a single source file or inspecting device/runtime state). timeoutMs defaults to 120000 and includes container checkout/boot overhead (~30-60s on large repos; max 300000). Output is capped at 60 KiB. NEVER satisfies the submit_attempt verification gate — always run run_experiment before submit_attempt.",
                inputSchema: {
                  type: "object",
                  properties: {
                    command: { type: "string", minLength: 1, maxLength: 4000 },
                    timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
                  },
                  required: ["command"],
                },
                idempotent: false,
                writes: false,
                async execute(input) {
                  if (turnAction?.kind === "escalated") {
                    return {
                      ok: false,
                      code: "LANE_BLOCKED",
                      detail:
                        "Lane is paused pending worker_blocked Need resolution. End your turn now.",
                    };
                  }
                  const liveState = st();
                  const liveRun = liveState.runs[runId];
                  if (liveRun?.status !== "running") {
                    throw new ThermiteError("CONFLICT", `Run "${runId}" is not running.`);
                  }
                  if (liveRun.config.parallelism?.workerProbe === false) {
                    throw new ThermiteError(
                      "FORBIDDEN",
                      "run_probe is disabled by run parallelism.workerProbe=false.",
                    );
                  }
                  const livePreviewMachine = liveState.machines[previewMachineId];
                  if (!hasWorkerPreviewDevice || !isOsWalledPreviewMachine(livePreviewMachine)) {
                    throw new ThermiteError(
                      "FORBIDDEN",
                      "run_probe requires an OS/container-walled worker or shared device (blocked on --wall host and Judge-only devices).",
                    );
                  }
                  const o = of(input ?? {});
                  const command = str(o.command).trim();
                  if (!command) {
                    throw new ThermiteError(
                      "VALIDATION_ERROR",
                      "command is required for run_probe.",
                    );
                  }
                  const campaignTimeout =
                    req.timeoutMs ??
                    extractManifestTimeoutMs(liveRun.campaignYaml) ??
                    PROBE_MAX_TIMEOUT_MS;
                  const requestedTimeout =
                    typeof o.timeoutMs === "number" &&
                    Number.isFinite(o.timeoutMs) &&
                    o.timeoutMs > 0
                      ? Math.trunc(o.timeoutMs)
                      : PROBE_DEFAULT_TIMEOUT_MS;
                  const effectiveTimeoutMs = Math.max(
                    1_000,
                    Math.min(requestedTimeout, campaignTimeout, PROBE_MAX_TIMEOUT_MS),
                  );
                  const pSeq = ++previewSeq;
                  const probeRef = runWipPreviewRefName(runId, laneId, pSeq);
                  const snap = await snapshotWorktreeToRef(wt.worktreeDir, probeRef, {
                    editablePaths: allowedPaths,
                    baseCommitRef: wipBaseCommitRef,
                    message: `Probe ${attemptId} #${pSeq}`,
                    ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                  });
                  const probeJobId = `probe:${runId}:${laneId}:${pSeq}`;
                  remoteExecCalls += 1;
                  const startedAt = now();
                  const res = await execJob(
                    {
                      customJobId: probeJobId,
                      runId,
                      laneId,
                      deviceIds: previewDeviceIds,
                      kind: "worker_preview",
                      commitRef: snap.commitRef,
                      executionRole: "worker_preview",
                      cleanRoom: false,
                      ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                    },
                    previewMachineId,
                    {
                      snapshotDir: req.snapshotDir,
                      worktreeDir: wt.worktreeDir,
                      commitRef: snap.commitRef,
                      role: "worker_preview",
                      executionRole: "worker_preview",
                      cleanRoom: false,
                      includeHidden: false,
                      command,
                      rawCommand: true,
                      captureOutput: true,
                      timeoutMs: effectiveTimeoutMs,
                      ...(req.workerPreviewLease ? { resourceLease: req.workerPreviewLease } : {}),
                      ...(req.runtime ? { runtime: req.runtime } : {}),
                      ...(req.runSignal ? { runSignal: req.runSignal } : {}),
                    },
                  );
                  const rawOutput =
                    typeof res.output === "string" && res.output.length > 0
                      ? res.output
                      : (res.error ?? "");
                  const capped = capUtf8Bytes(rawOutput, PROBE_MAX_OUTPUT_BYTES);
                  return {
                    exitCode: res.exitCode ?? (res.outcome === "ok" ? 0 : 1),
                    durationMs: res.durationMs ?? Math.max(0, now() - startedAt),
                    output: capped.output,
                    truncated: Boolean(res.truncated || capped.truncated),
                    jobId: probeJobId,
                    outcome: res.outcome,
                  };
                },
              });
            }
          }

          // 4. submit_attempt (M1 + M2 + M3 Hard Tree-Hash & Target Gate + Rebase-on-Submit)
          extraTools.push({
            name: "submit_attempt",
            description:
              run.mode === "goal"
                ? "Submit your verified worktree changes to the Judge. Requires goalId and summary. Under verified_preview, enforces exact worktree treeHash === lastPreview.treeHash, targetGoalId === goalId, passing build/check/goal, and rebases cleanly onto bestFrontierAttemptId if behind. Returns structured NOT_READY at 0 Judge cost if checks are missing or stale."
                : "Submit your verified worktree changes to the Judge. Requires ideaId and summary. Under verified_preview, enforces exact worktree treeHash === lastPreview.treeHash, targetIdeaId === ideaId, passing build/check/guards, finite primary metric, and worker regression guard (soft-blocking regressions > workerMaxRegressionPct unless allowRegressionOverride: true with overrideReason >= 16 chars). Returns structured NOT_READY at 0 Judge cost if checks are missing or stale.",
            inputSchema: {
              type: "object",
              properties: {
                ...(run.mode === "goal"
                  ? {
                      goalId: { type: "string", minLength: 1 },
                      summary: { type: "string", minLength: 1, maxLength: 1000 },
                    }
                  : {
                      ideaId: { type: "string", minLength: 1 },
                      summary: { type: "string", minLength: 1, maxLength: 1000 },
                      allowRegressionOverride: { type: "boolean" },
                      overrideReason: { type: "string", minLength: 16, maxLength: 1000 },
                    }),
              },
              required: [run.mode === "goal" ? "goalId" : "ideaId", "summary"],
            },
            idempotent: false,
            writes: true,
            async execute(input) {
              if (turnAction?.kind === "submitted") {
                return {
                  ok: false,
                  code: "ALREADY_SUBMITTED",
                  attemptId,
                  detail: "This turn already submitted an attempt; end your turn now.",
                };
              }
              if (turnAction?.kind === "escalated") {
                return {
                  ok: false,
                  code: "LANE_BLOCKED",
                  detail:
                    "Lane is paused pending worker_blocked Need resolution. End your turn now.",
                };
              }
              const curState0 = st();
              const curRun0 = curState0.runs[runId];
              if (curRun0?.status !== "running") {
                throw new ThermiteError("CONFLICT", `Run "${runId}" is not running.`);
              }
              const o = of(input ?? {});
              const summary = str(o.summary).trim();
              if (!summary) {
                return notReady(
                  "TARGET_MISMATCH",
                  "summary is required for submit_attempt.",
                  "Provide a concise non-empty summary describing your verified change.",
                );
              }

              // 1. Worktree tree-state & editable_paths check
              const treeState = await computeWorktreeTreeState(wt.worktreeDir, {
                editablePaths: allowedPaths,
                baseCommitRef: wipBaseCommitRef,
                includePatch: false,
                ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
              });
              if (!treeState.ok) {
                return notReady(
                  "OUT_OF_SCOPE_FILES",
                  `Disallowed edits outside editable_paths: ${treeState.disallowedFiles.join(", ")}`,
                  "Revert edits outside editable_paths, verify with run_experiment, then call submit_attempt.",
                  { disallowedFiles: treeState.disallowedFiles },
                );
              }
              if (treeState.changedFiles.length === 0) {
                return notReady(
                  "NO_CHANGES",
                  "No editable file changes detected relative to base commit.",
                  "Apply concrete edits inside editable_paths, verify with run_experiment, then call submit_attempt.",
                );
              }

              // 2. Target validation (goalId in Goal mode, ideaId in Hill-Climb mode)
              const liveLane0 = curRun0.lanes[laneId];
              let goalId = "";
              let targetGoalSpec: GoalCheckSpec | undefined;
              let ideaId = "";
              if (run.mode === "goal") {
                goalId = str(o.goalId).trim();
                if (!goalId) {
                  return notReady(
                    "TARGET_MISMATCH",
                    "goalId is required for submit_attempt in goal mode.",
                    liveLane0?.activeGoalId
                      ? `Pass goalId: "${liveLane0.activeGoalId}".`
                      : "Pass a visible public goalId.",
                  );
                }
                if (hiddenGoalIds.has(goalId)) {
                  throw new ThermiteError(
                    "FORBIDDEN",
                    "Hidden goals cannot be targeted directly by workers.",
                  );
                }
                targetGoalSpec = publicGoals.find((g) => g.id === goalId);
                if (!targetGoalSpec) {
                  return notReady(
                    "TARGET_MISMATCH",
                    `Unknown public goalId "${goalId}".`,
                    `Use a valid public goalId (${publicGoals.map((g) => g.id).join(", ")}).`,
                    { goalId },
                  );
                }
                if (liveLane0?.activeGoalId && goalId !== liveLane0.activeGoalId) {
                  return notReady(
                    "TARGET_MISMATCH",
                    `Submitted goalId "${goalId}" does not match lane's assigned activeGoalId "${liveLane0.activeGoalId}".`,
                    `Verify and submit for activeGoalId "${liveLane0.activeGoalId}".`,
                    { activeGoalId: liveLane0.activeGoalId, goalId },
                  );
                }
              } else {
                ideaId = str(o.ideaId).trim();
                const liveActiveIdeaId = activeIdeaId ?? liveLane0?.activeIdeaId;
                if (!liveActiveIdeaId) {
                  return notReady(
                    "TARGET_MISMATCH",
                    "This lane has no claimed ideaId yet.",
                    "Call propose_idea({ title, hypothesis, claimForSelf: true }), verify with run_experiment({ ideaId }), then call submit_attempt({ ideaId, summary }).",
                  );
                }
                if (!ideaId || ideaId !== liveActiveIdeaId) {
                  return notReady(
                    "TARGET_MISMATCH",
                    `Submitted ideaId "${ideaId || "(empty)"}" does not match lane's claimed activeIdeaId "${liveActiveIdeaId}".`,
                    `Verify with run_experiment({ ideaId: "${liveActiveIdeaId}" }) and call submit_attempt({ ideaId: "${liveActiveIdeaId}", summary }).`,
                    { activeIdeaId: liveActiveIdeaId, ideaId: ideaId || null },
                  );
                }
              }

              // 3. Effective submission gate check
              const effectiveGate = M.resolveSubmissionGate(curRun0, {
                hasWorkerPreviewDevice,
                enableWorkerPreview: Boolean(req.enableWorkerPreview),
              });
              let overrideAuditNote: string | undefined;

              if (effectiveGate === "verified_preview") {
                const lp = liveLane0?.lastPreview;
                if (!lp || lp.treeHash !== treeState.treeHash) {
                  return notReady(
                    "STALE_OR_MISSING_PREVIEW",
                    lp
                      ? `Worktree tree ${treeState.treeHash.slice(0, 12)} does not match last verified preview ${lp.treeHash.slice(0, 12)}.`
                      : "No worker preview recorded for the current worktree.",
                    run.mode === "goal"
                      ? `Call run_experiment({ goalId: "${goalId}", check: true }) before submitting.`
                      : `Call run_experiment({ ideaId: "${ideaId}" }) before submitting.`,
                    {
                      worktreeTreeHash: treeState.treeHash,
                      lastPreviewTreeHash: lp?.treeHash ?? null,
                    },
                  );
                }
                if (run.mode === "goal") {
                  if (lp.targetGoalId !== goalId) {
                    return notReady(
                      "TARGET_MISMATCH",
                      `Last preview targeted goal "${lp.targetGoalId ?? "(none)"}", not "${goalId}".`,
                      `Call run_experiment({ goalId: "${goalId}", check: true }) to verify "${goalId}" before submitting.`,
                      { targetGoalId: lp.targetGoalId ?? null, goalId },
                    );
                  }
                } else {
                  if (lp.targetIdeaId !== ideaId) {
                    return notReady(
                      "TARGET_MISMATCH",
                      `Last preview targeted idea "${lp.targetIdeaId ?? "(none)"}", not "${ideaId}".`,
                      `Call run_experiment({ ideaId: "${ideaId}" }) to verify "${ideaId}" before submitting.`,
                      { targetIdeaId: lp.targetIdeaId ?? null, ideaId },
                    );
                  }
                }
                const baseAtt = findBaseAttemptForWip(
                  curState0,
                  wipBaseCommitRef,
                  wipBaseAttemptId,
                );
                const baseSteps = resolveBaseStepStatus(curRun0, baseAtt, wipBaseCommitRef);
                const buildValidlySkipped = shouldSkipBuildOrCheckByWatchPaths({
                  watchPaths: req.buildWatchPaths,
                  changedFiles: treeState.changedFiles,
                  baseStepPassed: baseSteps.buildPassed,
                  cleanRoom: false,
                });
                const checkValidlySkipped = shouldSkipBuildOrCheckByWatchPaths({
                  watchPaths: req.checkWatchPaths,
                  changedFiles: treeState.changedFiles,
                  baseStepPassed: baseSteps.checkPassed,
                  cleanRoom: false,
                });
                if (
                  lp.outcome === "timeout" ||
                  lp.outcome === "crash_infra" ||
                  lp.outcome === "cancelled" ||
                  lp.buildPassed === false ||
                  lp.checkPassed === false ||
                  (req.build?.trim() && !buildValidlySkipped && lp.buildPassed !== true)
                ) {
                  return notReady(
                    "PREVIEW_BUILD_OR_CHECK_FAILED",
                    `Last preview failed (outcome=${lp.outcome}, buildPassed=${String(lp.buildPassed)}, checkPassed=${String(lp.checkPassed)}).`,
                    "Fix the build/check failure and re-run run_experiment before submitting.",
                    {
                      outcome: lp.outcome,
                      buildPassed: lp.buildPassed ?? null,
                      checkPassed: lp.checkPassed ?? null,
                    },
                  );
                }
                if (req.check?.trim() && !checkValidlySkipped && lp.checkPassed !== true) {
                  return notReady(
                    "CHECK_NOT_VERIFIED",
                    "Campaign defines a check command, but check was not verified in the last preview.",
                    run.mode === "goal"
                      ? `Call run_experiment({ goalId: "${goalId}", check: true }) before submitting.`
                      : `Call run_experiment({ ideaId: "${ideaId}", check: true }) before submitting.`,
                  );
                }
                if (run.mode === "goal") {
                  if (
                    targetGoalSpec &&
                    targetGoalSpec.run.trim().length > 0 &&
                    !(lp.passedGoalIds ?? []).includes(goalId)
                  ) {
                    return notReady(
                      "TARGET_GOAL_FAILED",
                      `Target goal "${goalId}" did not pass in the last preview.`,
                      `Fix "${goalId}" and re-run run_experiment({ goalId: "${goalId}", check: true }).`,
                      {
                        goalId,
                        passedGoalIds: lp.passedGoalIds ?? [],
                        failedGoalIds: lp.failedGoalIds ?? [],
                      },
                    );
                  }
                  if (lp.outcome !== "ok") {
                    return notReady(
                      "PREVIEW_BUILD_OR_CHECK_FAILED",
                      `Last preview failed (outcome=${lp.outcome}).`,
                      "Fix the preview failure and re-run run_experiment before submitting.",
                      { outcome: lp.outcome },
                    );
                  }
                } else {
                  if (
                    typeof lp.primary !== "number" ||
                    !Number.isFinite(lp.primary) ||
                    lp.guardsOk === false
                  ) {
                    return notReady(
                      "PREVIEW_METRIC_OR_GUARD_FAILED",
                      lp.guardsOk === false
                        ? "Public guard check failed in the last preview."
                        : "Last preview did not report a finite primary metric.",
                      `Fix the metric or guard failure and re-run run_experiment({ ideaId: "${ideaId}" }).`,
                      { primary: lp.primary ?? null, guardsOk: lp.guardsOk ?? null },
                    );
                  }
                  if (lp.outcome !== "ok") {
                    return notReady(
                      "PREVIEW_BUILD_OR_CHECK_FAILED",
                      `Last preview failed (outcome=${lp.outcome}).`,
                      "Fix the preview failure and re-run run_experiment before submitting.",
                      { outcome: lp.outcome },
                    );
                  }
                  const comparability = resolvePreviewComparability(curState0);
                  const explicitMaxRegress = curRun0.config.parallelism?.workerMaxRegressionPct;
                  const enforceRegressionGuard =
                    comparability.comparable || explicitMaxRegress !== undefined;
                  const maxRegressFrac = explicitMaxRegress ?? M.DEFAULT_WORKER_MAX_REGRESSION_PCT;
                  const maxRegressPctPts = maxRegressFrac * 100;
                  if (
                    enforceRegressionGuard &&
                    lp.baselinePrimary !== undefined &&
                    lp.relativeDeltaPct !== undefined &&
                    lp.relativeDeltaPct < -maxRegressPctPts
                  ) {
                    const allowOverride = o.allowRegressionOverride === true;
                    const overrideReason = str(o.overrideReason).trim();
                    if (!allowOverride || overrideReason.length < 16) {
                      return notReady(
                        "WORKER_REGRESSION",
                        `Worker preview regressed by ${Math.abs(lp.relativeDeltaPct).toFixed(2)}% vs cached worker baseline (limit: ${maxRegressPctPts.toFixed(1)}%).`,
                        "Improve the change, re-run run_experiment({ ideaId, refreshBaseline: true }) if host load drifted, call discard_wip({ reason, ideaId }) to shelve this dead-end at 0 Judge cost, or re-submit with allowRegressionOverride: true and overrideReason (>= 16 chars).",
                        {
                          relativeDeltaPct: lp.relativeDeltaPct,
                          baselinePrimary: lp.baselinePrimary,
                          primary: lp.primary,
                          maxRegressionPct: maxRegressPctPts,
                        },
                      );
                    }
                    overrideAuditNote = overrideReason;
                    if (deps.recordAudit) {
                      await Promise.resolve(
                        deps.recordAudit({
                          action: "worker.submit_regression_override",
                          capability: "runs:write",
                          principalId: `worker:${laneId}`,
                          principalKind: "run_worker",
                          ok: true,
                          scope: {
                            runId,
                            laneId,
                            attemptId,
                            ideaId,
                            relativeDeltaPct: lp.relativeDeltaPct,
                            baselinePrimary: lp.baselinePrimary,
                            primary: lp.primary,
                            maxRegressionPct: maxRegressPctPts,
                            overrideReason,
                          },
                        }),
                      ).catch(() => undefined);
                    }
                  }
                }
              }

              // 4. Goal Multi-Lane Rebase-on-Submit (§3.7 step 5)
              let finalCommit:
                | R<{ commitRef: string; treeHash: string; changedFiles: string[]; patch: string }>
                | undefined;
              if (run.mode === "goal") {
                const liveState = st();
                const liveRun = liveState.runs[runId];
                const bestId = liveRun?.bestFrontierAttemptId;
                const bestAtt = bestId ? liveState.attempts[bestId] : undefined;
                const isBestAncestorOfWipBase = (() => {
                  if (!bestId || !wipBaseAttemptId) return false;
                  let curId: string | undefined = wipBaseAttemptId;
                  const seen = new Set<string>();
                  while (curId && !seen.has(curId)) {
                    seen.add(curId);
                    if (curId === bestId) return true;
                    curId = liveState.attempts[curId]?.parentId;
                  }
                  return false;
                })();
                if (
                  !req.forceBase &&
                  liveRun &&
                  bestId &&
                  M.isUsableAttemptBase(liveRun, bestAtt) &&
                  bestAtt.commitRef &&
                  bestId !== wipBaseAttemptId &&
                  bestAtt.commitRef !== wipBaseCommitRef &&
                  !isBestAncestorOfWipBase
                ) {
                  const bestMetSet = new Set<string>(liveRun.frontierMetMask ?? []);
                  if (bestAtt.verdict) {
                    const bestSteps = Object.values(liveState.jobs).find(
                      (j) =>
                        j.runId === runId &&
                        j.attemptId === bestId &&
                        j.rejudgeOf === undefined &&
                        j.kind !== "worker_preview" &&
                        j.executionRole !== "worker_preview" &&
                        j.stepResults !== undefined,
                    )?.stepResults;
                    const bestVec = M.extractGoalProgressVector(bestAtt.verdict, bestSteps);
                    for (const gid of bestVec.metGoalIds) bestMetSet.add(gid);
                  }
                  const targetGoalIsUnreviewed = Boolean(
                    liveRun.frontierStage !== "pass" &&
                      (req.reviewPanel || targetGoalSpec?.review === true),
                  );
                  const allPublicDetMetInPolishMode = Boolean(
                    liveRun.frontierStage !== "pass" &&
                      (req.goals ?? []).some((g) => g.hidden !== true) &&
                      (req.goals ?? [])
                        .filter(
                          (g) =>
                            g.hidden !== true && !(g.review === true && g.run.trim().length === 0),
                        )
                        .every((g) => bestMetSet.has(g.id)),
                  );
                  if (
                    bestMetSet.has(goalId) &&
                    !targetGoalIsUnreviewed &&
                    !allPublicDetMetInPolishMode
                  ) {
                    // Case A: target goal already met on frontier -> auto-shelve, reset, reassign
                    const seq = (liveRun.lanes[laneId]?.shelvedCount ?? 0) + 1;
                    const shelveRef = runShelvedWipRefName(runId, laneId, seq);
                    const shelved = await shelveWorktreeToRef(wt.worktreeDir, shelveRef, {
                      editablePaths: allowedPaths,
                      baseCommitRef: wipBaseCommitRef,
                      message: `Superseded WIP for ${goalId} (met on ${bestId})`,
                      ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                    });
                    if (shelved.shelved) {
                      await deps.worktrees.pinShelvedWipRef?.(
                        repoId,
                        runId,
                        laneId,
                        seq,
                        shelved.commitRef,
                      );
                    }
                    const resetRes = await resetWorktreeToCommit(wt.worktreeDir, bestAtt.commitRef);
                    await deps.worktrees.clearWipDraftRef?.(repoId, runId, laneId);
                    wipBaseCommitRef = resetRes.commitRef;
                    wipBaseAttemptId = bestId;
                    if (shelved.shelved) {
                      await dispatch({
                        type: "lane.wip_shelved",
                        runId,
                        laneId,
                        shelved: {
                          seq,
                          ref: shelveRef,
                          reason: `Goal "${goalId}" already met on frontier ${bestId}`,
                          deviceLabel: workerDeviceLabel,
                          at: now(),
                        },
                        clearActiveGoal: true,
                      });
                    } else {
                      await dispatch({
                        type: "lane.wip_updated",
                        runId,
                        laneId,
                        workingPhase: "idle",
                        wipRef: null,
                        wipCommitRef: null,
                        wipTreeHash: null,
                        wipBaseCommitRef,
                        wipBaseAttemptId: bestId,
                        wipSummary: null,
                        lastPreview: null,
                        previewErrorHash: null,
                      });
                    }
                    const afterShelveRun = st().runs[runId];
                    const nextSel = selectNextGoalForLane({
                      goals: req.goals ?? [],
                      metGoalIds: [...bestMetSet],
                      laneId,
                      activeLaneGoals: buildActiveLaneGoalsMap(afterShelveRun, laneId),
                      blockedGoalIds: afterShelveRun?.blockedGoalIds,
                      reviewCleared: afterShelveRun?.frontierStage === "pass",
                    });
                    await dispatch({
                      type: "lane.goal_assigned",
                      runId,
                      laneId,
                      goalId: nextSel?.goalId ?? null,
                      competing: nextSel?.competing ?? false,
                    });
                    return notReady(
                      "GOAL_ALREADY_MET_BY_FRONTIER",
                      shelved.shelved
                        ? `Goal "${goalId}" is already met on frontier attempt ${bestId}. Your draft was shelved to ${shelveRef} and the worktree was reset onto ${bestId}.`
                        : `Goal "${goalId}" is already met on frontier attempt ${bestId}. The worktree was reset onto ${bestId}.`,
                      nextSel
                        ? `Focus on your newly assigned goal "${nextSel.goalId}" instead.`
                        : "All eligible goals are met or blocked; end your turn.",
                      {
                        bestFrontierAttemptId: bestId,
                        shelvedRef: shelved.shelved ? shelveRef : null,
                        nextGoalId: nextSel?.goalId ?? null,
                      },
                    );
                  }

                  // Case B: distinct goal -> 3-way merge/rebase onto bestFrontierCommitRef
                  const rebaseRes = await rebaseWorktreeOntoCommit(wt.worktreeDir, {
                    baseCommitRef: wipBaseCommitRef,
                    frontierCommitRef: bestAtt.commitRef,
                    editablePaths: allowedPaths,
                    draftRefName,
                    message: `Rebase ${laneId} WIP onto ${bestId}`,
                    ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                  });
                  if (rebaseRes.kind === "conflict") {
                    wipBaseCommitRef = rebaseRes.baseCommitRef;
                    wipBaseAttemptId = bestId;
                    await dispatch({
                      type: "lane.wip_updated",
                      runId,
                      laneId,
                      workingPhase: "working",
                      wipBaseCommitRef,
                      wipBaseAttemptId,
                      lastPreview: null,
                    });
                    return notReady(
                      "REBASE_CONFLICT",
                      `Rebasing onto frontier ${bestId} produced merge conflicts in: ${rebaseRes.conflictedFiles.join(", ")}.`,
                      `Resolve the conflict markers in the worktree, re-run run_experiment({ goalId: "${goalId}", check: true }), and call submit_attempt again.`,
                      {
                        bestFrontierAttemptId: bestId,
                        conflictedFiles: rebaseRes.conflictedFiles,
                        conflictSummary: rebaseRes.conflictSummary,
                      },
                    );
                  }
                  wipBaseCommitRef = rebaseRes.baseCommitRef;
                  wipBaseAttemptId = bestId;
                  if (rebaseRes.changedFiles.length === 0) {
                    await deps.worktrees.clearWipDraftRef?.(repoId, runId, laneId);
                    return notReady(
                      "NO_CHANGES",
                      `After rebasing onto frontier ${bestId}, no net edits remain relative to the frontier.`,
                      "Inspect the updated frontier worktree and apply any remaining changes needed.",
                      { bestFrontierAttemptId: bestId },
                    );
                  }
                  await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, rebaseRes.commitRef);
                  if (effectiveGate === "verified_preview" && targetGoalSpec) {
                    const postRebase = await executeGoalPreview({
                      goal: targetGoalSpec,
                      runBuildArg: true,
                      runCheckArg: true,
                      commitRefOverride: rebaseRes.commitRef,
                      treeHashOverride: rebaseRes.treeHash,
                      changedFilesOverride: rebaseRes.changedFiles,
                      dirtyOverride: true,
                    });
                    if (!postRebase.readyToSubmit) {
                      return notReady(
                        "POST_REBASE_PREVIEW_FAILED",
                        `Clean rebase onto frontier ${bestId} succeeded, but automatic post-rebase verification failed.`,
                        `Fix the post-rebase failure in your worktree, re-run run_experiment({ goalId: "${goalId}", check: true }), and call submit_attempt again.`,
                        {
                          bestFrontierAttemptId: bestId,
                          rebasedTreeHash: rebaseRes.treeHash,
                          outcome: postRebase.lastPreview.outcome,
                          buildPassed: postRebase.lastPreview.buildPassed ?? null,
                          checkPassed: postRebase.lastPreview.checkPassed ?? null,
                          failedGoalIds: postRebase.lastPreview.failedGoalIds ?? [],
                          ...(postRebase.stepSummaries.length
                            ? { steps: postRebase.stepSummaries }
                            : {}),
                        },
                      );
                    }
                  }
                  finalCommit = {
                    commitRef: rebaseRes.commitRef,
                    treeHash: rebaseRes.treeHash,
                    changedFiles: rebaseRes.changedFiles,
                    patch: rebaseRes.patch,
                  };
                }
              }

              // 5. Accept: commit immutable attempt ref, clear draft, emit attempt.submitted
              const attemptRef = runAttemptRefName(runId, attemptId);
              const finalSummary = overrideAuditNote
                ? `${summary} [regression override: ${overrideAuditNote}]`.slice(0, 1_000)
                : summary;
              if (!finalCommit) {
                const snapCommit = await snapshotWorktreeToRef(wt.worktreeDir, attemptRef, {
                  editablePaths: allowedPaths,
                  baseCommitRef: wipBaseCommitRef,
                  message:
                    req.commitMessage ?? `Attempt ${attemptId}: ${finalSummary.slice(0, 120)}`,
                  ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                });
                finalCommit = {
                  commitRef: snapCommit.commitRef,
                  treeHash: snapCommit.treeHash,
                  changedFiles: snapCommit.changedFiles,
                  patch: snapCommit.patch,
                };
              }
              await deps.worktrees.pinAttemptRef?.(repoId, runId, attemptId, finalCommit.commitRef);
              await deps.worktrees.clearWipDraftRef?.(repoId, runId, laneId);
              await renewActiveIdea();

              const effectiveTargetGoalIds = run.mode === "goal" ? [goalId] : undefined;
              const submittedIdeaId = run.mode === "hill_climb" ? ideaId : activeIdeaId;
              const submittedIdeaToken = submittedIdeaId
                ? (activeIdeaClaimToken ?? st().ideas[submittedIdeaId]?.claimToken)
                : undefined;

              await dispatch({
                type: "attempt.submitted",
                runId,
                laneId,
                attemptId,
                ...(wipBaseAttemptId !== undefined ? { parentId: wipBaseAttemptId } : {}),
                commitRef: finalCommit.commitRef,
                baseCommitRef: wipBaseCommitRef,
                changedFiles: finalCommit.changedFiles,
                summary: finalSummary,
                model: resolvedModel.provenance,
                ...(req.campaignRevision !== undefined
                  ? { campaignRevision: req.campaignRevision }
                  : {}),
                ...(req.judgeEpoch !== undefined ? { judgeEpoch: req.judgeEpoch } : {}),
                ...(submittedIdeaId !== undefined ? { ideaId: submittedIdeaId } : {}),
                ...(submittedIdeaToken !== undefined ? { ideaClaimToken: submittedIdeaToken } : {}),
                ...(effectiveTargetGoalIds?.length
                  ? { targetGoalIds: effectiveTargetGoalIds }
                  : {}),
                ...(req.frontierGeneration !== undefined
                  ? { frontierGeneration: req.frontierGeneration }
                  : {}),
              });

              turnAction = {
                kind: "submitted",
                submission: {
                  commit: finalCommit,
                  summary: finalSummary,
                  baseCommitRef: wipBaseCommitRef,
                  ...(wipBaseAttemptId !== undefined ? { baseAttemptId: wipBaseAttemptId } : {}),
                  ...(effectiveTargetGoalIds ? { targetGoalIds: effectiveTargetGoalIds } : {}),
                  ...(submittedIdeaId !== undefined ? { ideaId: submittedIdeaId } : {}),
                  ...(submittedIdeaToken !== undefined
                    ? { ideaClaimToken: submittedIdeaToken }
                    : {}),
                },
              };
              return {
                ok: true,
                accepted: true,
                attemptId,
                commitRef: finalCommit.commitRef,
                treeHash: finalCommit.treeHash,
                changedFiles: finalCommit.changedFiles,
                queuedForJudge: true,
                nextAction:
                  "Submission accepted and queued for Judge. End your turn now without making further edits.",
              };
            },
          });

          // 5. discard_wip (M1)
          extraTools.push({
            name: "discard_wip",
            description:
              "Shelve current WIP edits onto refs/thermite/runs/<runId>/shelved/<laneId>/<seq>, cleanly reset the worktree to champion/frontier, dismiss or release the active idea with worker-device evidence, and end the turn at 0 Judge cost.",
            inputSchema: {
              type: "object",
              properties: {
                reason: { type: "string", minLength: 1, maxLength: 500 },
                ideaId: { type: "string" },
              },
              required: ["reason"],
            },
            idempotent: false,
            writes: true,
            async execute(input) {
              if (turnAction?.kind === "submitted") {
                return {
                  ok: false,
                  code: "ALREADY_SUBMITTED",
                  detail: "Cannot discard WIP after submit_attempt has already been accepted.",
                };
              }
              const o = of(input ?? {});
              const reason = str(o.reason).trim();
              if (!reason) {
                throw new ThermiteError("VALIDATION_ERROR", "reason is required for discard_wip.");
              }
              const liveState = st();
              const liveRun = liveState.runs[runId];
              const liveLane = liveRun?.lanes[laneId];
              const prevPreview = liveLane?.lastPreview;
              const seq = (liveLane?.shelvedCount ?? 0) + 1;
              const shelveRef = runShelvedWipRefName(runId, laneId, seq);
              const shelved = await shelveWorktreeToRef(wt.worktreeDir, shelveRef, {
                editablePaths: allowedPaths,
                baseCommitRef: wipBaseCommitRef,
                message: `Shelved WIP: ${reason.slice(0, 120)}`,
                ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
              });
              let resetTargetCommit = wipBaseCommitRef;
              let resetTargetAttemptId = wipBaseAttemptId;
              if (run.mode === "hill_climb") {
                const champId = liveRun?.championAttemptId;
                const champCommit = champId ? liveState.attempts[champId]?.commitRef : undefined;
                if (champCommit) {
                  resetTargetCommit = champCommit;
                  resetTargetAttemptId = champId;
                } else if (liveRun?.epochBaseCommitRef && liveRun.epochBaseCommitRef !== "HEAD") {
                  resetTargetCommit = liveRun.epochBaseCommitRef;
                  resetTargetAttemptId = liveRun.epochBaseAttemptId;
                }
              } else if (liveRun) {
                const resolvedCommit = M.resolveGoalBaseCommitRef(liveState, liveRun, laneId);
                const resolvedId = M.resolveGoalBaseAttemptId(liveRun, laneId);
                resetTargetCommit = resolvedCommit;
                resetTargetAttemptId = resolvedId;
              }
              const targetIdeaId = str(o.ideaId).trim() || activeIdeaId || liveLane?.activeIdeaId;
              const resolvedResetCommit =
                resetTargetCommit === wipBaseCommitRef
                  ? wipBaseCommitRef
                  : ((await deps.worktrees
                      .resolveCommitSha?.(repoId, resetTargetCommit)
                      .catch(() => null)) ?? resetTargetCommit);
              const isPureCleanNoop =
                !shelved.shelved &&
                !liveLane?.wipCommitRef &&
                !liveLane?.lastPreview &&
                wipBaseCommitRef === resolvedResetCommit;

              if (isPureCleanNoop && !targetIdeaId) {
                return {
                  ok: true,
                  shelved: false,
                  noop: true,
                  message:
                    "Worktree already matches base commit with zero edits; nothing to shelve. Make an edit or end your turn.",
                };
              }

              let resetCommitRef = wipBaseCommitRef;
              if (shelved.shelved || !isPureCleanNoop) {
                if (shelved.shelved) {
                  await deps.worktrees.pinShelvedWipRef?.(
                    repoId,
                    runId,
                    laneId,
                    seq,
                    shelved.commitRef,
                  );
                }
                const resetRes = await resetWorktreeToCommit(wt.worktreeDir, resetTargetCommit);
                await deps.worktrees.clearWipDraftRef?.(repoId, runId, laneId);
                wipBaseCommitRef = resetRes.commitRef;
                wipBaseAttemptId = resetTargetAttemptId;
                resetCommitRef = resetRes.commitRef;
                if (shelved.shelved) {
                  const shelvedEntry: M.LaneShelvedWip = {
                    seq,
                    ref: shelveRef,
                    reason: reason.slice(0, 500),
                    ...(prevPreview?.primary !== undefined ? { primary: prevPreview.primary } : {}),
                    ...(prevPreview?.baselinePrimary !== undefined
                      ? { baselinePrimary: prevPreview.baselinePrimary }
                      : {}),
                    ...(prevPreview?.relativeDeltaPct !== undefined
                      ? { relativeDeltaPct: prevPreview.relativeDeltaPct }
                      : {}),
                    ...(prevPreview?.deviceLabel || workerDeviceLabel
                      ? { deviceLabel: prevPreview?.deviceLabel ?? workerDeviceLabel }
                      : {}),
                    at: now(),
                  };
                  await dispatch({
                    type: "lane.wip_shelved",
                    runId,
                    laneId,
                    shelved: shelvedEntry,
                    clearActiveIdea: true,
                  });
                } else {
                  await dispatch({
                    type: "lane.wip_updated",
                    runId,
                    laneId,
                    workingPhase: "idle",
                    wipRef: null,
                    wipCommitRef: null,
                    wipTreeHash: null,
                    wipBaseCommitRef: null,
                    wipBaseAttemptId: null,
                    wipSummary: null,
                    lastPreview: null,
                    previewErrorHash: null,
                    incrementNoSubmitTurns: true,
                  });
                }
              } else {
                await dispatch({
                  type: "lane.wip_updated",
                  runId,
                  laneId,
                  workingPhase: "idle",
                  incrementNoSubmitTurns: true,
                });
              }

              if (targetIdeaId) {
                const liveIdea = st().ideas[targetIdeaId];
                if (
                  liveIdea &&
                  liveIdea.runId === runId &&
                  !M.isTerminalIdeaStatus(liveIdea.status)
                ) {
                  const metricNote =
                    prevPreview?.primary !== undefined
                      ? ` [worker ${prevPreview.deviceLabel ?? workerDeviceLabel}: primary=${prevPreview.primary}${
                          prevPreview.relativeDeltaPct !== undefined
                            ? ` (${prevPreview.relativeDeltaPct >= 0 ? "+" : ""}${prevPreview.relativeDeltaPct.toFixed(2)}%)`
                            : ""
                        }]`
                      : "";
                  const isGoalIdeaAlreadySatisfied = (() => {
                    if (run.mode !== "goal" || liveIdea.payload.mode !== "goal") return false;
                    const tIds = liveIdea.payload.targetGoalIds;
                    if (!tIds?.length) return false;
                    const metSet = new Set(liveRun?.frontierMetMask ?? []);
                    const revCleared = liveRun?.frontierStage === "pass";
                    const revGoalSet = new Set(
                      req.reviewPanel
                        ? (req.goals ?? []).map((g) => g.id)
                        : (req.goals ?? []).filter((g) => g.review).map((g) => g.id),
                    );
                    return tIds.every(
                      (gid) => metSet.has(gid) && (revCleared || !revGoalSet.has(gid)),
                    );
                  })();
                  const shouldDismiss =
                    run.mode === "hill_climb" ||
                    liveIdea.provenance.producerKind === "worker" ||
                    isGoalIdeaAlreadySatisfied;
                  if (shouldDismiss) {
                    await dispatch({
                      type: "idea.dismissed",
                      runId,
                      ideaId: targetIdeaId,
                      reason: `discard_wip: ${reason}${metricNote}`.slice(0, 500),
                    }).catch(() => undefined);
                  } else if (liveIdea.status === "claimed") {
                    await dispatch({
                      type: "idea.released",
                      runId,
                      ideaId: targetIdeaId,
                      ...(liveIdea.claimToken !== undefined
                        ? { claimToken: liveIdea.claimToken }
                        : {}),
                      reason: `discard_wip: ${reason}`.slice(0, 200),
                      infra: false,
                    }).catch(() => undefined);
                  }
                }
              }
              activeIdeaId = undefined;
              activeIdeaClaimToken = undefined;
              turnAction = {
                kind: "discarded",
                ...(shelved.shelved ? { shelvedRef: shelveRef } : {}),
                resetToCommitRef: resetCommitRef,
                ...(resetTargetAttemptId !== undefined
                  ? { resetToAttemptId: resetTargetAttemptId }
                  : {}),
              };
              return {
                ok: true,
                shelved: shelved.shelved,
                shelvedRef: shelved.shelved ? shelveRef : null,
                resetToCommitRef: resetCommitRef,
                ...(resetTargetAttemptId !== undefined
                  ? { resetToAttemptId: resetTargetAttemptId }
                  : {}),
                judgeJobsUsed: 0,
                nextAction: shelved.shelved
                  ? "WIP shelved and worktree reset at 0 Judge cost. End your turn now."
                  : "Worktree cleaned and active idea released at 0 Judge cost. End your turn now.",
              };
            },
          });

          // 6. escalate_blocker (M1 — opt-in only when explicit stall pause limits are configured;
          // hidden in default autonomous mode so workers cannot bail out on hard tasks)
          if (hasExplicitStallPauseLimit(run.config)) {
            extraTools.push({
              name: "escalate_blocker",
              description:
                "Escalate a confirmed external environment, missing-asset, impossible-spec, or toolchain blocker that cannot be solved inside editable_paths. Auto-checkpoints WIP, pauses ONLY this lane (sibling lanes continue), and opens a deduplicated worker_blocked Need at 0 Judge cost.",
              inputSchema: {
                type: "object",
                properties: {
                  category: {
                    type: "string",
                    enum: [
                      "missing_asset",
                      "env_broken",
                      "impossible_spec",
                      "toolchain_error",
                      "external_dependency",
                      "other",
                    ],
                  },
                  summary: { type: "string", minLength: 1, maxLength: 500 },
                  evidence: { type: "string", minLength: 1, maxLength: 2000 },
                  goalId: { type: "string" },
                },
                required: ["category", "summary", "evidence"],
              },
              idempotent: true,
              writes: true,
              async execute(input) {
                const o = of(input ?? {});
                const rawCat = str(o.category).trim() as M.BlockerCategory;
                const category: M.BlockerCategory = BLOCKER_CATEGORIES_SET.has(rawCat)
                  ? rawCat
                  : "other";
                const summary = str(o.summary).trim().slice(0, 500);
                const evidence = str(o.evidence).trim().slice(0, 2_000);
                if (!summary || !evidence) {
                  throw new ThermiteError(
                    "VALIDATION_ERROR",
                    "escalate_blocker requires non-empty summary and evidence.",
                  );
                }
                // Auto-checkpoint dirty WIP safely (ignore out-of-scope errors so escalation never crashes)
                const preTree = await computeWorktreeTreeState(wt.worktreeDir, {
                  editablePaths: allowedPaths,
                  baseCommitRef: wipBaseCommitRef,
                  includePatch: false,
                  ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                }).catch(() => null);
                if (preTree?.ok && preTree.dirty) {
                  const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
                    editablePaths: allowedPaths,
                    baseCommitRef: wipBaseCommitRef,
                    message: `Blocked WIP (${category}): ${summary.slice(0, 100)}`,
                    ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
                  }).catch(() => null);
                  if (cp) {
                    await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
                    await dispatch({
                      type: "lane.wip_updated",
                      runId,
                      laneId,
                      wipRef: draftRefName,
                      wipCommitRef: cp.commitRef,
                      wipTreeHash: cp.treeHash,
                      wipBaseCommitRef,
                      ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
                      wipSummary: summary.slice(0, 300),
                    }).catch(() => undefined);
                  }
                }

                const liveState = st();
                const liveRun = liveState.runs[runId];
                const goalId =
                  str(o.goalId).trim() || liveRun?.lanes[laneId]?.activeGoalId || undefined;
                if (!hasExplicitStallPauseLimit(liveRun?.config)) {
                  const reportNote = `[blocker-report:${category}] ${summary} — ${evidence}`.slice(
                    0,
                    300,
                  );
                  await dispatch({
                    type: "lane.wip_updated",
                    runId,
                    laneId,
                    workingPhase: "working",
                    wipSummary: reportNote,
                  }).catch(() => undefined);
                  const tLeaseMs = liveRun
                    ? M.resolveBreakerConfig(liveRun.config).teacherLeaseMs
                    : M.DEFAULT_TEACHER_LEASE_MS;
                  await dispatch({
                    type: "teacher.triggered",
                    runId,
                    token: `teacher:${runId}:blocker:${now()}:${laneId}`,
                    leaseUntil: now() + tLeaseMs,
                    reason: "worker_blocker_report",
                    targetId: laneId,
                  }).catch(() => undefined);
                  return {
                    ok: true,
                    routedToTeacher: true,
                    lanePaused: false,
                    judgeJobsUsed: 0,
                    nextAction:
                      "Stall pause limits were cleared mid-turn; blocker report routed to Teacher and lane stays active. Keep making progress inside editable_paths.",
                  };
                }

                const scope: M.NeedScope = {
                  laneId,
                  ...(goalId ? { goalId } : {}),
                };
                let alternateGoalIds: readonly string[] | undefined;
                if (run.mode === "goal") {
                  const metGoalIds =
                    liveRun?.frontierMetMask ?? liveRun?.epochBaseline?.passedGoalIds ?? [];
                  const blockedWithCurrent = goalId
                    ? [...new Set([...(liveRun?.blockedGoalIds ?? []), goalId])]
                    : (liveRun?.blockedGoalIds ?? []);
                  const altSel = selectNextGoalForLane({
                    goals: req.goals ?? [],
                    metGoalIds,
                    laneId,
                    activeLaneGoals: buildActiveLaneGoalsMap(liveRun, laneId),
                    blockedGoalIds: blockedWithCurrent,
                    reviewCleared: liveRun?.frontierStage === "pass",
                  });
                  alternateGoalIds = altSel?.readyGoalIds ?? [];
                }
                const existingNeed = Object.values(liveState.needs).find(
                  (n) =>
                    n.runId === runId &&
                    n.status === "open" &&
                    n.kind === "worker_blocked" &&
                    n.advisory !== true &&
                    n.scope.laneId === scope.laneId &&
                    n.scope.goalId === scope.goalId,
                );
                let needId: string;
                let deduplicated = false;
                if (existingNeed) {
                  needId = existingNeed.needId;
                  deduplicated = true;
                } else {
                  needId = `need:${runId}:worker_blocked:${laneId}:${liveState.seq + 1}`;
                  await dispatch({
                    type: "need.opened",
                    runId,
                    needId,
                    kind: "worker_blocked",
                    scope,
                    summary,
                    blocker: {
                      category,
                      laneId,
                      ...(goalId ? { goalId } : {}),
                      deviceLabel: workerDeviceLabel,
                      evidence,
                      judgeJobsWasted: 0,
                      ...(alternateGoalIds !== undefined ? { alternateGoalIds } : {}),
                    },
                  });
                }
                await releaseActiveIdea(`worker_blocked:${category}`, false);
                turnAction = { kind: "escalated", needId, deduplicated };
                return {
                  ok: true,
                  needId,
                  deduplicated,
                  lanePaused: true,
                  judgeJobsUsed: 0,
                  ...(alternateGoalIds !== undefined ? { alternateGoalIds } : {}),
                  nextAction:
                    "Blocker escalated and lane paused at 0 Judge cost (sibling lanes continue). End your turn now.",
                };
              },
            });
          }

          // 7. request_research (REQ-133 — non-blocking air-gap-safe research request to Teacher)
          if (!run.advisorsPaused && M.resolveBreakerConfig(run.config).teacherIntervalMs > 0) {
            extraTools.push({
              name: "request_research",
              description:
                "Ask Teacher asynchronously to research an external specification, library API, paper, or documentation question and save verified URL-cited notes to research/ in the Knowledge Base. Non-blocking: returns immediately so you can keep working while air-gapped.",
              inputSchema: {
                type: "object",
                properties: {
                  question: { type: "string", minLength: 1, maxLength: 600 },
                  context: { type: "string", maxLength: 600 },
                  urgency: { type: "string", enum: ["low", "normal", "high"] },
                },
                required: ["question"],
                additionalProperties: false,
              },
              idempotent: true,
              writes: false,
              async execute(input) {
                const liveRun = st().runs[runId];
                if (liveRun?.status !== "running") {
                  throw new ThermiteError("CONFLICT", `Run "${runId}" is not running.`);
                }
                if (
                  liveRun.advisorsPaused ||
                  M.resolveBreakerConfig(liveRun.config).teacherIntervalMs <= 0
                ) {
                  return {
                    queued: false,
                    reason: "teacher_unavailable",
                    note: "Teacher is currently paused or disabled for this run. Continue working using repository files and existing KB notes.",
                  };
                }
                const o = of(input ?? {});
                const question = str(o.question).trim();
                if (!question) {
                  throw new ThermiteError(
                    "VALIDATION_ERROR",
                    "request_research requires a non-empty question.",
                  );
                }
                const rawContext = str(o.context).trim() || undefined;
                const rawUrgency = str(o.urgency).trim();
                const urgency: M.WorkerResearchRequestUrgency =
                  rawUrgency === "low" || rawUrgency === "high" ? rawUrgency : "normal";
                const nowMs = now();
                const requestId = `rr_${nowMs.toString(36)}_${++researchReqSeq}`;
                const baseReq = M.buildWorkerResearchRequest({
                  requestId,
                  laneId,
                  attemptId,
                  question,
                  ...(rawContext ? { context: rawContext } : {}),
                  urgency,
                  requestedAt: nowMs,
                });
                const cls = M.classifyPendingResearchRequest(liveRun.researchRequests, baseReq);
                if (cls.status === "duplicate") {
                  return {
                    queued: true,
                    deduplicated: true,
                    requestId: cls.existing.requestId,
                    note: "An equivalent research request is already queued for Teacher. Continue working in the meantime.",
                  };
                }
                if (cls.status === "full") {
                  return {
                    queued: false,
                    reason: "limit_reached",
                    maxPending: M.MAX_PENDING_RESEARCH_REQUESTS,
                    pendingCount: cls.count,
                    note: `Up to ${M.MAX_PENDING_RESEARCH_REQUESTS} research requests may be queued at once. Continue working while Teacher processes existing requests.`,
                  };
                }
                const hookRes = await deps.pluginHost
                  .runHooks("worker.research_requested", {
                    runId,
                    laneId,
                    attemptId,
                    request: baseReq,
                  })
                  .catch(() => null);
                const mergedContext = hookRes?.extraPrompt
                  ? baseReq.context
                    ? `${baseReq.context}\n${hookRes.extraPrompt}`
                    : hookRes.extraPrompt
                  : baseReq.context;
                const finalReq =
                  mergedContext !== baseReq.context
                    ? M.buildWorkerResearchRequest({
                        requestId: baseReq.requestId,
                        laneId: baseReq.laneId,
                        attemptId: baseReq.attemptId,
                        question: baseReq.question,
                        context: mergedContext,
                        urgency: baseReq.urgency,
                        requestedAt: baseReq.requestedAt,
                      })
                    : baseReq;
                const focusTopic = hookRes?.topicOverride ?? finalReq.question;
                const suppressTrigger = hookRes?.suppressTrigger === true;
                const latestRun = st().runs[runId] ?? liveRun;
                const leaseActive =
                  latestRun.teacherRun !== undefined && nowMs < latestRun.teacherRun.leaseUntil;
                const cfg = M.resolveBreakerConfig(latestRun.config);
                const token = `teacher:${runId}:research:${nowMs.toString(36)}:${researchReqSeq}`;
                const res = await deps.record.dispatch({
                  type: "teacher.triggered",
                  runId,
                  token,
                  leaseUntil: nowMs + cfg.teacherLeaseMs,
                  reason: "worker_research_request",
                  targetId: laneId,
                  focusTopic,
                  researchRequests: [finalReq],
                  ...(suppressTrigger ? { queueOnly: true } : {}),
                });
                if (!deps.effectsManagedByRecord && res.effects.length > 0) {
                  void processEffects(res.effects, 1).catch(() => undefined);
                }
                return {
                  queued: true,
                  requestId: finalReq.requestId,
                  teacherTriggered: !suppressTrigger && !leaseActive,
                  note: "Teacher will research this asynchronously and save findings to research/ in the KB. Continue working in the meantime.",
                };
              },
            });
          }
        }

        const baseSessionTools = [
          ...buildZoneTools(zone, allowedPaths, runtimeManifest),
          ...extraTools,
          ...kbTools,
        ];
        const workerExtRole: P.AgentExtensionRole =
          run.mode === "research" ? "worker_research" : "worker_code";
        const resolvedExt = await resolveTurnExtensions({
          run,
          role: workerExtRole,
          stage: "turn",
          laneId,
          attemptId,
          explicitCampaignExtensions: req.campaignExtensions,
          baseTools: baseSessionTools,
        });
        const rawBaseInstr = buildTurnInstructions(
          req.instructions,
          run,
          laneId,
          now(),
          allowedPaths,
        );
        const hasRequestResearch = extraTools.some((t) => t.name === "request_research");
        const baseInstr = hasRequestResearch
          ? `${rawBaseInstr.trimEnd()}\n\nIf you need external documentation, API specs, papers, or library verification, call request_research({ question, context?, urgency? }) — Teacher will research asynchronously and save verified URL-cited notes to research/ in the KB while you keep working.`
          : rawBaseInstr;
        const instr = composeBoundedInstructions({
          core: baseInstr,
          kbBrief,
          extensionPrompt: resolvedExt.promptMarkdown,
        });
        const t1 = {
          runId,
          attemptId,
          laneId,
          sid: req.sessionId ?? safeSid(runId, attemptId),
          ...(req.resumeSession === true ? { resume: true, turnId: attemptId } : {}),
        };
        const t2 = { role: "worker" as const, instr, prompt: req.prompt };
        const t3 = {
          tools: [...baseSessionTools, ...resolvedExt.allSessionTools],
          ws: zone.workspaceDir,
        };
        turn = await runTurn({
          ...t1,
          ...t2,
          ...t3,
          preResolvedModel: resolvedModel,
          turnSignal: req.turnSignal,
          runSignal: req.runSignal,
          ...(req.specOverride ? { specOverride: req.specOverride } : {}),
          ...(req.priorSessionCompaction
            ? { priorSessionCompaction: req.priorSessionCompaction }
            : {}),
        });
      } finally {
        await zone.destroy();
      }

      // If submit_attempt already succeeded inside the turn, honor it atomically!
      if (turnAction?.kind === "submitted") {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        });
        const sub = turnAction.submission;
        return {
          kind: "submitted" as const,
          abortedBySwitch: false as const,
          wt,
          turn,
          commit: sub.commit,
          baseCommitRef: sub.baseCommitRef,
          baseAttemptId: sub.baseAttemptId,
          targetGoalIds: sub.targetGoalIds,
          ideaId: sub.ideaId,
          ideaClaimToken: sub.ideaClaimToken,
        };
      }

      if (turn.abortedBySwitch) {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        });
        let checkpointedWip = false;
        let shelvedWip: M.LaneShelvedWip | undefined;
        if (
          turn.turnAbortReason === "lane_reset_fresh" ||
          turn.turnAbortReason === "lane_reset_pause"
        ) {
          const treeState = await computeWorktreeTreeState(wt.worktreeDir, {
            editablePaths: allowedPaths,
            baseCommitRef: wipBaseCommitRef,
            includePatch: false,
            ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
          }).catch(() => null);
          if (treeState?.ok && treeState.dirty) {
            const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
              editablePaths: allowedPaths,
              baseCommitRef: wipBaseCommitRef,
              message: `Auto-checkpoint WIP (${turn.turnAbortReason})`,
              ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
            }).catch(() => null);
            if (cp) {
              if (cp.changedFiles.length > 0) {
                await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
              }
              await dispatch({
                type: "lane.wip_updated",
                runId,
                laneId,
                workingPhase: "working",
                wipRef: draftRefName,
                wipCommitRef: cp.commitRef,
                wipTreeHash: cp.treeHash,
                wipBaseCommitRef,
                ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
              });
              checkpointedWip = true;
            }
          }
        } else if (turn.turnAbortReason === "lane_reset_discard") {
          const liveLane = st().runs[runId]?.lanes[laneId];
          const prevPreview = liveLane?.lastPreview;
          const seq = (liveLane?.shelvedCount ?? 0) + 1;
          const shelveRef = runShelvedWipRefName(runId, laneId, seq);
          const shelved = await shelveWorktreeToRef(wt.worktreeDir, shelveRef, {
            editablePaths: allowedPaths,
            baseCommitRef: wipBaseCommitRef,
            message: "Shelved WIP (lane_reset_discard)",
            ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
          }).catch(() => null);
          if (shelved?.shelved) {
            await deps.worktrees.pinShelvedWipRef?.(repoId, runId, laneId, seq, shelved.commitRef);
            shelvedWip = {
              seq,
              ref: shelveRef,
              reason: "lane.reset (discard_wip)",
              ...(prevPreview?.primary !== undefined ? { primary: prevPreview.primary } : {}),
              ...(prevPreview?.baselinePrimary !== undefined
                ? { baselinePrimary: prevPreview.baselinePrimary }
                : {}),
              ...(prevPreview?.relativeDeltaPct !== undefined
                ? { relativeDeltaPct: prevPreview.relativeDeltaPct }
                : {}),
              ...(prevPreview?.deviceLabel || workerDeviceLabel
                ? { deviceLabel: prevPreview?.deviceLabel ?? workerDeviceLabel }
                : {}),
              at: now(),
            };
          }
          if (shelved !== null) {
            await deps.worktrees.clearWipDraftRef?.(repoId, runId, laneId);
          }
        }
        await wt.destroy();
        return {
          kind: "aborted_by_switch" as const,
          abortedBySwitch: true as const,
          harnessEvents: turn.events,
          ...(turn.turnAbortReason ? { turnAbortReason: turn.turnAbortReason } : {}),
          turnCompactions: turn.turnCompactions,
          ...(shelvedWip ? { shelvedWip } : {}),
          ...(checkpointedWip ? { checkpointedWip: true } : {}),
          ...(turn.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
          ...(turn.sessionRotateReason ? { sessionRotateReason: turn.sessionRotateReason } : {}),
        };
      }

      if (turnAction?.kind === "discarded") {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        });
        await wt.destroy();
        return {
          kind: "discarded" as const,
          abortedBySwitch: false as const,
          harnessEvents: turn.events,
          shelvedRef: turnAction.shelvedRef,
          resetToCommitRef: turnAction.resetToCommitRef,
          changedFiles: [] as string[],
          turnCompactions: turn.turnCompactions,
          ...(turn.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
          ...(turn.sessionRotateReason ? { sessionRotateReason: turn.sessionRotateReason } : {}),
        };
      }

      if (turnAction?.kind === "escalated") {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        });
        await wt.destroy();
        return {
          kind: "escalated" as const,
          abortedBySwitch: false as const,
          harnessEvents: turn.events,
          needId: turnAction.needId,
          deduplicated: turnAction.deduplicated,
          changedFiles: [] as string[],
          turnCompactions: turn.turnCompactions,
          ...(turn.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
          ...(turn.sessionRotateReason ? { sessionRotateReason: turn.sessionRotateReason } : {}),
        };
      }

      const stopReason = turn.turnEnd?.stopReason;
      if (stopReason === "error" || stopReason === "cancelled") {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        });
        throw new ThermiteError(
          "INTERNAL",
          turn.turnEnd?.error
            ? `Model turn failed: ${turn.turnEnd.error}`
            : `Model turn stopped (${stopReason})`,
          { model: turn.provenance, stopReason },
        );
      }

      // Non-submitting turn ending (`end_turn`, `turns_limit`, `wall_limit`, `token_limit`, `context_full`):
      // NEVER commit an Attempt and NEVER dispatch Judge; auto-checkpoint WIP onto draft/<laneId>.
      usageAccounted = true;
      await recordUsage({
        runId,
        attemptId,
        laneId,
        role: "worker",
        model: turn.provenance,
        usage: turn.usage,
      });
      const treeState = await computeWorktreeTreeState(wt.worktreeDir, {
        editablePaths: allowedPaths,
        baseCommitRef: wipBaseCommitRef,
        includePatch: false,
        ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
      }).catch(() => null);
      let cpCommitRef: string | undefined;
      let cpTreeHash: string | undefined = treeState?.treeHash;
      let cpChangedFiles: string[] = treeState?.changedFiles ?? [];
      if (treeState?.ok && treeState.dirty) {
        const cp = await checkpointWorktreeToRef(wt.worktreeDir, draftRefName, {
          editablePaths: allowedPaths,
          baseCommitRef: wipBaseCommitRef,
          message: `Auto-checkpoint WIP (${stopReason ?? "end_turn"})`,
          ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
        }).catch(() => null);
        if (cp) {
          cpCommitRef = cp.commitRef;
          cpTreeHash = cp.treeHash;
          cpChangedFiles = cp.changedFiles;
          if (cp.changedFiles.length > 0) {
            await deps.worktrees.pinWipDraftRef?.(repoId, runId, laneId, cp.commitRef);
          }
        }
      }
      const wipSummary = turn.text.trim().slice(0, 300) || undefined;
      const wipRes = await dispatch({
        type: "lane.wip_updated",
        runId,
        laneId,
        workingPhase: "working",
        workerDeviceLabel,
        judgeDeviceLabel,
        ...(cpCommitRef ? { wipRef: draftRefName, wipCommitRef: cpCommitRef } : {}),
        ...(cpTreeHash ? { wipTreeHash: cpTreeHash } : {}),
        wipBaseCommitRef,
        ...(wipBaseAttemptId !== undefined ? { wipBaseAttemptId } : {}),
        ...(wipSummary ? { wipSummary } : {}),
        incrementWipTurns: true,
        incrementNoSubmitTurns: true,
      });
      const postLane = wipRes.state.runs[runId]?.lanes[laneId];
      const laneBlocked = postLane?.workingPhase === "blocked" || postLane?.status === "paused";
      if (laneBlocked) {
        await releaseActiveIdea("lane_stagnation", false);
      } else {
        await renewActiveIdea();
      }
      const worktreeChanged =
        preTurnTreeHash !== undefined && cpTreeHash !== undefined
          ? cpTreeHash !== preTurnTreeHash
          : Boolean(cpCommitRef);
      const zeroActionTurn = !worktreeChanged && remoteExecCalls === 0;
      await wt.destroy();
      return {
        kind: "wip_checkpointed" as const,
        abortedBySwitch: false as const,
        harnessEvents: turn.events,
        stopReason,
        contextFull: stopReason === "context_full" || turn.sessionRotateNeeded === true,
        ...(turn.sessionRotateReason ? { sessionRotateReason: turn.sessionRotateReason } : {}),
        turnCompactions: turn.turnCompactions,
        wipCommitRef: cpCommitRef ?? postLane?.wipCommitRef,
        wipTreeHash: cpTreeHash ?? postLane?.wipTreeHash,
        changedFiles: cpChangedFiles,
        noSubmitTurns: postLane?.noSubmitTurns ?? 0,
        laneBlocked,
        zeroActionTurn,
      };
    } catch (e) {
      if (turn && !usageAccounted) {
        usageAccounted = true;
        await recordUsage({
          runId,
          attemptId,
          laneId,
          role: "worker",
          model: turn.provenance,
          usage: turn.usage,
        }).catch(() => {
          // Best-effort usage accounting must not mask the trial failure.
          return undefined;
        });
      }
      await wt.destroy();
      throw e;
    }
  }
  async function judgeAndPromote(
    j: P.JudgePlugin,
    ctx: JCtx & JudgeEvalExtras,
    ref: string,
    on?: M.VerdictOutcome,
    prov?: EpochProv,
    eventExtra?: R<{
      metrics?: R<Record<string, number>>;
      dynamicSummary?: string;
      heldOutOk?: number;
      verdictDetailsPatch?: R<Record<string, unknown>>;
    }>,
  ) {
    const { verdict: rawVerdict, judgePlugin, judgeVersion } = await j.evaluate(ctx);
    const verdict: M.Verdict = eventExtra?.verdictDetailsPatch
      ? {
          ...rawVerdict,
          details: {
            ...(rawVerdict.details && typeof rawVerdict.details === "object"
              ? rawVerdict.details
              : {}),
            ...eventExtra.verdictDetailsPatch,
          },
        }
      : rawVerdict;
    const { runId, attemptId, rejudgeOf } = ctx;
    const eventMetrics: Record<string, number> = {
      ...extractPublicMetrics(ctx.candidateMetrics),
      ...(verdict.metrics?.extra ?? {}),
      ...(verdict.metrics?.primary !== undefined && Number.isFinite(verdict.metrics.primary)
        ? { primary: verdict.metrics.primary }
        : {}),
      ...(eventExtra?.metrics ?? {}),
    };
    const eventHeldOutOk =
      eventExtra?.heldOutOk ??
      (typeof ctx.candidateMetrics?.heldOutOk === "number"
        ? ctx.candidateMetrics.heldOutOk
        : typeof verdict.metrics?.extra?.heldOutOk === "number"
          ? verdict.metrics.extra.heldOutOk
          : undefined);
    const jEv = { type: "attempt.judged" as const, runId, attemptId, verdict, judgePlugin };
    await dispatch({
      ...jEv,
      judgeVersion,
      rejudgeOf,
      ...(Object.keys(eventMetrics).length > 0 ? { metrics: eventMetrics } : {}),
      ...(eventExtra?.dynamicSummary !== undefined
        ? { dynamicSummary: eventExtra.dynamicSummary }
        : {}),
      ...(eventHeldOutOk !== undefined ? { heldOutOk: eventHeldOutOk } : {}),
      ...(prov?.campaignRevision !== undefined ? { campaignRevision: prov.campaignRevision } : {}),
      ...(prov?.judgeEpoch !== undefined ? { judgeEpoch: prov.judgeEpoch } : {}),
      ...(prov?.judgeDigest !== undefined ? { judgeDigest: prov.judgeDigest } : {}),
      ...(prov?.runtimeImageDigest !== undefined
        ? { runtimeImageDigest: prov.runtimeImageDigest }
        : {}),
      ...(prov?.runtimeCacheHit !== undefined ? { runtimeCacheHit: prov.runtimeCacheHit } : {}),
    });
    if (deps.awaitPendingAudit) {
      await deps.awaitPendingAudit(runId, attemptId);
    }
    const curState = st();
    const curRun = curState.runs[runId];
    const att = curState.attempts[attemptId];
    const held =
      att?.status === "held" ||
      att?.pendingNeedId !== undefined ||
      curRun?.pendingAudits[attemptId] !== undefined;
    const blockedByGoalPromotion =
      curRun?.mode === "goal" && curRun.championAttemptId !== undefined;
    const wantPromote =
      !rejudgeOf && Boolean(on && verdict.outcome === on && !held && !blockedByGoalPromotion);
    if (wantPromote) {
      const pEv = { type: "attempt.promoted" as const, runId, attemptId, commitRef: ref };
      await dispatch({ ...pEv, metricDelta: verdict.metricDelta ?? 0, actor });
    }
    const after = st();
    const actuallyPromoted =
      wantPromote &&
      after.attempts[attemptId]?.status === "promoted" &&
      after.runs[runId]?.championAttemptId === attemptId;
    if (deps.onRecordVerdict) {
      await Promise.resolve(
        deps.onRecordVerdict({
          runId,
          attemptId,
          laneId: att?.laneId,
          verdict,
          promoted: actuallyPromoted,
          held,
          rejudgeOf,
        }),
      ).catch(() => undefined);
    }
    return { verdict, promoted: actuallyPromoted, held };
  }
  function resolveCachedDeterministicBaseline(
    runId: string,
    baselineRef: string,
    explicitPrimary?: number,
    explicitExtras?: R<Record<string, number>>,
  ): R<{ primary: number; extras: Record<string, number> }> | null {
    const pickNumeric = (raw: Readonly<Record<string, unknown>> | undefined) => {
      const out: Record<string, number> = {};
      if (!raw) return out;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
      }
      return out;
    };
    if (explicitPrimary !== undefined && Number.isFinite(explicitPrimary)) {
      return { primary: explicitPrimary, extras: pickNumeric(explicitExtras) };
    }
    const curState = st();
    const curRun = curState.runs[runId];
    if (!curRun) return null;
    const curEpoch = curRun.judgeEpoch ?? 1;
    const champAtt = curRun.championAttemptId
      ? curState.attempts[curRun.championAttemptId]
      : undefined;
    if (
      champAtt &&
      M.isUsableAttemptBase(curRun, champAtt, { requireSameEpoch: true }) &&
      champAtt.commitRef === baselineRef &&
      typeof champAtt.verdict?.metrics?.primary === "number" &&
      Number.isFinite(champAtt.verdict.metrics.primary)
    ) {
      return {
        primary: champAtt.verdict.metrics.primary,
        extras: pickNumeric(champAtt.verdict.metrics.extra),
      };
    }
    const eb = curRun.epochBaseline;
    if (
      eb &&
      eb.status === "measured" &&
      eb.judgeEpoch === curEpoch &&
      typeof eb.primary === "number" &&
      Number.isFinite(eb.primary) &&
      (!eb.baseCommitRef || eb.baseCommitRef === "HEAD" || eb.baseCommitRef === baselineRef)
    ) {
      return { primary: eb.primary, extras: pickNumeric(eb.metrics) };
    }
    const matchingAtt = Object.values(curState.attempts).find(
      (a) =>
        M.isUsableAttemptBase(curRun, a, { requireSameEpoch: true }) &&
        a.commitRef === baselineRef &&
        typeof a.verdict?.metrics?.primary === "number" &&
        Number.isFinite(a.verdict.metrics.primary),
    );
    if (matchingAtt && typeof matchingAtt.verdict?.metrics?.primary === "number") {
      return {
        primary: matchingAtt.verdict.metrics.primary,
        extras: pickNumeric(matchingAtt.verdict.metrics.extra),
      };
    }
    return null;
  }

  async function measureInterleaved(opts: MeasureOpts) {
    const { runId, attemptId, laneId, snapshotDir, rejudgeOf, excludeJobId } = opts;
    // W3 (REQ-170): Acquire ONE Judge candidate at measurement start and hold it constant across
    // every paired AB/BA leg & held-out check so Hill-Climb comparisons stay apples-to-apples.
    let machineId = opts.machineId;
    let deviceIds = opts.deviceIds;
    let pinnedLease = opts.resourceLease;
    if (!rejudgeOf && deps.resolveJudgeCandidates) {
      const cands = deps.resolveJudgeCandidates({
        runId,
        laneId,
        executionRole: "judge",
        cleanRoom: false,
        preferredMachineId: opts.machineId,
        ...(excludeJobId ? { excludeJobId } : {}),
      });
      if (cands.length > 0) {
        const curState = st();
        const immediate = cands.find((c) => {
          const m = curState.machines[c.machineId];
          if (!M.isMachineEligible(m)) return false;
          if (!c.resourceLease) return m.activeJobs.length === 0;
          const ext = deps.pluginHost.getExternalMachineLeases?.(c.machineId) ?? [];
          return M.canAdmitJobOnMachine(curState, m, c.resourceLease, ext).ok;
        });
        const chosen = immediate ?? cands[0]!;
        machineId = chosen.machineId;
        deviceIds = chosen.deviceIds;
        pinnedLease = chosen.resourceLease ?? opts.resourceLease;
      }
    }
    const scoreScale: ScoreScale = opts.scale ?? "ratio";
    const legacyFixed =
      opts.maxBlocks === undefined && opts.blocks !== undefined && opts.blocks < 4;
    const targetMaxBlocks = legacyFixed
      ? (opts.blocks ?? 4)
      : Math.max(4, opts.maxBlocks ?? opts.blocks ?? 4);
    const looks = legacyFixed ? 1 : computeHillClimbLooks(targetMaxBlocks);
    const schedule: BlockOrder[] = [];
    const [bVals, cVals]: [number[], number[]] = [[], []];
    const baseExtraBuckets = new Map<string, number[]>();
    const candExtraBuckets = new Map<string, number[]>();
    let runtimeImageDigest: string | undefined;
    let runtimeCacheHit: boolean | undefined;
    const jBase = {
      runId,
      attemptId,
      laneId,
      deviceIds,
      kind: "measure" as const,
      executionRole: "judge" as const,
      rejudgeOf,
      ...(pinnedLease ? { resourceLease: pinnedLease } : {}),
    };

    const runHeldOutCases = async (): Promise<number> => {
      let heldOutOk = 1;
      for (const caseName of opts.heldOutCases ?? []) {
        const commitRef = opts.candidateRef;
        const c = {
          snapshotDir,
          commitRef,
          role: "held_out" as const,
          executionRole: "judge" as const,
          includeHidden: true,
          caseName,
          rejudgeOf,
          pinMachine: true,
          ...(excludeJobId ? { excludeJobId } : {}),
          ...(pinnedLease ? { resourceLease: pinnedLease } : {}),
          ...(opts.runtime ? { runtime: opts.runtime } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...("runSignal" in opts && opts.runSignal
            ? { runSignal: opts.runSignal as AbortSignal }
            : {}),
        };
        const h = await execJob(
          { ...jBase, commitRef, customJobId: `job:${runId}:held_out_${++jobSeq}` },
          machineId,
          c,
        );
        if (h.runtimeImageDigest !== undefined) {
          runtimeImageDigest = h.runtimeImageDigest;
          if (h.runtimeCacheHit !== undefined) runtimeCacheHit = h.runtimeCacheHit;
        }
        if (h.outcome !== "ok" || h.passed === false) heldOutOk = 0;
      }
      return heldOutOk;
    };

    const collectExtras = (
      buckets: Map<string, number[]>,
      extra: Readonly<Record<string, number>> | undefined,
    ) => {
      if (!extra) return;
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        const list = buckets.get(k);
        if (list) list.push(v);
        else buckets.set(k, [v]);
      }
    };

    const interleavedWaitToken = Symbol(`interleaved:${runId}:${attemptId}`);
    const armInterleavedWait = () => {
      if (pendingJudgeWaits.has(interleavedWaitToken)) return;
      pendingJudgeWaits.set(interleavedWaitToken, [
        {
          machineId,
          deviceIds,
          ...(pinnedLease?.poolId !== undefined ? { poolId: pinnedLease.poolId } : {}),
          cpusetOnly: isDisjointCpuPinnedLease(st(), machineId, pinnedLease, runId),
        },
      ]);
    };
    try {
      if (opts.deterministic) {
        const cachedBase = resolveCachedDeterministicBaseline(
          runId,
          opts.baselineRef,
          opts.baselinePrimary,
          opts.baselineExtras,
        );
        let basePrimary: number;
        let baseExtras: Record<string, number>;
        if (cachedBase) {
          basePrimary = cachedBase.primary;
          baseExtras = cachedBase.extras;
        } else {
          const bCtx = {
            snapshotDir,
            commitRef: opts.baselineRef,
            blockOrder: "AB" as const,
            blockIndex: 0,
            role: "baseline" as const,
            executionRole: "judge" as const,
            includeHidden: true,
            rejudgeOf,
            pinMachine: true,
            ...(excludeJobId ? { excludeJobId } : {}),
            ...(pinnedLease ? { resourceLease: pinnedLease } : {}),
            ...(opts.runtime ? { runtime: opts.runtime } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...("runSignal" in opts && opts.runSignal
              ? { runSignal: opts.runSignal as AbortSignal }
              : {}),
          };
          const bRes = await execJob({ ...jBase, commitRef: opts.baselineRef }, machineId, bCtx, {
            onDispatched: armInterleavedWait,
          });
          if (bRes.runtimeImageDigest !== undefined) {
            runtimeImageDigest = bRes.runtimeImageDigest;
            if (bRes.runtimeCacheHit !== undefined) runtimeCacheHit = bRes.runtimeCacheHit;
          }
          if (bRes.outcome !== "ok" || bRes.metrics?.primary === undefined) {
            return {
              ok: false as const,
              schedule,
              outcome: bRes.outcome,
              ...(bRes.error ? { error: bRes.error } : {}),
            };
          }
          basePrimary = bRes.metrics.primary;
          collectExtras(baseExtraBuckets, bRes.metrics.extra);
          baseExtras = avgBuckets(baseExtraBuckets);
        }

        schedule.push("AB");
        const cCtx = {
          snapshotDir,
          commitRef: opts.candidateRef,
          blockOrder: "AB" as const,
          blockIndex: 0,
          role: "candidate" as const,
          executionRole: "judge" as const,
          includeHidden: true,
          rejudgeOf,
          pinMachine: true,
          ...(excludeJobId ? { excludeJobId } : {}),
          ...(pinnedLease ? { resourceLease: pinnedLease } : {}),
          ...(opts.runtime ? { runtime: opts.runtime } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...("runSignal" in opts && opts.runSignal
            ? { runSignal: opts.runSignal as AbortSignal }
            : {}),
        };
        const cRes = await execJob({ ...jBase, commitRef: opts.candidateRef }, machineId, cCtx, {
          onDispatched: armInterleavedWait,
        });
        if (cRes.runtimeImageDigest !== undefined) {
          runtimeImageDigest = cRes.runtimeImageDigest;
          if (cRes.runtimeCacheHit !== undefined) runtimeCacheHit = cRes.runtimeCacheHit;
        }
        if (cRes.outcome !== "ok" || cRes.metrics?.primary === undefined) {
          return {
            ok: false as const,
            schedule,
            outcome: cRes.outcome,
            ...(cRes.error ? { error: cRes.error } : {}),
          };
        }
        const candPrimary = cRes.metrics.primary;
        collectExtras(candExtraBuckets, cRes.metrics.extra);
        const candExtras = avgBuckets(candExtraBuckets);

        const candGuardMap: Record<string, number> = { ...candExtras, primary: candPrimary };
        if (opts.scoreMetric && candGuardMap[opts.scoreMetric] === undefined) {
          candGuardMap[opts.scoreMetric] = candPrimary;
        }
        const guardsPass = opts.guards?.length
          ? evaluateGuards(opts.guards, candGuardMap).ok
          : true;
        let candidatePasses = false;
        try {
          const pairOutcome = evaluateDeterministicPair({
            baseline: basePrimary,
            candidate: candPrimary,
            direction: opts.direction ?? "min",
            scale: scoreScale,
            minEffect: opts.minEffect,
            equivalenceBand: opts.equivalenceBand,
          });
          candidatePasses =
            pairOutcome === "improve" ||
            (pairOutcome === "neutral" && (opts.secondaryMetrics?.length ?? 0) > 0);
        } catch {
          candidatePasses = false;
        }

        const heldOutOk = guardsPass && candidatePasses ? await runHeldOutCases() : 1;
        const packed = packMetrics(
          [basePrimary],
          [candPrimary],
          heldOutOk,
          opts,
          baseExtras,
          candExtras,
        );
        return {
          ok: true as const,
          schedule,
          ...packed,
          heldOutOk,
          ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
          ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
        };
      }

      const runSingleBlock = async (
        blockIndex: number,
      ): Promise<{ outcome: M.JobOutcome; error?: string } | null> => {
        const blockOrder: BlockOrder = blockIndex % 2 === 0 ? "AB" : "BA";
        schedule.push(blockOrder);
        const legs: readonly ("baseline" | "candidate")[] =
          blockOrder === "AB" ? ["baseline", "candidate"] : ["candidate", "baseline"];
        for (const role of legs) {
          const commitRef = role === "baseline" ? opts.baselineRef : opts.candidateRef;
          const c = {
            snapshotDir,
            commitRef,
            blockOrder,
            blockIndex,
            role,
            executionRole: "judge" as const,
            includeHidden: true,
            rejudgeOf,
            pinMachine: true,
            ...(excludeJobId ? { excludeJobId } : {}),
            ...(pinnedLease ? { resourceLease: pinnedLease } : {}),
            ...(opts.runtime ? { runtime: opts.runtime } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...("runSignal" in opts && opts.runSignal
              ? { runSignal: opts.runSignal as AbortSignal }
              : {}),
          };
          const res = await execJob({ ...jBase, commitRef }, machineId, c, {
            onDispatched: armInterleavedWait,
          });
          if (res.runtimeImageDigest !== undefined) {
            runtimeImageDigest = res.runtimeImageDigest;
            if (res.runtimeCacheHit !== undefined) runtimeCacheHit = res.runtimeCacheHit;
          }
          if (res.outcome !== "ok" || res.metrics?.primary === undefined) {
            return { outcome: res.outcome, ...(res.error ? { error: res.error } : {}) };
          }
          (role === "baseline" ? bVals : cVals).push(res.metrics.primary);
          collectExtras(
            role === "baseline" ? baseExtraBuckets : candExtraBuckets,
            res.metrics.extra,
          );
        }
        return null;
      };

      if (legacyFixed) {
        for (let i = 0; i < targetMaxBlocks; i += 1) {
          const failRes = await runSingleBlock(i);
          if (failRes !== null) return { ok: false as const, schedule, ...failRes };
        }
      } else {
        // Checkpoint 1: Blocks 1-2 (AB, BA — 4 legs) futility/regression off-ramp (never promotes at Block 2)
        for (let i = 0; i < 2; i += 1) {
          const failRes = await runSingleBlock(i);
          if (failRes !== null) return { ok: false as const, schedule, ...failRes };
        }
        const offRamp = evaluateBlock2OffRamp({
          baseline: bVals,
          candidate: cVals,
          direction: opts.direction ?? "min",
          scale: scoreScale,
          minEffect: opts.minEffect,
          equivalenceBand: opts.equivalenceBand,
        });
        if (
          offRamp.stop &&
          offRamp.outcome &&
          !(offRamp.outcome === "neutral" && (opts.secondaryMetrics?.length ?? 0) > 0)
        ) {
          const packed = packMetrics(
            bVals,
            cVals,
            1,
            opts,
            avgBuckets(baseExtraBuckets),
            avgBuckets(candExtraBuckets),
            {
              looks,
              minBlocksToPromote: 4,
              maxBlocks: targetMaxBlocks,
              earlyStoppedAtBlock: 2,
              earlyStopOutcome: offRamp.outcome,
            },
          );
          return {
            ok: true as const,
            schedule,
            ...packed,
            heldOutOk: 1,
            ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
            ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
          };
        }
        // Checkpoints 2+: Balanced pairs (Block 4, then +2 up to maxBlocks ONLY when inconclusive)
        while (bVals.length < targetMaxBlocks) {
          const nextPairEnd = Math.min(targetMaxBlocks, bVals.length + 2);
          for (let i = bVals.length; i < nextPairEnd; i += 1) {
            const failRes = await runSingleBlock(i);
            if (failRes !== null) return { ok: false as const, schedule, ...failRes };
          }
          if (bVals.length < targetMaxBlocks) {
            const interim = evaluatePairedBlocks({
              baseline: bVals,
              candidate: cVals,
              direction: opts.direction ?? "min",
              scale: scoreScale,
              minEffect: opts.minEffect,
              equivalenceBand: opts.equivalenceBand,
              looks,
            });
            if (
              interim.outcome === "improve" ||
              interim.outcome === "regress" ||
              interim.reason === "within_equivalence_band"
            ) {
              break;
            }
          }
        }
      }
      const heldOutOk = await runHeldOutCases();
      const packed = packMetrics(
        bVals,
        cVals,
        heldOutOk,
        opts,
        avgBuckets(baseExtraBuckets),
        avgBuckets(candExtraBuckets),
        legacyFixed
          ? undefined
          : {
              looks,
              minBlocksToPromote: 4,
              maxBlocks: targetMaxBlocks,
            },
      );
      return {
        ok: true as const,
        schedule,
        ...packed,
        heldOutOk,
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
      };
    } finally {
      pendingJudgeWaits.delete(interleavedWaitToken);
    }
  }
  const switchedBase = (
    attemptId: string,
    trial: {
      readonly harnessEvents: P.HarnessEvent[];
      readonly turnAbortReason?: string;
      readonly turnCompactions: number;
      readonly shelvedWip?: M.LaneShelvedWip;
      readonly checkpointedWip?: boolean;
      readonly sessionRotateNeeded?: boolean;
      readonly sessionRotateReason?: SessionRotateReason;
    },
  ) => {
    const a = { attemptId, commitRef: "", promoted: false, held: false };
    return {
      ...a,
      abortedBySwitch: true as const,
      harnessEvents: trial.harnessEvents,
      changedFiles: [] as string[],
      ...(trial.turnAbortReason ? { turnAbortReason: trial.turnAbortReason } : {}),
      turnCompactions: trial.turnCompactions,
      ...(trial.shelvedWip ? { shelvedWip: trial.shelvedWip } : {}),
      ...(trial.checkpointedWip ? { checkpointedWip: true } : {}),
      ...(trial.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
      ...(trial.sessionRotateReason ? { sessionRotateReason: trial.sessionRotateReason } : {}),
    };
  };
  const doneTail = (
    ev: P.HarnessEvent[],
    changedFiles: string[],
    sessionRotateNeeded?: boolean,
    sessionRotateReason?: SessionRotateReason,
    turnCompactions?: number,
  ) => ({
    abortedBySwitch: false as const,
    harnessEvents: ev,
    changedFiles,
    ...(sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
    ...(sessionRotateReason ? { sessionRotateReason } : {}),
    ...(turnCompactions !== undefined ? { turnCompactions } : {}),
  });
  async function runHillClimbAttempt(req: HillClimbAttemptRequest) {
    const [judge, deviceIds] = [requireJudge(req.judgeId), req.deviceIds ?? []];
    // W3 (REQ-170): When dynamic Judge allocation or a separate worker preview machine is active,
    // defer Judge drain checks until measurement start in measureInterleaved so worker LLM turns
    // never block waiting for a Judge GPU to drain. Even on single-machine direct calls, only
    // fail fast when an external non-Thermite workload keeps the device undrained (0 active jobs).
    const preExt = deps.pluginHost.getExternalMachineLeases?.(req.machineId);
    if (
      !deps.resolveJudgeCandidates &&
      !req.workerPreviewMachineId &&
      isExternalUndrainedNow(st(), req.machineId, undefined, preExt)
    ) {
      assertDevicesDrained(st(), req.machineId, deviceIds, req.resourceLease, req.runId, {
        externalLeases: preExt,
      });
    }
    const trial = await runWorkerTrial(req);
    if (trial.kind === "aborted_by_switch") {
      const sb = switchedBase(req.attemptId, trial);
      return {
        ...sb,
        blockSchedule: [] as BlockOrder[],
        verdict: undefined as M.Verdict | undefined,
      };
    }
    if (trial.kind !== "submitted") {
      return {
        attemptId: req.attemptId,
        commitRef: trial.kind === "wip_checkpointed" ? (trial.wipCommitRef ?? "") : "",
        blockSchedule: [] as BlockOrder[],
        verdict: undefined as M.Verdict | undefined,
        promoted: false,
        held: false,
        abortedBySwitch: false as const,
        harnessEvents: trial.harnessEvents,
        changedFiles: trial.changedFiles,
        turnOutcome: trial.kind,
        turnCompactions: trial.turnCompactions,
        ...(trial.kind === "wip_checkpointed"
          ? {
              contextFull: trial.contextFull,
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
              laneBlocked: trial.laneBlocked,
              noSubmitTurns: trial.noSubmitTurns,
              zeroActionTurn: trial.zeroActionTurn,
            }
          : {}),
        ...(trial.kind === "discarded"
          ? {
              shelvedRef: trial.shelvedRef,
              ...(trial.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
            }
          : {}),
        ...(trial.kind === "escalated"
          ? {
              needId: trial.needId,
              ...(trial.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
            }
          : {}),
      };
    }
    const { wt, turn, commit, baseCommitRef } = trial;
    const evaluateSubmitted = async () => {
      try {
        const mIn = {
          ...req,
          deviceIds,
          baselineRef: baseCommitRef,
          candidateRef: commit.commitRef,
        };
        const meas = await measureInterleaved(mIn);
        const { attemptId, runId } = req;
        const b1 = { attemptId, commitRef: commit.commitRef, blockSchedule: meas.schedule };
        const tail = doneTail(
          turn.events,
          commit.changedFiles,
          turn.sessionRotateNeeded,
          turn.sessionRotateReason,
          turn.turnCompactions,
        );
        if (!meas.ok) {
          if (
            meas.outcome === "crash_infra" ||
            meas.outcome === "timeout" ||
            meas.outcome === "cancelled"
          ) {
            await abortIfSubmitted(
              runId,
              attemptId,
              req.laneId,
              meas.outcome,
              meas.error
                ? `Hill-climb measurement aborted (${meas.outcome}): ${meas.error}`
                : `Hill-climb measurement aborted (${meas.outcome})`,
            );
          }
          const f = { verdict: undefined as M.Verdict | undefined, promoted: false, held: false };
          return {
            ...b1,
            ...f,
            jobOutcome: meas.outcome,
            ...(meas.error ? { jobError: meas.error } : {}),
            ...tail,
          };
        }
        const j1 = { runId, attemptId, mode: "hill_climb" as const };
        const j3: JudgeEvalExtras = {
          ...(req.scale ? { scale: req.scale } : {}),
          ...(req.deterministic ? { deterministic: true } : {}),
          ...(req.guards?.length ? { guards: req.guards } : {}),
          ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
          ...(req.informationalMetrics?.length
            ? { informationalMetrics: req.informationalMetrics }
            : req.tertiaryMetrics?.length
              ? { informationalMetrics: req.tertiaryMetrics, tertiaryMetrics: req.tertiaryMetrics }
              : {}),
        };
        let finalCandidateMetrics = meas.candidateMetrics;
        let finalRuntimeImageDigest = meas.runtimeImageDigest;
        let finalRuntimeCacheHit = meas.runtimeCacheHit;
        let dynamicSummary: string | undefined;
        let dynamicHeldOutOk: number | undefined = meas.heldOutOk;
        let dynamicMetrics: R<Record<string, number>> | undefined;
        let verdictDetailsPatch: Record<string, unknown> | undefined;

        const curRunForExt = st().runs[runId];
        const effExtensions =
          req.campaignExtensions ??
          (curRunForExt && deps.getCampaignExtensions
            ? await deps.getCampaignExtensions(curRunForExt)
            : undefined);
        const enabledGenerators = findEnabledHiddenInputGenerators(deps.pluginHost, effExtensions);
        if (enabledGenerators.length > 0 && meas.heldOutOk !== 0) {
          const presentGuards = (req.guards ?? []).filter(
            (g) => meas.candidateMetrics[g.metric] !== undefined,
          );
          const staticGuardsOk =
            presentGuards.length === 0 || evaluateGuards(presentGuards, meas.candidateMetrics).ok;
          if (staticGuardsOk) {
            const prelimCtx: JCtx & JudgeEvalExtras = {
              ...j1,
              baselineMetrics: meas.baselineMetrics,
              candidateMetrics: meas.candidateMetrics,
              ...j3,
              guards: presentGuards.length > 0 ? presentGuards : undefined,
            };
            const prelim = await judge.evaluate(prelimCtx);
            if (prelim.verdict.outcome === "improve") {
              let diffText = "";
              if (deps.readAttemptDiff) {
                const rawDiff = await deps
                  .readAttemptDiff({ runId, attemptId, compareTo: "parent" })
                  .catch(() => null);
                if (
                  rawDiff &&
                  typeof rawDiff === "object" &&
                  typeof (rawDiff as { diffText?: unknown }).diffText === "string"
                ) {
                  diffText = (rawDiff as { diffText: string }).diffText;
                }
              }
              const publicArtifacts = deps.listAttemptArtifacts
                ? await deps.listAttemptArtifacts(runId, attemptId).catch(() => [])
                : [];
              const callModel =
                deps.callJudgeGeneratorModel ??
                createJudgeGeneratorModelCaller({
                  harness: deps.harness,
                  modelConfig: deps.modelConfig,
                  campaignId: st().runs[runId]?.campaignId,
                  now,
                });
              const dyn = await runDynamicHiddenStage({
                runId,
                attemptId,
                laneId: req.laneId,
                commitRef: commit.commitRef,
                machineId: req.machineId,
                deviceIds,
                snapshotDir: req.snapshotDir,
                diff: diffText,
                changedFiles: commit.changedFiles,
                staticCandidateMetrics: meas.candidateMetrics,
                publicArtifacts,
                generators: enabledGenerators,
                guards: req.guards,
                hiddenFeedback: req.hiddenFeedback,
                runtime: req.runtime,
                timeoutMs: req.timeoutMs,
                resourceLease: req.resourceLease,
                runSignal: req.runSignal,
                callModel,
                execDynamicJob: (hiddenFiles, jobCtx) =>
                  execJob(
                    {
                      runId,
                      attemptId,
                      laneId: req.laneId,
                      deviceIds,
                      kind: "measure",
                      commitRef: commit.commitRef,
                      executionRole: "judge",
                      customJobId: `job:${runId}:held_out_dyn_${++jobSeq}`,
                      ...(req.resourceLease ? { resourceLease: req.resourceLease } : {}),
                    },
                    req.machineId,
                    { ...jobCtx, hiddenFiles },
                  ),
              });
              if (dyn.ran) {
                finalCandidateMetrics = dyn.mergedCandidateMetrics;
                dynamicHeldOutOk = dyn.heldOutOk;
                dynamicSummary = dyn.dynamicSummary;
                dynamicMetrics = dyn.dynamicMetrics;
                if (dyn.runtimeImageDigest !== undefined) {
                  finalRuntimeImageDigest = dyn.runtimeImageDigest;
                  if (dyn.runtimeCacheHit !== undefined) {
                    finalRuntimeCacheHit = dyn.runtimeCacheHit;
                  }
                }
                verdictDetailsPatch = {
                  hiddenPassed: dyn.passed,
                  ...(dyn.hiddenFeedbackSummary !== undefined
                    ? { hiddenFeedbackSummary: dyn.hiddenFeedbackSummary }
                    : {}),
                  ...(dyn.dynamicSummary !== undefined
                    ? { dynamicSummary: dyn.dynamicSummary }
                    : {}),
                };
              }
            }
          }
        }
        const j2 = {
          baselineMetrics: meas.baselineMetrics,
          candidateMetrics: finalCandidateMetrics,
        };
        const res = await judgeAndPromote(
          judge,
          { ...j1, ...j2, ...j3 },
          commit.commitRef,
          "improve",
          {
            campaignRevision: req.campaignRevision,
            judgeEpoch: req.judgeEpoch,
            judgeDigest: req.judgeDigest,
            ...(finalRuntimeImageDigest !== undefined
              ? { runtimeImageDigest: finalRuntimeImageDigest }
              : {}),
            ...(finalRuntimeCacheHit !== undefined
              ? { runtimeCacheHit: finalRuntimeCacheHit }
              : {}),
          },
          {
            ...(dynamicMetrics ? { metrics: dynamicMetrics } : {}),
            ...(dynamicSummary !== undefined ? { dynamicSummary } : {}),
            ...(dynamicHeldOutOk !== undefined ? { heldOutOk: dynamicHeldOutOk } : {}),
            ...(verdictDetailsPatch ? { verdictDetailsPatch } : {}),
          },
        );
        return { ...b1, ...res, ...tail };
      } catch (err) {
        await abortIfSubmitted(
          req.runId,
          req.attemptId,
          req.laneId,
          "crash_infra",
          err instanceof Error ? err.message : String(err),
        ).catch(() => undefined);
        throw err;
      } finally {
        await wt.destroy();
      }
    };
    if (req.asyncJudge) {
      const judgeDone = evaluateSubmitted();
      void judgeDone.catch(() => undefined);
      return {
        attemptId: req.attemptId,
        commitRef: commit.commitRef,
        blockSchedule: [] as BlockOrder[],
        verdict: undefined as M.Verdict | undefined,
        promoted: false,
        held: false,
        asyncJudgePending: true as const,
        judgeDone,
        ...doneTail(
          turn.events,
          commit.changedFiles,
          turn.sessionRotateNeeded,
          turn.sessionRotateReason,
          turn.turnCompactions,
        ),
      };
    }
    return await evaluateSubmitted();
  }
  const resolveRejudgeLease = (
    runId: string,
    machineId: string,
    fallbackDeviceIds: Strs,
    baseLease?: M.ResourceLease,
    excludeJobId?: string,
  ): M.ResourceLease | undefined => {
    if (baseLease?.cpusetCpus !== undefined || (baseLease && baseLease.gpuMilliShare > 0)) {
      return baseLease;
    }
    const curState = st();
    const curRun = curState.runs[runId];
    const machine = curState.machines[machineId];
    if (!curRun || !machine) return baseLease;
    if (curRun.devicePool && M.isGpuDevicePool(curRun.devicePool)) return baseLease;
    const { pools: runPools, pool: matchedPool } = resolveJobCpuPool(
      curRun,
      machineId,
      false,
      undefined,
      baseLease?.poolId,
    );
    if (!matchedPool) return baseLease;
    if (
      (matchedPool.gpuShare !== undefined && matchedPool.gpuShare > 0) ||
      matchedPool.devices?.some((d) => (d.gpuMilliShare ?? 0) > 0 || (d.gpuShare ?? 0) > 0)
    ) {
      return baseLease;
    }
    const hasExplicitCpuSet = matchedPool.cpuSet !== undefined;
    const hasCoreClass =
      matchedPool.cpuCoreClass === "p_core" || matchedPool.cpuCoreClass === "e_core";
    const explicitPinRequested = hasExplicitCpuSet || hasCoreClass;
    const machineTopo = M.getMachineCpuTopology(machine);
    const wantsPoolCpuPin =
      explicitPinRequested ||
      (matchedPool.cpuSmtPolicy === "one_thread_per_core" &&
        machineTopo?.cpusetEnforceable === true);
    if (!wantsPoolCpuPin) return baseLease;
    const cpuVal = M.validateMachineCpuPools(runPools, machine, { mode: curRun.mode });
    if (cpuVal.errors.length > 0) {
      throw conflict(`CPU core pinning rejected on "${machineId}": ${cpuVal.errors.join(" ")}`);
    }
    const neededCpuCores = resolveNeededCpuCoresForPool(
      matchedPool,
      runPools,
      curRun,
      machine,
      false,
      baseLease,
    );
    const externalLeases = deps.pluginHost.getExternalMachineLeases?.(machineId) ?? [];
    const filteredState = {
      jobs: Object.fromEntries(
        Object.entries(curState.jobs).filter(
          ([id]) => id !== excludeJobId && !id.startsWith("rejudge:"),
        ),
      ),
    };
    const alloc = M.allocateCpuSetForJob({
      pool: matchedPool,
      machine,
      cpuCores: neededCpuCores,
      state: filteredState,
      externalLeases,
    });
    const resolvedDeviceIds = matchedPool.deviceIds?.length
      ? [...matchedPool.deviceIds]
      : fallbackDeviceIds.length
        ? [...fallbackDeviceIds]
        : machine.devices.filter((d) => M.canonicalDevicePool(d.kind) === "cpu").map((d) => d.id);
    if (!alloc.ok) {
      const hasActive =
        Object.values(filteredState.jobs).some(
          (j) => j.machineId === machineId && j.status !== "finished",
        ) || externalLeases.length > 0;
      if (isTransientAdmissionReason(alloc.reason, hasActive, alloc.transient)) {
        return {
          ...(baseLease ?? { gpuMilliShare: 0 }),
          gpuMilliShare: 0,
          poolId: matchedPool.poolId,
          cpuCores: baseLease?.cpuCores ?? neededCpuCores,
          ...(resolvedDeviceIds.length > 0 ? { deviceIds: resolvedDeviceIds } : {}),
        };
      }
      throw conflict(`CPU core pinning rejected on "${machineId}": ${alloc.reason}`);
    }
    return {
      ...(baseLease ?? { gpuMilliShare: 0 }),
      gpuMilliShare: 0,
      poolId: matchedPool.poolId,
      cpuCores: baseLease?.cpuCores ?? alloc.cpus.length,
      cpusetCpus: alloc.cpusetCpus,
      cpuSmtExclusive: alloc.cpuSmtExclusive,
      exclusive: false,
      ...(resolvedDeviceIds.length > 0 ? { deviceIds: resolvedDeviceIds } : {}),
    };
  };
  async function rejudgeAttempt(req: RejudgeAttemptRequest) {
    const [judge, { runId, attemptId, reason }] = [requireJudge(req.judgeId), req];
    const prev = st().attempts[attemptId];
    if (!prev || prev.runId !== runId)
      throw new ThermiteError("NOT_FOUND", `Attempt "${attemptId}" not found`);
    const picked = M.selectJudgeMachineAndPool(st(), st().runs[runId]);
    if (!picked) throw conflict("No eligible machine to run rejudge job");
    const targetM = picked.machine;
    const targetDeviceIds = picked.deviceIds.length
      ? [...picked.deviceIds]
      : targetM.devices.map((d) => d.id);
    const preLease = resolveRejudgeLease(
      runId,
      targetM.machineId,
      targetDeviceIds,
      req.resourceLease ??
        (picked.pool
          ? { poolId: picked.pool.poolId, deviceIds: targetDeviceIds, gpuMilliShare: 0 }
          : undefined),
    );
    const preExt = deps.pluginHost.getExternalMachineLeases?.(targetM.machineId);
    if (isExternalUndrainedNow(st(), targetM.machineId, undefined, preExt)) {
      assertDevicesDrained(
        st(),
        targetM.machineId,
        preLease?.deviceIds?.length ? preLease.deviceIds : targetDeviceIds,
        preLease,
        runId,
        { externalLeases: preExt },
      );
    }
    const rEv = { type: "attempt.rejudge_requested" as const, runId, attemptId, reason };
    const res = await dispatch({ ...rEv, actor: req.actor ?? actor });
    const disp = res.effects.find((e): e is DispEf => e.kind === "dispatch_job");
    if (!disp) throw conflict("No eligible machine to run rejudge job");
    const { machineId, job } = disp;
    const fin = { type: "job.finished" as const, jobId: job.jobId, machineId, runId };
    let meas: Awaited<ReturnType<typeof measureInterleaved>>;
    try {
      const rejudgeLease = resolveRejudgeLease(
        runId,
        machineId,
        job.deviceIds,
        job.resourceLease ?? preLease,
        job.jobId,
      );
      const rejudgeDeviceIds = rejudgeLease?.deviceIds?.length
        ? [...rejudgeLease.deviceIds]
        : job.deviceIds;
      const pRef = prev.parentId ? st().attempts[prev.parentId]?.commitRef : undefined;
      const baselineRef = req.baselineCommitRef ?? pRef ?? prev.commitRef;
      const m1 = {
        ...req,
        laneId: prev.laneId,
        machineId,
        deviceIds: rejudgeDeviceIds,
        excludeJobId: job.jobId,
        ...(rejudgeLease ? { resourceLease: rejudgeLease } : {}),
      };
      const m2 = { baselineRef, candidateRef: prev.commitRef, rejudgeOf: attemptId };
      meas = await measureInterleaved({ ...m1, ...m2 });
    } catch (err) {
      await dispatch({ ...fin, outcome: "cancelled" });
      throw err;
    }
    await dispatch({ ...fin, outcome: meas.ok ? "ok" : meas.outcome });
    if (!meas.ok) {
      throw new ThermiteError(
        "INTERNAL",
        meas.error
          ? `Rejudge failed: ${meas.outcome} (${meas.error})`
          : `Rejudge failed: ${meas.outcome}`,
      );
    }
    const mode = st().runs[runId]?.mode ?? "hill_climb";
    const j1 = { runId, attemptId, mode, rejudgeOf: attemptId };
    const j2 = { baselineMetrics: meas.baselineMetrics, candidateMetrics: meas.candidateMetrics };
    const j3: JudgeEvalExtras = {
      ...(req.scale ? { scale: req.scale } : {}),
      ...(req.deterministic ? { deterministic: true } : {}),
      ...(req.guards?.length ? { guards: req.guards } : {}),
      ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
      ...(req.informationalMetrics?.length
        ? { informationalMetrics: req.informationalMetrics }
        : req.tertiaryMetrics?.length
          ? { informationalMetrics: req.tertiaryMetrics, tertiaryMetrics: req.tertiaryMetrics }
          : {}),
    };
    const curRun = st().runs[runId];
    const { verdict } = await judgeAndPromote(
      judge,
      { ...j1, ...j2, ...j3 },
      prev.commitRef,
      undefined,
      {
        campaignRevision: req.campaignRevision ?? curRun?.campaignRevision,
        judgeEpoch: req.judgeEpoch ?? curRun?.judgeEpoch,
        judgeDigest: req.judgeDigest,
        ...(meas.runtimeImageDigest !== undefined
          ? { runtimeImageDigest: meas.runtimeImageDigest }
          : {}),
        ...(meas.runtimeCacheHit !== undefined ? { runtimeCacheHit: meas.runtimeCacheHit } : {}),
      },
    );
    return { jobId: job.jobId, verdict, attempt: st().attempts[attemptId] };
  }
  async function executeRejudgeJob(
    req: RejudgeAttemptRequest & {
      readonly job: M.JobSpec;
      readonly machineId: string;
      readonly build?: string;
      readonly check?: string;
      readonly goals?: readonly GoalCheckSpec[];
      readonly reviewPanel?: boolean;
    },
  ) {
    const [judge, { runId, attemptId, machineId, job }] = [requireJudge(req.judgeId), req];
    const prev = st().attempts[attemptId];
    if (!prev || prev.runId !== runId) {
      throw new ThermiteError("NOT_FOUND", `Attempt "${attemptId}" not found`);
    }
    const curRun = st().runs[runId];
    const mode = curRun?.mode ?? "hill_climb";
    const fin = { type: "job.finished" as const, jobId: job.jobId, machineId, runId };
    if (mode === "goal") {
      const goals = req.goals ?? [];
      const steps = buildGoalStepSpecs({ build: req.build, check: req.check, goals });
      let res: JobRunResult;
      try {
        const rejudgeLease = resolveRejudgeLease(
          runId,
          machineId,
          job.deviceIds,
          job.resourceLease ?? req.resourceLease,
          job.jobId,
        );
        const rejudgeDeviceIds = rejudgeLease?.deviceIds?.length
          ? [...rejudgeLease.deviceIds]
          : job.deviceIds;
        res = await execJob(
          {
            runId,
            attemptId,
            laneId: prev.laneId,
            deviceIds: rejudgeDeviceIds,
            kind: "experiment",
            commitRef: prev.commitRef,
            rejudgeOf: attemptId,
            ...(rejudgeLease ? { resourceLease: rejudgeLease } : {}),
          },
          machineId,
          {
            snapshotDir: req.snapshotDir,
            commitRef: prev.commitRef,
            role: "goal_check",
            rejudgeOf: attemptId,
            pinMachine: true,
            excludeJobId: job.jobId,
            ...(rejudgeLease ? { resourceLease: rejudgeLease } : {}),
            ...(steps.length ? { steps } : {}),
            ...(req.runtime ? { runtime: req.runtime } : {}),
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
          },
        );
      } catch (err) {
        if (st().jobs[job.jobId]?.status !== "finished") {
          await dispatch({ ...fin, outcome: "cancelled" });
        }
        throw err;
      }
      const sanitizedSteps = sanitizeJobStepResults(res.stepResults);
      if (st().jobs[job.jobId]?.status !== "finished") {
        await dispatch({
          ...fin,
          outcome: res.outcome === "ok" ? "ok" : res.outcome,
          ...(res.error !== undefined ? { error: M.sanitizeJobError(res.error) } : {}),
          ...(sanitizedSteps !== undefined ? { stepResults: sanitizedSteps } : {}),
        });
      }
      const evalRes = evaluateGoalSteps(
        { goals, build: req.build, check: req.check, reviewPanel: req.reviewPanel },
        sanitizedSteps !== undefined ? { ...res, stepResults: sanitizedSteps } : res,
      );
      if (
        res.outcome === "crash_infra" ||
        res.outcome === "cancelled" ||
        res.outcome === "timeout" ||
        evalRes.stepAbortedOutcome !== undefined
      ) {
        const failOutcome = evalRes.stepAbortedOutcome ?? res.outcome;
        throw new ThermiteError("INTERNAL", `Goal rejudge failed: ${failOutcome}`);
      }
      const cm: Record<string, number> = {
        ...(evalRes.collectedMetrics ?? {}),
        verifiersPassed: evalRes.vOk,
        thresholdsPassed: evalRes.tOk,
      };
      let reviewStatus: "passed" | "failed" | "pending" | "skipped" | undefined;
      if (evalRes.reviewRequired && evalRes.vOk === 1 && evalRes.tOk === 1) {
        const revRun = st().runs[runId];
        const dl =
          now() + (revRun ? M.resolveBreakerConfig(revRun.config).auditTimeoutMs : 300_000);
        const ef = { kind: "trigger_advisor" as const, runId, role: "reviewer" as const };
        const e2 = { targetId: attemptId, reason: "goal_review_panel", deadlineAt: dl };
        const out = deps.onAdvisor ? await deps.onAdvisor({ ...ef, ...e2 }, st()) : null;
        if (out) {
          const a = { type: "advisor.completed" as const, runId, role: "reviewer" as const };
          await dispatch({ ...a, targetId: attemptId, ...out });
          if (deps.onRecordAdvisor) {
            await Promise.resolve(
              deps.onRecordAdvisor({
                runId,
                role: "reviewer",
                targetId: attemptId,
                reason: "goal_review_panel",
                finding: out.finding,
                directives: out.directives,
              }),
            ).catch(() => undefined);
          }
        }
        const ok = isReviewerFindingApproved(out?.finding);
        reviewStatus = out ? (ok ? "passed" : "failed") : "pending";
        Object.assign(cm, { reviewRequired: 1, reviewPassed: +ok });
      } else if (evalRes.reviewRequired) {
        reviewStatus = "skipped";
        Object.assign(cm, { reviewRequired: 1, reviewPassed: 0 });
      }
      const rejudgePassedGoalIds = filterPassedGoalIdsForReview(
        evalRes.passedGoalIds,
        goals,
        evalRes.reviewGoalIds,
        reviewStatus,
        req.reviewPanel,
        !evalRes.blockedByBuild && evalRes.checkPassed !== false,
      );
      if (evalRes.primary !== undefined) cm.primary = evalRes.primary;
      const { verdict } = await judgeAndPromote(
        judge,
        {
          runId,
          attemptId,
          mode: "goal",
          rejudgeOf: attemptId,
          candidateMetrics: cm,
          ...(req.guards?.length ? { guards: req.guards } : {}),
          goalChecks: evalRes.goalChecks,
          reviewRequired: evalRes.reviewRequired,
          ...(reviewStatus ? { reviewStatus } : {}),
          reviewGoalIds: evalRes.reviewGoalIds,
          ...(evalRes.buildPassed !== undefined ? { buildPassed: evalRes.buildPassed } : {}),
          ...(evalRes.checkPassed !== undefined ? { checkPassed: evalRes.checkPassed } : {}),
          blockedByBuild: evalRes.blockedByBuild,
          goalStage: evalRes.stage,
          passedGoalIds: rejudgePassedGoalIds,
          thresholdProximity: evalRes.thresholdProximity,
        },
        prev.commitRef,
        undefined,
        {
          campaignRevision: req.campaignRevision ?? curRun?.campaignRevision,
          judgeEpoch: req.judgeEpoch ?? curRun?.judgeEpoch,
          judgeDigest: req.judgeDigest,
          ...(res.runtimeImageDigest !== undefined
            ? { runtimeImageDigest: res.runtimeImageDigest }
            : {}),
          ...(res.runtimeCacheHit !== undefined ? { runtimeCacheHit: res.runtimeCacheHit } : {}),
        },
      );
      return { jobId: job.jobId, verdict, attempt: st().attempts[attemptId] };
    }
    let meas: Awaited<ReturnType<typeof measureInterleaved>>;
    try {
      const rejudgeLease = resolveRejudgeLease(
        runId,
        machineId,
        job.deviceIds,
        job.resourceLease ?? req.resourceLease,
        job.jobId,
      );
      const rejudgeDeviceIds = rejudgeLease?.deviceIds?.length
        ? [...rejudgeLease.deviceIds]
        : job.deviceIds;
      const pRef = prev.parentId ? st().attempts[prev.parentId]?.commitRef : undefined;
      const baselineRef = req.baselineCommitRef ?? pRef ?? prev.commitRef;
      const m1 = {
        ...req,
        laneId: prev.laneId,
        machineId,
        deviceIds: rejudgeDeviceIds,
        excludeJobId: job.jobId,
        ...(rejudgeLease ? { resourceLease: rejudgeLease } : {}),
      };
      const m2 = { baselineRef, candidateRef: prev.commitRef, rejudgeOf: attemptId };
      meas = await measureInterleaved({ ...m1, ...m2 });
    } catch (err) {
      if (st().jobs[job.jobId]?.status !== "finished") {
        await dispatch({ ...fin, outcome: "cancelled" });
      }
      throw err;
    }
    if (st().jobs[job.jobId]?.status !== "finished") {
      await dispatch({ ...fin, outcome: meas.ok ? "ok" : meas.outcome });
    }
    if (!meas.ok) {
      throw new ThermiteError(
        "INTERNAL",
        meas.error
          ? `Rejudge failed: ${meas.outcome} (${meas.error})`
          : `Rejudge failed: ${meas.outcome}`,
      );
    }
    const j1 = { runId, attemptId, mode, rejudgeOf: attemptId };
    const j2 = { baselineMetrics: meas.baselineMetrics, candidateMetrics: meas.candidateMetrics };
    const j3: JudgeEvalExtras = {
      ...(req.scale ? { scale: req.scale } : {}),
      ...(req.deterministic ? { deterministic: true } : {}),
      ...(req.guards?.length ? { guards: req.guards } : {}),
      ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
      ...(req.informationalMetrics?.length
        ? { informationalMetrics: req.informationalMetrics }
        : req.tertiaryMetrics?.length
          ? { informationalMetrics: req.tertiaryMetrics, tertiaryMetrics: req.tertiaryMetrics }
          : {}),
    };
    const { verdict } = await judgeAndPromote(
      judge,
      { ...j1, ...j2, ...j3 },
      prev.commitRef,
      undefined,
      {
        campaignRevision: req.campaignRevision ?? curRun?.campaignRevision,
        judgeEpoch: req.judgeEpoch ?? curRun?.judgeEpoch,
        judgeDigest: req.judgeDigest,
        ...(meas.runtimeImageDigest !== undefined
          ? { runtimeImageDigest: meas.runtimeImageDigest }
          : {}),
        ...(meas.runtimeCacheHit !== undefined ? { runtimeCacheHit: meas.runtimeCacheHit } : {}),
      },
    );
    return { jobId: job.jobId, verdict, attempt: st().attempts[attemptId] };
  }
  async function runGoalAttempt(req: GoalAttemptRequest) {
    const judge = requireJudge(req.judgeId);
    const { runId, attemptId, laneId, machineId, snapshotDir } = req;
    if (!M.isMachineEligible(st().machines[machineId]))
      throw conflict(`Machine "${machineId}" ineligible`);
    const trial = await runWorkerTrial(req);
    if (trial.kind === "aborted_by_switch")
      return {
        ...switchedBase(attemptId, trial),
        verdict: { outcome: "invalid" as const, summary: "aborted_by_switch" },
      };
    if (trial.kind !== "submitted") {
      return {
        attemptId,
        commitRef: trial.kind === "wip_checkpointed" ? (trial.wipCommitRef ?? "") : "",
        verdict: undefined as M.Verdict | undefined,
        promoted: false,
        held: false,
        goalChecks: [] as GoalCheckOutcome[],
        abortedBySwitch: false as const,
        harnessEvents: trial.harnessEvents,
        changedFiles: trial.changedFiles,
        turnOutcome: trial.kind,
        turnCompactions: trial.turnCompactions,
        ...(trial.kind === "wip_checkpointed"
          ? {
              contextFull: trial.contextFull,
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
              laneBlocked: trial.laneBlocked,
              noSubmitTurns: trial.noSubmitTurns,
              zeroActionTurn: trial.zeroActionTurn,
            }
          : {}),
        ...(trial.kind === "discarded"
          ? {
              shelvedRef: trial.shelvedRef,
              ...(trial.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
            }
          : {}),
        ...(trial.kind === "escalated"
          ? {
              needId: trial.needId,
              ...(trial.sessionRotateNeeded ? { sessionRotateNeeded: true } : {}),
              ...(trial.sessionRotateReason
                ? { sessionRotateReason: trial.sessionRotateReason }
                : {}),
            }
          : {}),
      };
    }
    const {
      wt,
      turn,
      commit,
      baseCommitRef,
      baseAttemptId,
      targetGoalIds: submittedTargets,
    } = trial;
    const effectiveBaseCommit = baseCommitRef;
    const effectiveParentId = baseAttemptId ?? req.parentId;
    const effectiveTargetGoalIds =
      submittedTargets?.length || req.targetGoalIds?.length
        ? [...new Set([...(submittedTargets ?? []), ...(req.targetGoalIds ?? [])])]
        : undefined;
    const evaluateSubmitted = async () => {
      try {
        let evalRes: EvaluatedGoalSteps | undefined;
        let abortedOutcome: M.JobOutcome | null = null;
        let abortReason = "Goal execution aborted";
        let runtimeImageDigest: string | undefined;
        let runtimeCacheHit: boolean | undefined;
        let carriedForwardGoalIds: string[] = [];
        let cleanRoomVerified: boolean | undefined;
        let cleanRoomDiverged: boolean | undefined;
        let hiddenPassed: boolean | undefined;
        let hiddenFeedbackSummary: string | undefined;
        let finalGoalChecks: GoalCheckOutcome[] = [];
        let finalPassedGoalIds: readonly string[] = [];
        let finalStage: M.GoalFrontierStage | undefined;

        const publicGoals = req.goals.filter((g) => g.hidden !== true);
        const hiddenGoals = req.goals.filter((g) => g.hidden === true);
        const hiddenGoalIds = hiddenGoals.map((g) => g.id);
        const isReviewOnlyGoal = (g: GoalCheckSpec) =>
          !g.run.trim() && (Boolean(g.review) || Boolean(req.reviewPanel));
        const allReviewGoalIds = req.reviewPanel
          ? req.goals.map((g) => g.id)
          : req.goals.filter((g) => g.review).map((g) => g.id);
        const allReviewGoalIdSet = new Set(allReviewGoalIds);
        const reviewOnlyGoalIdSet = new Set(req.goals.filter(isReviewOnlyGoal).map((g) => g.id));

        const preState = st();
        const preRun = preState.runs[runId];
        if (
          preRun?.status !== "running" ||
          preRun.advisorsPaused ||
          !M.isMachineEligible(preState.machines[machineId])
        ) {
          abortedOutcome = preRun?.status !== "running" ? "cancelled" : "crash_infra";
          abortReason =
            preRun?.status !== "running"
              ? `Run status is ${preRun?.status ?? "missing"} before dispatch`
              : preRun.advisorsPaused
                ? "Run advisors paused before dispatch"
                : `Machine "${machineId}" is ineligible before dispatch`;
        } else {
          const buildCmd = req.build?.trim() || "";
          const checkCmd = req.check?.trim() || "";
          const curEpoch = preRun.judgeEpoch ?? 1;
          const isValidEpochAtt = (att: M.AttemptState | undefined): att is M.AttemptState =>
            M.isUsableAttemptBase(preRun, att, { requireSameEpoch: true });
          const findBaseAttempt = (): M.AttemptState | undefined => {
            if (effectiveParentId) {
              const p = preState.attempts[effectiveParentId];
              if (isValidEpochAtt(p)) return p;
            }
            const preferredIds = [
              preRun.frontierAttemptId,
              preRun.bestFrontierAttemptId,
              preRun.epochBaseAttemptId,
            ];
            for (const cid of preferredIds) {
              if (!cid) continue;
              const cand = preState.attempts[cid];
              if (isValidEpochAtt(cand) && cand.commitRef === effectiveBaseCommit) return cand;
            }
            return Object.values(preState.attempts).find(
              (a) =>
                isValidEpochAtt(a) &&
                a.commitRef === effectiveBaseCommit &&
                a.verdict !== undefined,
            );
          };
          const baseAtt = findBaseAttempt();
          let baseMetMask: string[] = [];
          let carriedFromAttemptId: string | undefined;
          const diffBaseCommits = new Set<string>();
          if (baseAtt?.verdict) {
            const baseSteps = Object.values(preState.jobs).find(
              (j) =>
                j.runId === runId &&
                j.attemptId === baseAtt.attemptId &&
                j.rejudgeOf === undefined &&
                j.kind !== "worker_preview" &&
                j.executionRole !== "worker_preview" &&
                j.stepResults !== undefined,
            )?.stepResults;
            const baseVec = M.extractGoalProgressVector(baseAtt.verdict, baseSteps);
            const baseDetails =
              baseAtt.verdict.details && typeof baseAtt.verdict.details === "object"
                ? (baseAtt.verdict.details as Record<string, unknown>)
                : {};
            const baseReviewPassed = baseDetails.reviewStatus === "passed";
            const baseReviewFailedOrPending =
              baseDetails.reviewStatus === "failed" || baseDetails.reviewStatus === "pending";
            const rawChecks = Array.isArray(baseDetails.goalChecks)
              ? (baseDetails.goalChecks as ReadonlyArray<Record<string, unknown>>)
              : [];
            const carriedFromByGoal = new Map<string, string>();
            for (const chk of rawChecks) {
              if (
                typeof chk.goalId === "string" &&
                chk.carriedForward === true &&
                typeof chk.carriedFromAttemptId === "string"
              ) {
                carriedFromByGoal.set(chk.goalId, chk.carriedFromAttemptId);
              }
            }
            const verifiedMet: string[] = [];
            const sourceIds = new Set<string>();
            for (const gid of baseVec.metGoalIds) {
              if (!baseReviewPassed) {
                if (reviewOnlyGoalIdSet.has(gid)) continue;
                if (baseReviewFailedOrPending && allReviewGoalIdSet.has(gid)) continue;
              }
              const ancId = carriedFromByGoal.get(gid);
              if (ancId) {
                const ancAtt = preState.attempts[ancId];
                if (!isValidEpochAtt(ancAtt) || !ancAtt.commitRef) continue;
                verifiedMet.push(gid);
                diffBaseCommits.add(ancAtt.commitRef);
                sourceIds.add(ancAtt.attemptId);
              } else {
                verifiedMet.push(gid);
                if (baseAtt.commitRef) diffBaseCommits.add(baseAtt.commitRef);
                sourceIds.add(baseAtt.attemptId);
              }
            }
            baseMetMask = verifiedMet;
            carriedFromAttemptId = sourceIds.size === 1 ? [...sourceIds][0] : baseAtt.attemptId;
          } else if (
            (!baseAtt || baseAtt.attemptId === preRun.epochBaseAttemptId) &&
            preRun.epochBaseline?.judgeEpoch === curEpoch &&
            preRun.epochBaseline.status === "measured" &&
            (!preRun.epochBaseline.baseCommitRef ||
              preRun.epochBaseline.baseCommitRef === "HEAD" ||
              preRun.epochBaseline.baseCommitRef === effectiveBaseCommit)
          ) {
            baseMetMask = (preRun.epochBaseline.passedGoalIds ?? []).filter(
              (gid) => !reviewOnlyGoalIdSet.has(gid),
            );
            if (baseMetMask.length > 0) diffBaseCommits.add(effectiveBaseCommit);
          }

          let effectiveChangedFiles: readonly string[] | undefined = commit.changedFiles;
          if (baseMetMask.length > 0 && diffBaseCommits.size > 0) {
            const cumulative = new Set<string>(commit.changedFiles);
            let crossHopDiffUnknown = false;
            for (const srcCommit of diffBaseCommits) {
              const diffFiles = deps.worktrees.diffChangedFiles
                ? await deps.worktrees.diffChangedFiles(req.repoId, srcCommit, commit.commitRef)
                : null;
              if (diffFiles !== null) {
                for (const f of diffFiles) cumulative.add(f);
              } else if (srcCommit !== effectiveBaseCommit) {
                crossHopDiffUnknown = true;
              }
            }
            effectiveChangedFiles = crossHopDiffUnknown ? undefined : [...cumulative];
          }

          // When repairing a WIP attempt that regressed a frontier-met goal, always include
          // regressed frontier goals as explicit targets so the Judge re-verifies recovery
          // instead of marking them "Not targeted in this attempt". (Clean branches from HEAD
          // with no baseAtt intentionally keep baseMetMask empty without forcing unrelated frontier goals.)
          const baseMetSet = new Set(baseMetMask);
          const isWipRepairBase = Boolean(
            baseAtt &&
              (baseAtt.attemptId === preRun.wipHeadAttemptId ||
                baseAtt.attemptId === preRun.lanes[laneId]?.wipHeadAttemptId ||
                (preRun.frontierAttemptId !== undefined &&
                  baseAtt.attemptId !== preRun.frontierAttemptId)),
          );
          const regressedFrontierIds = isWipRepairBase
            ? M.canonicalizeGoalMask([
                ...(preRun.frontierMetMask ?? []),
                ...(preRun.lanes[laneId]?.frontierMetMask ?? []),
              ]).filter((gid) => !baseMetSet.has(gid) && !reviewOnlyGoalIdSet.has(gid))
            : [];
          const selectionTargetGoalIds =
            effectiveTargetGoalIds && effectiveTargetGoalIds.length > 0
              ? regressedFrontierIds.length > 0
                ? M.canonicalizeGoalMask([...effectiveTargetGoalIds, ...regressedFrontierIds])
                : effectiveTargetGoalIds
              : effectiveTargetGoalIds;

          const selection = selectGoalsForAttempt(
            {
              build: buildCmd || undefined,
              check: checkCmd || undefined,
              goals: req.goals.map((g) => ({
                id: g.id,
                run: g.run,
                ...(g.metric ? { metric: g.metric } : {}),
                ...(g.op ? { op: g.op } : {}),
                ...(g.value !== undefined ? { value: g.value } : {}),
                ...(g.review ? { review: g.review } : {}),
                ...(g.hidden ? { hidden: g.hidden } : {}),
                ...(g.watchPaths ? { watchPaths: [...g.watchPaths] } : {}),
              })),
              ...(req.goalValidation ? { goalValidation: req.goalValidation } : {}),
              ...(req.globalTriggerPaths
                ? { globalTriggerPaths: [...req.globalTriggerPaths] }
                : {}),
            },
            baseMetMask,
            selectionTargetGoalIds,
            effectiveChangedFiles,
            preRun.goalFootprints,
            {
              includeHidden: false,
              ...(req.goalValidation === "all" ? { forceAll: true } : {}),
              ...(carriedFromAttemptId ? { carriedFromAttemptId } : {}),
            },
          );
          const selectedSet = new Set(selection.selectedGoalIds);
          const selectedPublicGoals = publicGoals.filter((g) => selectedSet.has(g.id));
          const goalsToRun =
            selectedPublicGoals.length > 0 || selection.carriedForward.length > 0
              ? selectedPublicGoals
              : publicGoals;

          // Tier 3 opt-in buildWatchPaths / checkWatchPaths on incremental Judge only
          // (clean-room promotion sweep below ALWAYS sets cleanRoom: true and runs full build + check).
          const baseStepsStatus = resolveBaseStepStatus(preRun, baseAtt, effectiveBaseCommit);
          const watchDiffFiles = effectiveChangedFiles ?? commit.changedFiles;
          const skipBuildByWatch = shouldSkipBuildOrCheckByWatchPaths({
            watchPaths: req.buildWatchPaths,
            changedFiles: watchDiffFiles,
            baseStepPassed: baseStepsStatus.buildPassed,
            cleanRoom: false,
          });
          const skipCheckByWatch = shouldSkipBuildOrCheckByWatchPaths({
            watchPaths: req.checkWatchPaths,
            changedFiles: watchDiffFiles,
            baseStepPassed: baseStepsStatus.checkPassed,
            cleanRoom: false,
          });
          const incrementalBuildCmd = skipBuildByWatch ? "" : buildCmd;
          const incrementalCheckCmd = skipCheckByWatch ? "" : checkCmd;
          const steps = buildGoalStepSpecs({
            build: incrementalBuildCmd,
            check: incrementalCheckCmd,
            goals: goalsToRun,
          });
          const singleGoalCompat =
            goalsToRun.length === 1 && !incrementalBuildCmd && !incrementalCheckCmd
              ? goalsToRun[0]
              : undefined;
          const j1 = {
            runId,
            attemptId,
            laneId,
            deviceIds: req.deviceIds ?? [],
            ...(singleGoalCompat ? { goalId: singleGoalCompat.id } : {}),
            ...(goalsToRun.length ? { goalIds: goalsToRun.map((g) => g.id) } : {}),
          };
          const carriedFromByGoal: Record<string, string> = {};
          for (const cf of selection.carriedForward) {
            if (cf.carriedFromAttemptId) carriedFromByGoal[cf.goalId] = cf.carriedFromAttemptId;
          }
          const judgeEvalContinuation: M.JobEvalContinuation = {
            stage: "goal_judge",
            attemptId,
            laneId,
            commitRef: commit.commitRef,
            ...(effectiveBaseCommit ? { baseCommitRef: effectiveBaseCommit } : {}),
            ...(req.judgeDigest ? { judgeDigest: req.judgeDigest } : {}),
            ...(req.campaignRevision !== undefined
              ? { campaignRevision: req.campaignRevision }
              : {}),
            ...(req.judgeEpoch !== undefined ? { judgeEpoch: req.judgeEpoch } : {}),
            selectedGoalIds: goalsToRun.map((g) => g.id),
            ...(selection.carriedForward.length
              ? { carriedForwardGoalIds: selection.carriedForward.map((c) => c.goalId) }
              : {}),
            ...(Object.keys(carriedFromByGoal).length > 0 ? { carriedFromByGoal } : {}),
            ...(skipBuildByWatch ? { skipBuildByWatch: true } : {}),
            ...(skipCheckByWatch ? { skipCheckByWatch: true } : {}),
          };
          const j = {
            ...j1,
            kind: "experiment" as const,
            commitRef: commit.commitRef,
            executionRole: "judge" as const,
            cleanRoom: false,
            evalContinuation: judgeEvalContinuation,
            ...(req.resourceLease ? { resourceLease: req.resourceLease } : {}),
          };
          const c1 = { snapshotDir, worktreeDir: wt.worktreeDir, commitRef: commit.commitRef };
          const c2 = {
            role: "goal_check" as const,
            executionRole: "judge" as const,
            cleanRoom: false,
            includeHidden: false,
            steps,
            ...(req.resourceLease ? { resourceLease: req.resourceLease } : {}),
            ...(req.runtime ? { runtime: req.runtime } : {}),
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            ...(req.runSignal ? { runSignal: req.runSignal } : {}),
            ...(singleGoalCompat
              ? { goalId: singleGoalCompat.id, command: singleGoalCompat.run }
              : {}),
          };
          const res = await execJob(j, machineId, { ...c1, ...c2 });
          runtimeImageDigest = res.runtimeImageDigest;
          runtimeCacheHit = res.runtimeCacheHit;

          const rawEval = evaluateGoalSteps(
            {
              goals: goalsToRun,
              build: incrementalBuildCmd,
              check: incrementalCheckCmd,
              reviewPanel: req.reviewPanel,
            },
            res,
          );
          evalRes = {
            ...rawEval,
            ...(skipBuildByWatch && rawEval.buildPassed === undefined ? { buildPassed: true } : {}),
            ...(skipCheckByWatch && rawEval.checkPassed === undefined ? { checkPassed: true } : {}),
          };

          const postRun = st().runs[runId];
          if (
            res.outcome === "crash_infra" ||
            res.outcome === "cancelled" ||
            res.outcome === "timeout" ||
            evalRes.stepAbortedOutcome !== undefined ||
            !postRun ||
            postRun.status !== "running" ||
            postRun.advisorsPaused
          ) {
            abortedOutcome =
              res.outcome === "crash_infra" ||
              res.outcome === "cancelled" ||
              res.outcome === "timeout"
                ? res.outcome
                : evalRes.stepAbortedOutcome !== undefined
                  ? evalRes.stepAbortedOutcome
                  : res.outcome;
            abortReason =
              res.error ??
              (postRun?.status !== "running"
                ? `Run status changed to ${postRun?.status ?? "missing"}`
                : postRun.advisorsPaused
                  ? "Run paused by infrastructure or advisor breaker"
                  : `Goal job ended with ${abortedOutcome}`);
          } else {
            // Stamp unaffected frontier-met goals as carried_forward when build & check passed.
            const canCarry = !evalRes.blockedByBuild && evalRes.checkPassed !== false;
            const carriedMap = new Map(
              (canCarry ? selection.carriedForward : []).map((cf) => [cf.goalId, cf]),
            );
            carriedForwardGoalIds = [...carriedMap.keys()];
            const checkById = new Map(evalRes.goalChecks.map((c) => [c.goalId, c]));
            finalGoalChecks = publicGoals.map((g) => {
              const ran = checkById.get(g.id);
              if (ran) return ran;
              const cf = carriedMap.get(g.id);
              if (cf) {
                return {
                  goalId: g.id,
                  command: g.run.slice(0, 200),
                  jobOutcome: "ok" as const,
                  passed: true,
                  ...(g.metric ? { metric: g.metric } : {}),
                  ...(g.op ? { op: g.op } : {}),
                  ...(g.value !== undefined ? { target: g.value } : {}),
                  detail: "Carried forward (unaffected by diff)",
                  carriedForward: true,
                  ...(cf.carriedFromAttemptId
                    ? { carriedFromAttemptId: cf.carriedFromAttemptId }
                    : {}),
                };
              }
              return {
                goalId: g.id,
                command: g.run.slice(0, 200),
                jobOutcome: "skipped" as const,
                passed: false,
                notTargeted: true,
                ...(g.metric ? { metric: g.metric } : {}),
                ...(g.op ? { op: g.op } : {}),
                ...(g.value !== undefined ? { target: g.value } : {}),
                detail: "Not targeted in this attempt",
              };
            });
            finalPassedGoalIds = M.canonicalizeGoalMask([
              ...evalRes.passedGoalIds,
              ...carriedForwardGoalIds,
            ]);
            const passedSet = new Set(finalPassedGoalIds);
            const allPublicMet =
              !evalRes.blockedByBuild &&
              evalRes.checkPassed !== false &&
              (publicGoals.length > 0 || hiddenGoals.length > 0) &&
              publicGoals.every((g) => isReviewOnlyGoal(g) || passedSet.has(g.id));
            const reviewRequired = allReviewGoalIds.length > 0;
            let reviewStatus: "passed" | "failed" | "pending" | "skipped" | undefined;
            let reviewFindingSummary: string | undefined;

            // W4 (REQ-171): Run fast scoped Reviewer (~45s) BEFORE expensive uncached Clean-Room (~72m).
            // Reviewer is structurally barred from hidden results (advisors.ts), so blocking Reviewer
            // findings reject cleanly with 0 Clean-Room GPU burn.
            let reviewerBlockedBeforeCleanRoom = false;
            if (allPublicMet && reviewRequired) {
              const revRun = st().runs[runId];
              if (revRun?.status !== "running" || revRun.advisorsPaused) {
                abortedOutcome = revRun?.status !== "running" ? "cancelled" : "crash_infra";
                abortReason =
                  revRun?.status !== "running"
                    ? `Run status is ${revRun?.status ?? "missing"} before reviewer`
                    : "Run advisors paused before reviewer";
              } else {
                const dl = now() + M.resolveBreakerConfig(revRun.config).auditTimeoutMs;
                const ef = { kind: "trigger_advisor" as const, runId, role: "reviewer" as const };
                const e2 = { targetId: attemptId, reason: "goal_review_panel", deadlineAt: dl };
                const out = deps.onAdvisor ? await deps.onAdvisor({ ...ef, ...e2 }, st()) : null;
                if (out) {
                  const a = {
                    type: "advisor.completed" as const,
                    runId,
                    role: "reviewer" as const,
                  };
                  await dispatch({ ...a, targetId: attemptId, ...out });
                  if (deps.onRecordAdvisor) {
                    await Promise.resolve(
                      deps.onRecordAdvisor({
                        runId,
                        role: "reviewer",
                        targetId: attemptId,
                        reason: "goal_review_panel",
                        finding: out.finding,
                        directives: out.directives,
                      }),
                    ).catch(() => undefined);
                  }
                }
                reviewFindingSummary = out?.finding?.summary?.trim() || undefined;
                const revOk = isReviewerFindingApproved(out?.finding);
                reviewStatus = out ? (revOk ? "passed" : "failed") : "pending";
                if (!revOk) {
                  reviewerBlockedBeforeCleanRoom = true;
                  finalStage = "all_det_pass";
                }
              }
            } else if (reviewRequired) {
              reviewStatus = "skipped";
            }

            const finalizeVerdict = async () => {
              const tail = doneTail(
                turn.events,
                commit.changedFiles,
                turn.sessionRotateNeeded,
                turn.sessionRotateReason,
                turn.turnCompactions,
              );
              const goalChecks = finalGoalChecks.length
                ? finalGoalChecks
                : (evalRes?.goalChecks ?? []);
              if (abortedOutcome !== null) {
                const abortEvOutcome: Exclude<M.JobOutcome, "ok" | "invalid"> =
                  abortedOutcome === "crash_infra" ||
                  abortedOutcome === "timeout" ||
                  abortedOutcome === "cancelled"
                    ? abortedOutcome
                    : "cancelled";
                await abortIfSubmitted(runId, attemptId, laneId, abortEvOutcome, abortReason);
                return {
                  attemptId,
                  commitRef: commit.commitRef,
                  verdict: undefined as M.Verdict | undefined,
                  promoted: false,
                  held: false,
                  jobOutcome: abortedOutcome,
                  goalChecks,
                  ...tail,
                };
              }
              if (!evalRes) {
                await abortIfSubmitted(
                  runId,
                  attemptId,
                  laneId,
                  "crash_infra",
                  "Goal evaluation missing",
                );
                return {
                  attemptId,
                  commitRef: commit.commitRef,
                  verdict: undefined as M.Verdict | undefined,
                  promoted: false,
                  held: false,
                  jobOutcome: "crash_infra" as const,
                  goalChecks,
                  ...tail,
                };
              }
              const checked = evalRes;
              const allGoalsSatisfied =
                checked.vOk === 1 &&
                checked.tOk === 1 &&
                !reviewerBlockedBeforeCleanRoom &&
                cleanRoomDiverged !== true &&
                hiddenPassed !== false &&
                (publicGoals.length === 0 && hiddenGoals.length === 0
                  ? true
                  : cleanRoomVerified === true);
              const cm: Record<string, number> = {
                ...(checked.collectedMetrics ?? {}),
                verifiersPassed: allGoalsSatisfied ? 1 : 0,
                thresholdsPassed: checked.tOk,
              };
              if (reviewRequired) {
                Object.assign(cm, {
                  reviewRequired: 1,
                  reviewPassed: reviewStatus === "passed" ? 1 : 0,
                });
              }
              if (checked.primary !== undefined) cm.primary = checked.primary;
              // Gate empty-run review-only goals strictly on Clean-Room & hidden success as well!
              const detPreOk =
                !checked.blockedByBuild &&
                checked.checkPassed !== false &&
                cleanRoomDiverged !== true &&
                hiddenPassed !== false &&
                cleanRoomVerified !== false;
              const effectivePassedGoalIds = filterPassedGoalIdsForReview(
                finalPassedGoalIds.length ? finalPassedGoalIds : checked.passedGoalIds,
                publicGoals,
                allReviewGoalIds,
                reviewStatus,
                req.reviewPanel,
                detPreOk,
              );
              const jCtx: JCtx & JudgeEvalExtras = {
                runId,
                attemptId,
                mode: "goal",
                candidateMetrics: cm,
                ...(req.guards?.length ? { guards: req.guards } : {}),
                goalChecks,
                reviewRequired,
                ...(reviewStatus ? { reviewStatus } : {}),
                ...(reviewFindingSummary ? { reviewFindingSummary } : {}),
                reviewGoalIds: allReviewGoalIds,
                ...(checked.buildPassed !== undefined ? { buildPassed: checked.buildPassed } : {}),
                ...(checked.checkPassed !== undefined ? { checkPassed: checked.checkPassed } : {}),
                blockedByBuild: checked.blockedByBuild,
                goalStage: finalStage ?? checked.stage,
                passedGoalIds: effectivePassedGoalIds,
                ...(carriedForwardGoalIds.length ? { carriedForwardGoalIds } : {}),
                ...(cleanRoomVerified !== undefined ? { cleanRoomVerified } : {}),
                ...(cleanRoomDiverged !== undefined ? { cleanRoomDiverged } : {}),
                ...(hiddenPassed !== undefined ? { hiddenPassed } : {}),
                ...(hiddenGoalIds.length ? { hiddenGoalIds } : {}),
                ...(hiddenFeedbackSummary !== undefined ? { hiddenFeedbackSummary } : {}),
                thresholdProximity: checked.thresholdProximity,
              };
              const res = await judgeAndPromote(judge, jCtx, commit.commitRef, "pass", {
                campaignRevision: req.campaignRevision,
                judgeEpoch: req.judgeEpoch,
                judgeDigest: req.judgeDigest,
                ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
                ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
              });
              return { attemptId, commitRef: commit.commitRef, ...res, goalChecks, ...tail };
            };

            // Mandatory Uncached Clean-Room Promotion Gate (REQ-093 + REQ-095 + REQ-171):
            // Only runs after Reviewer approves (if required). Extended lock covers BOTH Clean-Room
            // and judgeAndPromote (including awaitPendingAudit) so sweeps never race.
            if (allPublicMet && !reviewerBlockedBeforeCleanRoom && abortedOutcome === null) {
              let lockedOutcome: Awaited<ReturnType<typeof finalizeVerdict>> | undefined;
              await withPromotionSweepLock(runId, async () => {
                const sweepRun = st().runs[runId];
                if (
                  sweepRun?.status !== "running" ||
                  sweepRun.advisorsPaused ||
                  sweepRun.championAttemptId !== undefined
                ) {
                  lockedOutcome = await finalizeVerdict();
                  return;
                }
                const allSteps = buildGoalStepSpecs({
                  build: buildCmd,
                  check: checkCmd,
                  goals: req.goals,
                });
                const crSingle =
                  req.goals.length === 1 && !buildCmd && !checkCmd ? req.goals[0] : undefined;
                const cleanRoomLease: M.ResourceLease | undefined = req.resourceLease
                  ? {
                      ...req.resourceLease,
                      gpuMilliShare:
                        req.resourceLease.gpuMilliShare > 0
                          ? Math.max(M.WHOLE_GPU_MILLI_SHARE, req.resourceLease.gpuMilliShare)
                          : 0,
                      exclusive: !(
                        req.resourceLease.gpuMilliShare === 0 &&
                        req.resourceLease.cpusetCpus !== undefined
                      ),
                      ...(req.resourceLease.gpuMilliShare > 0
                        ? {
                            isolationMode:
                              req.resourceLease.isolationMode === "mig" ? "mig" : "exclusive",
                          }
                        : {}),
                    }
                  : undefined;
                const cleanRoomContinuation: M.JobEvalContinuation = {
                  stage: "goal_clean_room",
                  attemptId,
                  laneId,
                  commitRef: commit.commitRef,
                  ...(effectiveBaseCommit ? { baseCommitRef: effectiveBaseCommit } : {}),
                  ...(req.judgeDigest ? { judgeDigest: req.judgeDigest } : {}),
                  ...(req.campaignRevision !== undefined
                    ? { campaignRevision: req.campaignRevision }
                    : {}),
                  ...(req.judgeEpoch !== undefined ? { judgeEpoch: req.judgeEpoch } : {}),
                  ...(reviewStatus ? { reviewStatus } : {}),
                  ...(reviewFindingSummary ? { reviewFindingSummary } : {}),
                };
                const crJob: JobIn = {
                  runId,
                  attemptId,
                  laneId,
                  deviceIds: req.deviceIds ?? [],
                  ...(crSingle ? { goalId: crSingle.id } : {}),
                  ...(publicGoals.length ? { goalIds: publicGoals.map((g) => g.id) } : {}),
                  kind: "experiment",
                  commitRef: commit.commitRef,
                  executionRole: "clean_room",
                  cleanRoom: true,
                  cacheMounts: [],
                  evalContinuation: cleanRoomContinuation,
                  ...(cleanRoomLease ? { resourceLease: cleanRoomLease } : {}),
                };
                const crCtx: JobRunContext = {
                  snapshotDir,
                  worktreeDir: wt.worktreeDir,
                  commitRef: commit.commitRef,
                  role: "goal_check",
                  executionRole: "clean_room",
                  cleanRoom: true,
                  includeHidden: true,
                  steps: allSteps,
                  ...(cleanRoomLease ? { resourceLease: cleanRoomLease } : {}),
                  ...(req.runtime ? { runtime: req.runtime } : {}),
                  ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
                  ...(req.runSignal ? { runSignal: req.runSignal } : {}),
                  ...(crSingle ? { goalId: crSingle.id, command: crSingle.run } : {}),
                };
                const crRes = await execJob(crJob, machineId, crCtx);
                if (crRes.runtimeImageDigest !== undefined) {
                  runtimeImageDigest = crRes.runtimeImageDigest;
                  runtimeCacheHit = crRes.runtimeCacheHit;
                }
                const crEval = evaluateGoalSteps(
                  {
                    goals: req.goals,
                    build: buildCmd,
                    check: checkCmd,
                    reviewPanel: req.reviewPanel,
                  },
                  crRes,
                );
                const postCrRun = st().runs[runId];
                if (
                  crRes.outcome === "crash_infra" ||
                  crRes.outcome === "cancelled" ||
                  crRes.outcome === "timeout" ||
                  crEval.stepAbortedOutcome !== undefined ||
                  !postCrRun ||
                  postCrRun.status !== "running" ||
                  postCrRun.advisorsPaused
                ) {
                  abortedOutcome =
                    crRes.outcome === "crash_infra" ||
                    crRes.outcome === "cancelled" ||
                    crRes.outcome === "timeout"
                      ? crRes.outcome
                      : (crEval.stepAbortedOutcome ?? crRes.outcome);
                  abortReason =
                    crRes.error ?? `Clean-room confirmation job ended with ${abortedOutcome}`;
                  lockedOutcome = await finalizeVerdict();
                  return;
                }

                // Clean-room ran ALL public + hidden goals fresh with ZERO :rw cacheMounts!
                carriedForwardGoalIds = [];
                finalGoalChecks = [...crEval.goalChecks];
                const crPassedSet = new Set(crEval.passedGoalIds);
                const failedPublic = publicGoals.filter(
                  (g) => !isReviewOnlyGoal(g) && !crPassedSet.has(g.id),
                );
                const failedHidden = hiddenGoals.filter(
                  (g) => !isReviewOnlyGoal(g) && !crPassedSet.has(g.id),
                );
                const publicCleanOk =
                  !crEval.blockedByBuild &&
                  crEval.checkPassed !== false &&
                  failedPublic.length === 0;
                const hiddenCleanOk = failedHidden.length === 0;
                hiddenPassed = hiddenGoals.length > 0 ? hiddenCleanOk : true;
                finalPassedGoalIds = M.canonicalizeGoalMask(
                  publicGoals.filter((g) => crPassedSet.has(g.id)).map((g) => g.id),
                );

                if (publicCleanOk && hiddenCleanOk) {
                  cleanRoomVerified = true;
                  cleanRoomDiverged = false;
                  evalRes = crEval;
                  finalStage = crEval.stage;
                } else {
                  cleanRoomVerified = false;
                  cleanRoomDiverged = !publicCleanOk;
                  evalRes = {
                    ...crEval,
                    vOk: 0,
                    stage: crEval.blockedByBuild
                      ? "build_fail"
                      : crEval.checkPassed === false
                        ? "build_ok_check_fail"
                        : "check_ok_partial_goals",
                  };
                  finalStage = evalRes.stage;

                  if (!hiddenCleanOk && publicCleanOk) {
                    const fbMode = req.hiddenFeedback ?? "category";
                    const anyThresholdFail = failedHidden.some((g) => {
                      const chk = crEval.goalChecks.find((c) => c.goalId === g.id);
                      return chk?.jobOutcome === "ok" && !chk.passed;
                    });
                    const category = anyThresholdFail ? "threshold_missed" : "hidden_check_failed";
                    hiddenFeedbackSummary =
                      fbMode === "binary"
                        ? "Hidden verification failed."
                        : `Hidden verification failed (category: ${category}).`;
                    await dispatch({
                      type: "idea.enqueued",
                      runId,
                      title: `Investigate clean-room hidden verification failure (${attemptId})`,
                      body: `${hiddenFeedbackSummary} Ensure implementation generalizes beyond public checks without hardcoding or stubbing.`,
                      priority: "urgent",
                      payload: {
                        mode: "goal",
                        baseAttemptId: attemptId,
                        forceBase: true,
                        strategyTag: "clean_room_hidden_failure",
                      },
                      provenance: {
                        producerKind: "system",
                        producerId: "clean-room-gate",
                        sourceAttemptId: attemptId,
                      },
                    }).catch(() => undefined);
                  } else {
                    const failedIds = failedPublic.map((g) => g.id);
                    const reasonDesc = crEval.blockedByBuild
                      ? "clean-room uncached build failed (possible stale build-cache contamination)"
                      : crEval.checkPassed === false
                        ? "clean-room uncached check gate failed"
                        : `clean-room uncached regression on: ${failedIds.join(", ")}`;
                    await dispatch({
                      type: "idea.enqueued",
                      runId,
                      title: `Fix clean-room uncached divergence (${failedIds.join(", ") || "build"})`,
                      body: `Attempt ${attemptId} passed under warm cache / carried-forward validation, but ${reasonDesc}. Fix the root cause so a clean uncached build passes all goals.`,
                      priority: "urgent",
                      payload: {
                        mode: "goal",
                        ...(failedIds.length ? { targetGoalIds: failedIds } : {}),
                        baseAttemptId: attemptId,
                        forceBase: true,
                        strategyTag: "clean_room_divergence",
                      },
                      provenance: {
                        producerKind: "system",
                        producerId: "clean-room-gate",
                        sourceAttemptId: attemptId,
                      },
                    }).catch(() => undefined);
                  }
                }
                lockedOutcome = await finalizeVerdict();
              });
              if (lockedOutcome) return lockedOutcome;
            } else {
              if (!reviewerBlockedBeforeCleanRoom) {
                finalStage = evalRes.blockedByBuild
                  ? "build_fail"
                  : evalRes.checkPassed === false
                    ? "build_ok_check_fail"
                    : "check_ok_partial_goals";
              }
            }
            return await finalizeVerdict();
          }
        }
        const tail = doneTail(
          turn.events,
          commit.changedFiles,
          turn.sessionRotateNeeded,
          turn.sessionRotateReason,
          turn.turnCompactions,
        );
        const goalChecks = finalGoalChecks.length ? finalGoalChecks : (evalRes?.goalChecks ?? []);
        if (abortedOutcome !== null) {
          const abortEvOutcome: Exclude<M.JobOutcome, "ok" | "invalid"> =
            abortedOutcome === "crash_infra" ||
            abortedOutcome === "timeout" ||
            abortedOutcome === "cancelled"
              ? abortedOutcome
              : "cancelled";
          await abortIfSubmitted(runId, attemptId, laneId, abortEvOutcome, abortReason);
          return {
            attemptId,
            commitRef: commit.commitRef,
            verdict: undefined as M.Verdict | undefined,
            promoted: false,
            held: false,
            jobOutcome: abortedOutcome,
            goalChecks,
            ...tail,
          };
        }
        if (!evalRes) {
          await abortIfSubmitted(
            runId,
            attemptId,
            laneId,
            "crash_infra",
            "Goal evaluation missing",
          );
          return {
            attemptId,
            commitRef: commit.commitRef,
            verdict: undefined as M.Verdict | undefined,
            promoted: false,
            held: false,
            jobOutcome: "crash_infra" as const,
            goalChecks,
            ...tail,
          };
        }
        // Fallback path for 0-goal campaigns (publicGoals.length === 0 && hiddenGoals.length === 0)
        const checked = evalRes;
        const reviewRequired = allReviewGoalIds.length > 0;
        let reviewStatus: "passed" | "failed" | "pending" | "skipped" | undefined;
        let reviewFindingSummary: string | undefined;
        const cm: Record<string, number> = {
          ...(checked.collectedMetrics ?? {}),
          verifiersPassed: checked.vOk,
          thresholdsPassed: checked.tOk,
        };
        if (reviewRequired && checked.vOk === 1 && checked.tOk === 1) {
          const revRun = st().runs[runId];
          if (revRun?.status !== "running" || revRun.advisorsPaused) {
            const revAbortOutcome = revRun?.status !== "running" ? "cancelled" : "crash_infra";
            await abortIfSubmitted(
              runId,
              attemptId,
              laneId,
              revAbortOutcome,
              revRun?.status !== "running"
                ? `Run status is ${revRun?.status ?? "missing"} before reviewer`
                : "Run advisors paused before reviewer",
            );
            return {
              attemptId,
              commitRef: commit.commitRef,
              verdict: undefined as M.Verdict | undefined,
              promoted: false,
              held: false,
              jobOutcome: "crash_infra" as const,
              goalChecks,
              ...tail,
            };
          }
          const dl = now() + M.resolveBreakerConfig(revRun.config).auditTimeoutMs;
          const ef = { kind: "trigger_advisor" as const, runId, role: "reviewer" as const };
          const e2 = { targetId: attemptId, reason: "goal_review_panel", deadlineAt: dl };
          const out = deps.onAdvisor ? await deps.onAdvisor({ ...ef, ...e2 }, st()) : null;
          if (out) {
            const a = { type: "advisor.completed" as const, runId, role: "reviewer" as const };
            await dispatch({ ...a, targetId: attemptId, ...out });
            if (deps.onRecordAdvisor) {
              await Promise.resolve(
                deps.onRecordAdvisor({
                  runId,
                  role: "reviewer",
                  targetId: attemptId,
                  reason: "goal_review_panel",
                  finding: out.finding,
                  directives: out.directives,
                }),
              ).catch(() => undefined);
            }
          }
          reviewFindingSummary = out?.finding?.summary?.trim() || undefined;
          const ok = isReviewerFindingApproved(out?.finding);
          reviewStatus = out ? (ok ? "passed" : "failed") : "pending";
          Object.assign(cm, { reviewRequired: 1, reviewPassed: +ok });
        } else if (reviewRequired) {
          reviewStatus = "skipped";
          Object.assign(cm, { reviewRequired: 1, reviewPassed: 0 });
        }
        if (checked.primary !== undefined) cm.primary = checked.primary;
        const effectivePassedGoalIds = filterPassedGoalIdsForReview(
          finalPassedGoalIds.length ? finalPassedGoalIds : checked.passedGoalIds,
          publicGoals,
          allReviewGoalIds,
          reviewStatus,
          req.reviewPanel,
          !checked.blockedByBuild && checked.checkPassed !== false,
        );
        const jCtx: JCtx & JudgeEvalExtras = {
          runId,
          attemptId,
          mode: "goal",
          candidateMetrics: cm,
          ...(req.guards?.length ? { guards: req.guards } : {}),
          goalChecks,
          reviewRequired,
          ...(reviewStatus ? { reviewStatus } : {}),
          ...(reviewFindingSummary ? { reviewFindingSummary } : {}),
          reviewGoalIds: allReviewGoalIds,
          ...(checked.buildPassed !== undefined ? { buildPassed: checked.buildPassed } : {}),
          ...(checked.checkPassed !== undefined ? { checkPassed: checked.checkPassed } : {}),
          blockedByBuild: checked.blockedByBuild,
          goalStage: finalStage ?? checked.stage,
          passedGoalIds: effectivePassedGoalIds,
          ...(carriedForwardGoalIds.length ? { carriedForwardGoalIds } : {}),
          ...(cleanRoomVerified !== undefined ? { cleanRoomVerified } : {}),
          ...(cleanRoomDiverged !== undefined ? { cleanRoomDiverged } : {}),
          ...(hiddenPassed !== undefined ? { hiddenPassed } : {}),
          ...(hiddenGoalIds.length ? { hiddenGoalIds } : {}),
          ...(hiddenFeedbackSummary !== undefined ? { hiddenFeedbackSummary } : {}),
          thresholdProximity: checked.thresholdProximity,
        };
        const res = await judgeAndPromote(judge, jCtx, commit.commitRef, "pass", {
          campaignRevision: req.campaignRevision,
          judgeEpoch: req.judgeEpoch,
          judgeDigest: req.judgeDigest,
          ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
          ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
        });
        return { attemptId, commitRef: commit.commitRef, ...res, goalChecks, ...tail };
      } catch (err) {
        if (err instanceof ControlShutdownDetachError) {
          // Graceful Control shutdown: keep attempt "submitted" for Control restart re-attachment.
          throw err;
        }
        await abortIfSubmitted(
          runId,
          attemptId,
          laneId,
          "crash_infra",
          err instanceof Error ? err.message : String(err),
        ).catch(() => undefined);
        throw err;
      } finally {
        await wt.destroy();
      }
    };
    if (req.asyncJudge) {
      const judgeDone = evaluateSubmitted();
      void judgeDone.catch(() => undefined);
      return {
        attemptId,
        commitRef: commit.commitRef,
        verdict: undefined as M.Verdict | undefined,
        promoted: false,
        held: false,
        goalChecks: [] as GoalCheckOutcome[],
        asyncJudgePending: true as const,
        judgeDone,
        ...doneTail(
          turn.events,
          commit.changedFiles,
          turn.sessionRotateNeeded,
          turn.sessionRotateReason,
          turn.turnCompactions,
        ),
      };
    }
    return await evaluateSubmitted();
  }
  async function runResearchLane(req: ResearchLaneRequest) {
    const { runId, topic, lane, archived, maxRounds } = req;
    const collected: Res.ResearchCitation[] = [];
    const allEvents: P.HarnessEvent[] = [];
    let roundsRun = 0;
    let stoppedByBudget = false;
    while (!req.runSignal?.aborted && !req.turnSignal?.aborted) {
      const curRun = st().runs[runId];
      if (curRun?.status !== "running") break;
      if (curRun.researchProgressClock?.wrapUpRequestedAt !== undefined) break;
      const curHyp = curRun.hypotheses[lane.hypothesisId];
      if (curHyp?.status === "stalled" || curHyp?.status === "settled") break;
      if (maxRounds !== undefined && (curHyp?.history.length ?? 0) >= maxRounds) break;
      if (req.shouldStop && (await req.shouldStop())) {
        stoppedByBudget = true;
        break;
      }
      const roundIdx = (curHyp?.history.length ?? 0) + 1;
      let captured: CapturedHypothesisRound | null = null;
      const roundTool = buildRecordHypothesisRoundTool((r) => {
        captured = r;
      });
      const proposeQuestionTool =
        req.allowAgentProposedQuestions !== false
          ? buildProposeResearchQuestionTool({
              runId,
              proposedBy: `worker:${lane.laneId}`,
              dispatch: (ev) => dispatch(ev),
              getState: st,
            })
          : null;
      const kbCtx: EngineKbContext = {
        run: curRun,
        role: "research",
        laneId: lane.laneId,
        attemptId: `${runId}:${lane.hypothesisId}:r${roundIdx}`,
      };
      const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
      const kbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
      const researchInspectTools = buildAttemptInspectionTools({
        runId,
        getState: st,
        readAttemptDiff: deps.readAttemptDiff,
        readAttemptLogs: deps.readAttemptLogs,
      });
      const roundCollected: Res.ResearchCitation[] = [];
      const baseResearchTools = [
        ...buildResearchTools(archived, roundCollected, {
          onCitation: (c) => {
            collected.push(c);
            req.onCitation?.(c, lane.hypothesisId);
          },
        }),
        ...researchInspectTools,
        roundTool,
        ...(proposeQuestionTool ? [proposeQuestionTool] : []),
        ...kbTools,
      ];
      const resolvedExt = await resolveTurnExtensions({
        run: curRun,
        role: "worker_research",
        stage: "turn",
        laneId: lane.laneId,
        attemptId: `${runId}:${lane.hypothesisId}:r${roundIdx}`,
        objective: topic,
        explicitCampaignExtensions: req.campaignExtensions,
        baseTools: baseResearchTools,
      });
      const extTools = Res.wrapResearchWebTools(resolvedExt.allSessionTools, {
        archiveSource: req.archiveSource,
        now,
      });
      const hasWebArchiveTools =
        Boolean(req.archiveSource) &&
        extTools.some((t) => t.name === "web_fetch" || t.name === "web_research");
      const baseInstr = buildTurnInstructions(req.instructions, curRun, lane.laneId, now());
      const stanceBlock = lane.stance ? `\n\nAssigned Perspective:\n${lane.stance}` : "";
      const thesisBlock = req.thesis?.trim() ? `\n\nWorking Thesis:\n${req.thesis.trim()}` : "";
      const instr = composeBoundedInstructions({
        core: `${baseInstr.trimEnd()}${thesisBlock}${stanceBlock}`,
        kbBrief,
        extensionPrompt: resolvedExt.promptMarkdown,
      });
      const recentHistory = curHyp?.history.slice(-5) ?? [];
      const priorSummary = recentHistory.length
        ? `\n\nPrevious rounds for ${lane.hypothesisId}:\n${recentHistory
            .map((h, i) => {
              const isLatest = i === recentHistory.length - 1;
              const limit = isLatest ? 2_000 : 600;
              const snippet =
                h.summary.length > limit ? `${h.summary.slice(0, limit)}…` : h.summary;
              return `- Round ${(curHyp?.history.length ?? recentHistory.length) - recentHistory.length + i + 1}: ${h.decision} (${h.certainty}) — ${snippet}`;
            })
            .join("\n")}`
        : "";
      const qSpec = curRun.researchQuestions?.find(
        (q) => q.id === lane.hypothesisId || (lane.questionId && q.id === lane.questionId),
      );
      const gradeLine = qSpec
        ? `\nCurrent Judge grade: ${qSpec.grade ?? "unanswered"} (target=${qSpec.targetGrade ?? curRun.researchTargetGrade ?? "solid"})`
        : "";
      const webArchiveHint = hasWebArchiveTools
        ? " When additional primary sources are needed beyond initial seeds, web_fetch/web_research automatically archive Control-fetched pages into the research archive and return archivedSourceId for read_source and record_citation."
        : "";
      const prompt = `Objective / Topic: ${topic}\nQuestion (${lane.hypothesisId}, round ${roundIdx}): ${lane.question}${gradeLine}${priorSummary}\n\nUse list_sources/read_source/record_citation to gather exact contiguous verbatim quotes (no "..." ellipses — split disjoint excerpts into separate record_citation calls)${proposeQuestionTool ? " and propose_research_question if a key sub-question emerges" : ""}, then call record_hypothesis_round with your decision, certainty, and self-contained summary (up to 8,000 chars).${webArchiveHint} Independent Reviewer grades your record_hypothesis_round summary and Control-verified record_citation quotes directly (Reviewer does not read worker KB slots).`;
      const turn = await runTurn({
        runId,
        attemptId: `${runId}:${lane.hypothesisId}:r${roundIdx}`,
        laneId: lane.laneId,
        sid: safeSid(runId, lane.laneId, `r${roundIdx}`),
        role: "research",
        instr,
        prompt,
        tools: [...baseResearchTools, ...extTools],
        turnSignal: req.turnSignal,
        runSignal: req.runSignal,
        ...(req.specOverride ? { specOverride: req.specOverride } : {}),
      });
      allEvents.push(...turn.events);
      await recordUsage({
        runId,
        laneId: lane.laneId,
        role: "research",
        model: turn.provenance,
        usage: turn.usage,
      });
      if (turn.abortedBySwitch) {
        continue;
      }
      if (turn.turnEnd?.stopReason === "error" || turn.turnEnd?.stopReason === "cancelled") {
        if (
          turn.turnEnd.stopReason === "cancelled" &&
          (req.runSignal?.aborted ||
            req.turnSignal?.aborted ||
            st().runs[runId]?.researchProgressClock?.wrapUpRequestedAt !== undefined)
        ) {
          break;
        }
        throw new ThermiteError(
          "INTERNAL",
          turn.turnEnd.error
            ? `Research turn failed: ${turn.turnEnd.error}`
            : `Research turn stopped (${turn.turnEnd.stopReason})`,
          { model: turn.provenance },
        );
      }
      const parsed: CapturedHypothesisRound = captured ??
        parseHypothesisRoundFromText(turn.text) ?? {
          decision: "inconclusive",
          certainty: "low",
          summary:
            turn.text.trim().slice(0, 400) || `Round ${roundIdx} produced no structured decision`,
        };
      const { verified: roundVerifiedRaw, rejected: roundRejected } = Res.verifyCitations(
        archived,
        roundCollected,
      );
      const seenCiteKeys = new Set<string>();
      const roundVerified: M.VerifiedCitationRecord[] = [];
      for (const vc of roundVerifiedRaw) {
        if (roundVerified.length >= MAX_ROUND_VERIFIED_CITATIONS) break;
        const normQ = vc.quote.replace(/\s+/g, " ").trim();
        const key = `${vc.sourceId}\0${normQ}`;
        if (seenCiteKeys.has(key)) continue;
        seenCiteKeys.add(key);
        const claimTrim = vc.claim?.trim();
        roundVerified.push({
          sourceId: vc.sourceId,
          url: vc.url,
          title: vc.title,
          quote: normQ.slice(0, MAX_ROUND_CITATION_QUOTE_CHARS),
          ...(claimTrim ? { claim: claimTrim.slice(0, MAX_ROUND_CITATION_CLAIM_CHARS) } : {}),
        });
      }
      // REQ-099: Workers NEVER self-settle via `settled: true` or `maxRounds`.
      const roundRes = await dispatch({
        type: "research.round_recorded",
        runId,
        hypothesisId: lane.hypothesisId,
        decision: parsed.decision,
        certainty: parsed.certainty,
        summary: parsed.summary,
        ...(roundVerified.length ? { verifiedCitations: roundVerified } : {}),
        ...(roundRejected.length ? { rejectedCitationsCount: roundRejected.length } : {}),
      });
      const reviewerTriggered = roundRes.effects.some(
        (ef) =>
          ef.kind === "trigger_advisor" &&
          ef.role === "reviewer" &&
          ef.targetId === lane.hypothesisId,
      );
      if (reviewerTriggered && deps.awaitPendingAdvisor) {
        await deps.awaitPendingAdvisor(runId, "reviewer", lane.hypothesisId);
      } else if (
        !reviewerTriggered &&
        deps.onAdvisor &&
        st().runs[runId]?.status === "running" &&
        !st().runs[runId]?.advisorsPaused &&
        st().runs[runId]?.hypotheses[lane.hypothesisId]?.status === "active"
      ) {
        // Parallel Research lanes must not starve on run-wide advisorCooldownMs:
        // invoke independent Reviewer directly (mirroring Goal review panels).
        const revSig = req.runSignal ?? new AbortController().signal;
        const bCfg = M.resolveBreakerConfig(st().runs[runId]?.config ?? curRun.config);
        const revEf: Extract<M.Effect, { readonly kind: "trigger_advisor" }> = {
          kind: "trigger_advisor",
          runId,
          role: "reviewer",
          targetId: lane.hypothesisId,
          reason: "research_round_recorded",
          deadlineAt: now() + bCfg.auditTimeoutMs,
        };
        const out = await Promise.resolve(deps.onAdvisor(revEf, st(), revSig)).catch(() => null);
        if (out) {
          await dispatch({
            type: "advisor.completed",
            runId,
            role: "reviewer",
            targetId: lane.hypothesisId,
            ...out,
          });
          if (out.answerGrade) {
            const latestRun = st().runs[runId];
            const gradeIds = new Set<string>([lane.hypothesisId]);
            if (
              lane.questionId &&
              latestRun?.researchQuestions?.some((q) => q.id === lane.questionId)
            ) {
              gradeIds.add(lane.questionId);
            }
            for (const qid of gradeIds) {
              await dispatch({
                type: "research.grade_updated",
                runId,
                questionId: qid,
                grade: out.answerGrade,
                ...(out.finding?.summary ? { rationale: out.finding.summary } : {}),
              });
            }
            const postSt = st();
            const postRun = postSt.runs[runId];
            const gradeRank: Record<string, number> = {
              unanswered: 0,
              minimal: 1,
              solid: 2,
              thorough: 3,
              verified: 4,
            };
            const defTarget = postRun?.researchTargetGrade ?? "solid";
            for (const idea of Object.values(postSt.ideas)) {
              if (
                idea.runId !== runId ||
                (idea.status !== "queued" && idea.status !== "claimed") ||
                idea.payload?.mode !== "research" ||
                !idea.payload.questionId ||
                !gradeIds.has(idea.payload.questionId)
              ) {
                continue;
              }
              const ideaQid = idea.payload.questionId;
              const qSpec = postRun?.researchQuestions?.find((q) => q.id === ideaQid);
              const target = qSpec?.targetGrade ?? defTarget;
              if ((gradeRank[out.answerGrade] ?? 0) >= (gradeRank[target] ?? 2)) {
                await dispatch({
                  type: "idea.completed",
                  runId,
                  ideaId: idea.ideaId,
                  ...(idea.claimToken !== undefined ? { claimToken: idea.claimToken } : {}),
                  outcome: `graded:${out.answerGrade}`,
                });
              }
            }
          }
        }
      }
      roundsRun += 1;
      const postHyp = st().runs[runId]?.hypotheses[lane.hypothesisId];
      if (postHyp?.status === "stalled" || postHyp?.status === "settled") break;
    }
    const finalStatus = st().runs[runId]?.hypotheses[lane.hypothesisId]?.status ?? "active";
    return {
      hypothesisId: lane.hypothesisId,
      laneId: lane.laneId,
      status: finalStatus,
      roundsRun,
      citations: collected,
      harnessEvents: allEvents,
      stoppedByBudget,
    };
  }
  async function runResearchSynthesis(req: ResearchSynthesisRequest) {
    const judge = requireJudge(req.judgeId);
    const { runId, topic, questions, archived, blocked } = req;
    const run = requireActiveRun(runId);
    const baseAid = `${runId}:report`;
    let aid = req.attemptId ?? baseAid;
    if (!req.attemptId && st().attempts[aid]) {
      let n = 2;
      while (st().attempts[`${baseAid}:${n}`]) n += 1;
      aid = `${baseAid}:${n}`;
    }
    const laneId = "synthesis";
    const synthesisCitations: Res.ResearchCitation[] = [];
    const kbCtx: EngineKbContext = { run, role: "research", laneId, attemptId: aid };
    const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
    const kbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
    const synthInspectTools = buildAttemptInspectionTools({
      runId,
      getState: st,
      readAttemptDiff: deps.readAttemptDiff,
      readAttemptLogs: deps.readAttemptLogs,
    });
    const baseSynthTools = [
      ...buildResearchTools(archived, synthesisCitations),
      ...synthInspectTools,
      ...kbTools,
    ];
    const resolvedExt = await resolveTurnExtensions({
      run,
      role: "worker_research",
      stage: "synthesis",
      laneId,
      attemptId: aid,
      objective: topic,
      explicitCampaignExtensions: req.campaignExtensions,
      baseTools: baseSynthTools,
    });
    const synthExtTools = Res.wrapResearchWebTools(resolvedExt.allSessionTools, {
      archiveSource: req.archiveSource,
      now,
    });
    const baseInstr = buildTurnInstructions(
      req.instructions ??
        `Synthesize verified findings across all research hypotheses for "${topic}" using verbatim quotes from archived sources.`,
      run,
      laneId,
      now(),
    );
    const instr = composeBoundedInstructions({
      core: baseInstr,
      kbBrief,
      extensionPrompt: resolvedExt.promptMarkdown,
    });
    const hypSummaryLines = Object.values(run.hypotheses).map((h) => {
      const last = h.history.at(-1);
      return `- ${h.hypothesisId} (${h.status}): ${last ? `${last.decision}/${last.certainty} — ${last.summary}` : "no rounds"}`;
    });
    const promptQuestions = questions.map((q) =>
      typeof q === "string" ? q : `${q.id}: ${q.text}`,
    );
    const wrapReason = run.researchProgressClock?.wrapUpReason;
    const wrapContext =
      wrapReason === "operator_requested"
        ? "Wrap-up triggered by operator request: synthesize the strongest verified findings collected so far and clearly note any remaining gaps."
        : wrapReason === "no_progress_cooldown"
          ? "Wrap-up triggered after no-progress cooldown: synthesize verified findings collected so far and document unresolved evidence gaps."
          : undefined;
    const prompt = [
      `Synthesize the final research report for "${topic}".`,
      ...(wrapContext ? [wrapContext] : []),
      ...(req.thesis?.trim() ? [`Thesis: ${req.thesis.trim()}`] : []),
      `Questions:\n${promptQuestions.map((q) => `- ${q}`).join("\n")}`,
      ...(hypSummaryLines.length ? [`Hypotheses:\n${hypSummaryLines.join("\n")}`] : []),
      `Recorded lane citations: ${req.citations.length}. Use record_citation to add any additional verbatim quotes needed for the final report.`,
    ].join("\n\n");
    const turn = await runTurn({
      runId,
      attemptId: aid,
      laneId,
      sid: safeSid(runId, "synthesis"),
      role: "research",
      instr,
      prompt,
      tools: [...baseSynthTools, ...synthExtTools],
      turnSignal: req.turnSignal,
      runSignal: req.runSignal,
      ...(req.specOverride ? { specOverride: req.specOverride } : {}),
    });
    if (turn.abortedBySwitch) {
      await recordUsage({
        runId,
        attemptId: aid,
        laneId,
        role: "research",
        model: turn.provenance,
        usage: turn.usage,
      });
      return {
        abortedBySwitch: true as const,
        attemptId: aid,
        archived,
        blocked,
        verifiedCitations: [] as Res.VerifiedCitation[],
        rejectedCitations: [] as Res.RejectedCitation[],
        report: "",
        verdict: undefined as M.Verdict | undefined,
        harnessEvents: turn.events,
      };
    }
    if (turn.turnEnd?.stopReason === "error" || turn.turnEnd?.stopReason === "cancelled") {
      await recordUsage({
        runId,
        attemptId: aid,
        laneId,
        role: "research",
        model: turn.provenance,
        usage: turn.usage,
      });
      throw new ThermiteError(
        "INTERNAL",
        turn.turnEnd.error
          ? `Research synthesis turn failed: ${turn.turnEnd.error}`
          : `Research synthesis turn stopped (${turn.turnEnd.stopReason})`,
        { model: turn.provenance },
      );
    }
    const curRun = st().runs[runId];
    const campaignRevision = req.campaignRevision ?? curRun?.campaignRevision;
    const judgeEpoch = req.judgeEpoch ?? curRun?.judgeEpoch;
    const judgeDigest = req.judgeDigest ?? curRun?.judgeContractDigest;
    const allClaims = [...req.citations, ...synthesisCitations];
    const { verified, rejected } = Res.verifyCitations(archived, allClaims);
    const reportRounds = Object.values(st().runs[runId]?.hypotheses ?? {}).map((h) => {
      const last = h.history[h.history.length - 1];
      const [decision, certainty] = [last?.decision ?? "inconclusive", last?.certainty ?? "low"];
      const r1 = { hypothesisId: h.hypothesisId, status: h.status, decision, certainty };
      return { ...r1, summary: last?.summary ?? "" };
    });
    const normalizedQuestions: readonly M.ResearchQuestionSpec[] = curRun?.researchQuestions?.length
      ? curRun.researchQuestions
      : questions.map((q, i) =>
          typeof q === "string" ? { id: `q${i + 1}`, text: q, kind: "question" as const } : q,
        );
    const repIn = {
      topic,
      ...(req.thesis ? { thesis: req.thesis } : {}),
      questions: normalizedQuestions,
      sources: archived,
      verifiedQuotes: verified,
    };
    const report = Res.synthesizeResearchReport({ ...repIn, rounds: reportRounds });
    let synthesisCommitRef = "";
    if (req.commitFilesToRunRepo && curRun) {
      const runIdeas = Object.values(st().ideas).filter((idea) => idea.runId === runId);
      const gitFiles = Res.buildResearchGitTree({
        run: curRun,
        topic,
        ...(req.thesis ? { thesis: req.thesis } : {}),
        questions: normalizedQuestions,
        sources: archived,
        blocked,
        verifiedQuotes: verified,
        rejectedQuotes: rejected,
        rounds: reportRounds,
        ideas: runIdeas,
        report,
        ...(req.handoff ? { handoff: req.handoff } : {}),
      });
      const committed = await req
        .commitFilesToRunRepo(gitFiles, `Research synthesis: ${topic}`.slice(0, 120))
        .catch(() => null);
      if (committed) synthesisCommitRef = committed;
    }
    await dispatch({
      type: "attempt.submitted",
      runId,
      laneId,
      attemptId: aid,
      commitRef: synthesisCommitRef,
      summary: `Research synthesis: ${topic}`.slice(0, 200),
      model: turn.provenance,
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
    });
    await recordUsage({
      runId,
      attemptId: aid,
      laneId,
      role: "research",
      model: turn.provenance,
      usage: turn.usage,
    });
    const [vq, fq, sa] = [verified.length, rejected.length, archived.length];
    const cm = { verifiedQuotes: vq, fabricatedQuotes: fq, sourcesArchived: sa };
    const researchDetails: ResearchVerdictDetails = {
      topic: topic.slice(0, 200),
      reportRef: `report:${aid}`,
      archived: archived.slice(0, 40).map((s) => ({
        sourceId: s.sourceId,
        title: (s.title || s.url).slice(0, 200),
        url: s.url.slice(0, 500),
        sha256Short: s.sha256.slice(0, 12),
        bytes: s.bytes,
      })),
      blocked: blocked
        .slice(0, 40)
        .map((b) => ({ url: b.url.slice(0, 500), reason: b.reason.slice(0, 200) })),
      verifiedCitations: verified.slice(0, 20).map((c) => ({
        sourceId: c.sourceId,
        title: (c.title || c.url).slice(0, 200),
        url: c.url.slice(0, 500),
        quote: c.quote.slice(0, 300),
        ...(c.claim ? { claim: c.claim.slice(0, 200) } : {}),
      })),
      rejectedCitations: rejected.slice(0, 20).map((c) => ({
        sourceId: c.sourceId,
        quote: c.quote.slice(0, 300),
        reason: c.reason.slice(0, 200),
      })),
    };
    const { verdict, judgePlugin, judgeVersion } = await judge.evaluate({
      runId,
      attemptId: aid,
      mode: "research",
      candidateMetrics: cm,
      researchDetails,
    } as JCtx);
    await dispatch({
      type: "attempt.judged",
      runId,
      attemptId: aid,
      verdict,
      judgePlugin,
      judgeVersion,
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
      ...(judgeDigest !== undefined ? { judgeDigest } : {}),
    });
    if (deps.onRecordResearch) {
      await Promise.resolve(
        deps.onRecordResearch({
          runId,
          attemptId: aid,
          topic,
          archived,
          verifiedCitations: verified,
          report,
          verdict,
        }),
      ).catch(() => undefined);
    }
    return {
      abortedBySwitch: false as const,
      archived,
      blocked,
      verifiedCitations: verified,
      rejectedCitations: rejected,
      attemptId: aid,
      commitRef: synthesisCommitRef,
      report,
      verdict,
      harnessEvents: turn.events,
    };
  }
  async function runResearchSession(req: ResearchSessionRequest) {
    const judge = requireJudge(req.judgeId);
    const { runId, topic, questions, seeds, rounds } = req;
    const run = requireActiveRun(runId);
    const { archived: rawArchived, blocked } =
      req.preArchivedSeeds ?? (await Res.fetchAndArchiveSeeds(seeds, req.fetchOptions));
    const archived: Res.ArchivedSource[] = [...rawArchived];
    const sessionArchiveSource: Res.ResearchArchiveSourceFn =
      req.archiveSource ??
      ((source) => {
        if (archived.some((s) => s.sourceId === source.sourceId)) {
          return { sourceId: source.sourceId, added: false };
        }
        if (archived.length >= Res.MAX_ARCHIVED_SOURCES_PER_RUN) {
          return { capacityReached: true };
        }
        archived.push(source);
        return { sourceId: source.sourceId, added: true };
      });
    const collected: Res.ResearchCitation[] = [];
    const baseAid = `${runId}:report`;
    let aid = req.attemptId ?? baseAid;
    if (!req.attemptId && st().attempts[aid]) {
      let n = 2;
      while (st().attempts[`${baseAid}:${n}`]) n += 1;
      aid = `${baseAid}:${n}`;
    }
    const laneId = req.laneId ?? "research";
    const kbCtx: EngineKbContext = { run, role: "research", laneId, attemptId: aid };
    const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
    const kbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
    const sessionInspectTools = buildAttemptInspectionTools({
      runId,
      getState: st,
      readAttemptDiff: deps.readAttemptDiff,
      readAttemptLogs: deps.readAttemptLogs,
    });
    const baseSessionTools = [
      ...buildResearchTools(archived, collected),
      ...sessionInspectTools,
      ...kbTools,
    ];
    const resolvedExt = await resolveTurnExtensions({
      run,
      role: "worker_research",
      stage: "turn",
      laneId,
      attemptId: aid,
      objective: topic,
      explicitCampaignExtensions: req.campaignExtensions,
      baseTools: baseSessionTools,
    });
    const sessionExtTools = Res.wrapResearchWebTools(resolvedExt.allSessionTools, {
      archiveSource: sessionArchiveSource,
      now,
    });
    const baseInstr = buildTurnInstructions(req.instructions, run, laneId, now());
    const instr = composeBoundedInstructions({
      core: baseInstr,
      kbBrief,
      extensionPrompt: resolvedExt.promptMarkdown,
    });
    const t1 = { runId, attemptId: aid, laneId, sid: safeSid(runId, "research") };
    const t2 = { role: "research" as const, instr, prompt: req.prompt };
    const turn = await runTurn({
      ...t1,
      ...t2,
      tools: [...baseSessionTools, ...sessionExtTools],
      turnSignal: req.turnSignal,
      runSignal: req.runSignal,
      ...(req.specOverride ? { specOverride: req.specOverride } : {}),
    });
    if (turn.abortedBySwitch) {
      await recordUsage({
        runId,
        attemptId: aid,
        laneId,
        role: "research",
        model: turn.provenance,
        usage: turn.usage,
      });
      return {
        abortedBySwitch: true as const,
        archived,
        blocked,
        verifiedCitations: [] as Res.VerifiedCitation[],
        rejectedCitations: [] as Res.RejectedCitation[],
        attemptId: aid,
        report: "",
        verdict: { outcome: "invalid", summary: "aborted_by_switch" } as M.Verdict,
        harnessEvents: turn.events,
      };
    }
    if (turn.turnEnd?.stopReason === "error" || turn.turnEnd?.stopReason === "cancelled") {
      await recordUsage({
        runId,
        attemptId: aid,
        laneId,
        role: "research",
        model: turn.provenance,
        usage: turn.usage,
      });
      throw new ThermiteError(
        "INTERNAL",
        turn.turnEnd.error
          ? `Research turn failed: ${turn.turnEnd.error}`
          : `Research turn stopped (${turn.turnEnd.stopReason})`,
        { model: turn.provenance },
      );
    }
    const curRun = st().runs[runId];
    const campaignRevision = req.campaignRevision ?? curRun?.campaignRevision;
    const judgeEpoch = req.judgeEpoch ?? curRun?.judgeEpoch;
    const judgeDigest = req.judgeDigest ?? curRun?.judgeContractDigest;
    await dispatch({
      type: "attempt.submitted",
      runId,
      laneId,
      attemptId: aid,
      commitRef: "",
      summary: `Research synthesis: ${topic}`.slice(0, 200),
      model: turn.provenance,
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
    });
    await recordUsage({
      runId,
      attemptId: aid,
      laneId,
      role: "research",
      model: turn.provenance,
      usage: turn.usage,
    });
    const claims = [...collected, ...rounds.flatMap((r) => r.citations ?? [])];
    const { verified, rejected } = Res.verifyCitations(archived, claims);
    for (const r of rounds) {
      if (st().runs[runId]?.hypotheses[r.hypothesisId]?.status === "stalled") continue;
      await dispatch({ type: "research.round_recorded", runId, ...r });
    }
    const reportRounds = Object.values(st().runs[runId]?.hypotheses ?? {}).map((h) => {
      const last = h.history[h.history.length - 1];
      const [decision, certainty] = [last?.decision ?? "inconclusive", last?.certainty ?? "low"];
      const r1 = { hypothesisId: h.hypothesisId, status: h.status, decision, certainty };
      return { ...r1, summary: last?.summary ?? "" };
    });
    const repIn = { topic, questions, sources: archived, verifiedQuotes: verified };
    const report = Res.synthesizeResearchReport({ ...repIn, rounds: reportRounds });
    const [vq, fq, sa] = [verified.length, rejected.length, archived.length];
    const cm = { verifiedQuotes: vq, fabricatedQuotes: fq, sourcesArchived: sa };
    const researchDetails: ResearchVerdictDetails = {
      topic: topic.slice(0, 200),
      reportRef: `report:${aid}`,
      archived: archived.slice(0, 40).map((s) => ({
        sourceId: s.sourceId,
        title: (s.title || s.url).slice(0, 200),
        url: s.url.slice(0, 500),
        sha256Short: s.sha256.slice(0, 12),
        bytes: s.bytes,
      })),
      blocked: blocked
        .slice(0, 40)
        .map((b) => ({ url: b.url.slice(0, 500), reason: b.reason.slice(0, 200) })),
      verifiedCitations: verified.slice(0, 20).map((c) => ({
        sourceId: c.sourceId,
        title: (c.title || c.url).slice(0, 200),
        url: c.url.slice(0, 500),
        quote: c.quote.slice(0, 300),
        ...(c.claim ? { claim: c.claim.slice(0, 200) } : {}),
      })),
      rejectedCitations: rejected.slice(0, 20).map((c) => ({
        sourceId: c.sourceId,
        quote: c.quote.slice(0, 300),
        reason: c.reason.slice(0, 200),
      })),
    };
    const { verdict, judgePlugin, judgeVersion } = await judge.evaluate({
      runId,
      attemptId: aid,
      mode: "research",
      candidateMetrics: cm,
      researchDetails,
    } as JCtx);
    await dispatch({
      type: "attempt.judged",
      runId,
      attemptId: aid,
      verdict,
      judgePlugin,
      judgeVersion,
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
      ...(judgeDigest !== undefined ? { judgeDigest } : {}),
    });
    if (deps.onRecordResearch) {
      await Promise.resolve(
        deps.onRecordResearch({
          runId,
          attemptId: aid,
          topic,
          archived,
          verifiedCitations: verified,
          report,
          verdict,
        }),
      ).catch(() => undefined);
    }
    const out1 = { archived, blocked, verifiedCitations: verified, rejectedCitations: rejected };
    return { ...out1, attemptId: aid, report, verdict, harnessEvents: turn.events };
  }
  /**
   * W5 (REQ-172): Resume post-job Goal evaluation after Control restarts while a runner was
   * executing a `goal_judge` or `goal_clean_room` job. Reuses the exact same Reviewer-first,
   * Clean-Room, and `judgeAndPromote` invariants without duplicating judging rules.
   */
  async function completeReattachedGoalJob(req: {
    readonly runId: string;
    readonly attemptId: string;
    readonly laneId: string;
    readonly machineId: string;
    readonly deviceIds?: Strs;
    readonly snapshotDir?: string;
    readonly goals: readonly GoalCheckSpec[];
    readonly guards?: readonly M.GuardMetric[];
    readonly reviewPanel?: boolean;
    readonly build?: string;
    readonly check?: string;
    readonly hiddenFeedback?: "binary" | "category";
    readonly runtime?: M.CampaignRuntimeSpec;
    readonly timeoutMs?: number;
    readonly runSignal?: AbortSignal;
    readonly resourceLease?: M.ResourceLease;
    readonly judgeId?: string;
    readonly continuation: M.JobEvalContinuation;
    readonly jobResult: JobRunResult;
  }) {
    const judge = requireJudge(req.judgeId);
    const { runId, attemptId, laneId, machineId, continuation, jobResult } = req;
    const liveRun = st().runs[runId];
    const liveAtt = st().attempts[attemptId];
    if (!liveRun || !liveAtt || liveAtt.status !== "submitted") {
      return {
        attemptId,
        promoted: false,
        held: false,
        verdict: undefined as M.Verdict | undefined,
      };
    }
    const buildCmd = req.build?.trim() || "";
    const checkCmd = req.check?.trim() || "";
    const publicGoals = req.goals.filter((g) => g.hidden !== true);
    const hiddenGoals = req.goals.filter((g) => g.hidden === true);
    const hiddenGoalIds = hiddenGoals.map((g) => g.id);
    const isReviewOnlyGoal = (g: GoalCheckSpec) =>
      !g.run.trim() && (Boolean(g.review) || Boolean(req.reviewPanel));
    const allReviewGoalIds = req.goals
      .filter((g) => g.hidden !== true && (Boolean(g.review) || Boolean(req.reviewPanel)))
      .map((g) => g.id);
    const reviewRequired = allReviewGoalIds.length > 0;
    const commitRef = continuation.commitRef || liveAtt.commitRef;
    let runtimeImageDigest = jobResult.runtimeImageDigest;
    let runtimeCacheHit = jobResult.runtimeCacheHit;
    let reviewStatus = continuation.reviewStatus;
    let reviewFindingSummary = continuation.reviewFindingSummary;
    let carriedForwardGoalIds: string[] = [];
    let finalGoalChecks: GoalCheckOutcome[] = [];
    let finalPassedGoalIds: readonly string[] = [];
    let cleanRoomVerified: boolean | undefined;
    let cleanRoomDiverged: boolean | undefined;
    let hiddenPassed: boolean | undefined;
    let hiddenFeedbackSummary: string | undefined;
    let finalStage: M.GoalFrontierStage | undefined;
    let evalRes: ReturnType<typeof evaluateGoalSteps> | null = null;
    let abortedOutcome: M.JobOutcome | null = null;
    let abortReason = "";
    let reviewerBlockedBeforeCleanRoom = false;

    const finalize = async () => {
      if (abortedOutcome !== null || !evalRes) {
        const out: Exclude<M.JobOutcome, "ok" | "invalid"> =
          abortedOutcome === "crash_infra" ||
          abortedOutcome === "timeout" ||
          abortedOutcome === "cancelled"
            ? abortedOutcome
            : "crash_infra";
        await abortIfSubmitted(
          runId,
          attemptId,
          laneId,
          out,
          abortReason || `Re-attached goal job ended with ${out}`,
        );
        return {
          attemptId,
          promoted: false,
          held: false,
          verdict: undefined as M.Verdict | undefined,
        };
      }
      const checked = evalRes;
      const allGoalsSatisfied =
        checked.vOk === 1 &&
        checked.tOk === 1 &&
        !reviewerBlockedBeforeCleanRoom &&
        cleanRoomDiverged !== true &&
        hiddenPassed !== false &&
        (publicGoals.length === 0 && hiddenGoals.length === 0 ? true : cleanRoomVerified === true);
      const cm: Record<string, number> = {
        ...(checked.collectedMetrics ?? {}),
        verifiersPassed: allGoalsSatisfied ? 1 : 0,
        thresholdsPassed: checked.tOk,
      };
      if (reviewRequired) {
        Object.assign(cm, {
          reviewRequired: 1,
          reviewPassed: reviewStatus === "passed" ? 1 : 0,
        });
      }
      if (checked.primary !== undefined) cm.primary = checked.primary;
      const detPreOk =
        !checked.blockedByBuild &&
        checked.checkPassed !== false &&
        cleanRoomDiverged !== true &&
        hiddenPassed !== false &&
        cleanRoomVerified !== false;
      const effectivePassedGoalIds = filterPassedGoalIdsForReview(
        finalPassedGoalIds.length ? finalPassedGoalIds : checked.passedGoalIds,
        publicGoals,
        allReviewGoalIds,
        reviewStatus,
        req.reviewPanel,
        detPreOk,
      );
      const jCtx: JCtx & JudgeEvalExtras = {
        runId,
        attemptId,
        mode: "goal",
        candidateMetrics: cm,
        ...(req.guards?.length ? { guards: req.guards } : {}),
        goalChecks: finalGoalChecks.length ? finalGoalChecks : checked.goalChecks,
        reviewRequired,
        ...(reviewStatus ? { reviewStatus } : {}),
        ...(reviewFindingSummary ? { reviewFindingSummary } : {}),
        reviewGoalIds: allReviewGoalIds,
        ...(checked.buildPassed !== undefined ? { buildPassed: checked.buildPassed } : {}),
        ...(checked.checkPassed !== undefined ? { checkPassed: checked.checkPassed } : {}),
        blockedByBuild: checked.blockedByBuild,
        goalStage: finalStage ?? checked.stage,
        passedGoalIds: effectivePassedGoalIds,
        ...(carriedForwardGoalIds.length ? { carriedForwardGoalIds } : {}),
        ...(cleanRoomVerified !== undefined ? { cleanRoomVerified } : {}),
        ...(cleanRoomDiverged !== undefined ? { cleanRoomDiverged } : {}),
        ...(hiddenPassed !== undefined ? { hiddenPassed } : {}),
        ...(hiddenGoalIds.length ? { hiddenGoalIds } : {}),
        ...(hiddenFeedbackSummary !== undefined ? { hiddenFeedbackSummary } : {}),
        thresholdProximity: checked.thresholdProximity,
      };
      const res = await judgeAndPromote(judge, jCtx, commitRef, "pass", {
        campaignRevision: continuation.campaignRevision ?? liveAtt.campaignRevision,
        judgeEpoch: continuation.judgeEpoch ?? liveAtt.judgeEpoch,
        judgeDigest: continuation.judgeDigest,
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
      });
      return { attemptId, ...res };
    };

    const applyCleanRoomResult = async (crRes: JobRunResult) => {
      if (crRes.runtimeImageDigest !== undefined) {
        runtimeImageDigest = crRes.runtimeImageDigest;
        runtimeCacheHit = crRes.runtimeCacheHit;
      }
      const crEval = evaluateGoalSteps(
        { goals: req.goals, build: buildCmd, check: checkCmd, reviewPanel: req.reviewPanel },
        crRes,
      );
      const postCrRun = st().runs[runId];
      if (
        crRes.outcome === "crash_infra" ||
        crRes.outcome === "cancelled" ||
        crRes.outcome === "timeout" ||
        crEval.stepAbortedOutcome !== undefined ||
        !postCrRun ||
        postCrRun.status !== "running" ||
        postCrRun.advisorsPaused
      ) {
        abortedOutcome =
          crRes.outcome === "crash_infra" ||
          crRes.outcome === "cancelled" ||
          crRes.outcome === "timeout"
            ? crRes.outcome
            : (crEval.stepAbortedOutcome ?? crRes.outcome);
        abortReason = crRes.error ?? `Clean-room confirmation job ended with ${abortedOutcome}`;
        return;
      }
      carriedForwardGoalIds = [];
      finalGoalChecks = [...crEval.goalChecks];
      const crPassedSet = new Set(crEval.passedGoalIds);
      const failedPublic = publicGoals.filter(
        (g) => !isReviewOnlyGoal(g) && !crPassedSet.has(g.id),
      );
      const failedHidden = hiddenGoals.filter(
        (g) => !isReviewOnlyGoal(g) && !crPassedSet.has(g.id),
      );
      const publicCleanOk =
        !crEval.blockedByBuild && crEval.checkPassed !== false && failedPublic.length === 0;
      const hiddenCleanOk = failedHidden.length === 0;
      hiddenPassed = hiddenGoals.length > 0 ? hiddenCleanOk : true;
      finalPassedGoalIds = M.canonicalizeGoalMask(
        publicGoals.filter((g) => crPassedSet.has(g.id)).map((g) => g.id),
      );
      if (publicCleanOk && hiddenCleanOk) {
        cleanRoomVerified = true;
        cleanRoomDiverged = false;
        evalRes = crEval;
        finalStage = crEval.stage;
      } else {
        cleanRoomVerified = false;
        cleanRoomDiverged = !publicCleanOk;
        evalRes = {
          ...crEval,
          vOk: 0,
          stage: crEval.blockedByBuild
            ? "build_fail"
            : crEval.checkPassed === false
              ? "build_ok_check_fail"
              : "check_ok_partial_goals",
        };
        finalStage = evalRes.stage;
        if (!hiddenCleanOk && publicCleanOk) {
          const fbMode = req.hiddenFeedback ?? "category";
          const anyThresholdFail = failedHidden.some((g) => {
            const chk = crEval.goalChecks.find((c) => c.goalId === g.id);
            return chk?.jobOutcome === "ok" && !chk.passed;
          });
          const category = anyThresholdFail ? "threshold_missed" : "hidden_check_failed";
          hiddenFeedbackSummary =
            fbMode === "binary"
              ? "Hidden verification failed."
              : `Hidden verification failed (category: ${category}).`;
          await dispatch({
            type: "idea.enqueued",
            runId,
            title: `Investigate clean-room hidden verification failure (${attemptId})`,
            body: `${hiddenFeedbackSummary} Ensure implementation generalizes beyond public checks without hardcoding or stubbing.`,
            priority: "urgent",
            payload: {
              mode: "goal",
              baseAttemptId: attemptId,
              forceBase: true,
              strategyTag: "clean_room_hidden_failure",
            },
            provenance: {
              producerKind: "system",
              producerId: "clean-room-gate",
              sourceAttemptId: attemptId,
            },
          }).catch(() => undefined);
        } else {
          const failedIds = failedPublic.map((g) => g.id);
          const reasonDesc = crEval.blockedByBuild
            ? "clean-room uncached build failed (possible stale build-cache contamination)"
            : crEval.checkPassed === false
              ? "clean-room uncached check gate failed"
              : `clean-room uncached regression on: ${failedIds.join(", ")}`;
          await dispatch({
            type: "idea.enqueued",
            runId,
            title: `Fix clean-room uncached divergence (${failedIds.join(", ") || "build"})`,
            body: `Attempt ${attemptId} passed under warm cache / carried-forward validation, but ${reasonDesc}. Fix the root cause so a clean uncached build passes all goals.`,
            priority: "urgent",
            payload: {
              mode: "goal",
              ...(failedIds.length ? { targetGoalIds: failedIds } : {}),
              baseAttemptId: attemptId,
              forceBase: true,
              strategyTag: "clean_room_divergence",
            },
            provenance: {
              producerKind: "system",
              producerId: "clean-room-gate",
              sourceAttemptId: attemptId,
            },
          }).catch(() => undefined);
        }
      }
    };

    if (continuation.stage === "goal_clean_room") {
      let locked: Awaited<ReturnType<typeof finalize>> | undefined;
      await withPromotionSweepLock(runId, async () => {
        await applyCleanRoomResult(jobResult);
        locked = await finalize();
      });
      return locked ?? (await finalize());
    }

    // stage === "goal_judge": evaluate incremental Judge result -> Reviewer -> Clean-Room -> judgeAndPromote
    const selSet = continuation.selectedGoalIds?.length
      ? new Set(continuation.selectedGoalIds)
      : null;
    const goalsToRun = selSet ? publicGoals.filter((g) => selSet.has(g.id)) : publicGoals;
    const effBuild = continuation.skipBuildByWatch ? "" : buildCmd;
    const effCheck = continuation.skipCheckByWatch ? "" : checkCmd;
    const rawEval = evaluateGoalSteps(
      { goals: goalsToRun, build: effBuild, check: effCheck, reviewPanel: req.reviewPanel },
      jobResult,
    );
    evalRes = {
      ...rawEval,
      ...(continuation.skipBuildByWatch && rawEval.buildPassed === undefined
        ? { buildPassed: true }
        : {}),
      ...(continuation.skipCheckByWatch && rawEval.checkPassed === undefined
        ? { checkPassed: true }
        : {}),
    };
    const postRun = st().runs[runId];
    if (
      jobResult.outcome === "crash_infra" ||
      jobResult.outcome === "cancelled" ||
      jobResult.outcome === "timeout" ||
      evalRes.stepAbortedOutcome !== undefined ||
      !postRun ||
      postRun.status !== "running" ||
      postRun.advisorsPaused
    ) {
      abortedOutcome =
        jobResult.outcome === "crash_infra" ||
        jobResult.outcome === "cancelled" ||
        jobResult.outcome === "timeout"
          ? jobResult.outcome
          : (evalRes.stepAbortedOutcome ?? jobResult.outcome);
      abortReason = jobResult.error ?? `Re-attached goal job ended with ${abortedOutcome}`;
      return await finalize();
    }

    const canCarry = !evalRes.blockedByBuild && evalRes.checkPassed !== false;
    carriedForwardGoalIds = canCarry ? [...(continuation.carriedForwardGoalIds ?? [])] : [];
    const carriedSet = new Set(carriedForwardGoalIds);
    const checkById = new Map(evalRes.goalChecks.map((c) => [c.goalId, c]));
    finalGoalChecks = publicGoals.map((g) => {
      const ran = checkById.get(g.id);
      if (ran) return ran;
      if (carriedSet.has(g.id)) {
        const cfAtt = continuation.carriedFromByGoal?.[g.id];
        return {
          goalId: g.id,
          command: g.run.slice(0, 200),
          jobOutcome: "ok" as const,
          passed: true,
          ...(g.metric ? { metric: g.metric } : {}),
          ...(g.op ? { op: g.op } : {}),
          ...(g.value !== undefined ? { target: g.value } : {}),
          detail: "Carried forward (unaffected by diff)",
          carriedForward: true,
          ...(cfAtt ? { carriedFromAttemptId: cfAtt } : {}),
        };
      }
      return {
        goalId: g.id,
        command: g.run.slice(0, 200),
        jobOutcome: "skipped" as const,
        passed: false,
        notTargeted: true,
        ...(g.metric ? { metric: g.metric } : {}),
        ...(g.op ? { op: g.op } : {}),
        ...(g.value !== undefined ? { target: g.value } : {}),
        detail: "Not targeted in this attempt",
      };
    });
    finalPassedGoalIds = M.canonicalizeGoalMask([
      ...evalRes.passedGoalIds,
      ...carriedForwardGoalIds,
    ]);
    const passedSet = new Set(finalPassedGoalIds);
    const allPublicMet =
      !evalRes.blockedByBuild &&
      evalRes.checkPassed !== false &&
      (publicGoals.length > 0 || hiddenGoals.length > 0) &&
      publicGoals.every((g) => isReviewOnlyGoal(g) || passedSet.has(g.id));

    if (allPublicMet && reviewRequired) {
      const revRun = st().runs[runId];
      if (revRun?.status !== "running" || revRun.advisorsPaused) {
        abortedOutcome = revRun?.status !== "running" ? "cancelled" : "crash_infra";
        abortReason = "Run stopped or advisors paused before reviewer";
        return await finalize();
      }
      const dl = now() + M.resolveBreakerConfig(revRun.config).auditTimeoutMs;
      const ef = { kind: "trigger_advisor" as const, runId, role: "reviewer" as const };
      const e2 = { targetId: attemptId, reason: "goal_review_panel", deadlineAt: dl };
      const out = deps.onAdvisor ? await deps.onAdvisor({ ...ef, ...e2 }, st()) : null;
      if (out) {
        await dispatch({
          type: "advisor.completed",
          runId,
          role: "reviewer",
          targetId: attemptId,
          ...out,
        });
        if (deps.onRecordAdvisor) {
          await Promise.resolve(
            deps.onRecordAdvisor({
              runId,
              role: "reviewer",
              targetId: attemptId,
              reason: "goal_review_panel",
              finding: out.finding,
              directives: out.directives,
            }),
          ).catch(() => undefined);
        }
      }
      reviewFindingSummary = out?.finding?.summary?.trim() || undefined;
      const revOk = isReviewerFindingApproved(out?.finding);
      reviewStatus = out ? (revOk ? "passed" : "failed") : "pending";
      if (!revOk) {
        reviewerBlockedBeforeCleanRoom = true;
        finalStage = "all_det_pass";
      }
    } else if (reviewRequired) {
      reviewStatus = "skipped";
    }

    if (allPublicMet && !reviewerBlockedBeforeCleanRoom) {
      let locked: Awaited<ReturnType<typeof finalize>> | undefined;
      await withPromotionSweepLock(runId, async () => {
        const sweepRun = st().runs[runId];
        if (
          sweepRun?.status !== "running" ||
          sweepRun.advisorsPaused ||
          sweepRun.championAttemptId !== undefined
        ) {
          locked = await finalize();
          return;
        }
        const allSteps = buildGoalStepSpecs({ build: buildCmd, check: checkCmd, goals: req.goals });
        const crSingle =
          req.goals.length === 1 && !buildCmd && !checkCmd ? req.goals[0] : undefined;
        const crContinuation: M.JobEvalContinuation = {
          stage: "goal_clean_room",
          attemptId,
          laneId,
          commitRef,
          ...(continuation.baseCommitRef ? { baseCommitRef: continuation.baseCommitRef } : {}),
          ...(continuation.judgeDigest ? { judgeDigest: continuation.judgeDigest } : {}),
          ...(continuation.campaignRevision !== undefined
            ? { campaignRevision: continuation.campaignRevision }
            : {}),
          ...(continuation.judgeEpoch !== undefined ? { judgeEpoch: continuation.judgeEpoch } : {}),
          ...(reviewStatus ? { reviewStatus } : {}),
          ...(reviewFindingSummary ? { reviewFindingSummary } : {}),
        };
        const crJob: JobIn = {
          runId,
          attemptId,
          laneId,
          deviceIds: req.deviceIds ?? [],
          ...(crSingle ? { goalId: crSingle.id } : {}),
          ...(publicGoals.length ? { goalIds: publicGoals.map((g) => g.id) } : {}),
          kind: "experiment",
          commitRef,
          executionRole: "clean_room",
          cleanRoom: true,
          cacheMounts: [],
          evalContinuation: crContinuation,
          ...(req.resourceLease ? { resourceLease: req.resourceLease } : {}),
        };
        const crCtx: JobRunContext = {
          snapshotDir: req.snapshotDir,
          commitRef,
          role: "goal_check",
          executionRole: "clean_room",
          cleanRoom: true,
          includeHidden: true,
          steps: allSteps,
          ...(req.resourceLease ? { resourceLease: req.resourceLease } : {}),
          ...(req.runtime ? { runtime: req.runtime } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
          ...(req.runSignal ? { runSignal: req.runSignal } : {}),
          ...(crSingle ? { goalId: crSingle.id, command: crSingle.run } : {}),
        };
        const crRes = await execJob(crJob, machineId, crCtx);
        await applyCleanRoomResult(crRes);
        locked = await finalize();
      });
      if (locked) return locked;
    } else if (!reviewerBlockedBeforeCleanRoom) {
      finalStage = evalRes.blockedByBuild
        ? "build_fail"
        : evalRes.checkPassed === false
          ? "build_ok_check_fail"
          : "check_ok_partial_goals";
    }
    return await finalize();
  }

  return {
    dispatch,
    runHillClimbAttempt,
    rejudgeAttempt,
    executeRejudgeJob,
    runGoalAttempt,
    completeReattachedGoalJob,
    runResearchLane,
    runResearchSynthesis,
    runResearchSession,
  };
}
