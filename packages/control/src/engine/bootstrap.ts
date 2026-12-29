import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { CampaignRuntimeMountSchema } from "@thermite/core/api";
import {
  type CampaignManifest,
  CampaignRuntimeSchema,
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  isDefaultEditablePaths,
  isPathBlockedByRuntime,
  normalizeCampaignRuntime,
  normalizeEditablePath,
  normalizeEditablePaths,
  parseCampaignYaml,
  yamlFlowObj,
  yamlScalar,
} from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import { DEFAULT_AGENT_TRACE_TURN_MAX_BYTES, type LogLevel } from "@thermite/core/telemetry";
import type { ControlRecord } from "../record/index.ts";
import type { LogIngestWriter } from "../telemetry/index.ts";
import { matchesEditablePaths, type WorktreeManager } from "../walls/index.ts";
import {
  appendExtensionPrompt,
  type GetAgentExtensionApprovalsFn,
  type IsOfflineModeFn,
  resolveSessionAgentExtensions,
} from "./agent-extensions.ts";
import {
  aggregateModelUsage,
  type EngineKbBriefFn,
  type EngineKbToolsFn,
  type ModelConfigResolver,
} from "./scheduler.ts";

type R<T> = Readonly<T>;
type Obj = Record<string, unknown>;

const GUARD_OPS = new Set<M.GuardOp>(["<", "<=", ">", ">=", "=="]);
const DIRECTIONS = new Set<M.MetricDirection>(["min", "max"]);

export type BootstrapLogEntry = R<{
  id: number;
  subject: string;
  data: unknown;
  at: string;
}>;

export type BootstrapLogSnapshot = R<{
  runId: string;
  entries: readonly BootstrapLogEntry[];
}>;

export type BootstrapLogAppendInput = R<{
  subject?: string;
  data: unknown;
  at?: string;
}>;

export class BootstrapLogBuffer {
  readonly #maxPerRun: number;
  readonly #logs = new Map<string, BootstrapLogEntry[]>();
  #seq = 0;

  constructor(maxPerRun = 500) {
    this.#maxPerRun = Math.max(10, maxPerRun);
  }

