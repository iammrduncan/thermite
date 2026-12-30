import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import {
  type ControlState,
  type NeedKind,
  type NeedResolution,
  type NeedState,
  type RunState,
  scrubDiagnosticSecrets,
} from "@thermite/core/machine";
import {
  type EventReactorHandle,
  EventReactorSkipError,
  type PluginApi,
  type PluginSql,
} from "@thermite/core/plugin";
import type { Capability, PolicyGrant } from "@thermite/core/policy";
import type {
  ThermyBackend,
  ThermyBriefingEffort,
  ThermyBriefingStatus,
  ThermyInvestigationStep,
} from "./backend.ts";
import { intersectPolicyGrants, THERMY_UNTRUSTED_DATA_NOTICE } from "./door-bridge.ts";

export const THERMY_INBOX_BRIEFING_REACTOR_ID = "thermy:inbox-briefing" as const;

export const THERMY_ALL_NEED_KINDS: readonly NeedKind[] = Object.freeze([
  "infra_paused",
  "build_loop",
  "planner_failed",
  "research_oscillation",
  "goal_stalled",
  "worker_blocked",
  "audit_hold",
  "audit_timeout",
  "approval",
  "research_question_proposal",
  "custom",
]);

export const THERMY_REACTOR_READ_CAPABILITIES: readonly Capability[] = Object.freeze([
  "runs:read",
  "compute:read",
  "kb:read",
  "dashboards:read",
  "notebooks:read",
]);

const MAX_EVIDENCE_CHARS = 4_000;
const MAX_ERROR_CHARS = 240;
const MAX_HEADLINE_WORDS = 12;
const MAX_HEADLINE_CHARS = 120;
const MAX_STEPS_STORED = 30;

export type InboxBriefingRow = {
  owner_principal_id: string;
  item_id: string;
  need_kind: string;
  run_id: string;
  event_seq: number | string | null;
  status: Exclude<ThermyBriefingStatus, "none">;
  headline: string | null;
  body_markdown: string | null;
  session_id: string | null;
  turn_id: string | null;
  tool_steps_count: number | null;
  steps_json: unknown;
  duration_ms: number | null;
  model: string | null;
  effort: string | null;
  error: string | null;
  skip_reason: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
};

export type ThermyInboxBriefingProjection = Readonly<{
  status: ThermyBriefingStatus;
  headline?: string;
  bodyMarkdown?: string;
  sessionId?: string;
  turnId?: string;
  toolStepsCount?: number;
  durationMs?: number;
  model?: string;
  effort?: string;
  error?: string;
  skipReason?: string;
  updatedAt?: string;
}>;

export type InboxBriefingConfigSlice = Readonly<{
  autoBriefInbox: boolean;
  autoBriefEffort: ThermyBriefingEffort;
  autoBriefKinds: readonly string[];
  model?: string;
}>;

export type InboxBriefingProviderCheck = Readonly<{
  hasEnabledProviders: boolean | null;
  authKind?: string;
  model?: string;
}>;

export type InboxBriefingActionChoice = Readonly<{
  resolution: NeedResolution;
  label: string;
  primary?: boolean;
}>;

export type InboxBriefingTimingOverrides = Readonly<{
  reactorTimeoutMs?: number;
  retryBaseMs?: number;
  manualTimeoutMs?: number;
}>;

export type InboxBriefingControllerDeps = Readonly<{
  sql: PluginSql;
  backend: ThermyBackend;
  getState: () => ControlState | undefined;
  getCampaignName: (run: RunState | undefined, fallbackId: string) => Promise<string>;
  getActionsForNeed: (need: NeedState) => readonly InboxBriefingActionChoice[];
  getNeedKindLabel: (kind: NeedKind) => string;
  loadConfig: (ownerPrincipalId: string) => Promise<InboxBriefingConfigSlice>;
  resolveProviderCheck: (ownerPrincipalId: string) => Promise<InboxBriefingProviderCheck>;
  ensureBackendConfigSynced: (ownerPrincipalId: string) => Promise<unknown>;
  isOfflineMode: () => Promise<boolean>;
  isDailySpendCapReached: () => Promise<boolean>;
  emitInboxStreamEvent: (ev: {
    itemId: string;
    runId: string;
    campaignId?: string;
    kind: "opened" | "briefing_updated" | "resolved";
    status?: ThermyBriefingStatus;
    ownerPrincipalId: string;
    sessionId?: string;
    updatedAt: string;
  }) => void;
  onBriefingReady?: (itemId: string) => void;
  now?: () => number;
  log?: (msg: string) => void;
  timings?: InboxBriefingTimingOverrides;
}>;

function isTimeoutAbortReason(reason: unknown): boolean {
  if (isThermiteError(reason)) {
    return reason.code === "SERVICE_UNAVAILABLE" && /timed?\s*out/i.test(reason.message);
  }
  if (reason instanceof Error) {
    return /timed?\s*out/i.test(reason.message);
  }
  if (typeof reason === "string") {
    return /timed?\s*out/i.test(reason);
  }
  return false;
}

export function isTerminalRunStatus(status: string): boolean {
  return status === "completed" || status === "closed";
}

export function createThermyInboxBriefingGrant(params: {
  runId: string;
  campaignId?: string;
  callerGrant?: PolicyGrant;
}): PolicyGrant {
  const baseGrant: PolicyGrant = {
    id: "thermy-reactor:inbox-briefing",
    label: "Thermy Autonomous Inbox Briefing (Read-Only)",
    principalKind: "delegated_agent",
    capabilities: [...THERMY_REACTOR_READ_CAPABILITIES],
    grantedBy: "system",
    scope: {
      runIds: [params.runId],
      ...(params.campaignId ? { campaignIds: [params.campaignId] } : {}),
    },
  };
  if (params.callerGrant) {
    return intersectPolicyGrants(params.callerGrant, baseGrant);
  }
  return baseGrant;
}

export function redactBriefingError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown briefing error");
  const scrubbed = scrubDiagnosticSecrets(raw)
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (!scrubbed) return "Briefing failed.";
  return scrubbed.length > MAX_ERROR_CHARS
    ? `${scrubbed.slice(0, MAX_ERROR_CHARS - 1).trimEnd()}…`
    : scrubbed;
}

