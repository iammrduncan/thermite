import { createHash } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  type AdvisorEffect,
  type AdvisorHandler,
  type AdvisorOutput,
  aggregateModelUsage,
  type EngineKbBriefFn,
  type EngineKbRole,
  type EngineKbToolsFn,
  type ModelConfigResolver,
  type RecordAdvisorHookInput,
  type RunSteeringRegistry,
} from "./scheduler.ts";

type R<T> = Readonly<T>;
type Obj = Record<string, unknown>;

const FINDING_KINDS = new Set<M.AuditFindingKind>(["clean", "note", "defect", "gaming"]);
const DIRECTIVE_KINDS = new Set<M.DirectiveKind>(["avoid", "focus", "constraint"]);
const SEVERITIES = new Set<"low" | "medium" | "high">(["low", "medium", "high"]);
const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "for",
  "on",
  "with",
  "and",
  "or",
  "is",
  "are",
  "be",
  "by",
  "at",
  "as",
  "that",
  "this",
  "it",
  "from",
]);

export type TeacherMemberResult = R<{
  index: number;
  model?: M.AttemptModelProvenance;
  ok: boolean;
  summary?: string;
  directives: readonly M.ScopedDirective[];
  error?: string;
  usage?: M.UsageTotals;
}>;

export type AdvisorRunResult = R<{
  finding?: M.AuditFinding;
  directives?: readonly M.ScopedDirective[];
  summary?: string;
  model?: M.AttemptModelProvenance;
  teachers?: readonly TeacherMemberResult[];
  combinerUsed?: boolean;
  combinerModel?: M.AttemptModelProvenance;
  combinerError?: string;
  preservedDirectives?: readonly M.ScopedDirective[];
}>;

export type AdvisorWorkspaceToolsHandle = R<{
  tools: readonly P.HarnessTool[];
  cleanup: () => Promise<void>;
}>;

export type AdvisorRunnerDeps = R<{
  harness: P.HarnessPlugin;
  resolveModel: ModelConfigResolver;
  dispatch: (event: M.DomainEvent) => Promise<M.ReduceResult>;
  now?: () => number;
  runSignal?: AbortSignal;
  publishLive?: (runId: string, payload: R<Obj>, channel?: string) => void;
  kbToolsForRole?: EngineKbToolsFn;
  kbBriefForRole?: EngineKbBriefFn;
  onRecordAdvisor?: (input: RecordAdvisorHookInput) => Promise<void> | void;
  steering?: RunSteeringRegistry;
  buildWorkspaceTools?: (
    run: M.RunState,
    targetAttempt: M.AttemptState | undefined,
    signal?: AbortSignal,
  ) => Promise<AdvisorWorkspaceToolsHandle | null>;
  buildIdeaTools?: (
    run: M.RunState,
    role: M.AdvisorRole,
    targetAttemptId?: string,
  ) => readonly P.HarnessTool[];
  getCumulativeDiff?: (run: M.RunState, attempt: M.AttemptState) => Promise<string | null>;
  getAttemptStepDiagnostics?: (run: M.RunState, attempt: M.AttemptState) => Promise<string | null>;
  getHiddenEvidence?: (run: M.RunState, attempt: M.AttemptState) => Promise<string | null>;
}>;