  append(runId: string, entry: BootstrapLogAppendInput): BootstrapLogEntry {
    const subject = entry.subject ?? `t.run.${runId}.live.bootstrap`;
    const at = entry.at ?? new Date().toISOString();
    let list = this.#logs.get(runId);
    if (!list) {
      list = [];
      this.#logs.set(runId, list);
    }
    const prev = list.at(-1);
    if (
      prev &&
      prev.subject === subject &&
      isDeltaObj(prev.data) &&
      isDeltaObj(entry.data) &&
      prev.data.type === entry.data.type
    ) {
      const merged: BootstrapLogEntry = {
        ...prev,
        data: {
          ...prev.data,
          delta: `${prev.data.delta}${entry.data.delta}`,
        },
        at,
      };
      list[list.length - 1] = merged;
      return merged;
    }
    const next: BootstrapLogEntry = { id: ++this.#seq, subject, data: entry.data, at };
    list.push(next);
    if (list.length > this.#maxPerRun) {
      list.splice(0, list.length - this.#maxPerRun);
    }
    return next;
  }

  getLog(runId: string): BootstrapLogSnapshot {
    return { runId, entries: [...(this.#logs.get(runId) ?? [])] };
  }

  clear(runId: string): void {
    this.#logs.delete(runId);
  }
}

function isDeltaObj(v: unknown): v is { type: "reasoning_delta" | "text_delta"; delta: string } {
  if (!isObj(v)) return false;
  return (v.type === "reasoning_delta" || v.type === "text_delta") && typeof v.delta === "string";
}

export type BootstrapRepoSource = R<{
  repoId: string;
  src?: string;
  ref?: string;
  gitCredentialId?: string | null;
}>;

export type TeacherBootstrapDeps = R<{
  record: ControlRecord;
  pluginHost?: P.PluginHost;
  harness: P.HarnessPlugin;
  wall: P.WallPlugin;
  worktrees: WorktreeManager;
  resolveModel: ModelConfigResolver;
  scratchRoot: string;
  getCampaignYaml: (campaignId: string) => Promise<R<{
    yaml: string;
    repoUrl?: string | null;
    gitCredentialId?: string | null;
  }> | null>;
  resolveRepoSource?: (
    campaignId: string,
    manifest: CampaignManifest,
    repoUrl?: string | null,
    gitCredentialId?: string | null,
  ) => Promise<BootstrapRepoSource | null>;
  publishLive?: (runId: string, payload: R<Obj>, channel?: string) => void;
  logBuffer?: BootstrapLogBuffer;
  logIngestWriter?: LogIngestWriter;
  now?: () => number;
  kbToolsForRole?: EngineKbToolsFn;
  kbBriefForRole?: EngineKbBriefFn;
  getAgentExtensionApprovals?: GetAgentExtensionApprovalsFn;
  isOfflineMode?: IsOfflineModeFn;
}>;

export type TeacherBootstrapResult =
  | R<{
      ok: true;
      proposal: M.BootstrapProposal;
      model: M.AttemptModelProvenance;
      usage?: M.UsageTotals;
    }>
  | R<{
      ok: false;
      error: string;
      model?: M.AttemptModelProvenance;
      usage?: M.UsageTotals;
    }>;

type ProposedLimits = R<{
  timeoutMs?: number;
  memoryMb?: number;
  maxTurns?: number;
  maxAttempts?: number;
  maxDurationMs?: number;
  maxSpendUsd?: number;
  maxFailedAttempts?: number;
}>;
type ProposedGoalSpec = M.BootstrapGoalSpec &
  R<{
    timeoutMs?: number;
    continueOnFail?: boolean;
  }>;
type ProposedRaw = R<{
  build?: string;
  run?: string;
  check?: string;
  score?: R<{
    metric: string;
    direction: M.MetricDirection;
    minEffect?: number;
    equivalenceBand?: number;
  }>;
  goals?: readonly ProposedGoalSpec[];
  reviewPanel?: boolean;
  limits?: ProposedLimits;
  secondaryMetrics?: readonly M.MetricSpec[];
  tertiaryMetrics?: readonly M.MetricSpec[];
  guards?: readonly M.GuardMetric[];
  editablePaths?: readonly string[];
  device?: string;
  runtime?: M.CampaignRuntimeSpec;
  summary: string;
  rationale: string;
}>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sanitizeId = (raw: string, fallback = "repo") => {
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (clean || fallback).slice(0, 64);
};

export { isDefaultEditablePaths, normalizeEditablePath, normalizeEditablePaths };

function appendModelSpecBlock(lines: string[], indent: string, key: string, spec: M.ModelSpec) {
  lines.push(`${indent}${key}: ${yamlFlowObj(spec)}`);
}

function stripBootstrapRuntimeFlags(
  rt: M.CampaignRuntimeSpec | undefined,
): M.CampaignRuntimeSpec | undefined {
  if (!rt) return undefined;
  const { bootstrap: _b, guidance: _g, ...rest } = rt;
  const hasExplicit =
    rest.image !== undefined ||
    rest.dockerfile !== undefined ||
    rest.dockerfileInline !== undefined ||
    rest.context !== undefined ||
    Boolean(rest.buildArgs && Object.keys(rest.buildArgs).length) ||
    rest.tmpfsMb !== DEFAULT_RUNTIME_TMPFS_MB ||
    rest.tmpfsExec !== DEFAULT_RUNTIME_TMPFS_EXEC ||
    rest.maxProcs !== DEFAULT_RUNTIME_MAX_PROCS ||
    rest.prepareTimeoutMs !== DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS ||
    Boolean(rest.mounts?.length) ||
    Boolean(rest.env && Object.keys(rest.env).length) ||
    Boolean(rest.hostEnvAllowlist?.length);
  return hasExplicit ? rest : undefined;
}

function renderRuntimeYamlLines(rt: M.CampaignRuntimeSpec): string[] {
  const out: string[] = [];
  if (rt.image) out.push(`  image: ${yamlScalar(rt.image)}`);
  if (rt.dockerfile) out.push(`  dockerfile: ${yamlScalar(rt.dockerfile)}`);
  if (rt.dockerfileInline) {
    const norm = rt.dockerfileInline.replace(/\r\n/g, "\n");
    const header = norm.endsWith("\n\n")
      ? "  dockerfile_inline: |+"
      : norm.endsWith("\n")
        ? "  dockerfile_inline: |"
        : "  dockerfile_inline: |-";
    const body = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
    out.push(header, ...body.split("\n").map((ln) => (ln ? `    ${ln}` : "")));
  }
  if (rt.context) out.push(`  context: ${yamlScalar(rt.context)}`);
  if (rt.buildArgs && Object.keys(rt.buildArgs).length) {
    out.push(
      "  build_args:",
      ...Object.entries(rt.buildArgs).map(([k, v]) => `    ${k}: ${yamlScalar(v)}`),
    );
  }
  if (rt.tmpfsMb !== DEFAULT_RUNTIME_TMPFS_MB) out.push(`  tmpfs_mb: ${rt.tmpfsMb}`);
  if (rt.tmpfsExec !== DEFAULT_RUNTIME_TMPFS_EXEC)
    out.push(`  tmpfs_exec: ${rt.tmpfsExec ? "true" : "false"}`);
  if (rt.maxProcs !== DEFAULT_RUNTIME_MAX_PROCS) out.push(`  max_procs: ${rt.maxProcs}`);
  if (rt.prepareTimeoutMs !== DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS)
    out.push(`  prepare_timeout_ms: ${rt.prepareTimeoutMs}`);
  if (rt.mounts?.length) {
    out.push("  mounts:", ...rt.mounts.map((mt) => `    - ${yamlFlowObj(mt)}`));
  }
  if (rt.env && Object.keys(rt.env).length) {
    out.push("  env:", ...Object.entries(rt.env).map(([k, v]) => `    ${k}: ${yamlScalar(v)}`));
  }
  if (rt.hostEnvAllowlist?.length) {
    out.push(`  host_env_allowlist: [${rt.hostEnvAllowlist.map((v) => yamlScalar(v)).join(", ")}]`);
  }
  if (rt.buildCache) {
    out.push(`  build_cache: ${yamlFlowObj(rt.buildCache)}`);
  }
  return out.length ? ["runtime:", ...out] : [];
}

export function renderBootstrappedCampaignYaml(
  orig: CampaignManifest,
  proposed: ProposedRaw,
): string {
  const lines: string[] = [];
  lines.push(`name: ${yamlScalar(orig.name)}`);
  lines.push(`mode: ${yamlScalar(orig.mode)}`);
  if (orig.repo) lines.push(`repo: ${yamlScalar(orig.repo)}`);
  if (orig.baseRef) lines.push(`base_ref: ${yamlScalar(orig.baseRef)}`);
  if (orig.kit) lines.push(`kit: ${yamlScalar(orig.kit)}`);
  const effectiveDevice =
    orig.device && orig.device !== "cpu" ? orig.device : (proposed.device ?? orig.device);
  lines.push(`device: ${yamlScalar(effectiveDevice)}`);
  const hasManualRuntime = Boolean(
    orig.runtime?.image || orig.runtime?.dockerfile || orig.runtime?.dockerfileInline,
  );
  const effectiveRuntime =
    orig.runtime?.bootstrap === false || hasManualRuntime
      ? stripBootstrapRuntimeFlags(orig.runtime)
      : stripBootstrapRuntimeFlags(proposed.runtime ?? orig.runtime);
  if (effectiveRuntime) {
    lines.push(...renderRuntimeYamlLines(effectiveRuntime));
  }
  if (orig.objective) lines.push(`objective: ${yamlScalar(orig.objective)}`);

  const buildCmd = orig.build ?? proposed.build;
  const runCmd = orig.run ?? proposed.run;
  const checkCmd = orig.check ?? proposed.check;
  if (buildCmd) lines.push(`build: ${yamlScalar(buildCmd)}`);
  if (runCmd) lines.push(`run: ${yamlScalar(runCmd)}`);
  if (checkCmd) lines.push(`check: ${yamlScalar(checkCmd)}`);

  const runtimeManifest = effectiveRuntime?.dockerfile
    ? {
        runtime: {
          dockerfile: effectiveRuntime.dockerfile,
          tmpfsMb: effectiveRuntime.tmpfsMb,
          tmpfsExec: effectiveRuntime.tmpfsExec,
          maxProcs: effectiveRuntime.maxProcs,
          prepareTimeoutMs: effectiveRuntime.prepareTimeoutMs,
        },
      }
    : undefined;
  const proposedEditable = normalizeEditablePaths(proposed.editablePaths ?? []).filter(
    (ep) => !isPathBlockedByRuntime(ep, runtimeManifest),
  );
  const editablePaths = !isDefaultEditablePaths(orig.editable_paths)
    ? orig.editable_paths
    : proposedEditable.length
      ? proposedEditable
      : ["**"];
  if (editablePaths.length) {
    lines.push(`editable_paths: [${editablePaths.map(yamlScalar).join(", ")}]`);
  }

  if (orig.mode !== "goal" && (orig.scoreExplicit || proposed.score)) {
    const score = orig.scoreExplicit
      ? orig.score
      : proposed.score
        ? {
            metric: proposed.score.metric,
            direction: proposed.score.direction,
            minEffect: proposed.score.minEffect ?? orig.score.minEffect ?? 0.03,
            ...(proposed.score.equivalenceBand !== undefined
              ? { equivalenceBand: proposed.score.equivalenceBand }
              : {}),
          }
        : orig.score;
    lines.push(`score: ${yamlFlowObj(score)}`);
  }

  const goals = orig.goals?.length ? orig.goals : proposed.goals;
  if (goals?.length) {
    lines.push("goals:");
    for (const g of goals) lines.push(`  - ${yamlFlowObj(g)}`);
  }

  const effectiveReviewPanel =
    orig.reviewPanel !== undefined ? orig.reviewPanel : proposed.reviewPanel;
  if (effectiveReviewPanel !== undefined) {
    lines.push(`review_panel: ${effectiveReviewPanel ? "true" : "false"}`);
  }

  if (orig.goalValidation) {
    lines.push(`goal_validation: ${yamlScalar(orig.goalValidation)}`);
  }
  if (orig.globalTriggerPaths?.length) {
    lines.push(`global_trigger_paths: [${orig.globalTriggerPaths.map(yamlScalar).join(", ")}]`);
  }

  if (orig.mode !== "goal") {
    const secondary = orig.secondaryMetrics?.length
      ? orig.secondaryMetrics
      : proposed.secondaryMetrics;
    if (secondary?.length) {
      lines.push("secondary_metrics:");
      for (const s of secondary) lines.push(`  - ${yamlFlowObj(s)}`);
    }

    const tertiary = orig.tertiaryMetrics?.length ? orig.tertiaryMetrics : proposed.tertiaryMetrics;
    if (tertiary?.length) {
      lines.push("tertiary_metrics:");
      for (const t of tertiary) lines.push(`  - ${yamlFlowObj(t)}`);
    }
  }

  const guards = orig.guards?.length ? orig.guards : proposed.guards;
  if (guards?.length) {
    lines.push("guards:");
    for (const g of guards) lines.push(`  - ${yamlFlowObj(g)}`);
  }

  if (orig.mode !== "goal" && orig.cases && Object.keys(orig.cases).length) {
    lines.push("cases:");
    for (const [k, v] of Object.entries(orig.cases)) {
      lines.push(`  ${yamlScalar(k)}: ${yamlFlowObj(v)}`);
    }
  }

  lines.push(`git: ${yamlFlowObj(orig.git)}`);
  if (orig.requireRemotePush !== undefined) {
    lines.push(`require_remote_push: ${orig.requireRemotePush ? "true" : "false"}`);
  }
  lines.push(`live: ${orig.live ? "true" : "false"}`);

  const mergedLimits = {
    ...(proposed.limits ?? {}),
    ...(orig.limits ?? {}),
  };
  if (Object.keys(mergedLimits).length) {
    lines.push(`limits: ${yamlFlowObj(mergedLimits)}`);
  }

  if (orig.resources) {
    const { machines, pools, ...flatRes } = orig.resources;
    const hasFlat = Object.values(flatRes).some((v) => v !== undefined);
    if (hasFlat || machines?.length || pools?.length) {
      lines.push("resources:");
      for (const [k, v] of Object.entries(flatRes)) {
        if (v !== undefined) lines.push(`  ${k}: ${yamlScalar(v as string | number | boolean)}`);
      }
      if (machines?.length) {
        lines.push("  machines:");
        for (const m of machines) lines.push(`    - ${yamlFlowObj(m)}`);
      }
      if (pools?.length) {
        lines.push("  pools:");
        for (const p of pools) lines.push(`    - ${yamlFlowObj(p)}`);
      }
    }
  }
  if (orig.parallelism && Object.keys(orig.parallelism).length) {
    lines.push(`parallelism: ${yamlFlowObj(orig.parallelism)}`);
  }

  if (orig.model) appendModelSpecBlock(lines, "", "model", orig.model);
  if (orig.models) {
    const m = orig.models;
    const hasRoles = Boolean(m.roles && Object.keys(m.roles).length);
    const hasLanes = Boolean(m.lanes && Object.keys(m.lanes).length);
    const hasAdv = Boolean(m.advisors && Object.keys(m.advisors).length);
    if (m.default || m.fallback || hasRoles || hasLanes || hasAdv) {
      lines.push("models:");
      if (m.default) appendModelSpecBlock(lines, "  ", "default", m.default);
      if (m.fallback) appendModelSpecBlock(lines, "  ", "fallback", m.fallback);
      if (m.roles && hasRoles) {
        lines.push("  roles:");
        for (const [rk, rv] of Object.entries(m.roles)) {
          if (rv) appendModelSpecBlock(lines, "    ", rk, rv);
        }
      }
      if (m.lanes && hasLanes) {
        lines.push("  lanes:");
        for (const [lk, lv] of Object.entries(m.lanes)) {
          if (lv) appendModelSpecBlock(lines, "    ", lk, lv);
        }
      }
      if (m.advisors && hasAdv) {
        const adv = m.advisors;
        lines.push("  advisors:");
        if (adv.teachers?.length) {
          lines.push("    teachers:");
          for (const t of adv.teachers) lines.push(`      - ${yamlFlowObj(t)}`);
        }
        if (adv.combinerEnabled !== undefined) {
          lines.push(`    combinerEnabled: ${adv.combinerEnabled ? "true" : "false"}`);
        }
        if (adv.combiner) appendModelSpecBlock(lines, "    ", "combiner", adv.combiner);
        if (adv.auditor) appendModelSpecBlock(lines, "    ", "auditor", adv.auditor);
        if (adv.reviewer) appendModelSpecBlock(lines, "    ", "reviewer", adv.reviewer);
      }
    }
  }

  if (orig.knowledge) {
    const kb = orig.knowledge;
    const hasKb =
      kb.collectionId !== undefined ||
      kb.readableCollections?.length ||
      kb.ownRunOnly !== undefined ||
      kb.briefing?.length;
    if (hasKb) {
      lines.push("knowledge:");
      if (kb.collectionId) lines.push(`  collectionId: ${yamlScalar(kb.collectionId)}`);
      if (kb.readableCollections?.length) {
        lines.push(`  readableCollections: [${kb.readableCollections.map(yamlScalar).join(", ")}]`);
      }
      if (kb.ownRunOnly !== undefined) {
        lines.push(`  ownRunOnly: ${kb.ownRunOnly ? "true" : "false"}`);
      }
      if (kb.briefing?.length) {
        lines.push("  briefing:");
        for (const b of kb.briefing) lines.push(`    - ${yamlFlowObj(b)}`);
      }
    }
  }

  if (orig.extensions && Object.keys(orig.extensions).length) {
    const entries = Object.entries(orig.extensions).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    lines.push("extensions:");
    for (const [slug, cfg] of entries) {
      lines.push(`  ${yamlScalar(slug)}: ${yamlFlowObj(cfg)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function parseMetricSpecs(raw: unknown): M.MetricSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: M.MetricSpec[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const metric = item.trim();
      if (metric) out.push({ metric });
      continue;
    }
    if (!isObj(item)) continue;
    const metric = str(item.metric ?? item.name);
    if (!metric) continue;
    const dir = str(item.direction);
    const direction = DIRECTIONS.has(dir as M.MetricDirection)
      ? (dir as M.MetricDirection)
      : undefined;
    const unit = str(item.unit) || undefined;
    const label = str(item.label) || undefined;
    out.push({
      metric,
      ...(direction ? { direction } : {}),
      ...(unit ? { unit } : {}),
      ...(label ? { label } : {}),
    });
  }
  return out.length ? out : undefined;
}

function parseGuardMetrics(raw: unknown): M.GuardMetric[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: M.GuardMetric[] = [];
  for (const item of raw) {
    if (!isObj(item)) continue;
    const metric = str(item.metric);
    const op = str(item.op) as M.GuardOp;
    const value = typeof item.value === "number" ? item.value : Number(item.value);
    if (!metric || !GUARD_OPS.has(op) || !Number.isFinite(value)) continue;
    const label = str(item.label) || undefined;
    out.push({ metric, op, value, ...(label ? { label } : {}) });
  }
  return out.length ? out : undefined;
}

function parseGoalSpecs(raw: unknown): ProposedGoalSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ProposedGoalSpec[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isObj(item)) continue;
    const run = str(item.run);
    if (!run) continue;
    const baseId = str(item.id) || `goal-${i + 1}`;
    const id = seenIds.has(baseId) ? `${baseId}-${i + 1}` : baseId;
    seenIds.add(id);
    const metric = str(item.metric) || undefined;
    const rawOp = str(item.op) as M.GuardOp;
    const op = GUARD_OPS.has(rawOp) ? rawOp : undefined;
    const rawVal = item.value;
    const numVal =
      typeof rawVal === "number"
        ? rawVal
        : typeof rawVal === "string" && rawVal.trim() !== ""
          ? Number(rawVal)
          : Number.NaN;
    const value = Number.isFinite(numVal) ? numVal : undefined;
    const hasCompleteTriple = Boolean(metric && op && value !== undefined);
    const review = typeof item.review === "boolean" ? item.review : undefined;
    const rawWatch = item.watchPaths ?? item.watch_paths;
    const watchPaths = Array.isArray(rawWatch)
      ? rawWatch.map(str).filter(Boolean).slice(0, 64)
      : undefined;
    const rawTimeout = item.timeoutMs ?? item.timeout_ms;
    const timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.round(rawTimeout)
        : undefined;
    const rawContinue = item.continueOnFail ?? item.continue_on_fail;
    const continueOnFail = typeof rawContinue === "boolean" ? rawContinue : undefined;
    out.push({
      id,
      run,
      ...(hasCompleteTriple ? { metric, op, value } : {}),
      ...(review !== undefined ? { review } : {}),
      ...(watchPaths?.length ? { watchPaths } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(continueOnFail !== undefined ? { continueOnFail } : {}),
    });
  }
  return out.length ? out : undefined;
}

function parseProposedLimits(raw: unknown): ProposedLimits | undefined {
  if (!isObj(raw)) return undefined;
  const posNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  const posInt = (v: unknown): number | undefined => {
    const n = posNum(v);
    return n !== undefined ? Math.round(n) : undefined;
  };
  const timeoutMs = posInt(raw.timeoutMs ?? raw.timeout_ms);
  const memoryMb = posInt(raw.memoryMb ?? raw.memory_mb);
  const maxTurns = posInt(raw.maxTurns ?? raw.max_turns);
  const maxAttempts = posInt(raw.maxAttempts ?? raw.max_attempts);
  const maxDurationMs = posInt(raw.maxDurationMs ?? raw.max_duration_ms);
  const maxSpendUsd = posNum(raw.maxSpendUsd ?? raw.max_spend_usd);
  const maxFailedAttempts = posInt(raw.maxFailedAttempts ?? raw.max_failed_attempts);
  const out: ProposedLimits = {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
    ...(maxFailedAttempts !== undefined ? { maxFailedAttempts } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

function parseOptionalScore(rawScore: unknown): ProposedRaw["score"] {
  if (!isObj(rawScore)) return undefined;
  const metric = str(rawScore.metric);
  const direction = str(rawScore.direction) as M.MetricDirection;
  if (!metric || !DIRECTIONS.has(direction)) return undefined;
  const rawMinEffect = rawScore.minEffect ?? rawScore.min_effect;
  const minEffect =
    typeof rawMinEffect === "number" && Number.isFinite(rawMinEffect) && rawMinEffect >= 0
      ? rawMinEffect
      : undefined;
  const rawEq = rawScore.equivalenceBand ?? rawScore.equivalence_band;
  const equivalenceBand =
    typeof rawEq === "number" && Number.isFinite(rawEq) && rawEq >= 0 ? rawEq : undefined;
  return {
    metric,
    direction,
    ...(minEffect !== undefined ? { minEffect } : {}),
    ...(equivalenceBand !== undefined ? { equivalenceBand } : {}),
  };
}

function parseProposedRuntime(raw: unknown): M.CampaignRuntimeSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", 'Proposal "runtime" must be a JSON object.');
  }
  const cleaned: Obj = { ...raw };
  delete cleaned.bootstrap;
  delete cleaned.guidance;
  if (Object.keys(cleaned).length === 0) return undefined;
  const normalized = normalizeCampaignRuntime(cleaned);
  const parsed = CampaignRuntimeSchema.safeParse(normalized);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`)
      .join("; ");
    throw new ThermiteError("VALIDATION_ERROR", `Invalid proposed runtime: ${msg}`);
  }
  return stripBootstrapRuntimeFlags(parsed.data);
}

function validateProposalInput(
  raw: unknown,
  mode: M.RunMode = "hill_climb",
  orig?: Pick<CampaignManifest, "run" | "goals" | "score" | "scoreExplicit">,
  allowBootstrapRuntime = false,
): ProposedRaw {
  if (!isObj(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "Proposal must be a JSON object.");
  }
  const rationale = str(raw.rationale);
  if (!rationale) {
    throw new ThermiteError("VALIDATION_ERROR", 'Proposal requires a non-empty "rationale".');
  }
  const runCmd = str(raw.run) || undefined;
  const goals = parseGoalSpecs(raw.goals);
  const score = parseOptionalScore(raw.score);

  if (mode === "goal") {
    if (!goals?.length && !orig?.goals?.length) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Goal proposal requires a non-empty "goals" array (each with "id" and "run").',
      );
    }
  } else {
    if (!runCmd && !orig?.run?.trim()) {
      throw new ThermiteError("VALIDATION_ERROR", 'Proposal requires a non-empty "run" command.');
    }
    if (!score && !orig?.run?.trim()) {
      if (!isObj(raw.score)) {
        throw new ThermiteError("VALIDATION_ERROR", 'Proposal requires a "score" object.');
      }
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Proposal "score" must include non-empty "metric" and "direction" ("min" or "max").',
      );
    }
  }

  const build = str(raw.build) || undefined;
  const check = str(raw.check) || undefined;
  const rawRevPanel = raw.reviewPanel ?? raw.review_panel;
  const reviewPanel = typeof rawRevPanel === "boolean" ? rawRevPanel : undefined;
  const limits = parseProposedLimits(raw.limits);
  const secondaryMetrics =
    mode === "goal" ? undefined : parseMetricSpecs(raw.secondary_metrics ?? raw.secondaryMetrics);
  const tertiaryMetrics =
    mode === "goal"
      ? undefined
      : parseMetricSpecs(
          raw.informational_metrics ??
            raw.informationalMetrics ??
            raw.tertiary_metrics ??
            raw.tertiaryMetrics,
        );
  const guards = parseGuardMetrics(raw.guards ?? raw.guard_metrics);
  const rawEditable = raw.editable_paths ?? raw.editablePaths;
  const editablePaths = Array.isArray(rawEditable)
    ? normalizeEditablePaths(rawEditable.map(str).filter(Boolean))
    : undefined;
  const device = str(raw.device) || undefined;
  const runtime = allowBootstrapRuntime ? parseProposedRuntime(raw.runtime) : undefined;
  const effGoals = goals?.length ? goals : orig?.goals;
  const effRun = runCmd ?? orig?.run ?? "";
  const effScore = score ?? orig?.score;
  const defaultSummary =
    mode === "goal" && effGoals?.length
      ? `Verify ${effGoals.length} goal${effGoals.length === 1 ? "" : "s"} (${effGoals
          .map((g) => g.id)
          .slice(0, 3)
          .join(", ")})`
      : `Optimize ${effScore?.metric ?? "metric"} (${effScore?.direction ?? "min"}) via \`${effRun.slice(0, 80)}\``;
  const summary = str(raw.summary) || defaultSummary;
  return {
    ...(build ? { build } : {}),
    ...(runCmd ? { run: runCmd } : {}),
    ...(check ? { check } : {}),
    ...(mode !== "goal" && score ? { score } : {}),
    ...(goals?.length ? { goals } : {}),
    ...(reviewPanel !== undefined ? { reviewPanel } : {}),
    ...(limits ? { limits } : {}),
    ...(secondaryMetrics ? { secondaryMetrics } : {}),
    ...(tertiaryMetrics ? { tertiaryMetrics } : {}),
    ...(guards ? { guards } : {}),
    ...(editablePaths?.length ? { editablePaths } : {}),
    ...(device ? { device } : {}),
    ...(runtime ? { runtime } : {}),
    summary,
    rationale,
  };
}

export function buildProposeSchema(
  mode: M.RunMode,
  allowBootstrapRuntime = false,
  orig?: Pick<CampaignManifest, "run" | "goals">,
): Obj {
  const isGoal = mode === "goal";
  const runtimeSchema: Obj = {
    type: "object",
    description:
      "Optional container execution runtime. Omit for runner default image, or specify exactly ONE of image, dockerfile (repo-relative path), or dockerfile_inline (<= 16 KiB Dockerfile text), plus optional tmpfs_mb, max_procs, mounts (logical artifact names only), and env.",
    properties: {
      image: {
        type: "string",
        description: "OCI image reference (prefer pinned @sha256:... digest when known).",
      },
      dockerfile: {
        type: "string",
        description:
          "Repo-relative Dockerfile path (e.g. Dockerfile or .thermite/Dockerfile). Auto-excluded from editable_paths.",
      },
      dockerfile_inline: {
        type: "string",
        description:
          "Inline Dockerfile text (<= 16 KiB, must contain FROM ...) for custom combo toolchains lacking a repo Dockerfile. Reviewed and confirmed by owner before build.",
      },
      context: {
        type: "string",
        description: "Repo-relative build context directory (default '.').",
      },
      build_args: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Non-secret Docker build args.",
      },
      tmpfs_mb: {
        type: "integer",
        description: "/tmp tmpfs size in MiB (64..16384, default 512).",
      },
      tmpfs_exec: {
        type: "boolean",
        description: "Allow executing binaries from /tmp (default false).",
      },
      max_procs: { type: "integer", description: "Container PID limit (64..8192, default 1024)." },
      mounts: {
        type: "array",
        description:
          "Named read-only artifact mounts matching runner-advertised logical artifact names.",
        items: {
          type: "object",
          properties: {
            artifact: {
              type: "string",
              description: "Logical runner artifact name (never a host path).",
            },
            target: {
              type: "string",
              description:
                "Container mount target under /artifacts/ or /data/ (or provider-registered mount prefixes).",
            },
            env: {
              type: "string",
              description: "Optional uppercase env var bound to target path.",
            },
            optional: { type: "boolean" },
            provider: {
              type: "string",
              description: "Optional registered artifact provider id.",
            },
            source: {
              type: "string",
              description: "Optional provider-scoped artifact source reference.",
            },
            revision: {
              type: "string",
              description: "Optional immutable revision or commit identifier.",
            },
            files: {
              type: "array",
              items: { type: "string" },
              description: "Optional file allowlist or glob patterns.",
            },
            digest: {
              type: "string",
              description: "Optional pinned sha256:<64-hex> digest.",
            },
          },
          required: ["artifact", "target"],
        },
      },
      env: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Non-secret campaign environment variables.",
      },
      build_cache: {
        type: "object",
        description:
          "Optional persistent per-lane RW build cache mounted at /var/cache/thermite (auto-stripped in clean-room confirmation). Never point compiler caches at ephemeral /tmp.",
        properties: {
          enabled: { type: "boolean" },
          paths: {
            type: "array",
            items: { type: "string" },
            description:
              "Absolute container mount paths outside /workspace (default ['/var/cache/thermite']).",
          },
          env: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
              "Toolchain cache env vars rooted under /var/cache/thermite (e.g. ZIG_GLOBAL_CACHE_DIR, ZIG_LOCAL_CACHE_DIR, CUDA_CACHE_PATH, CCACHE_DIR, CARGO_TARGET_DIR).",
          },
          max_gb: { type: "number", description: "Optional build-cache LRU quota in GiB." },
        },
      },
    },
  };
  const required = isGoal
    ? orig?.goals?.length
      ? ["rationale"]
      : ["goals", "rationale"]
    : orig?.run?.trim()
      ? ["rationale"]
      : ["run", "score", "rationale"];
  return {
    type: "object",
    properties: {
      device: {
        type: "string",
        description: "Optional target device pool (e.g. cpu, cuda, rocm, metal, vulkan).",
      },
      ...(allowBootstrapRuntime ? { runtime: runtimeSchema } : {}),
      build: { type: "string", description: "Optional build command." },
      run: {
        type: "string",
        description: isGoal
          ? "Optional default command if shared outside goals."
          : "Required benchmark command that emits JSON metrics on its last stdout line.",
      },
      check: {
        type: "string",
        description: isGoal
          ? "Fast compile/unit correctness gate that runs BEFORE expensive end-to-end goals."
          : "Optional correctness check command.",
      },
      goals: {
        type: "array",
        description:
          "Concrete verifiable target criteria for goal mode. Each goal runs a command (pass/fail by exit code, or compares a JSON metric using complete (metric, op, value) triple) and may specify watch_paths for affected-only regression validation.",
        items: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Short unique goal identifier (e.g. tests, speed).",
            },
            run: { type: "string", description: "Command to execute and verify this goal." },
            metric: { type: "string", description: "Optional JSON metric key emitted by run." },
            op: { type: "string", enum: ["<", "<=", ">", ">=", "=="] },
            value: { type: "number", description: "Optional numeric threshold for metric." },
            review: { type: "boolean", description: "Optional flag requiring reviewer sign-off." },
            watch_paths: {
              type: "array",
              items: { type: "string" },
              description:
                "Relative glob patterns for files that affect this goal (enables fast affected-only regression validation).",
            },
            timeout_ms: {
              type: "integer",
              description: "Optional per-goal step timeout in milliseconds.",
            },
            continue_on_fail: {
              type: "boolean",
              description:
                "Optional flag to keep evaluating subsequent goals even if this goal fails.",
            },
          },
          required: ["id", "run"],
        },
      },
      review_panel: {
        type: "boolean",
        description: "Optional flag enabling independent reviewer sign-off across all goals.",
      },
      limits: {
        type: "object",
        description:
          "Optional execution limits (e.g. raise timeout_ms for heavy native/GPU builds or memory_mb; omit max_attempts/max_duration_ms unless explicitly bounded).",
        properties: {
          timeout_ms: {
            type: "integer",
            description: "Job timeout in milliseconds (e.g. 900000 for large native/CUDA builds).",
          },
          memory_mb: { type: "integer", description: "Memory limit in MiB." },
          max_turns: { type: "integer", description: "Optional per-attempt max turns." },
          max_attempts: { type: "integer", description: "Optional explicit max attempts cap." },
          max_duration_ms: {
            type: "integer",
            description: "Optional explicit run duration cap in ms.",
          },
          max_spend_usd: { type: "number", description: "Optional explicit spend cap in USD." },
        },
      },
      ...(isGoal
        ? {}
        : {
            score: {
              type: "object",
              properties: {
                metric: { type: "string" },
                direction: { type: "string", enum: ["min", "max"] },
                min_effect: { type: "number" },
                equivalence_band: { type: "number" },
              },
              required: ["metric", "direction"],
            },
            secondary_metrics: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  metric: { type: "string" },
                  direction: { type: "string", enum: ["min", "max"] },
                  unit: { type: "string" },
                  label: { type: "string" },
                },
                required: ["metric"],
              },
            },
            tertiary_metrics: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  metric: { type: "string" },
                  direction: { type: "string", enum: ["min", "max"] },
                  unit: { type: "string" },
                  label: { type: "string" },
                },
                required: ["metric"],
              },
            },
          }),
      guards: {
        type: "array",
        items: {
          type: "object",
          properties: {
            metric: { type: "string" },
            op: { type: "string", enum: ["<", "<=", ">", ">=", "=="] },
            value: { type: "number" },
            label: { type: "string" },
          },
          required: ["metric", "op", "value"],
        },
      },
      editable_paths: {
        type: "array",
        items: { type: "string" },
        description:
          'Relative file paths or glob patterns workers may edit (e.g. "src/**", "build.zig", "src/kernels/**"). Trailing-slash directories are normalized to "<dir>/**".',
      },
      summary: { type: "string" },
      rationale: { type: "string" },
    },
    required,
  };
}

