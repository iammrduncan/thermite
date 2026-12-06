import fs from "node:fs/promises";
import path from "node:path";
import { isPathBlockedByRuntime } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import type { ActorRef } from "@thermite/core/policy";
import type { ControlRecord } from "../record/index.ts";
import {
  commitTrialChanges,
  isInsideRoot,
  matchesEditablePaths,
  type WorktreeManager,
} from "../walls/index.ts";
import {
  type GoalCheckOutcome,
  type JudgeEvalExtras,
  type ResearchVerdictDetails,
  STATISTICAL_JUDGE_ID,
} from "./judge.ts";
import * as Res from "./research.ts";
import type { ScoreDirection } from "./stats.ts";

type R<T> = Readonly<T>;
type Strs = readonly string[];
type Obj = Record<string, unknown>;
export type BlockOrder = "AB" | "BA";
export type ThresholdOp = "<" | "<=" | ">" | ">=" | "==";
type Role = "baseline" | "candidate" | "held_out" | "goal_check" | "rejudge";
type JC1 = { snapshotDir?: string; worktreeDir?: string; commitRef?: string; role?: Role };
type JC2 = { blockOrder?: BlockOrder; blockIndex?: number; goalId?: string; command?: string };
type JC3 = {
  caseName?: string;
  rejudgeOf?: string;
  steps?: readonly M.JobStepSpec[];
  runtime?: M.CampaignRuntimeSpec;
};
export type JobRunContext = R<JC1 & JC2 & JC3>;
type JR1 = { outcome: M.JobOutcome; errorHash?: string; error?: string; metrics?: M.MetricSamples };
type JR2 = {
  artifactsDigest?: string;
  passed?: boolean;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly M.JobStepResult[];
};
export type JobRunResult = R<JR1 & JR2>;
export type JobRunner = (job: M.JobSpec, ctx: JobRunContext) => Promise<JobRunResult>;
export type AdvisorEffect = Extract<M.Effect, { readonly kind: "trigger_advisor" }>;
type AdvOut = { finding?: M.AuditFinding; directives?: readonly M.ScopedDirective[] };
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
    if (entry.laneId && entry.role !== "advisor") {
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

  async steer(input: SteerRunInput): Promise<SteerRunResult> {
    if (input.runStatus === "completed" || input.runStatus === "closed") {
      throw new ThermiteError(
        "CONFLICT",
        `Run "${input.runId}" is ${input.runStatus} and cannot receive steering input.`,
      );
    }
    for (const lid of input.knownLaneIds ?? []) this.#rememberLane(input.runId, lid);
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
      const targets = activeAll.filter((s) => s.laneId === targetLane);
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

    // "All lanes" broadcast: steer every active non-advisor lane live and queue 1 turn for idle lanes.
    const activeLanes = activeAll.filter((s) => s.role !== "advisor");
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
type D4 = { actor?: ActorRef; now?: () => number; judgeId?: string; runSignal?: AbortSignal };
type TurnSigFn = (runId: string, laneId?: string) => AbortSignal | undefined;
type D5 = {
  getTurnSignal?: TurnSigFn;
  onTurnDone?: (runId: string, laneId?: string, signal?: AbortSignal) => void;
  steering?: RunSteeringRegistry;
  effectsManagedByRecord?: boolean;
  awaitPendingAudit?: (runId: string, attemptId: string) => Promise<void>;
};
type D6 = {
  kbToolsForRole?: EngineKbToolsFn;
  kbBriefForRole?: EngineKbBriefFn;
  onRecordVerdict?: (input: RecordVerdictHookInput) => Promise<void> | void;
  onRecordAdvisor?: (input: RecordAdvisorHookInput) => Promise<void> | void;
  onRecordResearch?: (input: RecordResearchHookInput) => Promise<void> | void;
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
  };
type MS1 = { snapshotDir: string; direction?: ScoreDirection; minEffect?: number };
type MSpec = MS1 & {
  blocks?: number;
  heldOutCases?: Strs;
  guards?: readonly M.GuardMetric[];
  secondaryMetrics?: readonly M.MetricSpec[];
  tertiaryMetrics?: readonly M.MetricSpec[];
  runtime?: M.CampaignRuntimeSpec;
};
export type HillClimbAttemptRequest = R<TrialBase & MSpec>;
type RJ1 = { runId: string; attemptId: string; reason: string; baselineCommitRef?: string };
export type RejudgeAttemptRequest = R<
  RJ1 & MSpec & EpochProv & { actor?: ActorRef; judgeId?: string }
>;
type GC1 = { id: string; run: string; metric?: string; op?: ThresholdOp };
export type GoalCheckSpec = R<GC1 & { value?: number; review?: boolean }>;
type GA1 = {
  snapshotDir?: string;
  goals: readonly GoalCheckSpec[];
  reviewPanel?: boolean;
  build?: string;
  check?: string;
};
export type GoalAttemptRequest = R<TrialBase & GA1>;
type RP1 = { hypothesisId: string; decision: M.ResearchDecision; certainty: M.Certainty };
type RP2 = { summary: string; citations?: readonly Res.ResearchCitation[] };
export type ResearchRoundPlan = R<RP1 & RP2>;
type RS1 = { runId: string; topic: string; questions: Strs; seeds: Strs; instructions: string };
type RS2 = { prompt: string; rounds: readonly ResearchRoundPlan[] };
type RS3 = { fetchOptions?: Res.FetchSeedsOptions; attemptId?: string; laneId?: string };
export type ResearchSessionRequest = R<RS1 & RS2 & RS3 & { judgeId?: string }>;
type M1 = { runId: string; attemptId: string; laneId: string; machineId: string; deviceIds: Strs };
type MeasureOpts = M1 & MSpec & { baselineRef: string; candidateRef: string; rejudgeOf?: string };
type TR1 = MR1 & { sid: string; instr: string; prompt: string; ws?: string };
type Sigs = { turnSignal?: AbortSignal; runSignal?: AbortSignal };
type TurnReq = TR1 & Sigs & { tools: readonly P.HarnessTool[] };
type JobIn = Omit<M.JobSpec, "jobId" | "deadlineAt">;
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

export function assertDevicesDrained(state: M.ControlState, machineId: string, deviceIds: Strs) {
  const m = state.machines[machineId];
  if (!M.isMachineEligible(m)) throw conflict(`Machine "${machineId}" is not eligible`);
  for (const id of deviceIds.length ? deviceIds : m.telemetry.map((t) => t.id)) {
    const tel = m.telemetry.find((t) => t.id === id);
    if (tel && tel.drained === false)
      throw conflict(`Device "${id}" on "${machineId}" not drained`);
  }
}
export function scheduleInterleavedBlocks(count: number): BlockOrder[] {
  if (!Number.isInteger(count) || count < 1)
    throw new ThermiteError("VALIDATION_ERROR", `Block count must be positive: ${count}`);
  return Array.from({ length: count }, (_, i) => (i % 2 === 0 ? "AB" : "BA"));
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
  if (!dirs.length) return editablePaths === undefined ? base : out;
  const rows = dirs.map((d) => {
    const ps = [d.pathPattern && `path=${d.pathPattern}`, d.condition && `when=${d.condition}`];
    const sc = ps.filter(Boolean).join(", ");
    return `- [${d.kind.toUpperCase()}${sc ? ` (${sc})` : ""}] ${d.instruction}`;
  });
  return `${out}\n\nActive Directives:\n${rows.join("\n")}`;
}
export function evaluateThreshold(actual: number, op: ThresholdOp, expected: number): boolean {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (op === "<") return actual < expected;
  if (op === "<=") return actual <= expected;
  if (op === ">") return actual > expected;
  return op === ">=" ? actual >= expected : actual === expected;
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

export function buildZoneTools(
  z: P.Zone,
  editablePaths: Strs = ["**"],
  manifest?: RuntimeManifestRef,
): P.HarnessTool[] {
  const [p, pc, ed] = [["path"], ["path", "content"], ["path", "old_text", "new_text"]];
  const allowedDesc = editablePaths.length ? editablePaths.join(", ") : "(none)";
  const wr: P.HarnessTool["execute"] = async (i) => {
    const fp = str(of(i).path);
    await assertEditableToolPath(z.workspaceDir, fp, editablePaths, manifest);
    await z.writeFile(fp, str(of(i).content));
    return `wrote ${fp}`;
  };
  const edFn: P.HarnessTool["execute"] = async (i) => {
    const o = of(i);
    const fp = str(o.path);
    await assertEditableToolPath(z.workspaceDir, fp, editablePaths, manifest);
    return { replacements: await z.editFile(fp, str(o.old_text), str(o.new_text)) };
  };
  const ls: P.HarnessTool["execute"] = (i) => z.listFiles(str(of(i)?.path) || ".");
  const defs: ToolDef[] = [
    ["read_file", "Read worktree file.", p, p, false, (i) => z.readFile(str(of(i).path))],
    [
      "write_file",
      `Write worktree file (allowed editable_paths: ${allowedDesc}).`,
      pc,
      pc,
      true,
      wr,
    ],
    [
      "edit_file",
      `Edit worktree file (allowed editable_paths: ${allowedDesc}).`,
      ed,
      ed,
      true,
      edFn,
    ],
    ["list_files", "List worktree files.", p, [], false, ls],
  ];
  if (z.exec) {
    const ex = z.exec;
    const sh: P.HarnessTool["execute"] = (i, c) =>
      ex(["sh", "-c", str(of(i).command)], { signal: c.signal });
    defs.push([
      "bash",
      `Run jailed command (only modify files matching editable_paths: ${allowedDesc}).`,
      ["command"],
      ["command"],
      true,
      sh,
    ]);
  }
  return defs.map(mkTool);
}
function buildResearchTools(sources: readonly Res.ArchivedSource[], out: Res.ResearchCitation[]) {
  const byId = new Map(sources.map((s) => [s.sourceId, s]));
  const [sid, ck, cr] = [["sourceId"], ["sourceId", "quote", "claim"], ["sourceId", "quote"]];
  const read: P.HarnessTool["execute"] = async (i) => {
    const s = byId.get(str(of(i).sourceId));
    if (!s) throw new ThermiteError("NOT_FOUND", `Unknown sourceId: ${str(of(i).sourceId)}`);
    return s.text;
  };
  const cite: P.HarnessTool["execute"] = async (i) => {
    const o = of(i);
    const claim = typeof o.claim === "string" ? o.claim : undefined;
    const c: Res.ResearchCitation = { sourceId: str(o.sourceId), quote: str(o.quote), claim };
    out.push(c);
    const s = byId.get(c.sourceId);
    return { verified: Boolean(s && Res.verifyQuote(s.text, c.quote)) };
  };
  const list = async () => sources.map(({ sourceId, title, url }) => ({ sourceId, title, url }));
  const defs: ToolDef[] = [
    ["list_sources", "List archived sources.", [], [], false, list],
    ["read_source", "Read archived source.", sid, sid, false, read],
    ["record_citation", "Record verbatim quote.", ck, cr, true, cite],
  ];
  return defs.map(mkTool);
}
const RESERVED_METRIC_KEYS = new Set([
  "primary",
  "heldOutOk",
  "direction_max",
  "min_effect",
  "looks",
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
function packMetrics(
  b: number[],
  c: number[],
  heldOutOk: number,
  o: R<MS1>,
  baseExtras?: R<Record<string, number>>,
  candExtras?: R<Record<string, number>>,
) {
  const baselineMetrics: Record<string, number> = { ...baseExtras, primary: avg(b) };
  const candidateMetrics: Record<string, number> = { ...candExtras, primary: avg(c), heldOutOk };
  if (o.direction === "max") candidateMetrics.direction_max = 1;
  if (o.minEffect !== undefined) candidateMetrics.min_effect = o.minEffect;
  for (let i = 0; i < b.length; i += 1) baselineMetrics[`b_${i}`] = b[i] ?? 0;
  for (let i = 0; i < c.length; i += 1) candidateMetrics[`c_${i}`] = c[i] ?? 0;
  return { baselineMetrics, candidateMetrics };
}

export function createCampaignEngine(deps: CampaignEngineDeps) {
  const [now, actor] = [deps.now ?? (() => Date.now()), deps.actor ?? ENGINE_ACTOR];
  const defJudge = deps.judgeId ?? STATISTICAL_JUDGE_ID;
  const st = () => deps.record.getState();
  let jobSeq = 0;

  async function dispatch(event: M.DomainEvent, depth = 0): Promise<M.ReduceResult> {
    const res = await deps.record.dispatch(event);
    if (deps.effectsManagedByRecord) return res;
    for (const ef of res.effects) {
      if (ef.kind === "persist_pg")
        for (const s of ef.events) await deps.pluginHost.emitEvent(s.event);
      else if (ef.kind === "sync_git" && deps.onGitSync) {
        await deps.onGitSync(ef, st());
      } else if (ef.kind === "trigger_advisor" && deps.onAdvisor && depth < 3) {
        const advRun = st().runs[ef.runId];
        if (advRun?.status !== "running" || advRun.advisorsPaused) continue;
        const out = await deps.onAdvisor(ef, st());
        if (!out) continue;
        const { runId, role, targetId } = ef;
        await dispatch({ type: "advisor.completed", runId, role, targetId, ...out }, depth + 1);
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
  async function runTurn(t: TurnReq) {
    const { config, provenance } = await resolveModel(t);
    const { model, provider, credentials, onCredentials, limits } = config;
    const turnSig = t.turnSignal ?? deps.getTurnSignal?.(t.runId, t.laneId);
    const outerSig = t.runSignal ?? deps.runSignal;
    const sig = outerSig && turnSig ? AbortSignal.any([outerSig, turnSig]) : (outerSig ?? turnSig);
    const sw = (e?: TurnEndEvent) =>
      Boolean(turnSig?.aborted && !outerSig?.aborted && e?.stopReason !== "end_turn");
    const oc = onCredentials ? { onCredentials } : {};
    const s1 = {
      sessionId: t.sid,
      role: t.role,
      ...(t.laneId !== undefined ? { laneId: t.laneId } : {}),
      ...(t.attemptId !== undefined ? { attemptId: t.attemptId } : {}),
      model,
      provider,
      credentials,
      ...oc,
    };
    const events: P.HarnessEvent[] = [];
    let text = "";
    let turnEnd: TurnEndEvent | undefined;
    let session: P.HarnessSession | null = null;
    let thrown: unknown;
    let hasThrown = false;
    const consumedSteers: PendingSteer[] = [];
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
        const instr = appendPendingSteers(t.instr, queuedSteers);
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
          const to = sig ? { limits, signal: sig } : { limits };
          for await (const ev of session.runTurn(t.prompt, to)) {
            events.push(ev);
            if (ev.type === "text_delta") text += ev.delta;
            else if (ev.type === "turn_end") turnEnd = ev;
          }
        }
      }
    } catch (err) {
      if (!sw(turnEnd)) {
        thrown = err;
        hasThrown = true;
      }
    } finally {
      sig?.removeEventListener("abort", onAbort);
      if (session) {
        deps.steering?.unregisterSession(t.runId, session.sessionId);
        await session.close();
      }
      if (
        consumedSteers.length > 0 &&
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
    return { events, text, turnEnd, provenance, usage, abortedBySwitch: sw(turnEnd) };
  }
  async function execJob(spec: JobIn, machineId: string, ctx: JobRunContext) {
    let jobId = `job:${spec.runId}:${++jobSeq}`;
    while (st().jobs[jobId]) {
      jobId = `job:${spec.runId}:${++jobSeq}`;
    }
    const timeoutMs =
      st().runs[spec.runId]?.config.defaultJobTimeoutMs ??
      M.DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
    const deadlineAt = now() + timeoutMs;
    const dispRes = await dispatch({
      type: "job.dispatched",
      jobId,
      machineId,
      ...spec,
      deadlineAt,
    });
    const dispEf = dispRes.effects.find((ef): ef is DispEf => ef.kind === "dispatch_job");
    const dispatchedJobId = dispEf?.job.jobId;
    if (!dispatchedJobId || !dispRes.state.jobs[dispatchedJobId]) {
      const m = dispRes.state.machines[machineId];
      const reason = !dispRes.state.runs[spec.runId]
        ? `Run "${spec.runId}" is not available for job dispatch`
        : !m
          ? `Machine "${machineId}" is not enrolled`
          : m.degraded
            ? `Machine "${machineId}" is degraded`
            : !m.wallPassed
              ? `Machine "${machineId}" wall self-test has not passed`
              : m.status !== "online"
                ? `Machine "${machineId}" is ${m.status}`
                : `Job "${jobId}" dispatch rejected`;
      return { outcome: "crash_infra" as const, passed: false, error: reason };
    }
    const base = { type: "job.finished" as const, jobId, machineId, runId: spec.runId };
    let res: JobRunResult;
    try {
      res = await deps.runJob({ ...spec, jobId, deadlineAt }, ctx);
    } catch (err) {
      if (st().jobs[jobId]?.status !== "finished") {
        await dispatch({ ...base, outcome: "cancelled" });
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
      stepResults,
    } = res;
    const error = M.sanitizeJobError(res.error);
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
      });
    }
    return error !== undefined ? { ...res, error } : res;
  }
  async function runWorkerTrial(req: TrialBase & { snapshotDir?: string }) {
    const { runId, laneId, attemptId, repoId, baseRef, parentId, editablePaths } = req;
    const run = requireActiveRun(runId, laneId);
    const wtReq = { repoId, trialId: attemptId, ref: baseRef };
    const wt = await deps.worktrees.createTrialWorktree(wtReq);
    let turn: Awaited<ReturnType<typeof runTurn>> | undefined;
    let usageAccounted = false;
    try {
      if (req.snapshotDir) {
        const [wtR, snapR] = [await real(wt.worktreeDir), await real(req.snapshotDir)];
        if (isInsideRoot(wtR, snapR) || isInsideRoot(snapR, wtR))
          throw new ThermiteError("FORBIDDEN", "Judge snapshot overlaps worker worktree");
      }
      const allowedPaths = editablePaths ?? ["**"];
      const runtimeManifest = req.runtime ? { runtime: req.runtime } : undefined;
      const scratchDir = path.join(deps.scratchRoot, `${runId}-${attemptId}`);
      const limits = { memoryMb: 512, diskMb: 256, timeoutMs: 30_000 };
      const zSpec = { runId, laneId, workspaceDir: wt.worktreeDir, scratchDir, limits };
      const zone = await deps.wall.createZone(zSpec);
      try {
        const kbCtx: EngineKbContext = { run, role: "worker", laneId, attemptId };
        const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
        const kbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
        const baseInstr = buildTurnInstructions(req.instructions, run, laneId, now(), allowedPaths);
        const instr = kbBrief ? `${baseInstr.trimEnd()}\n\n${kbBrief}` : baseInstr;
        const t1 = { runId, attemptId, laneId, sid: safeSid(runId, attemptId) };
        const t2 = { role: "worker" as const, instr, prompt: req.prompt };
        const t3 = {
          tools: [...buildZoneTools(zone, allowedPaths, runtimeManifest), ...kbTools],
          ws: zone.workspaceDir,
        };
        turn = await runTurn({
          ...t1,
          ...t2,
          ...t3,
          turnSignal: req.turnSignal,
          runSignal: req.runSignal,
          ...(req.specOverride ? { specOverride: req.specOverride } : {}),
        });
      } finally {
        await zone.destroy();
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
        await wt.destroy();
        return { abortedBySwitch: true as const, harnessEvents: turn.events };
      }
      if (turn.turnEnd?.stopReason === "error" || turn.turnEnd?.stopReason === "cancelled") {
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
          turn.turnEnd.error
            ? `Model turn failed: ${turn.turnEnd.error}`
            : `Model turn stopped (${turn.turnEnd.stopReason})`,
          { model: turn.provenance },
        );
      }
      const msg = req.commitMessage ?? `Attempt ${attemptId}`;
      const cOpts = {
        editablePaths: allowedPaths,
        message: msg,
        ...(runtimeManifest ? { manifest: runtimeManifest } : {}),
      };
      const commit = await commitTrialChanges(wt.worktreeDir, cOpts);
      const summary = turn.text.trim() || `Submitted ${attemptId}`;
      const sub = { type: "attempt.submitted" as const, runId, laneId, attemptId, parentId };
      const uOpt = turn.usage && turn.usage.calls > 0 ? { usage: turn.usage } : {};
      usageAccounted = true;
      await dispatch({
        ...sub,
        commitRef: commit.commitRef,
        summary,
        model: turn.provenance,
        ...uOpt,
        ...(req.campaignRevision !== undefined ? { campaignRevision: req.campaignRevision } : {}),
        ...(req.judgeEpoch !== undefined ? { judgeEpoch: req.judgeEpoch } : {}),
      });
      return { abortedBySwitch: false as const, wt, turn, commit };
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
  ) {
    const { verdict, judgePlugin, judgeVersion } = await j.evaluate(ctx);
    const { runId, attemptId, rejudgeOf } = ctx;
    const jEv = { type: "attempt.judged" as const, runId, attemptId, verdict, judgePlugin };
    await dispatch({
      ...jEv,
      judgeVersion,
      rejudgeOf,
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
    const att = st().attempts[attemptId];
    const held = att?.status === "held" || att?.pendingNeedId !== undefined;
    const wantPromote = !rejudgeOf && Boolean(on && verdict.outcome === on && !held);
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
  async function measureInterleaved(opts: MeasureOpts) {
    const { runId, attemptId, laneId, machineId, deviceIds, snapshotDir, rejudgeOf } = opts;
    const schedule = scheduleInterleavedBlocks(opts.blocks ?? 4);
    const [bVals, cVals]: [number[], number[]] = [[], []];
    const baseExtraBuckets = new Map<string, number[]>();
    const candExtraBuckets = new Map<string, number[]>();
    let runtimeImageDigest: string | undefined;
    let runtimeCacheHit: boolean | undefined;
    const jBase = { runId, attemptId, laneId, deviceIds, kind: "measure" as const, rejudgeOf };
    for (let i = 0; i < schedule.length; i += 1) {
      const blockOrder = schedule[i] ?? "AB";
      const legs: readonly ("baseline" | "candidate")[] =
        blockOrder === "AB" ? ["baseline", "candidate"] : ["candidate", "baseline"];
      for (const role of legs) {
        assertDevicesDrained(st(), machineId, deviceIds);
        const commitRef = role === "baseline" ? opts.baselineRef : opts.candidateRef;
        const c = {
          snapshotDir,
          commitRef,
          blockOrder,
          blockIndex: i,
          role,
          rejudgeOf,
          ...(opts.runtime ? { runtime: opts.runtime } : {}),
        };
        const res = await execJob({ ...jBase, commitRef }, machineId, c);
        if (res.runtimeImageDigest !== undefined) {
          runtimeImageDigest = res.runtimeImageDigest;
          if (res.runtimeCacheHit !== undefined) runtimeCacheHit = res.runtimeCacheHit;
        }
        if (res.outcome !== "ok" || res.metrics?.primary === undefined)
          return { ok: false as const, schedule, outcome: res.outcome };
        (role === "baseline" ? bVals : cVals).push(res.metrics.primary);
        if (res.metrics.extra) {
          const buckets = role === "baseline" ? baseExtraBuckets : candExtraBuckets;
          for (const [k, v] of Object.entries(res.metrics.extra)) {
            if (typeof v !== "number" || !Number.isFinite(v)) continue;
            const list = buckets.get(k);
            if (list) list.push(v);
            else buckets.set(k, [v]);
          }
        }
      }
    }
    let heldOutOk = 1;
    for (const caseName of opts.heldOutCases ?? []) {
      const commitRef = opts.candidateRef;
      const c = {
        snapshotDir,
        commitRef,
        role: "held_out" as const,
        caseName,
        rejudgeOf,
        ...(opts.runtime ? { runtime: opts.runtime } : {}),
      };
      const h = await execJob({ ...jBase, commitRef }, machineId, c);
      if (h.runtimeImageDigest !== undefined) {
        runtimeImageDigest = h.runtimeImageDigest;
        if (h.runtimeCacheHit !== undefined) runtimeCacheHit = h.runtimeCacheHit;
      }
      if (h.outcome !== "ok" || h.passed === false) heldOutOk = 0;
    }
    const packed = packMetrics(
      bVals,
      cVals,
      heldOutOk,
      opts,
      avgBuckets(baseExtraBuckets),
      avgBuckets(candExtraBuckets),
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
  const switchedBase = (attemptId: string, harnessEvents: P.HarnessEvent[]) => {
    const a = { attemptId, commitRef: "", promoted: false, held: false };
    return { ...a, abortedBySwitch: true as const, harnessEvents, changedFiles: [] as string[] };
  };
  const doneTail = (ev: P.HarnessEvent[], changedFiles: string[]) => ({
    abortedBySwitch: false as const,
    harnessEvents: ev,
    changedFiles,
  });
  async function runHillClimbAttempt(req: HillClimbAttemptRequest) {
    const [judge, deviceIds] = [requireJudge(req.judgeId), req.deviceIds ?? []];
    assertDevicesDrained(st(), req.machineId, deviceIds);
    const trial = await runWorkerTrial(req);
    if (trial.abortedBySwitch) {
      const sb = switchedBase(req.attemptId, trial.harnessEvents);
      return {
        ...sb,
        blockSchedule: [] as BlockOrder[],
        verdict: undefined as M.Verdict | undefined,
      };
    }
    const { wt, turn, commit } = trial;
    try {
      const mIn = { ...req, deviceIds, baselineRef: wt.baseCommit, candidateRef: commit.commitRef };
      const meas = await measureInterleaved(mIn);
      const { attemptId, runId } = req;
      const b1 = { attemptId, commitRef: commit.commitRef, blockSchedule: meas.schedule };
      const tail = doneTail(turn.events, commit.changedFiles);
      if (!meas.ok) {
        const f = { verdict: undefined as M.Verdict | undefined, promoted: false, held: false };
        return { ...b1, ...f, jobOutcome: meas.outcome, ...tail };
      }
      const j1 = { runId, attemptId, mode: "hill_climb" as const };
      const j2 = { baselineMetrics: meas.baselineMetrics, candidateMetrics: meas.candidateMetrics };
      const j3: JudgeEvalExtras = {
        ...(req.guards?.length ? { guards: req.guards } : {}),
        ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
        ...(req.tertiaryMetrics?.length ? { tertiaryMetrics: req.tertiaryMetrics } : {}),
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
          ...(meas.runtimeImageDigest !== undefined
            ? { runtimeImageDigest: meas.runtimeImageDigest }
            : {}),
          ...(meas.runtimeCacheHit !== undefined ? { runtimeCacheHit: meas.runtimeCacheHit } : {}),
        },
      );
      return { ...b1, ...res, ...tail };
    } finally {
      await wt.destroy();
    }
  }
  async function rejudgeAttempt(req: RejudgeAttemptRequest) {
    const [judge, { runId, attemptId, reason }] = [requireJudge(req.judgeId), req];
    const prev = st().attempts[attemptId];
    if (!prev || prev.runId !== runId)
      throw new ThermiteError("NOT_FOUND", `Attempt "${attemptId}" not found`);
    const targetM = M.selectEligibleMachine(st());
    if (!targetM) throw conflict("No eligible machine to run rejudge job");
    assertDevicesDrained(
      st(),
      targetM.machineId,
      targetM.devices.map((d) => d.id),
    );
    const rEv = { type: "attempt.rejudge_requested" as const, runId, attemptId, reason };
    const res = await dispatch({ ...rEv, actor: req.actor ?? actor });
    const disp = res.effects.find((e): e is DispEf => e.kind === "dispatch_job");
    if (!disp) throw conflict("No eligible machine to run rejudge job");
    const { machineId, job } = disp;
    const fin = { type: "job.finished" as const, jobId: job.jobId, machineId, runId };
    let meas: Awaited<ReturnType<typeof measureInterleaved>>;
    try {
      assertDevicesDrained(st(), machineId, job.deviceIds);
      const pRef = prev.parentId ? st().attempts[prev.parentId]?.commitRef : undefined;
      const baselineRef = req.baselineCommitRef ?? pRef ?? prev.commitRef;
      const m1 = { ...req, laneId: prev.laneId, machineId, deviceIds: job.deviceIds };
      const m2 = { baselineRef, candidateRef: prev.commitRef, rejudgeOf: attemptId };
      meas = await measureInterleaved({ ...m1, ...m2 });
    } catch (err) {
      await dispatch({ ...fin, outcome: "cancelled" });
      throw err;
    }
    await dispatch({ ...fin, outcome: meas.ok ? "ok" : meas.outcome });
    if (!meas.ok) throw new ThermiteError("INTERNAL", `Rejudge failed: ${meas.outcome}`);
    const mode = st().runs[runId]?.mode ?? "hill_climb";
    const j1 = { runId, attemptId, mode, rejudgeOf: attemptId };
    const j2 = { baselineMetrics: meas.baselineMetrics, candidateMetrics: meas.candidateMetrics };
    const j3: JudgeEvalExtras = {
      ...(req.guards?.length ? { guards: req.guards } : {}),
      ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
      ...(req.tertiaryMetrics?.length ? { tertiaryMetrics: req.tertiaryMetrics } : {}),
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
      const buildCmd = req.build?.trim() || "";
      const checkCmd = req.check?.trim() || "";
      const steps: M.JobStepSpec[] = [
        ...(buildCmd
          ? [{ id: "build", kind: "build" as const, command: ["sh", "-c", buildCmd] }]
          : []),
        ...(checkCmd
          ? [{ id: "check", kind: "check" as const, command: ["sh", "-c", checkCmd] }]
          : []),
        ...goals.map((g) => ({
          id: g.id,
          kind: "goal" as const,
          command: ["sh", "-c", g.run],
          ...(g.metric ? { metric: g.metric } : {}),
        })),
      ];
      let res: JobRunResult;
      try {
        assertDevicesDrained(st(), machineId, job.deviceIds);
        res = await execJob(
          {
            runId,
            attemptId,
            laneId: prev.laneId,
            deviceIds: job.deviceIds,
            kind: "experiment",
            commitRef: prev.commitRef,
            rejudgeOf: attemptId,
          },
          machineId,
          {
            snapshotDir: req.snapshotDir,
            commitRef: prev.commitRef,
            role: "goal_check",
            rejudgeOf: attemptId,
            ...(steps.length ? { steps } : {}),
            ...(req.runtime ? { runtime: req.runtime } : {}),
          },
        );
      } catch (err) {
        if (st().jobs[job.jobId]?.status !== "finished") {
          await dispatch({ ...fin, outcome: "cancelled" });
        }
        throw err;
      }
      if (st().jobs[job.jobId]?.status !== "finished") {
        await dispatch({ ...fin, outcome: res.outcome === "ok" ? "ok" : res.outcome });
      }
      if (
        res.outcome === "crash_infra" ||
        res.outcome === "cancelled" ||
        res.outcome === "timeout"
      ) {
        throw new ThermiteError("INTERNAL", `Goal rejudge failed: ${res.outcome}`);
      }
      const vOk = res.outcome === "ok" && res.passed !== false ? 1 : 0;
      let tOk = 1;
      let primary: number | undefined;
      for (const g of goals) {
        if (g.metric && g.op && g.value !== undefined) {
          const val = res.metrics?.extra?.[g.metric] ?? res.metrics?.primary ?? Number.NaN;
          if (Number.isFinite(val)) primary = val;
          if (!evaluateThreshold(val, g.op, g.value)) tOk = 0;
        }
      }
      const cm: Record<string, number> = { verifiersPassed: vOk, thresholdsPassed: tOk };
      if (primary !== undefined) cm.primary = primary;
      const { verdict } = await judgeAndPromote(
        judge,
        { runId, attemptId, mode: "goal", rejudgeOf: attemptId, candidateMetrics: cm },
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
      assertDevicesDrained(st(), machineId, job.deviceIds);
      const pRef = prev.parentId ? st().attempts[prev.parentId]?.commitRef : undefined;
      const baselineRef = req.baselineCommitRef ?? pRef ?? prev.commitRef;
      const m1 = { ...req, laneId: prev.laneId, machineId, deviceIds: job.deviceIds };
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
    if (!meas.ok) throw new ThermiteError("INTERNAL", `Rejudge failed: ${meas.outcome}`);
    const j1 = { runId, attemptId, mode, rejudgeOf: attemptId };
    const j2 = { baselineMetrics: meas.baselineMetrics, candidateMetrics: meas.candidateMetrics };
    const j3: JudgeEvalExtras = {
      ...(req.guards?.length ? { guards: req.guards } : {}),
      ...(req.secondaryMetrics?.length ? { secondaryMetrics: req.secondaryMetrics } : {}),
      ...(req.tertiaryMetrics?.length ? { tertiaryMetrics: req.tertiaryMetrics } : {}),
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
    if (trial.abortedBySwitch)
      return {
        ...switchedBase(attemptId, trial.harnessEvents),
        verdict: { outcome: "invalid" as const, summary: "aborted_by_switch" },
      };
    const { wt, turn, commit } = trial;
    try {
      let [vOk, tOk, primary] = [1, 1, undefined as number | undefined];
      const goalChecks: GoalCheckOutcome[] = [];
      let abortedOutcome: M.JobOutcome | null = null;
      let runtimeImageDigest: string | undefined;
      let runtimeCacheHit: boolean | undefined;

      const preRun = st().runs[runId];
      if (
        preRun?.status !== "running" ||
        preRun.advisorsPaused ||
        !M.isMachineEligible(st().machines[machineId])
      ) {
        abortedOutcome = "crash_infra";
      } else {
        const buildCmd = req.build?.trim() || "";
        const checkCmd = req.check?.trim() || "";
        const steps: M.JobStepSpec[] = [
          ...(buildCmd
            ? [{ id: "build", kind: "build" as const, command: ["sh", "-c", buildCmd] }]
            : []),
          ...(checkCmd
            ? [{ id: "check", kind: "check" as const, command: ["sh", "-c", checkCmd] }]
            : []),
          ...req.goals.map((g) => ({
            id: g.id,
            kind: "goal" as const,
            command: ["sh", "-c", g.run],
            ...(g.metric ? { metric: g.metric } : {}),
          })),
        ];
        const singleGoalCompat =
          req.goals.length === 1 && !buildCmd && !checkCmd ? req.goals[0] : undefined;
        const j1 = {
          runId,
          attemptId,
          laneId,
          deviceIds: req.deviceIds ?? [],
          ...(singleGoalCompat ? { goalId: singleGoalCompat.id } : {}),
        };
        const j = { ...j1, kind: "experiment" as const, commitRef: commit.commitRef };
        const c1 = { snapshotDir, worktreeDir: wt.worktreeDir, commitRef: commit.commitRef };
        const c2 = {
          role: "goal_check" as const,
          steps,
          ...(req.runtime ? { runtime: req.runtime } : {}),
          ...(singleGoalCompat
            ? { goalId: singleGoalCompat.id, command: singleGoalCompat.run }
            : {}),
        };
        const res = await execJob(j, machineId, { ...c1, ...c2 });
        runtimeImageDigest = res.runtimeImageDigest;
        runtimeCacheHit = res.runtimeCacheHit;

        const stepResults = res.stepResults;
        if (stepResults?.length) {
          const buildStep = stepResults.find((sr) => sr.kind === "build");
          const checkStep = stepResults.find((sr) => sr.kind === "check");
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
          }
          for (const g of req.goals) {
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
                if (Number.isFinite(val)) [primary, actual] = [val, val];
                tPass = evaluateThreshold(val, g.op, g.value);
                if (!tPass) tOk = 0;
              }
              passed = vPass && tPass;
              const errText = M.sanitizeJobError(sr.error, 140);
              const hashTag = sr.errorHash
                ? ` (${errText && sr.errorHash.length > 16 ? sr.errorHash.slice(0, 12) : sr.errorHash})`
                : "";
              detail = !vPass
                ? (
                    sr.detail ?? `Step ${sr.outcome}${errText ? `: ${errText}` : ""}${hashTag}`
                  ).slice(0, 200)
                : !tPass
                  ? `${g.metric}=${actual ?? "missing"} failed ${g.op} ${g.value}`.slice(0, 200)
                  : undefined;
            }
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
            let [actual, tPass] = [undefined as number | undefined, true];
            if (g.metric && g.op && g.value !== undefined) {
              const val = res.metrics?.extra?.[g.metric] ?? res.metrics?.primary ?? Number.NaN;
              if (Number.isFinite(val)) [primary, actual] = [val, val];
              tPass = evaluateThreshold(val, g.op, g.value);
              if (!tPass) tOk = 0;
            }
            const passed = vPass && tPass;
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

        const postRun = st().runs[runId];
        const stepAborted = stepResults?.some(
          (sr) =>
            sr.outcome === "crash_infra" || sr.outcome === "cancelled" || sr.outcome === "timeout",
        );
        if (
          res.outcome === "crash_infra" ||
          res.outcome === "cancelled" ||
          res.outcome === "timeout" ||
          stepAborted ||
          !postRun ||
          postRun.status !== "running" ||
          postRun.advisorsPaused
        ) {
          abortedOutcome =
            res.outcome === "crash_infra" ||
            res.outcome === "cancelled" ||
            res.outcome === "timeout"
              ? res.outcome
              : stepAborted
                ? (stepResults?.find(
                    (sr) =>
                      sr.outcome === "crash_infra" ||
                      sr.outcome === "cancelled" ||
                      sr.outcome === "timeout",
                  )?.outcome as M.JobOutcome)
                : res.outcome;
        }
      }
      const tail = doneTail(turn.events, commit.changedFiles);
      if (abortedOutcome !== null) {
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
      const reviewReq = Boolean(req.reviewPanel || req.goals.some((g) => g.review));
      const cm: Record<string, number> = { verifiersPassed: vOk, thresholdsPassed: tOk };
      let reviewStatus: "passed" | "failed" | "pending" | undefined;
      if (reviewReq && vOk === 1 && tOk === 1) {
        const revRun = st().runs[runId];
        if (revRun?.status !== "running" || revRun.advisorsPaused) {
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
        const dl = now() + M.DEFAULT_BREAKER_CONFIG.auditTimeoutMs;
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
        const ok = out?.finding?.kind === "clean" || out?.finding?.kind === "note";
        reviewStatus = out ? (ok ? "passed" : "failed") : "pending";
        Object.assign(cm, { reviewRequired: 1, reviewPassed: +ok });
      } else if (reviewReq) {
        // Deterministic verifiers or thresholds already failed; skip the LLM review panel.
        reviewStatus = "pending";
        Object.assign(cm, { reviewRequired: 1, reviewPassed: 0 });
      }
      if (primary !== undefined) cm.primary = primary;
      const jCtx: JCtx & JudgeEvalExtras = {
        runId,
        attemptId,
        mode: "goal",
        candidateMetrics: cm,
        goalChecks,
        reviewRequired: reviewReq,
        ...(reviewStatus ? { reviewStatus } : {}),
      };
      const res = await judgeAndPromote(judge, jCtx, commit.commitRef, "pass", {
        campaignRevision: req.campaignRevision,
        judgeEpoch: req.judgeEpoch,
        judgeDigest: req.judgeDigest,
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
      });
      return { attemptId, commitRef: commit.commitRef, ...res, goalChecks, ...tail };
    } finally {
      await wt.destroy();
    }
  }
  async function runResearchSession(req: ResearchSessionRequest) {
    const judge = requireJudge(req.judgeId);
    const { runId, topic, questions, seeds, rounds } = req;
    const run = requireActiveRun(runId);
    const { archived, blocked } = await Res.fetchAndArchiveSeeds(seeds, req.fetchOptions);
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
    const baseInstr = buildTurnInstructions(req.instructions, run, laneId, now());
    const instr = kbBrief ? `${baseInstr.trimEnd()}\n\n${kbBrief}` : baseInstr;
    const t1 = { runId, attemptId: aid, laneId, sid: safeSid(runId, "research") };
    const t2 = { role: "research" as const, instr, prompt: req.prompt };
    const turn = await runTurn({
      ...t1,
      ...t2,
      tools: [...buildResearchTools(archived, collected), ...kbTools],
    });
    await dispatch({
      type: "attempt.submitted",
      runId,
      laneId,
      attemptId: aid,
      commitRef: "",
      summary: `Research synthesis: ${topic}`.slice(0, 200),
      model: turn.provenance,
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
  return {
    dispatch,
    runHillClimbAttempt,
    rejudgeAttempt,
    executeRejudgeJob,
    runGoalAttempt,
    runResearchSession,
  };
}