export type AdvisorRunner = R<{
  onAdvisor: AdvisorHandler;
  runAdvisor: (
    ef: AdvisorEffect,
    state: M.ControlState,
    signal?: AbortSignal,
  ) => Promise<AdvisorRunResult | null>;
  runTeacherRound: (
    ef: AdvisorEffect,
    state: M.ControlState,
    signal?: AbortSignal,
  ) => Promise<AdvisorRunResult>;
}>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const safeSid = (...ps: string[]) =>
  ps
    .join("-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 255);
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function directiveIdeaSignature(text: string): string {
  const raw = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const meaningful = raw.filter((w) => !STOP_WORDS.has(w));
  const tokens = meaningful.length ? meaningful : raw;
  return [...new Set(tokens)].sort().join(" ");
}

export function dedupeDirectives(
  directives: readonly M.ScopedDirective[],
): readonly M.ScopedDirective[] {
  const seenIds = new Set<string>();
  const seenSigs = new Set<string>();
  const out: M.ScopedDirective[] = [];
  for (const d of directives) {
    const sig = directiveIdeaSignature(d.instruction);
    if (seenIds.has(d.id) || (sig && seenSigs.has(sig))) continue;
    seenIds.add(d.id);
    if (sig) seenSigs.add(sig);
    out.push(d);
  }
  return out;
}

export function preserveOmittedDirectives(
  combined: readonly M.ScopedDirective[],
  teacherDirectives: readonly M.ScopedDirective[],
  coveredIds: readonly string[] = [],
): R<{
  directives: readonly M.ScopedDirective[];
  preserved: readonly M.ScopedDirective[];
}> {
  const merged = [...dedupeDirectives(combined)];
  const covered = new Set<string>(coveredIds);
  const mergedSigs = new Set<string>();
  for (const d of merged) {
    covered.add(d.id);
    const sig = directiveIdeaSignature(d.instruction);
    if (sig) mergedSigs.add(sig);
  }
  const preserved: M.ScopedDirective[] = [];
  for (const td of dedupeDirectives(teacherDirectives)) {
    const sig = directiveIdeaSignature(td.instruction);
    if (covered.has(td.id) || (sig && mergedSigs.has(sig))) continue;
    covered.add(td.id);
    if (sig) mergedSigs.add(sig);
    merged.push(td);
    preserved.push(td);
  }
  return { directives: merged, preserved };
}

function makeDirectiveId(prefix: string, instruction: string, index: number): string {
  const h = createHash("sha256").update(instruction).digest("hex").slice(0, 8);
  return `${prefix}-${index + 1}-${h}`;
}

function parseDirectives(
  raw: unknown,
  role: M.AdvisorRole,
  nowMs: number,
  idPrefix: string,
): M.ScopedDirective[] {
  if (!Array.isArray(raw)) return [];
  const out: M.ScopedDirective[] = [];
  for (const [idx, item] of raw.entries()) {
    if (!isObj(item)) continue;
    const instruction = str(item.instruction ?? item.text ?? item.title);
    if (!instruction) continue;
    const rawKind = str(item.kind);
    const kind: M.DirectiveKind = DIRECTIVE_KINDS.has(rawKind as M.DirectiveKind)
      ? (rawKind as M.DirectiveKind)
      : "focus";
    const id = str(item.id) || makeDirectiveId(idPrefix, instruction, idx);
    const laneId = str(item.laneId ?? item.lane_id) || undefined;
    const pathPattern = str(item.pathPattern ?? item.path_pattern) || undefined;
    const condition = str(item.condition) || undefined;
    out.push({
      id,
      kind,
      instruction,
      sourceRole: role,
      createdAt: nowMs,
      ...(laneId ? { laneId } : {}),
      ...(pathPattern ? { pathPattern } : {}),
      ...(condition ? { condition } : {}),
    });
  }
  return out;
}

function parseFinding(raw: unknown): M.AuditFinding | undefined {
  if (!isObj(raw)) return undefined;
  const rawKind = str(raw.kind);
  if (!FINDING_KINDS.has(rawKind as M.AuditFindingKind)) return undefined;
  const kind = rawKind as M.AuditFindingKind;
  const summary = str(raw.summary);
  if (!summary) return undefined;
  const rawSev = str(raw.severity);
  const severity = SEVERITIES.has(rawSev as "low" | "medium" | "high")
    ? (rawSev as "low" | "medium" | "high")
    : undefined;
  const evidence = str(raw.evidence) || undefined;
  return {
    kind,
    summary,
    ...(severity ? { severity } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

function tryParseJsonObject(text: string): Obj | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() || trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const DIRECTIVE_ITEM_SCHEMA: Obj = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["avoid", "focus", "constraint"] },
    instruction: { type: "string" },
    laneId: { type: "string" },
    pathPattern: { type: "string" },
    condition: { type: "string" },
  },
  required: ["kind", "instruction"],
};

function buildAdvisorSubmitTool(
  role: M.AdvisorRole,
  nowMs: number,
  idPrefix: string,
  onCapture: (out: {
    finding?: M.AuditFinding;
    directives: M.ScopedDirective[];
    summary?: string;
  }) => void,
): P.HarnessTool {
  const needsFinding = role === "auditor" || role === "reviewer";
  return {
    name: "submit_advisor_output",
    description: needsFinding
      ? `Submit structured ${role} audit finding and optional directives.`
      : `Submit structured ${role} summary and scoped directives.`,
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        ...(needsFinding
          ? {
              finding: {
                type: "object",
                properties: {
                  kind: { type: "string", enum: ["clean", "note", "defect", "gaming"] },
                  summary: { type: "string" },
                  severity: { type: "string", enum: ["low", "medium", "high"] },
                  evidence: { type: "string" },
                },
                required: ["kind", "summary"],
              },
            }
          : {}),
        directives: { type: "array", items: DIRECTIVE_ITEM_SCHEMA },
      },
      required: needsFinding ? ["finding"] : ["directives"],
    },
    idempotent: true,
    writes: false,
    async execute(input) {
      if (!isObj(input)) throw new ThermiteError("VALIDATION_ERROR", "Expected JSON object input.");
      const finding = parseFinding(input.finding);
      if (needsFinding && !finding) {
        throw new ThermiteError("VALIDATION_ERROR", "finding with kind and summary is required.");
      }
      const directives = parseDirectives(input.directives, role, nowMs, idPrefix);
      const summary = str(input.summary) || finding?.summary || undefined;
      onCapture({ finding, directives, summary });
      return { ok: true, directiveCount: directives.length, ...(finding ? { finding } : {}) };
    },
  };
}