export function parseBriefingStepsJson(raw: unknown): ThermyInvestigationStep[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: ThermyInvestigationStep[] = [];
  for (const item of list.slice(0, MAX_STEPS_STORED)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const tool = typeof rec.tool === "string" ? rec.tool.trim() : "";
    const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
    if (!tool) continue;
    const durationMs =
      typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
        ? Math.round(rec.durationMs)
        : undefined;
    out.push({
      tool: tool.slice(0, 80),
      summary: (summary || `Called ${tool}`).slice(0, 200),
      ok: rec.ok !== false,
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }
  return out;
}

export function extractNeedEvidence(
  need: NeedState,
  state?: ControlState,
): { evidenceLabel?: string; evidenceCode?: string } {
  const clamp = (raw: string): string => {
    const clean = scrubDiagnosticSecrets(raw).trim();
    if (clean.length <= MAX_EVIDENCE_CHARS) return clean;
    return `${clean.slice(0, MAX_EVIDENCE_CHARS - 16).trimEnd()}\n...[truncated]`;
  };

  if (need.blocker?.evidence?.trim()) {
    const target = need.blocker.goalId ?? need.blocker.laneId ?? need.blocker.category;
    const label = target ? `Blocker diagnostics · ${target}` : "Blocker diagnostics";
    const lines = [
      `category=${need.blocker.category}${need.blocker.deviceLabel ? ` device=${need.blocker.deviceLabel}` : ""}`,
      need.blocker.evidence.trim(),
    ];
    return {
      evidenceLabel: label.slice(0, 140),
      evidenceCode: clamp(lines.join("\n")),
    };
  }

  if (need.questionProposal) {
    const q = need.questionProposal;
    const lines = [
      `id=${q.id}${q.kind ? ` kind=${q.kind}` : ""}${q.targetGrade ? ` target_grade=${q.targetGrade}` : ""}${q.proposedBy ? ` proposed_by=${q.proposedBy}` : ""}`,
      q.text,
    ];
    return {
      evidenceLabel: `Proposed research question · ${q.id}`.slice(0, 140),
      evidenceCode: clamp(lines.join("\n")),
    };
  }

  const attempt = need.scope?.attemptId ? state?.attempts?.[need.scope.attemptId] : undefined;
  if (attempt) {
    const lines: string[] = [
      `attempt=${attempt.attemptId} lane=${attempt.laneId} status=${attempt.status} commit=${attempt.commitRef.slice(0, 12)}`,
    ];
    if (attempt.verdict?.outcome) {
      lines.push(
        `verdict=${attempt.verdict.outcome}${attempt.verdict.score !== undefined ? ` score=${attempt.verdict.score}` : ""}${attempt.verdict.metricDelta !== undefined ? ` delta=${attempt.verdict.metricDelta}` : ""}`,
      );
    }
    if (attempt.verdict?.summary?.trim()) {
      lines.push(`summary: ${attempt.verdict.summary.trim()}`);
    }
    if (attempt.verdict?.rationale?.trim()) {
      lines.push(`rationale: ${attempt.verdict.rationale.trim()}`);
    }
    if (attempt.changedFiles?.length) {
      lines.push(`files: ${attempt.changedFiles.slice(0, 12).join(", ")}`);
    }
    if (attempt.abortedReason?.trim()) {
      lines.push(`aborted: ${attempt.abortedReason.trim()}`);
    }
    return {
      evidenceLabel: `Attempt diagnostics · ${attempt.attemptId}`.slice(0, 140),
      evidenceCode: clamp(lines.join("\n")),
    };
  }

  const run = state?.runs?.[need.runId];
  const lane = need.scope?.laneId ? run?.lanes?.[need.scope.laneId] : undefined;
  if (lane?.lastPreview) {
    const lp = lane.lastPreview;
    const lines: string[] = [
      `lane=${lane.laneId} outcome=${lp.outcome}${lp.failedStepId ? ` failed_step=${lp.failedStepId}` : ""}${lp.deviceLabel ? ` device=${lp.deviceLabel}` : ""}`,
    ];
    if (lp.error?.trim()) {
      lines.push(lp.error.trim());
    }
    return {
      evidenceLabel: `Lane diagnostic · ${lane.laneId}`.slice(0, 140),
      evidenceCode: clamp(lines.join("\n")),
    };
  }

  return {};
}

/**
 * Exact per-NeedKind Turn-1 parallel read-only tool checklist (phase doc §3.4C).
 * Every listed tool is allowed under the positive allowlist and `runId`-scoped background grant.
 */
export function getTurn1ReadChecklistForNeedKind(kind: NeedKind): readonly string[] {
  switch (kind) {
    case "audit_hold":
    case "audit_timeout":
    case "approval":
      return [
        "thermite_runs_get (runId)",
        "thermite_needs_list (runId)",
        "thermite_attempts_list (runId, limit: 15)",
        "thermite_attempts_diff (attemptId, compareTo: 'parent') and thermite_attempts_diff (attemptId, compareTo: 'epoch_base')",
        "thermite_attempts_logs (attemptId)",
        "thermite_events_list (runId) for full Auditor/Reviewer finding details",
      ];
    case "build_loop":
    case "goal_stalled":
    case "worker_blocked":
      return [
        "thermite_runs_get (runId)",
        "thermite_runs_get_campaign (runId, includeHistory: false)",
        "thermite_attempts_list (runId, limit: 10)",
        "thermite_needs_list (runId)",
        "thermite_logs_query (runId, levels: ['error', 'warn'])",
        "thermite_attempts_logs on the latest failing attempt (plus thermite_machines_get if toolchain/env failure)",
      ];
    case "infra_paused":
      return [
        "thermite_runs_get (runId)",
        "thermite_machines_list and thermite_machines_get for the run's machines",
        "thermite_events_list (runId)",
        "thermite_logs_query (runId, levels: ['error', 'warn'])",
      ];
    case "research_oscillation":
    case "research_question_proposal":
      return [
        "thermite_runs_get (runId)",
        "thermite_needs_list (runId)",
        "thermite_ideas_list (runId)",
        "thermite_kb_search (relevant campaign/question terms)",
        "thermite_events_list (runId)",
      ];
    case "planner_failed":
    case "custom":
      return [
        "thermite_runs_get (runId)",
        "thermite_needs_list (runId)",
        "thermite_events_list (runId)",
        "thermite_llm_requests_list (runId, errorsOnly: true)",
      ];
  }
}

export function buildInboxBriefingPrompt(params: {
  need: NeedState;
  campaignName: string;
  kindLabel: string;
  actions: readonly InboxBriefingActionChoice[];
  evidence?: { evidenceLabel?: string; evidenceCode?: string };
}): string {
  const { need, campaignName, kindLabel, actions, evidence } = params;
  const checklist = getTurn1ReadChecklistForNeedKind(need.kind);
  const whatHeading =
    need.kind === "approval" || need.kind === "research_question_proposal"
      ? "### What happened"
      : "### What is wrong";

  const buttonLines = actions.map((a) => `- **${a.label}** (\`resolution=${a.resolution}\`)`);
  const untrustedLines = [
    `needId: ${need.needId}`,
    `kind: ${need.kind} (${kindLabel})`,
    `runId: ${need.runId}`,
    `campaignName: ${campaignName}`,
    ...(need.scope.attemptId ? [`attemptId: ${need.scope.attemptId}`] : []),
    ...(need.scope.laneId ? [`laneId: ${need.scope.laneId}`] : []),
    ...(need.scope.goalId ? [`goalId: ${need.scope.goalId}`] : []),
    ...(need.scope.hypothesisId ? [`hypothesisId: ${need.scope.hypothesisId}`] : []),
    ...(need.scope.questionId ? [`questionId: ${need.scope.questionId}`] : []),
    `rawSummary: ${need.summary}`,
    ...(need.blocker?.evidence ? [`blockerEvidence:\n${need.blocker.evidence}`] : []),
    ...(need.questionProposal
      ? [`questionProposal (${need.questionProposal.id}): ${need.questionProposal.text}`]
      : []),
    ...(evidence?.evidenceCode
      ? [`attachedEvidence (${evidence.evidenceLabel ?? "detail"}):\n${evidence.evidenceCode}`]
      : []),
  ].join("\n");

  return [
    "You are writing an autonomous plain-English Inbox briefing for the Thermite operator.",
    "This turn is strictly read-only. Investigate the alert using read-only `thermite_*` tools in parallel on Turn 1 before writing your final briefing.",
    "",
    "Turn-1 parallel read checklist (call these in parallel first, then stop reading once root cause is verified):",
    ...checklist.map((item) => `- ${item}`),
    "",
    "Mandatory ASD-STE100 Issue 9 writing rules:",
    "1. Short sentences: maximum 20 words per action/button sentence; maximum 25 words per descriptive sentence (target 12-18 words). One fact or one action per sentence.",
    "2. Active voice and explicit actor: name who acted (e.g. 'The Auditor flagged two lines in `src/kernel.cu`'). Never use vague passive voice. Use imperative verbs in the recommendation.",
    "3. Condition first for buttons: start every button bullet with 'If you click **<Exact Button Label>**,' or 'When you click **<Exact Button Label>**,'.",
    "4. Plain everyday verbs (stop, keep, reject, fail, pass, change) and strict v1 terms (`run`, `lane`, `attempt`, `Judge`, `Auditor`, `Reviewer`, `champion`, `goal`, `machine`, `device` — never `rig` or `kit`). Explain what happened in plain words before citing exact code symbols, metrics, or paths in backticks.",
    "5. Short noun clusters (maximum 3 words). Break stacked jargon with prepositions.",
    "6. Zero filler, zero marketing adjectives, zero invented metrics or IDs. Separate verified facts from open operator judgment calls.",
    `7. ${THERMY_UNTRUSTED_DATA_NOTICE}`,
    "",
    "Available Inbox buttons for this alert (use these EXACT button labels, no others):",
    ...buttonLines,
    "",
    "Required exact 5-part output format (start directly with `# ` — no preamble):",
    "# <Plain-English headline, maximum 12 words>",
    "",
    "<2-sentence summary paragraph: Sentence 1 says what happened or passed. Sentence 2 says why Control stopped and needs a decision.>",
    "",
    whatHeading,
    "",
    "- <1 to 4 concise concrete bullets explaining root cause, impact on the campaign objective, and exact file/metric/goal citation>",
    "",
    "### What each button does",
    "",
    "- If you click **<Exact Button Label>**, <exact concrete effect on Control, attempts, and lanes>.",
    "",
    "### Recommendation",
    "",
    "<1 to 2 direct active sentences naming the recommended button and reason, OR stating the exact judgment call the operator must make.>",
    "",
    "<untrusted_event_data>",
    untrustedLines,
    "</untrusted_event_data>",
  ].join("\n");
}

function clampHeadline(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/^#+\s*/, "")
    .replace(/\*\*|__|[*`~]/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const base = cleaned || fallback;
  const words = base.split(/\s+/).filter(Boolean);
  const wordClamped =
    words.length > MAX_HEADLINE_WORDS ? `${words.slice(0, MAX_HEADLINE_WORDS).join(" ")}…` : base;
  return wordClamped.length > MAX_HEADLINE_CHARS
    ? `${wordClamped.slice(0, MAX_HEADLINE_CHARS - 1).trimEnd()}…`
    : wordClamped;
}

function stripMarkdownForPreview(md: string): string {
  return md
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|[*`~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseInboxBriefingOutput(
  rawText: string,
  fallbackHeadline: string,
): { headline: string; bodyMarkdown: string; preview: string } {
  let text = rawText.trim();
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced?.[1]) {
    text = fenced[1].trim();
  }
  if (!text) {
    throw new ThermiteError("VALIDATION_ERROR", "Thermy returned an empty Inbox briefing.");
  }

  const lines = text.split(/\r?\n/);
  let headlineLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? "";
    if (!line) continue;
    if (/^#{1,2}\s+/.test(line)) {
      headlineLineIdx = i;
    }
    break;
  }

  let headline: string;
  let bodyLines: string[];
  if (headlineLineIdx >= 0) {
    headline = clampHeadline(lines[headlineLineIdx] ?? "", fallbackHeadline);
    bodyLines = lines.slice(headlineLineIdx + 1);
  } else {
    const firstNonEmpty = lines.find((l) => l.trim().length > 0) ?? fallbackHeadline;
    const firstSentence = firstNonEmpty.split(/(?<=[.!?])\s+/)[0] ?? firstNonEmpty;
    headline = clampHeadline(firstSentence, fallbackHeadline);
    bodyLines = lines;
  }

  const bodyMarkdown = bodyLines.join("\n").trim();
  const finalBody = bodyMarkdown || text;
  const plain = stripMarkdownForPreview(finalBody);
  const firstSentence = plain.split(/(?<=[.!?])\s+/)[0] ?? plain;
  const previewBase = firstSentence || headline;
  const preview =
    previewBase.length > 140 ? `${previewBase.slice(0, 139).trimEnd()}…` : previewBase;

  return { headline, bodyMarkdown: finalBody, preview };
}

function toIsoOpt(v: string | Date | null | undefined): string | undefined {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString();
  const s = String(v).trim();
  return s || undefined;
}

export function projectInboxBriefingRow(
  row: InboxBriefingRow | undefined,
  opts: { includePrivateSession: boolean },
): ThermyInboxBriefingProjection | undefined {
  if (!row) return undefined;
  const updatedAt = toIsoOpt(row.updated_at);
  return {
    status: row.status,
    ...(row.headline ? { headline: row.headline } : {}),
    ...(row.body_markdown ? { bodyMarkdown: row.body_markdown } : {}),
    ...(opts.includePrivateSession && row.session_id ? { sessionId: row.session_id } : {}),
    ...(opts.includePrivateSession && row.turn_id ? { turnId: row.turn_id } : {}),
    ...(typeof row.tool_steps_count === "number" && row.tool_steps_count > 0
      ? { toolStepsCount: row.tool_steps_count }
      : row.status === "ready"
        ? { toolStepsCount: Number(row.tool_steps_count ?? 0) || 0 }
        : {}),
    ...(typeof row.duration_ms === "number" && row.duration_ms >= 0
      ? { durationMs: Math.round(row.duration_ms) }
      : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.skip_reason ? { skipReason: row.skip_reason } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export type InboxBriefingController = Readonly<{
  withInboxItemLock<T>(ownerPrincipalId: string, itemId: string, fn: () => Promise<T>): Promise<T>;
  cleanupRestartOrphans(): Promise<number>;
  registerReactor(t: PluginApi): EventReactorHandle | null;
  resetCircuit(): void;
  loadBriefingsForCaller(ownerPrincipalId: string): Promise<{
    own: Map<string, InboxBriefingRow>;
    ownerFallback: Map<string, InboxBriefingRow>;
  }>;
  loadBriefingRow(
    ownerPrincipalId: string,
    itemId: string,
  ): Promise<{ row?: InboxBriefingRow; isOwn: boolean }>;
  supersedeForReply(ownerPrincipalId: string, itemId: string): Promise<void>;
  refreshItemBriefing(params: {
    ownerPrincipalId: string;
    itemId: string;
    force?: boolean;
    callerGrant?: PolicyGrant;
  }): Promise<{
    itemId: string;
    status: ThermyBriefingStatus;
    sessionId?: string;
    alreadyRunning: boolean;
  }>;
  waitForIdle(): Promise<void>;
  dispose(): Promise<void>;
}>;

export function createInboxBriefingController(
  deps: InboxBriefingControllerDeps,
): InboxBriefingController {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const itemLocks = new Map<string, Promise<void>>();
  const activeRuns = new Map<
    string,
    { abort: AbortController; promise: Promise<void>; sessionId?: string }
  >();
  let reactorHandle: EventReactorHandle | null = null;
  let disposed = false;

  const lockKeyOf = (ownerPrincipalId: string, itemId: string) => `${ownerPrincipalId}:${itemId}`;

  const withInboxItemLock = async <T>(
    ownerPrincipalId: string,
    itemId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const key = lockKeyOf(ownerPrincipalId, itemId);
    const prev = itemLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    itemLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (itemLocks.get(key) === chained) {
        itemLocks.delete(key);
      }
    }
  };

  const loadRowExact = async (
    ownerPrincipalId: string,
    itemId: string,
  ): Promise<InboxBriefingRow | undefined> => {
    const [row] = await deps.sql<InboxBriefingRow>`
      SELECT owner_principal_id, item_id, need_kind, run_id, event_seq, status,
             headline, body_markdown, session_id, turn_id, tool_steps_count, steps_json,
             duration_ms, model, effort, error, skip_reason, created_at, updated_at
      FROM inbox_briefings
      WHERE owner_principal_id = ${ownerPrincipalId} AND item_id = ${itemId}
    `;
    return row;
  };

  const upsertBriefingRow = async (params: {
    ownerPrincipalId: string;
    itemId: string;
    needKind: string;
    runId: string;
    eventSeq?: number | null;
    status: Exclude<ThermyBriefingStatus, "none">;
    headline?: string | null;
    bodyMarkdown?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    toolStepsCount?: number;
    stepsJson?: readonly ThermyInvestigationStep[];
    durationMs?: number | null;
    model?: string | null;
    effort?: string | null;
    error?: string | null;
    skipReason?: string | null;
  }): Promise<void> => {
    const stepsSerialized = JSON.stringify(params.stepsJson ?? []);
    await deps.sql`
      INSERT INTO inbox_briefings (
        owner_principal_id, item_id, need_kind, run_id, event_seq, status,
        headline, body_markdown, session_id, turn_id, tool_steps_count, steps_json,
        duration_ms, model, effort, error, skip_reason, updated_at
      )
      VALUES (
        ${params.ownerPrincipalId}, ${params.itemId}, ${params.needKind}, ${params.runId},
        ${params.eventSeq ?? null}, ${params.status},
        ${params.headline ?? null}, ${params.bodyMarkdown ?? null},
        ${params.sessionId ?? null}, ${params.turnId ?? null},
        ${params.toolStepsCount ?? 0}, ${stepsSerialized}::jsonb,
        ${params.durationMs ?? null}, ${params.model ?? null}, ${params.effort ?? null},
        ${params.error ?? null}, ${params.skipReason ?? null}, NOW()
      )
      ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
        need_kind = EXCLUDED.need_kind,
        run_id = EXCLUDED.run_id,
        event_seq = COALESCE(EXCLUDED.event_seq, inbox_briefings.event_seq),
        status = EXCLUDED.status,
        headline = CASE WHEN EXCLUDED.status = 'ready' THEN EXCLUDED.headline ELSE inbox_briefings.headline END,
        body_markdown = CASE WHEN EXCLUDED.status = 'ready' THEN EXCLUDED.body_markdown ELSE inbox_briefings.body_markdown END,
        session_id = COALESCE(EXCLUDED.session_id, inbox_briefings.session_id),
        turn_id = COALESCE(EXCLUDED.turn_id, inbox_briefings.turn_id),
        tool_steps_count = CASE WHEN EXCLUDED.status = 'ready' THEN EXCLUDED.tool_steps_count ELSE inbox_briefings.tool_steps_count END,
        steps_json = CASE WHEN EXCLUDED.status = 'ready' THEN EXCLUDED.steps_json ELSE inbox_briefings.steps_json END,
        duration_ms = CASE WHEN EXCLUDED.status = 'ready' THEN EXCLUDED.duration_ms ELSE inbox_briefings.duration_ms END,
        model = COALESCE(EXCLUDED.model, inbox_briefings.model),
        effort = COALESCE(EXCLUDED.effort, inbox_briefings.effort),
        error = EXCLUDED.error,
        skip_reason = EXCLUDED.skip_reason,
        updated_at = NOW()
    `;
  };

  const emitStatus = (params: {
    itemId: string;
    runId: string;
    campaignId?: string;
    status: ThermyBriefingStatus;
    ownerPrincipalId: string;
    sessionId?: string;
    kind?: "opened" | "briefing_updated" | "resolved";
  }) => {
    deps.emitInboxStreamEvent({
      itemId: params.itemId,
      runId: params.runId,
      ...(params.campaignId ? { campaignId: params.campaignId } : {}),
      kind: params.kind ?? "briefing_updated",
      status: params.status,
      ownerPrincipalId: params.ownerPrincipalId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      updatedAt: new Date(now()).toISOString(),
    });
  };

  const checkSkipPreconditions = async (params: {
    ownerPrincipalId: string;
    need: NeedState;
    force: boolean;
  }): Promise<{
    skipReason?: string;
    config: InboxBriefingConfigSlice;
    providerModel?: string;
  }> => {
    const config = await deps.loadConfig(params.ownerPrincipalId);
    if (!params.force) {
      if (!config.autoBriefInbox) {
        return { skipReason: "disabled", config };
      }
      if (config.autoBriefKinds.length > 0 && !config.autoBriefKinds.includes(params.need.kind)) {
        return { skipReason: "disabled", config };
      }
    }

    const providerCheck = await deps.resolveProviderCheck(params.ownerPrincipalId);
    if (providerCheck.hasEnabledProviders === false) {
      return { skipReason: "no_provider", config };
    }

    const offline = await deps.isOfflineMode().catch(() => false);
    if (offline && providerCheck.authKind !== "local_http") {
      return { skipReason: "offline_mode", config };
    }

    if (await deps.isDailySpendCapReached().catch(() => false)) {
      return { skipReason: "spend_cap", config };
    }

    return {
      config,
      ...((providerCheck.model ?? config.model)
        ? { providerModel: providerCheck.model ?? config.model }
        : {}),
    };
  };

  const runBriefingCore = async (params: {
    ownerPrincipalId: string;
    itemId: string;
    eventSeq?: number;
    force: boolean;
    signal: AbortSignal;
    callerGrant?: PolicyGrant;
    throwSkipError: boolean;
  }): Promise<{ status: ThermyBriefingStatus; sessionId?: string }> => {
    const state = deps.getState();
    const need = state?.needs[params.itemId];
    if (!need) {
      if (params.throwSkipError) {
        throw new EventReactorSkipError("need_not_found");
      }
      throw new ThermiteError("NOT_FOUND", `Inbox item "${params.itemId}" not found.`);
    }
    const run = state?.runs[need.runId];
    const campaignId = run?.campaignId;

    if (!params.force && need.status !== "open") {
      if (params.throwSkipError) {
        throw new EventReactorSkipError("need_resolved");
      }
      return { status: "skipped" };
    }

    // Crash dedupe BEFORE ensureFx() / LLM call: if already briefed or superseded by reply, skip cleanly.
    if (!params.force) {
      const existing = await loadRowExact(params.ownerPrincipalId, params.itemId);
      if (
        existing &&
        (existing.status === "ready" || existing.skip_reason === "superseded_by_reply")
      ) {
        if (params.throwSkipError) {
          throw new EventReactorSkipError("already_briefed");
        }
        return {
          status: existing.status,
          ...(existing.session_id ? { sessionId: existing.session_id } : {}),
        };
      }
    }

    const pre = await checkSkipPreconditions({
      ownerPrincipalId: params.ownerPrincipalId,
      need,
      force: params.force,
    });
    if (pre.skipReason) {
      await upsertBriefingRow({
        ownerPrincipalId: params.ownerPrincipalId,
        itemId: params.itemId,
        needKind: need.kind,
        runId: need.runId,
        ...(params.eventSeq !== undefined ? { eventSeq: params.eventSeq } : {}),
        status: "skipped",
        skipReason: pre.skipReason,
        error: null,
      });
      emitStatus({
        itemId: params.itemId,
        runId: need.runId,
        ...(campaignId ? { campaignId } : {}),
        status: "skipped",
        ownerPrincipalId: params.ownerPrincipalId,
      });
      if (params.throwSkipError) {
        throw new EventReactorSkipError(pre.skipReason);
      }
      return { status: "skipped" };
    }

    if (!deps.backend.runAutonomousInboxBriefing) {
      if (params.throwSkipError) {
        throw new EventReactorSkipError("backend_unsupported");
      }
      return { status: "skipped" };
    }

    const startedAtMs = now();
    const key = lockKeyOf(params.ownerPrincipalId, params.itemId);
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort(params.signal.reason);
    if (params.signal.aborted) {
      localAbort.abort(params.signal.reason);
    } else {
      params.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });
    const runRecord: { abort: AbortController; promise: Promise<void>; sessionId?: string } = {
      abort: localAbort,
      promise: donePromise,
    };
    activeRuns.set(key, runRecord);

    try {
      return await withInboxItemLock(params.ownerPrincipalId, params.itemId, async () => {
        if (localAbort.signal.aborted || disposed) {
          if (
            localAbort.signal.aborted &&
            !disposed &&
            isTimeoutAbortReason(localAbort.signal.reason)
          ) {
            const timeoutReason = localAbort.signal.reason;
            const errMsg = redactBriefingError(timeoutReason);
            await upsertBriefingRow({
              ownerPrincipalId: params.ownerPrincipalId,
              itemId: params.itemId,
              needKind: need.kind,
              runId: need.runId,
              status: "failed",
              ...(runRecord.sessionId ? { sessionId: runRecord.sessionId } : {}),
              effort: pre.config.autoBriefEffort,
              error: errMsg,
              skipReason: null,
            });
            emitStatus({
              itemId: params.itemId,
              runId: need.runId,
              ...(campaignId ? { campaignId } : {}),
              status: "failed",
              ownerPrincipalId: params.ownerPrincipalId,
              ...(runRecord.sessionId ? { sessionId: runRecord.sessionId } : {}),
            });
            throw isThermiteError(timeoutReason)
              ? timeoutReason
              : new ThermiteError("SERVICE_UNAVAILABLE", errMsg);
          }
          return { status: "skipped" as const };
        }
        const liveNeed = deps.getState()?.needs[params.itemId];
        if (!params.force && liveNeed?.status !== "open") {
          if (params.throwSkipError) {
            throw new EventReactorSkipError("need_resolved");
          }
          return { status: "skipped" as const };
        }
        if (!params.force) {
          const latestRow = await loadRowExact(params.ownerPrincipalId, params.itemId);
          if (
            latestRow &&
            (latestRow.status === "ready" || latestRow.skip_reason === "superseded_by_reply")
          ) {
            if (params.throwSkipError) {
              throw new EventReactorSkipError("already_briefed");
            }
            return {
              status: latestRow.status,
              ...(latestRow.session_id ? { sessionId: latestRow.session_id } : {}),
            };
          }
        }

        const [inboxStateRow] = await deps.sql<{ session_id: string | null }>`
          SELECT session_id FROM inbox_state
          WHERE owner_principal_id = ${params.ownerPrincipalId} AND item_id = ${params.itemId}
        `;
        const existingSessionId = inboxStateRow?.session_id ?? undefined;
        if (existingSessionId) {
          runRecord.sessionId = existingSessionId;
        }

        await upsertBriefingRow({
          ownerPrincipalId: params.ownerPrincipalId,
          itemId: params.itemId,
          needKind: need.kind,
          runId: need.runId,
          ...(params.eventSeq !== undefined ? { eventSeq: params.eventSeq } : {}),
          status: "queued",
          ...(existingSessionId ? { sessionId: existingSessionId } : {}),
          effort: pre.config.autoBriefEffort,
          error: null,
          skipReason: null,
        });
        emitStatus({
          itemId: params.itemId,
          runId: need.runId,
          ...(campaignId ? { campaignId } : {}),
          status: "queued",
          ownerPrincipalId: params.ownerPrincipalId,
          ...(existingSessionId ? { sessionId: existingSessionId } : {}),
        });

        await deps.ensureBackendConfigSynced(params.ownerPrincipalId);

        const campaignName = await deps.getCampaignName(run, need.runId);
        const kindLabel = deps.getNeedKindLabel(need.kind);
        const actions = deps.getActionsForNeed(need);
        const evidence = extractNeedEvidence(need, deps.getState());
        const promptText = buildInboxBriefingPrompt({
          need,
          campaignName,
          kindLabel,
          actions,
          evidence,
        });
        const sessionTitle = `Inbox: ${kindLabel} · ${campaignName}`.slice(0, 80);
        const readOnlyGrant = createThermyInboxBriefingGrant({
          runId: need.runId,
          ...(campaignId ? { campaignId } : {}),
          ...(params.callerGrant ? { callerGrant: params.callerGrant } : {}),
        });

        const runBriefingTurn = deps.backend.runAutonomousInboxBriefing;
        if (!runBriefingTurn) {
          throw new ThermiteError("INTERNAL", "Autonomous inbox briefing backend is unavailable.");
        }
        const result = await runBriefingTurn({
          ownerPrincipalId: params.ownerPrincipalId,
          itemId: params.itemId,
          runId: need.runId,
          sessionTitle,
          ...(existingSessionId ? { existingSessionId } : {}),
          promptText,
          shownText: `Autonomous STE briefing for ${kindLabel} on ${campaignName}`,
          effort: pre.config.autoBriefEffort,
          readOnlyGrant,
          signal: localAbort.signal,
          onSessionReady: async (sessionId, turnId) => {
            runRecord.sessionId = sessionId;
            // Preserve unread = TRUE on insert and COALESCE(inbox_state.session_id, EXCLUDED.session_id)
            // so Turn 1 never clobbers an existing linked session or clears unread state.
            await deps.sql`
              INSERT INTO inbox_state (item_id, owner_principal_id, unread, starred, archived, session_id, updated_at)
              VALUES (${params.itemId}, ${params.ownerPrincipalId}, TRUE, FALSE, FALSE, ${sessionId}, NOW())
              ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
                session_id = COALESCE(inbox_state.session_id, EXCLUDED.session_id),
                updated_at = NOW()
            `;
            await upsertBriefingRow({
              ownerPrincipalId: params.ownerPrincipalId,
              itemId: params.itemId,
              needKind: need.kind,
              runId: need.runId,
              ...(params.eventSeq !== undefined ? { eventSeq: params.eventSeq } : {}),
              status: "investigating",
              sessionId,
              turnId,
              effort: pre.config.autoBriefEffort,
              ...(pre.providerModel ? { model: pre.providerModel } : {}),
              error: null,
              skipReason: null,
            });
            emitStatus({
              itemId: params.itemId,
              runId: need.runId,
              ...(campaignId ? { campaignId } : {}),
              status: "investigating",
              ownerPrincipalId: params.ownerPrincipalId,
              sessionId,
            });
          },
        });

        // Guard against stale late writes if cancelled, resolved mid-flight, or superseded by reply.
        const postRow = await loadRowExact(params.ownerPrincipalId, params.itemId);
        if (postRow?.skip_reason === "superseded_by_reply") {
          return {
            status: "skipped" as const,
            sessionId: result.sessionId,
          };
        }
        const postNeed = deps.getState()?.needs[params.itemId];
        const abortReason = localAbort.signal.aborted ? localAbort.signal.reason : undefined;
        const timedOut = localAbort.signal.aborted && isTimeoutAbortReason(abortReason);
        if (timedOut && !disposed && (params.force || !postNeed || postNeed.status === "open")) {
          const errMsg = redactBriefingError(abortReason ?? "Inbox briefing timed out.");
          await upsertBriefingRow({
            ownerPrincipalId: params.ownerPrincipalId,
            itemId: params.itemId,
            needKind: need.kind,
            runId: need.runId,
            status: "failed",
            sessionId: result.sessionId,
            turnId: result.turnId,
            effort: pre.config.autoBriefEffort,
            ...((result.model ?? pre.providerModel)
              ? { model: result.model ?? pre.providerModel }
              : {}),
            error: errMsg,
            skipReason: null,
          });
          emitStatus({
            itemId: params.itemId,
            runId: need.runId,
            ...(campaignId ? { campaignId } : {}),
            status: "failed",
            ownerPrincipalId: params.ownerPrincipalId,
            sessionId: result.sessionId,
          });
          throw isThermiteError(abortReason)
            ? abortReason
            : new ThermiteError("SERVICE_UNAVAILABLE", errMsg);
        }
        if (
          localAbort.signal.aborted ||
          result.cancelled ||
          disposed ||
          (!params.force && postNeed && postNeed.status !== "open")
        ) {
          if (postRow?.status === "queued" || postRow?.status === "investigating") {
            const skipReason =
              postNeed && postNeed.status !== "open" ? "need_resolved" : "cancelled";
            await upsertBriefingRow({
              ownerPrincipalId: params.ownerPrincipalId,
              itemId: params.itemId,
              needKind: need.kind,
              runId: need.runId,
              status: "skipped",
              sessionId: result.sessionId,
              turnId: result.turnId,
              skipReason,
              error: null,
            });
            emitStatus({
              itemId: params.itemId,
              runId: need.runId,
              ...(campaignId ? { campaignId } : {}),
              status: "skipped",
              ownerPrincipalId: params.ownerPrincipalId,
              sessionId: result.sessionId,
            });
          }
          return { status: "skipped" as const, sessionId: result.sessionId };
        }

        if (result.error || !result.reply.trim()) {
          const errMsg = redactBriefingError(
            result.error || "Thermy returned an empty Inbox briefing.",
          );
          await upsertBriefingRow({
            ownerPrincipalId: params.ownerPrincipalId,
            itemId: params.itemId,
            needKind: need.kind,
            runId: need.runId,
            status: "failed",
            sessionId: result.sessionId,
            turnId: result.turnId,
            effort: pre.config.autoBriefEffort,
            ...((result.model ?? pre.providerModel)
              ? { model: result.model ?? pre.providerModel }
              : {}),
            error: errMsg,
            skipReason: null,
          });
          emitStatus({
            itemId: params.itemId,
            runId: need.runId,
            ...(campaignId ? { campaignId } : {}),
            status: "failed",
            ownerPrincipalId: params.ownerPrincipalId,
            sessionId: result.sessionId,
          });
          throw new ThermiteError("INTERNAL", errMsg);
        }

        const fallbackHeadline = `${kindLabel} on ${campaignName}`;
        const parsed = parseInboxBriefingOutput(result.reply, fallbackHeadline);
        const durationMs = Math.max(0, Math.round(now() - startedAtMs));
        const model = result.model ?? pre.providerModel ?? null;

        await upsertBriefingRow({
          ownerPrincipalId: params.ownerPrincipalId,
          itemId: params.itemId,
          needKind: need.kind,
          runId: need.runId,
          ...(params.eventSeq !== undefined ? { eventSeq: params.eventSeq } : {}),
          status: "ready",
          headline: parsed.headline,
          bodyMarkdown: parsed.bodyMarkdown,
          sessionId: result.sessionId,
          turnId: result.turnId,
          toolStepsCount: result.toolStepsCount,
          stepsJson: result.steps.slice(0, MAX_STEPS_STORED),
          durationMs,
          model,
          effort: pre.config.autoBriefEffort,
          error: null,
          skipReason: null,
        });
        emitStatus({
          itemId: params.itemId,
          runId: need.runId,
          ...(campaignId ? { campaignId } : {}),
          status: "ready",
          ownerPrincipalId: params.ownerPrincipalId,
          sessionId: result.sessionId,
        });
        if (params.ownerPrincipalId === "owner") {
          deps.onBriefingReady?.(params.itemId);
        }
        return { status: "ready" as const, sessionId: result.sessionId };
      });
    } catch (err) {
      if (err instanceof EventReactorSkipError) {
        throw err;
      }
      const timedOutInCatch =
        localAbort.signal.aborted && isTimeoutAbortReason(localAbort.signal.reason);
      if ((!localAbort.signal.aborted || timedOutInCatch) && !disposed) {
        const currentRow = await loadRowExact(params.ownerPrincipalId, params.itemId).catch(
          () => undefined,
        );
        if (
          currentRow?.status !== "failed" &&
          currentRow?.skip_reason !== "superseded_by_reply" &&
          currentRow?.status !== "ready"
        ) {
          const errMsg = redactBriefingError(timedOutInCatch ? localAbort.signal.reason : err);
          await upsertBriefingRow({
            ownerPrincipalId: params.ownerPrincipalId,
            itemId: params.itemId,
            needKind: need.kind,
            runId: need.runId,
            status: "failed",
            ...(runRecord.sessionId ? { sessionId: runRecord.sessionId } : {}),
            effort: pre.config.autoBriefEffort,
            error: errMsg,
            skipReason: null,
          }).catch(() => undefined);
          emitStatus({
            itemId: params.itemId,
            runId: need.runId,
            ...(campaignId ? { campaignId } : {}),
            status: "failed",
            ownerPrincipalId: params.ownerPrincipalId,
            ...(runRecord.sessionId ? { sessionId: runRecord.sessionId } : {}),
          });
        }
      }
      if (timedOutInCatch && isThermiteError(localAbort.signal.reason)) {
        throw localAbort.signal.reason;
      }
      throw err;
    } finally {
      params.signal.removeEventListener("abort", onParentAbort);
      if (activeRuns.get(key) === runRecord) {
        activeRuns.delete(key);
      }
      resolveDone();
    }
  };

  return {
    withInboxItemLock,

    async cleanupRestartOrphans(): Promise<number> {
      const rows = await deps.sql<{ item_id: string }>`
        UPDATE inbox_briefings
        SET status = 'failed',
            error = 'Interrupted by Control restart',
            updated_at = NOW()
        WHERE status IN ('queued', 'investigating')
        RETURNING item_id
      `;
      return rows.length;
    },

    registerReactor(t: PluginApi): EventReactorHandle | null {
      if (typeof t.registerEventReactor !== "function") {
        return null;
      }
      reactorHandle = t.registerEventReactor({
        id: THERMY_INBOX_BRIEFING_REACTOR_ID,
        events: ["need.opened"],
        key: (stored) =>
          stored.event.type === "need.opened" ? `need:${stored.event.needId}` : `ev:${stored.seq}`,
        cancelKeys: (stored) =>
          stored.event.type === "need.opened"
            ? [`need:${stored.event.needId}`, `run:${stored.event.runId}`]
            : [`ev:${stored.seq}`],
        cancelOn: {
          events: ["need.resolved", "run.status_changed"],
          keys: (stored) => {
            if (stored.event.type === "need.resolved") {
              return [`need:${stored.event.needId}`];
            }
            if (
              stored.event.type === "run.status_changed" &&
              isTerminalRunStatus(stored.event.status)
            ) {
              return [`run:${stored.event.runId}`];
            }
            return [];
          },
        },
        concurrency: 1,
        maxQueueSize: 64,
        timeoutMs: deps.timings?.reactorTimeoutMs ?? 120_000,
        maxRetries: 2,
        retryBaseMs: deps.timings?.retryBaseMs ?? 2_000,
        failureThreshold: 3,
        cooldownMs: 60_000,
        cursor: {
          initialPosition: "latest",
          load: async () => {
            const [row] = await deps.sql<{ last_seq: string | number }>`
              SELECT last_seq FROM event_cursors WHERE reactor_id = ${THERMY_INBOX_BRIEFING_REACTOR_ID}
            `;
            if (!row) return null;
            const n = Number(row.last_seq);
            return Number.isFinite(n) ? n : null;
          },
          save: async (seq: number) => {
            await deps.sql`
              INSERT INTO event_cursors (reactor_id, last_seq, updated_at)
              VALUES (${THERMY_INBOX_BRIEFING_REACTOR_ID}, ${seq}, NOW())
              ON CONFLICT (reactor_id) DO UPDATE SET
                last_seq = GREATEST(event_cursors.last_seq, EXCLUDED.last_seq),
                updated_at = NOW()
            `;
          },
        },
        handle: async (stored, ctx) => {
          if (stored.event.type !== "need.opened") return;
          const run = deps.getState()?.runs[stored.event.runId];
          deps.emitInboxStreamEvent({
            itemId: stored.event.needId,
            runId: stored.event.runId,
            ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
            kind: "opened",
            ownerPrincipalId: "owner",
            updatedAt: new Date(now()).toISOString(),
          });
          await runBriefingCore({
            ownerPrincipalId: "owner",
            itemId: stored.event.needId,
            eventSeq: stored.seq,
            force: false,
            signal: ctx.signal,
            throwSkipError: true,
          });
        },
      });
      return reactorHandle;
    },

    resetCircuit() {
      reactorHandle?.resetCircuit();
    },

    async loadBriefingsForCaller(ownerPrincipalId: string) {
      const rows =
        ownerPrincipalId === "owner"
          ? await deps.sql<InboxBriefingRow>`
              SELECT owner_principal_id, item_id, need_kind, run_id, event_seq, status,
                     headline, body_markdown, session_id, turn_id, tool_steps_count, steps_json,
                     duration_ms, model, effort, error, skip_reason, created_at, updated_at
              FROM inbox_briefings
              WHERE owner_principal_id = 'owner'
            `
          : await deps.sql<InboxBriefingRow>`
              SELECT owner_principal_id, item_id, need_kind, run_id, event_seq, status,
                     headline, body_markdown, session_id, turn_id, tool_steps_count, steps_json,
                     duration_ms, model, effort, error, skip_reason, created_at, updated_at
              FROM inbox_briefings
              WHERE owner_principal_id IN (${ownerPrincipalId}, 'owner')
            `;
      const own = new Map<string, InboxBriefingRow>();
      const ownerFallback = new Map<string, InboxBriefingRow>();
      for (const r of rows) {
        if (r.owner_principal_id === ownerPrincipalId) {
          own.set(r.item_id, r);
        }
        if (r.owner_principal_id === "owner") {
          ownerFallback.set(r.item_id, r);
        }
      }
      return { own, ownerFallback };
    },

    async loadBriefingRow(ownerPrincipalId: string, itemId: string) {
      const ownRow = await loadRowExact(ownerPrincipalId, itemId);
      if (ownRow) return { row: ownRow, isOwn: true };
      if (ownerPrincipalId !== "owner") {
        const fallback = await loadRowExact("owner", itemId);
        if (fallback) return { row: fallback, isOwn: false };
      }
      return { isOwn: false };
    },

    async supersedeForReply(ownerPrincipalId: string, itemId: string): Promise<void> {
      const state = deps.getState();
      const need = state?.needs[itemId];
      const existing = await loadRowExact(ownerPrincipalId, itemId);

      // Synchronously mark non-ready rows as superseded_by_reply before cancelling Turn 1 so
      // queued or racing reactor deliveries skip cleanly without overwriting Turn 2.
      if (!existing) {
        if (need) {
          await upsertBriefingRow({
            ownerPrincipalId,
            itemId,
            needKind: need.kind,
            runId: need.runId,
            status: "skipped",
            skipReason: "superseded_by_reply",
            error: null,
          });
        }
      } else if (existing.status !== "ready") {
        await deps.sql`
          UPDATE inbox_briefings
          SET status = 'skipped',
              skip_reason = 'superseded_by_reply',
              error = NULL,
              updated_at = NOW()
          WHERE owner_principal_id = ${ownerPrincipalId}
            AND item_id = ${itemId}
            AND status <> 'ready'
        `;
      }

      const key = lockKeyOf(ownerPrincipalId, itemId);
      const active = activeRuns.get(key);
      const sessionToCancel = active?.sessionId ?? existing?.session_id ?? undefined;
      if (active) {
        active.abort.abort();
      }
      if (ownerPrincipalId === "owner" && reactorHandle) {
        await reactorHandle.cancelByKey(`need:${itemId}`).catch((err) => {
          log(`inbox briefing cancelByKey warning: ${String(err)}`);
        });
      }
      if (sessionToCancel && deps.backend.cancelInboxSessionTurn && active) {
        await deps.backend
          .cancelInboxSessionTurn(ownerPrincipalId, sessionToCancel)
          .catch(() => undefined);
      }
      if (active) {
        await Promise.race([
          active.promise,
          new Promise<void>((r) => {
            const t = setTimeout(r, 3_500);
            t.unref?.();
          }),
        ]);
      }
    },

    async refreshItemBriefing(params) {
      const state = deps.getState();
      const need = state?.needs[params.itemId];
      if (!need) {
        throw new ThermiteError("NOT_FOUND", `Inbox item "${params.itemId}" not found.`);
      }
      const force = params.force === true;
      reactorHandle?.resetCircuit();

      const key = lockKeyOf(params.ownerPrincipalId, params.itemId);
      const active = activeRuns.get(key);
      if (active) {
        return {
          itemId: params.itemId,
          status: "investigating" as const,
          ...(active.sessionId ? { sessionId: active.sessionId } : {}),
          alreadyRunning: true,
        };
      }

      const existing = await loadRowExact(params.ownerPrincipalId, params.itemId);
      if (!force && existing?.status === "ready") {
        return {
          itemId: params.itemId,
          status: "ready" as const,
          ...(existing.session_id ? { sessionId: existing.session_id } : {}),
          alreadyRunning: false,
        };
      }

      const pre = await checkSkipPreconditions({
        ownerPrincipalId: params.ownerPrincipalId,
        need,
        force: true,
      });
      if (pre.skipReason) {
        const run = state?.runs[need.runId];
        await upsertBriefingRow({
          ownerPrincipalId: params.ownerPrincipalId,
          itemId: params.itemId,
          needKind: need.kind,
          runId: need.runId,
          status: "skipped",
          skipReason: pre.skipReason,
          error: null,
        });
        emitStatus({
          itemId: params.itemId,
          runId: need.runId,
          ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
          status: "skipped",
          ownerPrincipalId: params.ownerPrincipalId,
        });
        return {
          itemId: params.itemId,
          status: "skipped" as const,
          ...(existing?.session_id ? { sessionId: existing.session_id } : {}),
          alreadyRunning: false,
        };
      }

      const run = state?.runs[need.runId];
      await upsertBriefingRow({
        ownerPrincipalId: params.ownerPrincipalId,
        itemId: params.itemId,
        needKind: need.kind,
        runId: need.runId,
        status: "queued",
        ...(existing?.session_id ? { sessionId: existing.session_id } : {}),
        effort: pre.config.autoBriefEffort,
        error: null,
        skipReason: null,
      });
      emitStatus({
        itemId: params.itemId,
        runId: need.runId,
        ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
        status: "queued",
        ownerPrincipalId: params.ownerPrincipalId,
        ...(existing?.session_id ? { sessionId: existing.session_id } : {}),
      });

      const manualAbort = new AbortController();
      const manualTimeoutMs = deps.timings?.manualTimeoutMs ?? 120_000;
      const timeoutTimer = setTimeout(
        () =>
          manualAbort.abort(
            new ThermiteError(
              "SERVICE_UNAVAILABLE",
              `Inbox briefing timed out after ${manualTimeoutMs}ms.`,
            ),
          ),
        manualTimeoutMs,
      );
      timeoutTimer.unref?.();

      void runBriefingCore({
        ownerPrincipalId: params.ownerPrincipalId,
        itemId: params.itemId,
        force: true,
        signal: manualAbort.signal,
        ...(params.callerGrant ? { callerGrant: params.callerGrant } : {}),
        throwSkipError: false,
      })
        .catch((err) => {
          log(`manual inbox briefing error for ${params.itemId}: ${redactBriefingError(err)}`);
        })
        .finally(() => {
          clearTimeout(timeoutTimer);
        });

      const nowActive = activeRuns.get(key);
      return {
        itemId: params.itemId,
        status: "queued" as const,
        ...((nowActive?.sessionId ?? existing?.session_id)
          ? { sessionId: (nowActive?.sessionId ?? existing?.session_id) as string }
          : {}),
        alreadyRunning: false,
      };
    },

    async waitForIdle(): Promise<void> {
      while (activeRuns.size > 0) {
        await Promise.all([...activeRuns.values()].map((r) => r.promise.catch(() => undefined)));
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      reactorHandle?.dispose();
      reactorHandle = null;
      for (const entry of activeRuns.values()) {
        entry.abort.abort();
      }
      if (activeRuns.size > 0) {
        await Promise.race([
          Promise.all([...activeRuns.values()].map((r) => r.promise.catch(() => undefined))),
          new Promise<void>((r) => {
            const t = setTimeout(r, 3_000);
            t.unref?.();
          }),
        ]);
      }
      activeRuns.clear();
    },
  };
}