type BootstrapPromptContext = R<{
  modeRequirements: M.ModeRuntimeRequirements;
  allowBootstrapRuntime: boolean;
  matchedMachines: readonly M.MachineState[];
  deviceHints: readonly R<{ pluginId: string; hints: P.DeviceRuntimeHints }>[];
  checkedOutCommit?: string;
}>;

function buildBootstrapPrompt(
  manifest: CampaignManifest,
  run: M.RunState,
  ctx: BootstrapPromptContext,
): string {
  const lines = [
    `Campaign: "${manifest.name}" (mode=${manifest.mode}, device=${manifest.device})`,
    `Mode runtime contract: devicePolicy=${ctx.modeRequirements.devicePolicy}, wallPolicy=${ctx.modeRequirements.wallPolicy}, supportsRuntimeConfig=${ctx.modeRequirements.supportsRuntimeConfig}, supportsBootstrapRuntime=${Boolean(ctx.modeRequirements.supportsBootstrapRuntime)}`,
    `Objective: ${manifest.objective ?? run.bootstrap?.objective ?? "(none specified)"}`,
  ];
  if (manifest.repo) lines.push(`Repository: ${manifest.repo}`);
  if (manifest.baseRef) {
    lines.push(
      ctx.checkedOutCommit
        ? `Base ref: ${manifest.baseRef} (checked out commit: ${ctx.checkedOutCommit})`
        : `Base ref: ${manifest.baseRef}`,
    );
  }
  if (manifest.build) lines.push(`User-supplied build command: ${manifest.build}`);
  if (manifest.run) lines.push(`User-supplied run command: ${manifest.run}`);
  if (manifest.check) lines.push(`User-supplied check command: ${manifest.check}`);
  if (manifest.goals?.length) {
    lines.push(`User-supplied goals: ${manifest.goals.map((g) => g.id).join(", ")}`);
  }
  if (manifest.scoreExplicit) {
    lines.push(
      `User-supplied primary metric: ${manifest.score.metric} (${manifest.score.direction})`,
    );
  }
  if (!isDefaultEditablePaths(manifest.editable_paths)) {
    lines.push(`User-supplied editable_paths: [${manifest.editable_paths.join(", ")}]`);
  }
  if (manifest.runtime?.guidance) {
    lines.push(`User runtime guidance: ${manifest.runtime.guidance}`);
  }
  if (ctx.matchedMachines.length > 0) {
    const machineSummaries = ctx.matchedMachines.slice(0, 6).map((m) => {
      const devs = m.devices.map((d) => `${d.kind}:${d.name}`).join(", ");
      const cap = m.runtimeCapabilities;
      const capParts = [
        cap?.containerEngine ? `engine=${cap.containerEngine}` : "",
        cap?.cdiReady !== undefined ? `cdiReady=${cap.cdiReady}` : "",
        cap?.allowDockerfileBuild !== undefined
          ? `allowDockerfileBuild=${cap.allowDockerfileBuild}`
          : "",
        cap?.imagePolicyMode ? `imagePolicy=${cap.imagePolicyMode}` : "",
        cap?.defaultImage ? `defaultImage=${cap.defaultImage}` : "",
      ].filter(Boolean);
      const arts = (m.artifacts ?? [])
        .filter((a) => a.available)
        .map((a) => `${a.name} (${a.kind})`);
      return `- ${m.machineId}: wall=${m.wallPlugin}, devices=[${devs}]${capParts.length ? `, runtime=[${capParts.join(", ")}]` : ""}${arts.length ? `, artifacts=[${arts.join(", ")}]` : ""}`;
    });
    lines.push(
      `\nAvailable compute runners & logical artifacts (never use host paths):\n${machineSummaries.join("\n")}`,
    );
  }
  if (ctx.deviceHints.length > 0) {
    const hintLines = ctx.deviceHints.map(({ pluginId, hints }) => {
      const imgs = hints.baseImages?.length ? `baseImages=[${hints.baseImages.join(", ")}]` : "";
      const lims = [
        hints.defaultTmpfsMb ? `tmpfsMb=${hints.defaultTmpfsMb}` : "",
        hints.defaultMaxProcs ? `maxProcs=${hints.defaultMaxProcs}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      return `- ${pluginId}: ${[imgs, lims, hints.notes].filter(Boolean).join("; ")}`;
    });
    lines.push(`\nDevice plugin runtime hints:\n${hintLines.join("\n")}`);
  }
  if (run.bootstrap?.feedback) {
    lines.push(
      `\nOwner revision feedback (attempt #${run.bootstrap.attempt}): ${run.bootstrap.feedback}`,
    );
  }
  if (ctx.allowBootstrapRuntime) {
    lines.push(
      "\nRuntime selection: Inspect repository toolchain files (Dockerfile, .thermite/Dockerfile, Containerfile, build.zig, .zig-version, Cargo.toml, pyproject.toml, CMakeLists.txt, CUDA/ROCm/ESP-IDF manifests). " +
        "You may choose ANY runtime mode in propose_campaign_config: omit `runtime` for the runner default container if standard tools suffice; set `runtime.dockerfile` if a suitable repo Dockerfile exists; set `runtime.image` for a standard OCI image; or propose `runtime.dockerfile_inline` (<= 16 KiB, starting with FROM) for multi-toolchain setups lacking a repo Dockerfile, plus appropriate `tmpfs_mb`, `max_procs`, logical `mounts` from the listed artifacts, and `build_cache` for compiled toolchains. " +
        "Build caching: Thermite mounts a persistent per-lane RW volume at `/var/cache/thermite` (automatically stripped in clean-room verification) and injects default cache env vars (`ZIG_GLOBAL_CACHE_DIR`, `ZIG_LOCAL_CACHE_DIR`, `CUDA_CACHE_PATH`, `CCACHE_DIR`, `CARGO_TARGET_DIR`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`). Never point compiler caches at ephemeral `/tmp` in `dockerfile_inline` or `runtime.env`; for Zig/CMake/Ninja/Cargo heavy native builds, configure `runtime.build_cache` and pass out-of-tree cache/build dirs under `/var/cache/thermite` so unchanged objects stay warm across attempts. The owner will review and confirm your proposed runtime before any image build runs.",
    );
  }
  lines.push(
    manifest.mode === "goal"
      ? [
          "\nGoal Authoring Guidance:",
          "- Separate a fast compile/unit `check` gate from slower end-to-end `goals[]` so broken edits fail fast before expensive benchmarks/integration suites.",
          "- Design `goals[]` as progressive milestones (for example: compile/binary check -> driver or unit smoke check -> small workload -> full workload -> placement/receipts) so the Goal frontier advances monotonically as each working layer lands rather than stalling on a single all-or-nothing cliff.",
          "- Populate `watch_paths` on each goal with the relevant source/test globs so affected-only regression validation stays fast.",
          "- Use either a complete `(metric, op, value)` threshold triple OR omit all three for exit-code-only goals; never propose `score`, `cases`, or `secondary_metrics` in Goal mode.",
          "- Set realistic `limits.timeout_ms` (e.g. 900000+ for heavy native/CUDA builds) and optional `review_panel` when qualitative code review is required.",
          "Inspect the repository using list_files and read_file, then call propose_campaign_config with concrete, verifiable goals[], build, check, guards, limits, review_panel, editable_paths, runtime, and rationale matching this objective.",
        ].join("\n")
      : "\nInspect the repository using list_files and read_file, then call propose_campaign_config with a concrete, runnable benchmark setup matching this objective.",
  );
  return lines.join("\n");
}

export async function runTeacherBootstrap(
  deps: TeacherBootstrapDeps,
  runId: string,
  signal?: AbortSignal,
): Promise<TeacherBootstrapResult> {
  const now = deps.now ?? Date.now;
  const bootStreamId = `boot:${runId}`;
  const getCampaignId = () => deps.record.getState().runs[runId]?.campaignId ?? null;
  let pendingDeltaKind: "text_delta" | "reasoning_delta" | null = null;
  let pendingDeltaBuf = "";
  let pendingDeltaAtMs = 0;
  let bootOutcome: string | null = null;

  const pushBootTrace = (text: string, level: LogLevel, atMs: number) => {
    if (!deps.logIngestWriter || !text) return;
    deps.logIngestWriter.push({
      streamId: bootStreamId,
      source: "agent_trace",
      stream: "trace",
      level,
      runId,
      campaignId: getCampaignId(),
      laneId: "bootstrap",
      text,
      atMs,
      maxBytes: DEFAULT_AGENT_TRACE_TURN_MAX_BYTES,
      meta: { role: "teacher" },
    });
  };

  const flushBootDelta = () => {
    if (!pendingDeltaKind || !pendingDeltaBuf) {
      pendingDeltaKind = null;
      pendingDeltaBuf = "";
      return;
    }
    const label = pendingDeltaKind === "reasoning_delta" ? "reasoning" : "text";
    pushBootTrace(`[teacher:${label}] ${pendingDeltaBuf}`, "info", pendingDeltaAtMs || now());
    pendingDeltaKind = null;
    pendingDeltaBuf = "";
    pendingDeltaAtMs = 0;
  };

  const recordBootEntry = (data: R<Obj>) => {
    if (!deps.logIngestWriter) return;
    const atMs = now();
    const type = typeof data.type === "string" ? data.type : "";
    if (isDeltaObj(data)) {
      if (pendingDeltaKind && pendingDeltaKind !== data.type) {
        flushBootDelta();
      }
      if (!pendingDeltaKind) {
        pendingDeltaKind = data.type;
        pendingDeltaAtMs = atMs;
      }
      pendingDeltaBuf += data.delta;
      if (pendingDeltaBuf.length >= 4_096) {
        flushBootDelta();
      }
      return;
    }
    flushBootDelta();
    if (type === "bootstrap.stage") {
      const stage = str(data.stage);
      const msg = str(data.message);
      pushBootTrace(`[bootstrap:${stage || "stage"}] ${msg || stage}`, "info", atMs);
    } else if (type === "bootstrap.warning") {
      pushBootTrace(`[bootstrap:warn] ${str(data.warning)}`, "warn", atMs);
    } else if (type === "bootstrap.error") {
      bootOutcome = "error";
      pushBootTrace(`[bootstrap:error] ${str(data.error)}`, "error", atMs);
    } else if (type === "bootstrap.ready") {
      bootOutcome = "ready";
      const prop = isObj(data.proposal) ? str(data.proposal.summary) : "";
      pushBootTrace(`[bootstrap:ready] ${prop || "Proposal ready"}`, "info", atMs);
    } else if (type === "tool_start") {
      const name = str(data.name);
      const preview = str(data.inputPreview);
      pushBootTrace(`[teacher] tool_start ${name}${preview ? ` ${preview}` : ""}`, "info", atMs);
    } else if (type === "tool_end") {
      const name = str(data.name);
      const isErr = Boolean(data.isError);
      const preview = str(data.outputPreview);
      pushBootTrace(
        `[teacher] tool_end ${name}${isErr ? " (error)" : ""}${preview ? ` ${preview}` : ""}`,
        isErr ? "error" : "info",
        atMs,
      );
    }
  };

  const emit = (data: R<Obj>, channel = "bootstrap") => {
    deps.publishLive?.(runId, data, channel);
    deps.logBuffer?.append(runId, { subject: `t.run.${runId}.live.${channel}`, data });
    recordBootEntry(data);
  };

  let provenance: M.AttemptModelProvenance | undefined;
  let usage: M.UsageTotals | undefined;
  let wt: Awaited<ReturnType<WorktreeManager["createTrialWorktree"]>> | null = null;
  let zone: P.Zone | null = null;

  const fail = async (message: string): Promise<TeacherBootstrapResult> => {
    emit({ type: "bootstrap.error", error: message, ...(provenance ? { model: provenance } : {}) });
    if (!signal?.aborted) {
      await deps.record
        .dispatch({
          type: "run.bootstrap_failed",
          runId,
          error: message,
          ...(provenance ? { model: provenance } : {}),
        })
        .catch(() => undefined);
    }
    return {
      ok: false,
      error: message,
      ...(provenance ? { model: provenance } : {}),
      ...(usage ? { usage } : {}),
    };
  };

  try {
    const run = deps.record.getState().runs[runId];
    if (!run) throw new ThermiteError("NOT_FOUND", `Run "${runId}" not found.`);
    const campaign = await deps.getCampaignYaml(run.campaignId);
    if (!campaign) {
      throw new ThermiteError("NOT_FOUND", `Campaign "${run.campaignId}" not found.`);
    }
    const parsedOrig = parseCampaignYaml(campaign.yaml);
    if (!parsedOrig.valid || !parsedOrig.manifest) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Invalid campaign YAML: ${parsedOrig.errors.join("; ")}`,
      );
    }
    const manifest = parsedOrig.manifest;
    const modeRequirements = M.resolveModeRuntimeRequirements(
      manifest.mode,
      deps.pluginHost?.campaigns.get(manifest.mode),
    );
    const hasManualRuntime = Boolean(
      manifest.runtime?.image || manifest.runtime?.dockerfile || manifest.runtime?.dockerfileInline,
    );
    const allowBootstrapRuntime = Boolean(
      modeRequirements.supportsBootstrapRuntime &&
        manifest.runtime?.bootstrap !== false &&
        !hasManualRuntime,
    );
    const allOnlineMachines = Object.values(deps.record.getState().machines).filter(
      (m) => m.status === "online" && !m.degraded,
    );
    const deviceMatched = allOnlineMachines.filter((m) =>
      M.machineMatchesDevicePool(m, manifest.device),
    );
    const matchedMachines = deviceMatched.length > 0 ? deviceMatched : allOnlineMachines;
    const deviceHints: Array<R<{ pluginId: string; hints: P.DeviceRuntimeHints }>> = [];
    for (const dp of deps.pluginHost?.devices.values() ?? []) {
      if (dp.runtimeHints) deviceHints.push({ pluginId: dp.id, hints: dp.runtimeHints });
    }
    const attempt = run.bootstrap?.attempt ?? 1;

    emit({ type: "bootstrap.stage", stage: "mirroring", message: "Mirroring repository..." });
    let repoSource: BootstrapRepoSource | null = null;
    if (deps.resolveRepoSource) {
      repoSource = await deps.resolveRepoSource(
        run.campaignId,
        manifest,
        campaign.repoUrl,
        campaign.gitCredentialId,
      );
    }
    if (!repoSource) {
      const src = str(campaign.repoUrl) || str(manifest.repo);
      if (!src) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Repository URL is required for Teacher bootstrap.",
        );
      }
      const hash = createHash("sha256").update(src).digest("hex").slice(0, 10);
      repoSource = {
        repoId: `boot_${sanitizeId(run.campaignId, "cmp")}_${hash}`,
        src,
        ...(manifest.baseRef ? { ref: manifest.baseRef } : {}),
        ...(campaign.gitCredentialId ? { gitCredentialId: campaign.gitCredentialId } : {}),
      };
    }
    if (repoSource.src) {
      await deps.worktrees.ensureBareMirror(repoSource.repoId, repoSource.src, {
        gitCredentialId: repoSource.gitCredentialId ?? campaign.gitCredentialId ?? null,
      });
    }

    const trialId = `boot_${sanitizeId(runId, "run")}_${attempt}_${randomBytes(3).toString("hex")}`;
    let checkoutRef = repoSource.ref ?? manifest.baseRef;
    if (checkoutRef) {
      const resolved = await deps.worktrees.resolveCommitSha(repoSource.repoId, checkoutRef);
      if (!resolved) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Base ref "${checkoutRef}" was not found in repository "${repoSource.repoId}".`,
        );
      }
      checkoutRef = resolved;
    }
    wt = await deps.worktrees.createTrialWorktree({
      repoId: repoSource.repoId,
      trialId,
      ref: checkoutRef,
    });
    const scratchDir = path.join(deps.scratchRoot, `bootstrap-${trialId}`);
    zone = await deps.wall.createZone({
      runId,
      laneId: "bootstrap",
      workspaceDir: wt.worktreeDir,
      scratchDir,
      limits: { memoryMb: 512, diskMb: 256, timeoutMs: 30_000 },
    });

    const teacherSpec = M.resolveAdvisorModelSpec(run.config, "teacher");
    const resolved = await deps.resolveModel({
      runId,
      role: "advisor",
      attemptId: `bootstrap-${attempt}`,
      specOverride: teacherSpec,
    });
    provenance = resolved.provenance;

    emit({
      type: "bootstrap.stage",
      stage: "inspecting",
      message: "Teacher inspecting repository...",
      model: provenance,
    });

    const inspectedFiles = new Set<string>();
    let proposed: ProposedRaw | null = null;
    const activeZone = zone;
    const tools: P.HarnessTool[] = [
      {
        name: "list_files",
        description: "List files in the repository workspace (read-only).",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
        },
        idempotent: true,
        writes: false,
        execute: (input) => activeZone.listFiles(isObj(input) ? str(input.path) || "." : "."),
      },
      {
        name: "read_file",
        description: "Read a file from the repository workspace (read-only).",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            offset: { type: "number" },
            limit: { type: "number" },
          },
          required: ["path"],
        },
        idempotent: true,
        writes: false,
        execute: async (input) => {
          if (!isObj(input)) throw new ThermiteError("VALIDATION_ERROR", "Missing path.");
          const p = str(input.path);
          if (!p) throw new ThermiteError("VALIDATION_ERROR", "Path must be non-empty.");
          const offset = typeof input.offset === "number" ? input.offset : undefined;
          const limit = typeof input.limit === "number" ? input.limit : undefined;
          const content = await activeZone.readFile(p, {
            ...(offset !== undefined ? { offset } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          inspectedFiles.add(p);
          return content;
        },
      },
      {
        name: "propose_campaign_config",
        description:
          manifest.mode === "goal"
            ? "Submit the proposed Thermite goal campaign configuration (with concrete verifiable goals and optional runtime) after inspecting the repository."
            : "Submit the proposed Thermite hill-climb configuration (with optional runtime) after inspecting the repository.",
        inputSchema: buildProposeSchema(manifest.mode, allowBootstrapRuntime, manifest),
        idempotent: true,
        writes: false,
        execute: async (input) => {
          proposed = validateProposalInput(input, manifest.mode, manifest, allowBootstrapRuntime);
          return { ok: true, summary: proposed.summary };
        },
      },
    ];

    const kbTools = (await deps.kbToolsForRole?.({ run, role: "teacher" })) ?? [];
    const readOnlyKbTools = kbTools.filter((t) => !t.writes);
    const kbBrief = (await deps.kbBriefForRole?.({ run, role: "teacher" }))?.trim();
    const extCtx: P.BootstrapExtensionContext = {
      runId,
      campaignId: run.campaignId,
      mode: manifest.mode,
      device: manifest.device,
      ...(campaign.repoUrl || manifest.repo ? { repoUrl: campaign.repoUrl ?? manifest.repo } : {}),
      ...(manifest.objective || run.bootstrap?.objective
        ? { objective: manifest.objective ?? run.bootstrap?.objective }
        : {}),
      machines: matchedMachines.map((m) => ({
        machineId: m.machineId,
        wallPlugin: m.wallPlugin,
        devices: m.devices,
        runtimeCapabilities: m.runtimeCapabilities,
        artifacts: m.artifacts,
      })),
    };
    const resolvedExt = await resolveSessionAgentExtensions({
      pluginHost: deps.pluginHost,
      runId,
      campaignId: run.campaignId,
      mode: manifest.mode,
      role: "teacher",
      stage: "bootstrap",
      nowMs: now(),
      device: manifest.device,
      ...(campaign.repoUrl || manifest.repo ? { repoUrl: campaign.repoUrl ?? manifest.repo } : {}),
      ...(manifest.objective || run.bootstrap?.objective
        ? { objective: manifest.objective ?? run.bootstrap?.objective }
        : {}),
      ...(extCtx.machines ? { machines: extCtx.machines } : {}),
      ...(manifest.extensions ? { campaignExtensions: manifest.extensions } : {}),
      ...(deps.getAgentExtensionApprovals
        ? { getAgentExtensionApprovals: deps.getAgentExtensionApprovals }
        : {}),
      ...(deps.isOfflineMode ? { isOfflineMode: deps.isOfflineMode } : {}),
      additionalReservedToolNames: [
        ...tools.map((t) => t.name),
        ...readOnlyKbTools.map((t) => t.name),
      ],
    });
    const baseInstructions =
      manifest.mode === "goal"
        ? "You are Thermite's Teacher setting up a goal campaign from a plain-English objective. " +
          "Inspect the repository read-only with list_files and read_file, determine concrete verifiable goals[] (each with a short unique id, runnable command, and optional metric/op/value threshold or review flag), plus optional build command, correctness check, safety guards, editable paths, and container runtime environment when needed, then call propose_campaign_config."
        : "You are Thermite's Teacher setting up a hill-climb optimization campaign from a plain-English objective. " +
          "Inspect the repository read-only with list_files and read_file, determine the exact build, benchmark run, correctness check, primary score metric/direction, optional secondary/tertiary metrics, safety guards, editable paths, and container runtime environment when needed, then call propose_campaign_config.";
    const instructions = kbBrief ? `${baseInstructions}\n\n${kbBrief}` : baseInstructions;
    const basePrompt = buildBootstrapPrompt(manifest, run, {
      modeRequirements,
      allowBootstrapRuntime,
      matchedMachines,
      deviceHints,
      checkedOutCommit: wt.baseCommit,
    });
    const prompt = appendExtensionPrompt(basePrompt, resolvedExt.promptMarkdown);

    const events: P.HarnessEvent[] = [];
    let turnEnd: Extract<P.HarnessEvent, { type: "turn_end" }> | undefined;
    let session: P.HarnessSession | null = null;
    const onAbort = () => {
      void session?.cancel("abort").catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { model, provider, credentials, onCredentials, refreshLock, limits } = resolved.config;
      const bootSessionId = `boot-${sanitizeId(runId, "run")}-${attempt}`;
      session = await deps.harness.openSession({
        sessionId: bootSessionId,
        role: "bootstrap",
        laneId: "bootstrap",
        model,
        provider,
        credentials,
        ...(onCredentials ? { onCredentials } : {}),
        ...(refreshLock ? { refreshLock } : {}),
        instructions,
        tools: [...tools, ...readOnlyKbTools, ...resolvedExt.allSessionTools],
        workspaceDir: activeZone.workspaceDir,
      });
      const turnOpts = signal ? { limits, signal } : { limits };
      for await (const ev of session.runTurn(prompt, turnOpts)) {
        events.push(ev);
        if (
          ev.type === "reasoning_delta" ||
          ev.type === "text_delta" ||
          ev.type === "tool_start" ||
          ev.type === "tool_end"
        ) {
          emit({ ...ev, sessionId: bootSessionId, role: "teacher" }, "harness");
        } else if (ev.type === "turn_end") {
          turnEnd = ev;
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (session) await session.close();
    }

    usage = aggregateModelUsage(events);
    if (usage && usage.calls > 0) {
      await deps.record
        .dispatch({
          type: "usage.recorded",
          runId,
          laneId: "bootstrap",
          role: "bootstrap",
          model: provenance,
          usage,
        })
        .catch(() => undefined);
    }

    if (turnEnd?.stopReason === "error" || turnEnd?.stopReason === "cancelled") {
      return await fail(
        turnEnd.error
          ? `Teacher bootstrap turn failed: ${turnEnd.error}`
          : `Teacher bootstrap turn stopped (${turnEnd.stopReason}).`,
      );
    }
    if (!proposed) {
      return await fail(
        "Teacher finished without calling propose_campaign_config. Retry with more specific guidance.",
      );
    }

    let acceptedProposal = proposed as ProposedRaw;
    const mountNormalizers: Pick<P.AgentRoleExtension, "id" | "normalizeProposedMount">[] = [];
    const seenNormalizerIds = new Set<string>();
    for (const ext of deps.pluginHost?.getAgentExtensions?.() ?? []) {
      if (
        (ext.roles === undefined || ext.roles.includes("teacher")) &&
        typeof ext.normalizeProposedMount === "function" &&
        !seenNormalizerIds.has(ext.id)
      ) {
        seenNormalizerIds.add(ext.id);
        mountNormalizers.push(ext);
      }
    }
    for (const ext of deps.pluginHost?.getBootstrapExtensions?.() ?? []) {
      if (typeof ext.normalizeProposedMount === "function" && !seenNormalizerIds.has(ext.id)) {
        seenNormalizerIds.add(ext.id);
        mountNormalizers.push(ext);
      }
    }
    if (acceptedProposal.runtime?.mounts?.length && mountNormalizers.length > 0) {
      const normalizedMounts: M.CampaignRuntimeMount[] = [];
      for (const rawMount of acceptedProposal.runtime.mounts) {
        let curMount = rawMount;
        for (const ext of mountNormalizers) {
          if (ext.normalizeProposedMount) {
            curMount = await ext.normalizeProposedMount(curMount, extCtx);
          }
        }
        const checked = CampaignRuntimeMountSchema.safeParse(curMount);
        if (!checked.success) {
          const msg = checked.error.issues
            .map((i) => `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`)
            .join("; ");
          return await fail(`Bootstrap extension produced invalid runtime mount: ${msg}`);
        }
        normalizedMounts.push(checked.data);
      }
      acceptedProposal = {
        ...acceptedProposal,
        runtime: { ...acceptedProposal.runtime, mounts: normalizedMounts },
      };
    }
    emit({
      type: "bootstrap.stage",
      stage: "validating",
      message: "Validating proposed thermite.yaml...",
    });
    const yaml = renderBootstrappedCampaignYaml(manifest, acceptedProposal);
    const validated = parseCampaignYaml(yaml, { strict: true });
    if (!validated.valid || !validated.manifest) {
      return await fail(
        `Generated thermite.yaml failed validation: ${validated.errors.join("; ")}`,
      );
    }
    const validatedManifest = validated.manifest;
    if (validatedManifest.mode === "hill_climb" && !validatedManifest.run?.trim()) {
      return await fail('Generated hill-climb thermite.yaml must define a non-empty "run".');
    }
    if (validatedManifest.mode === "goal" && !validatedManifest.goals?.length) {
      return await fail("Generated goal thermite.yaml must define at least one goal.");
    }

    let summary = acceptedProposal.summary;
    if (!isDefaultEditablePaths(manifest.editable_paths)) {
      const repoFiles = await activeZone.listFiles(".").catch(() => [] as string[]);
      if (
        repoFiles.length > 0 &&
        !repoFiles.some((f) => matchesEditablePaths(f, validatedManifest.editable_paths))
      ) {
        const suggested = normalizeEditablePaths(acceptedProposal.editablePaths ?? []);
        const suggestionNote = suggested.length
          ? ` (Teacher suggested [${suggested.join(", ")}])`
          : "";
        const warning = `Warning: explicit editable_paths [${validatedManifest.editable_paths.join(", ")}] matched 0 files in the repository${suggestionNote}.`;
        emit({ type: "bootstrap.warning", warning });
        summary = `${summary} — ${warning}`;
      }
    }

    const includeScore =
      validatedManifest.mode !== "goal" ||
      Boolean(validatedManifest.scoreExplicit || acceptedProposal.score);
    const proposal: M.BootstrapProposal = {
      yaml,
      summary,
      rationale: acceptedProposal.rationale,
      inspectedFiles: [...inspectedFiles].sort(),
      ...(validatedManifest.build ? { build: validatedManifest.build } : {}),
      ...(validatedManifest.run ? { run: validatedManifest.run } : {}),
      ...(validatedManifest.check ? { check: validatedManifest.check } : {}),
      ...(includeScore
        ? { metric: validatedManifest.score.metric, direction: validatedManifest.score.direction }
        : {}),
      ...(validatedManifest.goals?.length ? { goals: validatedManifest.goals } : {}),
      ...(validatedManifest.secondaryMetrics?.length
        ? { secondaryMetrics: validatedManifest.secondaryMetrics }
        : {}),
      ...(validatedManifest.tertiaryMetrics?.length
        ? { tertiaryMetrics: validatedManifest.tertiaryMetrics }
        : {}),
      ...(validatedManifest.guards?.length ? { guards: validatedManifest.guards } : {}),
      editablePaths: validatedManifest.editable_paths,
      device: validatedManifest.device,
      ...(validatedManifest.runtime ? { runtime: validatedManifest.runtime } : {}),
    };

    await deps.record.dispatch({
      type: "run.bootstrap_proposed",
      runId,
      proposal,
      model: provenance,
    });
    emit({ type: "bootstrap.ready", proposal, model: provenance });
    return {
      ok: true,
      proposal,
      model: provenance,
      ...(usage ? { usage } : {}),
    };
  } catch (err) {
    return await fail(errMsg(err));
  } finally {
    flushBootDelta();
    if (deps.logIngestWriter && bootOutcome) {
      await deps.logIngestWriter
        .markStreamOutcome(bootStreamId, bootOutcome, now())
        .catch(() => {});
    }
    if (zone) await zone.destroy().catch(() => undefined);
    if (wt) await wt.destroy().catch(() => undefined);
  }
}