function buildCombinerSubmitTool(
  nowMs: number,
  onCapture: (out: {
    directives: M.ScopedDirective[];
    coveredIds: string[];
    summary?: string;
  }) => void,
): P.HarnessTool {
  return {
    name: "submit_combined_directives",
    description:
      "Submit synthesized directives combining all teacher reviews without dropping distinct ideas.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        directives: { type: "array", items: DIRECTIVE_ITEM_SCHEMA },
        coveredIds: {
          type: "array",
          items: { type: "string" },
          description: "IDs of teacher directives merged or represented by your synthesized set.",
        },
      },
      required: ["directives"],
    },
    idempotent: true,
    writes: false,
    async execute(input) {
      if (!isObj(input)) throw new ThermiteError("VALIDATION_ERROR", "Expected JSON object input.");
      const directives = parseDirectives(input.directives, "teacher", nowMs, "comb");
      const coveredIds = Array.isArray(input.coveredIds)
        ? input.coveredIds.map(str).filter(Boolean)
        : [];
      const summary = str(input.summary) || undefined;
      onCapture({ directives, coveredIds, summary });
      return { ok: true, directiveCount: directives.length, coveredCount: coveredIds.length };
    },
  };
}

function buildRunSummaryContext(
  ef: AdvisorEffect,
  run: M.RunState,
  state: M.ControlState,
  nowMs: number,
  extra?: R<{
    cumulativeDiff?: string | null;
    stepDiagnostics?: string | null;
    hiddenEvidence?: string | null;
  }>,
): string {
  const attempts = Object.values(state.attempts)
    .filter((a) => a.runId === run.runId)
    .slice(-10);
  const target = ef.targetId ? state.attempts[ef.targetId] : undefined;
  const includeHidden = ef.role === "auditor";
  const lines = [
    `Run: ${run.runId} (campaign=${run.campaignId}, mode=${run.mode}, status=${run.status}, epoch=${run.judgeEpoch ?? 1})`,
    `Trigger reason: ${ef.reason}`,
    ...(run.championAttemptId ? [`Current champion: ${run.championAttemptId}`] : []),
    ...(run.mode === "goal" && run.frontierAttemptId
      ? [
          `Goal frontier: ${run.frontierAttemptId} (stage=${run.frontierStage ?? "unknown"}, met=[${(run.frontierMetMask ?? []).join(", ")}], gen=${run.frontierGeneration ?? 0})`,
        ]
      : []),
    ...(run.epochBaseCommitRef ? [`Epoch base commit: ${run.epochBaseCommitRef}`] : []),
  ];
  if (target) {
    lines.push(
      `Target attempt: ${target.attemptId} (lane=${target.laneId}, status=${target.status}, commit=${target.commitRef})`,
      `Target summary: ${target.summary}`,
    );
    if (target.verdict) {
      lines.push(
        `Target verdict: ${target.verdict.outcome} (delta=${target.verdict.metricDelta ?? 0}, ${target.verdict.summary ?? ""})`,
      );
      const rawDetails = isObj(target.verdict.details) ? target.verdict.details : undefined;
      const rawGoalChecks = Array.isArray(rawDetails?.goalChecks) ? rawDetails.goalChecks : [];
      const visibleChecks = rawGoalChecks.filter(
        (c) => isObj(c) && (includeHidden || c.hidden !== true),
      );
      if (visibleChecks.length > 0) {
        lines.push("Target goal checks:");
        for (const c of visibleChecks.slice(0, 30)) {
          if (!isObj(c)) continue;
          const gid = str(c.goalId) || "goal";
          const passed = c.passed === true ? "PASS" : "FAIL";
          const statusNote = c.carriedForward === true ? " (carried_forward)" : "";
          const det = str(c.detail) ? ` — ${str(c.detail).slice(0, 180)}` : "";
          lines.push(`- ${gid}: ${passed}${statusNote}${det}`);
        }
      }
    }
  }
  if (extra?.stepDiagnostics?.trim()) {
    lines.push("", "Target step diagnostics:", extra.stepDiagnostics.trim().slice(0, 8_000));
  }
  if (extra?.cumulativeDiff?.trim()) {
    lines.push(
      "",
      `Cumulative diff (${run.epochBaseCommitRef ?? "epoch_base"}..${target?.commitRef ?? "candidate"}):`,
      "```diff",
      extra.cumulativeDiff.trim().slice(0, 24_000),
      "```",
    );
  }
  if (includeHidden && extra?.hiddenEvidence?.trim()) {
    lines.push(
      "",
      "Hidden Judge evidence (AUDITOR-ONLY — NEVER leak to worker-readable KB or directives):",
      extra.hiddenEvidence.trim().slice(0, 8_000),
    );
  }
  if (attempts.length) {
    lines.push("", "Recent attempts:");
    for (const a of attempts) {
      const vo = a.verdict ? `${a.verdict.outcome} (${a.verdict.metricDelta ?? 0})` : a.status;
      lines.push(`- ${a.attemptId} [${a.laneId}]: ${vo} — ${a.summary.slice(0, 160)}`);
    }
  }
  const activeIdeas = Object.values(state.ideas)
    .filter((i) => i.runId === run.runId && (i.status === "queued" || i.status === "claimed"))
    .sort(
      (a, b) =>
        M.IDEA_PRIORITY_RANK[b.priority] - M.IDEA_PRIORITY_RANK[a.priority] ||
        (b.score ?? -1) - (a.score ?? -1) ||
        b.endorsements - a.endorsements ||
        a.enqueuedAt - b.enqueuedAt ||
        a.ideaId.localeCompare(b.ideaId),
    )
    .slice(0, 15);
  if (activeIdeas.length > 0 && (ef.role === "teacher" || ef.role === "reviewer")) {
    lines.push("", "Priority Idea Queue (active):");
    for (const idea of activeIdeas) {
      const claimTag = idea.status === "claimed" ? ` [claimed:${idea.claimedByLaneId ?? "?"}]` : "";
      const goalsTag =
        idea.payload.mode === "goal" && idea.payload.targetGoalIds?.length
          ? ` goals=[${idea.payload.targetGoalIds.join(",")}]`
          : "";
      lines.push(
        `- [${idea.ideaId}] (${idea.priority}, ${idea.provenance.producerKind}${claimTag}${goalsTag}) ${idea.title}`,
      );
    }
  }
  const activeDirs = M.selectActiveDirectives(run, undefined, nowMs);
  if (activeDirs.length) {
    lines.push("", "Active directives:");
    for (const d of activeDirs) {
      lines.push(`- [${d.id}] (${d.kind}) ${d.instruction}`);
    }
  }
  return lines.join("\n");
}

function roleInstructions(role: EngineKbRole): string {
  if (role === "auditor") {
    return [
      "You are the Thermite Auditor.",
      "Inspect the candidate attempt AND the cumulative diff from epoch base (not only the latest step diff) for defects, benchmark gaming, overfitting, or contract violations.",
      "Anti-stubbing rubric: actively check whether the cumulative diff introduces zero-stubbing, hardcoded outputs, bypassed or weakened checks/assertions, dummy implementations, or silent fallbacks anywhere across ancestor commits.",
      "Use read_file, list_files, and search_files to verify suspicious code paths directly in the workspace.",
      "NEVER copy hidden test commands, hidden file paths, or raw auditor evidence into worker-visible directives.",
      "Call submit_advisor_output with your structured finding (kind: clean | note | defect | gaming).",
    ].join(" ");
  }
  if (role === "reviewer") {
    return [
      "You are the Thermite Reviewer.",
      "Review the cumulative diff from epoch base, goal checks, step diagnostics, and workspace files (via read_file/list_files/search_files) to verify whether the goal attempt genuinely satisfies all acceptance criteria without stubbing, hardcoded shortcuts, or regressions.",
      "If you spot a concrete follow-up or regression fix, you may also call propose_idea.",
      "Call submit_advisor_output with your structured finding (kind: clean | note | defect | gaming).",
    ].join(" ");
  }
  if (role === "combiner") {
    return "You are the Thermite Teacher Combiner. Synthesize multiple independent teacher reviews into one unified directive set. Preserve every distinct idea and list all covered teacher directive IDs in coveredIds when calling submit_combined_directives.";
  }
  return [
    "You are a Thermite Teacher advisor.",
    "Review run progress, frontier, recent attempts, diagnostics, workspace files (read_file/list_files/search_files), and KB knowledge.",
    "1. Update KB notes in lessons/, research/, or plans/ (via kb_write) when you synthesize reusable insights.",
    "2. Curate the Priority Idea Queue using list_ideas, update_idea, and dismiss_idea (reprioritize high-leverage leads, dismiss stale/redundant ideas).",
    "3. Enqueue at least 1 novel idea via propose_idea (with novel: true) proposing an unexplored angle nobody has tried yet.",
    "4. Emit concise, actionable scoped directives (avoid, focus, constraint) via submit_advisor_output.",
  ].join(" ");
}

export function createAdvisorRunner(deps: AdvisorRunnerDeps): AdvisorRunner {
  const now = deps.now ?? (() => Date.now());
  let seq = 0;

  async function recordUsage(
    runId: string,
    attemptId: string | undefined,
    model: M.AttemptModelProvenance,
    usage: M.UsageTotals | undefined,
  ) {
    if (!usage || usage.calls <= 0) return;
    await deps.dispatch({
      type: "usage.recorded",
      runId,
      ...(attemptId ? { attemptId } : {}),
      role: "advisor",
      model,
      usage,
    });
  }

  async function execAdvisorSession(params: {
    run: M.RunState;
    kbRole: EngineKbRole;
    attemptId?: string;
    specOverride: M.ModelSpec;
    sessionTag: string;
    prompt: string;
    extraTools: readonly P.HarnessTool[];
    deadlineAt?: number;
    signal?: AbortSignal;
  }) {
    const {
      run,
      kbRole,
      attemptId,
      specOverride,
      sessionTag,
      prompt,
      extraTools,
      deadlineAt,
      signal,
    } = params;
    const sigs: AbortSignal[] = [];
    if (deps.runSignal) sigs.push(deps.runSignal);
    if (signal) sigs.push(signal);
    if (deadlineAt !== undefined) {
      sigs.push(AbortSignal.timeout(Math.max(1, deadlineAt - now())));
    }
    const sig = sigs.length === 0 ? undefined : sigs.length === 1 ? sigs[0] : AbortSignal.any(sigs);
    if (sig?.aborted) {
      throw new ThermiteError("CONFLICT", "Advisor turn aborted or deadline expired.");
    }
    const { config, provenance } = await deps.resolveModel({
      runId: run.runId,
      role: "advisor",
      attemptId: attemptId ?? `${sessionTag}-${++seq}`,
      specOverride,
    });
    const kbCtx = { run, role: kbRole, attemptId };
    const kbBrief = (await deps.kbBriefForRole?.(kbCtx))?.trim();
    const rawKbTools = (await deps.kbToolsForRole?.(kbCtx)) ?? [];
    // Defense-in-depth: Auditor MUST NEVER receive kb_write (prevents leaking hidden evidence to worker-readable KB).
    const kbTools =
      kbRole === "auditor" ? rawKbTools.filter((t) => t.name !== "kb_write") : rawKbTools;
    const baseInstr = roleInstructions(kbRole);
    const instructions = kbBrief ? `${baseInstr}\n\n${kbBrief}` : baseInstr;
    const events: P.HarnessEvent[] = [];
    let text = "";
    let turnEnd: Extract<P.HarnessEvent, { type: "turn_end" }> | undefined;
    let session: P.HarnessSession | null = null;
    const onAbort = () => {
      void session?.cancel("abort").catch(() => undefined);
    };
    sig?.addEventListener("abort", onAbort, { once: true });
    let caught: unknown;
    let hasCaught = false;
    try {
      session = await deps.harness.openSession({
        sessionId: safeSid(run.runId, sessionTag, String(++seq)),
        role: "advisor",
        laneId: "advisor",
        ...(attemptId ? { attemptId } : {}),
        model: config.model,
        provider: config.provider,
        credentials: config.credentials,
        ...(config.onCredentials ? { onCredentials: config.onCredentials } : {}),
        instructions,
        tools: [...extraTools, ...kbTools],
      });
      deps.steering?.registerSession({
        runId: run.runId,
        sessionId: session.sessionId,
        laneId: "advisor",
        role: "advisor",
        ...(attemptId ? { attemptId } : {}),
        session,
      });
      const turnOpts = sig ? { limits: config.limits, signal: sig } : { limits: config.limits };
      for await (const ev of session.runTurn(prompt, turnOpts)) {
        events.push(ev);
        if (ev.type === "text_delta") text += ev.delta;
        else if (ev.type === "turn_end") turnEnd = ev;
      }
    } catch (err) {
      caught = err;
      hasCaught = true;
    } finally {
      sig?.removeEventListener("abort", onAbort);
      if (session) {
        deps.steering?.unregisterSession(run.runId, session.sessionId);
        await session.close();
      }
    }
    const usage = aggregateModelUsage(events);
    await recordUsage(run.runId, attemptId, provenance, usage).catch(() => undefined);
    if (hasCaught) throw caught;
    if (turnEnd?.stopReason === "error" || turnEnd?.stopReason === "cancelled") {
      throw new ThermiteError(
        "INTERNAL",
        turnEnd.error
          ? `Advisor turn failed: ${turnEnd.error}`
          : `Advisor turn stopped (${turnEnd.stopReason})`,
        { model: provenance },
      );
    }
    return { text, events, provenance, usage };
  }

  async function resolveContextExtras(
    ef: AdvisorEffect,
    run: M.RunState,
    state: M.ControlState,
  ): Promise<{
    target?: M.AttemptState;
    cumulativeDiff: string | null;
    stepDiagnostics: string | null;
    hiddenEvidence: string | null;
  }> {
    const target =
      (ef.targetId ? state.attempts[ef.targetId] : undefined) ??
      (run.frontierAttemptId ? state.attempts[run.frontierAttemptId] : undefined) ??
      (run.championAttemptId ? state.attempts[run.championAttemptId] : undefined);
    const [cumulativeDiff, stepDiagnostics, hiddenEvidence] = await Promise.all([
      target && deps.getCumulativeDiff
        ? deps.getCumulativeDiff(run, target).catch(() => null)
        : Promise.resolve(null),
      target && deps.getAttemptStepDiagnostics
        ? deps.getAttemptStepDiagnostics(run, target).catch(() => null)
        : Promise.resolve(null),
      target && ef.role === "auditor" && deps.getHiddenEvidence
        ? deps.getHiddenEvidence(run, target).catch(() => null)
        : Promise.resolve(null),
    ]);
    return { target, cumulativeDiff, stepDiagnostics, hiddenEvidence };
  }

  async function runSingleAdvisor(
    ef: AdvisorEffect,
    run: M.RunState,
    state: M.ControlState,
    signal?: AbortSignal,
  ): Promise<AdvisorRunResult> {
    const nowMs = now();
    const spec = M.resolveAdvisorModelSpec(run.config, ef.role);
    let captured: {
      finding?: M.AuditFinding;
      directives: M.ScopedDirective[];
      summary?: string;
    } | null = null;
    const idPrefix = `${ef.role.slice(0, 3)}_${nowMs}`;
    const submitTool = buildAdvisorSubmitTool(ef.role, nowMs, idPrefix, (out) => {
      captured = out;
    });
    const ctxExtras = await resolveContextExtras(ef, run, state);
    const prompt = buildRunSummaryContext(ef, run, state, nowMs, ctxExtras);
    const ideaTools = deps.buildIdeaTools?.(run, ef.role, ef.targetId) ?? [];
    const wsHandle = deps.buildWorkspaceTools
      ? await deps.buildWorkspaceTools(run, ctxExtras.target, signal).catch(() => null)
      : null;
    const sessionTools = [submitTool, ...(wsHandle?.tools ?? []), ...ideaTools];
    deps.publishLive?.(ef.runId, {
      type: "advisor.started",
      role: ef.role,
      targetId: ef.targetId,
      reason: ef.reason,
    });
    try {
      const turn = await execAdvisorSession({
        run,
        kbRole: ef.role,
        attemptId: ef.targetId,
        specOverride: spec,
        sessionTag: `adv-${ef.role}`,
        prompt,
        extraTools: sessionTools,
        deadlineAt: ef.deadlineAt,
        signal,
      });
      const extractFromResult = (
        cap: {
          finding?: M.AuditFinding;
          directives: M.ScopedDirective[];
          summary?: string;
        } | null,
        rawText: string,
      ) => {
        if (cap) {
          return { finding: cap.finding, directives: cap.directives, summary: cap.summary };
        }
        const fallback = tryParseJsonObject(rawText);
        if (fallback) {
          const f = parseFinding(fallback.finding);
          const dirs = parseDirectives(fallback.directives, ef.role, nowMs, idPrefix);
          return { finding: f, directives: dirs, summary: str(fallback.summary) || f?.summary };
        }
        return { finding: undefined, directives: [] as M.ScopedDirective[], summary: undefined };
      };
      let { finding, directives, summary } = extractFromResult(captured, turn.text);
      const needsStructuredFinding = ef.role === "auditor" || ef.role === "reviewer";
      let lastText = turn.text;
      if (needsStructuredFinding && !finding) {
        const remainingMs = ef.deadlineAt - now();
        if (!signal?.aborted && !deps.runSignal?.aborted && remainingMs > 2_000) {
          captured = null;
          try {
            const repairPrompt = `${prompt}\n\nYour previous response did not call submit_advisor_output with a valid finding ({ kind: "clean" | "note" | "defect" | "gaming", summary }). You MUST call submit_advisor_output now.`;
            const retryTurn = await execAdvisorSession({
              run,
              kbRole: ef.role,
              attemptId: ef.targetId,
              specOverride: spec,
              sessionTag: `adv-${ef.role}-repair`,
              prompt: repairPrompt,
              extraTools: sessionTools,
              deadlineAt: ef.deadlineAt,
              signal,
            });
            lastText = retryTurn.text || lastText;
            const repaired = extractFromResult(captured, retryTurn.text);
            finding = repaired.finding;
            if (repaired.directives.length) directives = repaired.directives;
            if (repaired.summary) summary = repaired.summary;
          } catch {
            // Fall through to fail-closed defect below if repair attempt fails or times out.
          }
        }
        if (!finding) {
          const preview = lastText.trim();
          const excerpt = preview ? preview.slice(0, 360) : "(empty response)";
          finding = {
            kind: "defect",
            severity: "medium",
            summary: `Advisor output was unparseable (fail-closed): ${excerpt}`,
          };
          summary = finding.summary;
        }
      }
      const deduped = dedupeDirectives(directives);
      deps.publishLive?.(ef.runId, {
        type: "advisor.completed",
        role: ef.role,
        targetId: ef.targetId,
        model: turn.provenance,
        directiveCount: deduped.length,
        ...(finding ? { findingKind: finding.kind } : {}),
      });
      if (deps.onRecordAdvisor) {
        await Promise.resolve(
          deps.onRecordAdvisor({
            runId: ef.runId,
            role: ef.role,
            targetId: ef.targetId,
            reason: ef.reason,
            finding,
            directives: deduped,
          }),
        ).catch(() => undefined);
      }
      return {
        ...(finding ? { finding } : {}),
        ...(deduped.length ? { directives: deduped } : {}),
        ...(summary ? { summary } : {}),
        model: turn.provenance,
      };
    } finally {
      if (wsHandle) {
        await wsHandle.cleanup().catch(() => undefined);
      }
    }
  }

  async function runTeacherRound(
    ef: AdvisorEffect,
    state: M.ControlState,
    signal?: AbortSignal,
  ): Promise<AdvisorRunResult> {
    const run = state.runs[ef.runId];
    if (!run) throw new ThermiteError("NOT_FOUND", `Run "${ef.runId}" not found`);
    const nowMs = now();
    const teacherSpecs = M.resolveTeacherModelSpecs(run.config);
    const ctxExtras = await resolveContextExtras(ef, run, state);
    const contextPrompt = buildRunSummaryContext(ef, run, state, nowMs, ctxExtras);
    const ideaTools = deps.buildIdeaTools?.(run, "teacher", ef.targetId) ?? [];
    const wsHandle = deps.buildWorkspaceTools
      ? await deps.buildWorkspaceTools(run, ctxExtras.target, signal).catch(() => null)
      : null;

    deps.publishLive?.(ef.runId, {
      type: "advisor.started",
      role: "teacher",
      targetId: ef.targetId,
      reason: ef.reason,
      teacherCount: teacherSpecs.length,
    });

    try {
      const settled = await Promise.allSettled(
        teacherSpecs.map(async (spec, index): Promise<TeacherMemberResult> => {
          const idPrefix = `t${index + 1}`;
          let captured: {
            finding?: M.AuditFinding;
            directives: M.ScopedDirective[];
            summary?: string;
          } | null = null;
          const tool = buildAdvisorSubmitTool("teacher", nowMs, idPrefix, (out) => {
            captured = out;
          });
          const prompt = `${contextPrompt}\n\nYou are Teacher #${index + 1} of ${teacherSpecs.length}. Provide an independent review, curate the Priority Idea Queue, update KB lessons/plans if warranted, and enqueue at least 1 novel idea via propose_idea.`;
          const turn = await execAdvisorSession({
            run,
            kbRole: "teacher",
            attemptId: ef.targetId,
            specOverride: spec,
            sessionTag: `teacher-${index + 1}`,
            prompt,
            extraTools: [tool, ...(wsHandle?.tools ?? []), ...ideaTools],
            deadlineAt: ef.deadlineAt,
            signal,
          });
          let directives: M.ScopedDirective[] = [];
          let summary: string | undefined;
          if (captured) {
            const c = captured as { directives: M.ScopedDirective[]; summary?: string };
            directives = c.directives;
            summary = c.summary;
          } else {
            const fallback = tryParseJsonObject(turn.text);
            if (fallback) {
              directives = parseDirectives(fallback.directives, "teacher", nowMs, idPrefix);
              summary = str(fallback.summary) || undefined;
            } else if (turn.text.trim()) {
              summary = turn.text.trim().slice(0, 500);
            }
          }
          return {
            index,
            model: turn.provenance,
            ok: true,
            ...(summary ? { summary } : {}),
            directives: dedupeDirectives(directives),
            ...(turn.usage ? { usage: turn.usage } : {}),
          };
        }),
      );

      const teachers: TeacherMemberResult[] = settled.map((res, index) =>
        res.status === "fulfilled"
          ? res.value
          : { index, ok: false, directives: [], error: errMsg(res.reason) },
      );
      const succeeded = teachers.filter((t) => t.ok);
      if (succeeded.length === 0) {
        const reasons = teachers
          .map((t) => `teacher[${t.index}]: ${t.error ?? "failed"}`)
          .join("; ");
        throw new ThermiteError("INTERNAL", `All ${teachers.length} teacher(s) failed: ${reasons}`);
      }

      const allTeacherDirectives = dedupeDirectives(succeeded.flatMap((t) => t.directives));
      const combinerSpec = M.resolveCombinerModelSpec(run.config);

      let finalDirectives: readonly M.ScopedDirective[] = allTeacherDirectives;
      let preservedDirectives: readonly M.ScopedDirective[] = [];
      let combinerUsed = false;
      let combinerModel: M.AttemptModelProvenance | undefined;
      let combinerError: string | undefined;
      let summary = succeeded.find((t) => t.summary)?.summary;

      if (combinerSpec !== null && succeeded.length >= 2) {
        let capturedComb: {
          directives: M.ScopedDirective[];
          coveredIds: string[];
          summary?: string;
        } | null = null;
        const combTool = buildCombinerSubmitTool(nowMs, (out) => {
          capturedComb = out;
        });
        const reviewBlocks = succeeded.map((t) => {
          const dLines = t.directives.map(
            (d) =>
              `  - [${d.id}] (${d.kind}${d.pathPattern ? `, path=${d.pathPattern}` : ""}) ${d.instruction}`,
          );
          return [
            `### Teacher #${t.index + 1} (${t.model?.modelId ?? "unknown"})`,
            ...(t.summary ? [`Summary: ${t.summary}`] : []),
            ...(dLines.length ? ["Directives:", ...dLines] : ["Directives: (none)"]),
          ].join("\n");
        });
        const combPrompt = `${contextPrompt}\n\nIndependent teacher reviews to synthesize:\n\n${reviewBlocks.join("\n\n")}`;
        try {
          const turn = await execAdvisorSession({
            run,
            kbRole: "combiner",
            attemptId: ef.targetId,
            specOverride: combinerSpec,
            sessionTag: "teacher-combiner",
            prompt: combPrompt,
            extraTools: [combTool],
            deadlineAt: ef.deadlineAt,
            signal,
          });
          combinerModel = turn.provenance;
          let combDirectives: M.ScopedDirective[] = [];
          let coveredIds: string[] = [];
          if (capturedComb) {
            const cc = capturedComb as {
              directives: M.ScopedDirective[];
              coveredIds: string[];
              summary?: string;
            };
            combDirectives = cc.directives;
            coveredIds = cc.coveredIds;
            if (cc.summary) summary = cc.summary;
          } else {
            const fallback = tryParseJsonObject(turn.text);
            if (fallback) {
              combDirectives = parseDirectives(fallback.directives, "teacher", nowMs, "comb");
              coveredIds = Array.isArray(fallback.coveredIds)
                ? fallback.coveredIds.map(str).filter(Boolean)
                : [];
              const fs = str(fallback.summary);
              if (fs) summary = fs;
            }
          }
          const merged = preserveOmittedDirectives(
            combDirectives,
            allTeacherDirectives,
            coveredIds,
          );
          finalDirectives = merged.directives;
          preservedDirectives = merged.preserved;
          combinerUsed = true;
        } catch (err) {
          combinerError = errMsg(err);
          finalDirectives = allTeacherDirectives;
        }
      }

      deps.publishLive?.(ef.runId, {
        type: "advisor.completed",
        role: "teacher",
        targetId: ef.targetId,
        succeededCount: succeeded.length,
        teacherCount: teachers.length,
        combinerUsed,
        ...(combinerModel ? { combinerModel } : {}),
        directiveCount: finalDirectives.length,
        preservedCount: preservedDirectives.length,
      });

      if (deps.onRecordAdvisor) {
        await Promise.resolve(
          deps.onRecordAdvisor({
            runId: ef.runId,
            role: "teacher",
            targetId: ef.targetId,
            reason: ef.reason,
            directives: finalDirectives,
          }),
        ).catch(() => undefined);
      }

      return {
        directives: finalDirectives,
        ...(summary ? { summary } : {}),
        teachers,
        combinerUsed,
        ...(combinerModel ? { combinerModel } : {}),
        ...(combinerError ? { combinerError } : {}),
        ...(preservedDirectives.length ? { preservedDirectives } : {}),
      };
    } finally {
      if (wsHandle) {
        await wsHandle.cleanup().catch(() => undefined);
      }
    }
  }

  async function runAdvisor(
    ef: AdvisorEffect,
    state: M.ControlState,
    signal?: AbortSignal,
  ): Promise<AdvisorRunResult | null> {
    const run = state.runs[ef.runId];
    if (!run) return null;
    if (ef.role === "teacher") return runTeacherRound(ef, state, signal);
    return runSingleAdvisor(ef, run, state, signal);
  }

  const onAdvisor: AdvisorHandler = async (
    ef: AdvisorEffect,
    state: M.ControlState,
    signal?: AbortSignal,
  ): Promise<AdvisorOutput | null> => {
    const res = await runAdvisor(ef, state, signal);
    if (!res) return null;
    return {
      ...(res.finding ? { finding: res.finding } : {}),
      ...(res.directives ? { directives: res.directives } : {}),
    };
  };

  return { onAdvisor, runAdvisor, runTeacherRound };
}
