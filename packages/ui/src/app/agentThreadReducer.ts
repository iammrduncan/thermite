import type { DomainEvent, PersistedDomainEvent } from "@thermite/core/machine";
import {
  rehydrateAgentTraceLogs,
  type TraceLogEntry,
  type TraceRehydrateCaps,
} from "./rehydrateTrace.ts";

export { rehydrateAgentTraceLogs, type TraceLogEntry, type TraceRehydrateCaps };

export const DEFAULT_MAX_TURNS = 100;
export const DEFAULT_MAX_EVENTS = 2000;
export const DEFAULT_MAX_TEXT_BYTES = 64 * 1024;
export const DEFAULT_MAX_REASONING_BYTES = 64 * 1024;
export const DEFAULT_MAX_TOOL_PREVIEW_BYTES = 16 * 1024;
export const DEFAULT_VISIBLE_EVENT_LIMIT = 300;
export const MAX_DEDUP_KEYS = 10_000;

export interface ThreadDedupStore {
  readonly seenDomain: Set<string>;
  readonly seenLive: Set<string>;
  readonly seenTrace: Set<string>;
  lastLiveSeq: number;
}

export function createThreadDedupStore(): ThreadDedupStore {
  return {
    seenDomain: new Set<string>(),
    seenLive: new Set<string>(),
    seenTrace: new Set<string>(),
    lastLiveSeq: 0,
  };
}

function addBounded(set: Set<string>, key: string, maxKeys = MAX_DEDUP_KEYS): void {
  if (set.has(key)) return;
  set.add(key);
  while (set.size > maxKeys) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

const TRUNC_SUFFIX = "\n… [truncated]";
const TRUNC_SUFFIX_BYTES = 17;
const MAX_SUMMARY_CHARS = 160;

type R<T> = Readonly<T>;
type Obj = Record<string, unknown>;

export type ThreadViewMode = "agent" | "events";
export type EventCategory = "agent" | "jobs" | "control" | "kb" | "needs" | "machines";
export const EVENT_CATEGORIES: readonly EventCategory[] = [
  "agent",
  "jobs",
  "control",
  "kb",
  "needs",
  "machines",
];
export type ThreadTone = "good" | "working" | "needs" | "wrong" | "none";
export type ThreadTurnKind = "agent" | "operator" | "milestone";
export type ThreadTurnStatus =
  "streaming" | "waiting" | "done" | "error" | "cancelled" | "interrupted";
export type LaneStatus = "streaming" | "waiting" | "idle";
export type SseStatus = "connecting" | "open" | "error";
export type ThreadNoticeKind =
  "compacted" | "provider_wait" | "control" | "advisor" | "kb" | "bootstrap" | "error" | "live";

export type LiveMessage = R<{
  id?: string | number;
  seq?: number;
  subject: string;
  data: unknown;
  at?: string | number;
}>;

export type ThreadReasoningStep = R<{
  type: "reasoning";
  text: string;
  textBytes?: number;
  truncated?: boolean;
}>;

/** Structurally compatible with `@iammrduncan/magnesium/chat` `TraceToolStep` (+ optional `durationMs`). */
export type ThreadToolCall = R<{
  type: "tool";
  id: string;
  name: string;
  input?: unknown;
  inputPreview?: string;
  output?: string;
  error?: boolean;
  done: boolean;
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
  interrupted?: boolean;
}>;

export type ThreadStep = ThreadReasoningStep | ThreadToolCall;

export type TurnUsageTotals = R<{
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  modelId?: string;
  effort?: string;
  serverCompletionMs?: number;
  serverTpsSum?: number;
  serverTpsCount?: number;
}>;

export type ThreadNotice = R<{
  id: string;
  kind: ThreadNoticeKind;
  text: string;
  atMs: number;
  untilIso?: string;
  attemptId?: string;
  tone?: ThreadTone;
  eventType?: string;
}>;

export type ThreadAdvisorDirective = R<{
  id?: string;
  kind: string;
  laneId?: string;
  instruction: string;
}>;

export type ThreadAdvisorOutcome = R<{
  findingKind?: string;
  findingSummary?: string;
  directives: readonly ThreadAdvisorDirective[];
}>;

export type ThreadTurn = R<{
  id: string;
  kind: ThreadTurnKind;
  sessionId?: string;
  sessionIds?: readonly string[];
  actor: string;
  laneKey: string;
  role?: string;
  laneId?: string;
  attemptId?: string;
  source: "live" | "trace" | "domain";
  startedAtMs: number;
  updatedAtMs: number;
  endedAtMs?: number;
  status: ThreadTurnStatus;
  steps: readonly ThreadStep[];
  text: string;
  textBytes?: number;
  body?: string;
  textTruncated?: boolean;
  usage?: TurnUsageTotals;
  stopReason?: string;
  delivery?: "live" | "queued" | "rule";
  badge?: string;
  tone?: ThreadTone;
  error?: string;
  advisorOutcome?: ThreadAdvisorOutcome;
  notices: readonly ThreadNotice[];
  orderSeq?: number;
}>;

export type EventRow = R<{
  id: string;
  atMs: number;
  subject: string;
  sessionId?: string;
  laneId?: string;
  laneKey: string;
  actor: string;
  kind: string;
  category: EventCategory;
  summary: string;
  body?: string;
  tone: ThreadTone;
  attemptId?: string;
  jobId?: string;
  stream?: "stdout" | "stderr";
  coalescedCount?: number;
  orderSeq?: number;
}>;

export type ActiveRunnerJob = R<{
  jobId: string;
  actor: string;
  laneKey?: string;
  attemptId?: string;
}>;

export type CoalescedEventRow = EventRow;

export type LaneDescriptor = R<{
  id: string;
  label: string;
  role: string;
  streaming: boolean;
  status: LaneStatus;
  lastActivityMs: number;
  turnCount: number;
}>;

export type AgentThreadOptions = R<{
  maxTurns?: number;
  maxEvents?: number;
  maxTextBytes?: number;
  maxReasoningBytes?: number;
  maxToolPreviewBytes?: number;
}>;

export type AgentThreadState = R<{
  turns: readonly ThreadTurn[];
  activeTurnBySession: R<Record<string, string>>;
  events: readonly EventRow[];
  maxTurns: number;
  maxEvents: number;
  maxTextBytes: number;
  maxReasoningBytes: number;
  maxToolPreviewBytes: number;
  connected: boolean;
  hasOpenedOnce: boolean;
  sseStatus: SseStatus;
  nextSeq: number;
  attemptLaneById: R<Record<string, string>>;
  seenDomainKeys: ReadonlySet<string>;
  seenLiveKeys: ReadonlySet<string>;
  seenTraceTurnKeys: ReadonlySet<string>;
}>;

export type PersistedEventListItem = R<{
  seq?: number;
  at?: number | string;
  id?: string;
  type: string;
  runId?: string | null;
  machineId?: string | null;
  payload: R<Obj>;
}>;

export type PersistedStoredEvent = R<{
  seq?: number;
  at?: number | string;
  id?: string;
  event: DomainEvent | PersistedDomainEvent;
}>;

export type PersistedEventInput =
  | PersistedEventListItem
  | PersistedStoredEvent
  | (DomainEvent & R<{ seq?: number; at?: number | string; id?: string }>);

export type SnapshotInput =
  readonly LiveMessage[] | R<{ entries?: readonly LiveMessage[]; events?: readonly LiveMessage[] }>;

export type SelectEventRowsOptions = R<{
  category?: "all" | EventCategory;
  laneFilter?: string;
  search?: string;
  visibleLimit?: number;
}>;

export type EventRowsWindow = R<{
  rows: readonly EventRow[];
  hiddenCount: number;
  totalCount: number;
}>;

export const SPECIALIST_AGENT_ROLES: ReadonlySet<string> = new Set([
  "teacher",
  "reviewer",
  "auditor",
  "combiner",
]);
const LEGACY_ADVISOR_ROLES = new Set(["advisor", "strategist"]);
const ALL_ADVISOR_ROLES = new Set([...SPECIALIST_AGENT_ROLES, ...LEGACY_ADVISOR_ROLES]);

export function normalizeSpecialistRole(role: string | undefined): string {
  const clean = role?.trim().toLowerCase();
  if (!clean) return "advisor";
  if (SPECIALIST_AGENT_ROLES.has(clean) || clean === "bootstrap") return clean;
  if (LEGACY_ADVISOR_ROLES.has(clean)) return "advisor";
  return clean;
}

export { formatAgentRoleLabel } from "./agent-role.ts";

import { formatAgentRoleLabel } from "./agent-role.ts";

const HARNESS_TYPES = new Set([
  "text_delta",
  "reasoning_delta",
  "tool_start",
  "tool_end",
  "model_usage",
  "compacted",
  "provider_wait",
  "turn_end",
]);
const GENERIC_CHANS = new Set([
  "harness",
  "live",
  "control",
  "terminal",
  "kb",
  "run",
  "state",
  "events",
  "delta",
]);
const PERSISTED_DOMAIN_TYPES = new Set(
  "run.created run.status_changed run.archived_changed run.config_updated run.campaign_updated run.epoch_baseline_recorded run.frontier_updated run.directive_added run.handoff_recorded run.runtime_prepare_updated run.bootstrap_proposed run.bootstrap_failed run.bootstrap_confirmed run.bootstrap_retry lane.reset machine.enrolled machine.wall_checked machine.status_changed job.dispatched job.finished attempt.submitted attempt.aborted attempt.judged attempt.rejudge_requested attempt.promoted attempt.invalidated idea.enqueued idea.updated idea.claimed idea.renewed idea.released idea.completed idea.dismissed teacher.triggered teacher.timed_out planner.epoch_completed research.round_recorded research.question_proposed research.grade_updated research.wrap_up_requested advisor.completed advisor.failed need.opened need.resolved git.sync_finished usage.recorded".split(
    " ",
  ),
);
const AGENT_EVENT_KINDS = new Set([
  ...HARNESS_TYPES,
  ..."terminal.input attempt.submitted attempt.aborted attempt.judged attempt.promoted attempt.invalidated attempt.rejudge_requested idea.claimed idea.renewed idea.completed teacher.triggered teacher.timed_out advisor.started advisor.completed advisor.failed research.round_recorded research.question_proposed research.grade_updated research.wrap_up_requested usage.recorded control.attempt_done control.attempt_switched control.lane_reset control.trial_error control.model_fallback".split(
    " ",
  ),
]);
export const RUN_REFRESH_EVENT_KINDS: ReadonlySet<string> = new Set([
  "need.opened",
  "need.resolved",
  "run.status_changed",
  "run.archived_changed",
  "run.config_updated",
  "run.campaign_updated",
  "run.epoch_baseline_recorded",
  "run.frontier_updated",
  "run.handoff_recorded",
  "run.runtime_prepare_updated",
  "run.directive_added",
  "run.directive_removed",
  "run.directives_updated",
  "attempt.submitted",
  "attempt.aborted",
  "attempt.judged",
  "attempt.promoted",
  "attempt.invalidated",
  "attempt.rejudge_requested",
  "idea.enqueued",
  "idea.updated",
  "idea.claimed",
  "idea.renewed",
  "idea.released",
  "idea.completed",
  "idea.dismissed",
  "teacher.triggered",
  "teacher.timed_out",
  "advisor.completed",
  "advisor.failed",
  "research.round_recorded",
  "research.question_proposed",
  "research.grade_updated",
  "research.wrap_up_requested",
  "git.sync_finished",
  "lane.reset",
  "control.lane_reset",
  "control.blocked",
  "control.completed",
]);

export type RunRefreshDomain = "run" | "attempts" | "needs" | "ideas" | "none";

/**
 * Pure predicate deciding whether a live SSE event or reduced ThreadEvent mutates
 * run-level state and should trigger a throttled RunView refresh (HIGH-04).
 */
export function shouldTriggerRunRefresh(
  ev: Readonly<{ kind?: string; subject?: string; data?: unknown }>,
): boolean {
  if (ev.subject?.startsWith("domain.") || ev.subject?.endsWith(".job")) return false;
  const kind =
    typeof ev.kind === "string" && ev.kind
      ? ev.kind
      : isObj(ev.data) && typeof ev.data.type === "string"
        ? ev.data.type
        : "";
  return Boolean(kind && RUN_REFRESH_EVENT_KINDS.has(kind));
}

/**
 * Classifies a live SSE event into the minimal refresh domain needed by RunView.
 * Drops high-frequency `idea.renewed` lease heartbeats (`"none"`).
 */
export function classifyRunRefreshDomain(
  ev: Readonly<{ kind?: string; subject?: string; data?: unknown }>,
): RunRefreshDomain {
  if (ev.subject?.startsWith("domain.") || ev.subject?.endsWith(".job")) return "none";
  const kind =
    typeof ev.kind === "string" && ev.kind
      ? ev.kind
      : isObj(ev.data) && typeof ev.data.type === "string"
        ? ev.data.type
        : "";
  if (!kind || kind === "idea.renewed" || !RUN_REFRESH_EVENT_KINDS.has(kind)) return "none";
  if (kind.startsWith("need.")) return "needs";
  if (kind.startsWith("idea.")) return "ideas";
  if (kind.startsWith("attempt.")) return "attempts";
  return "run";
}

const AGENT_CONTROL_TURN_TYPES = new Set(
  "control.attempt_done control.lane_reset control.trial_error control.model_fallback".split(" "),
);
const SEM_BUCKET_MS = 2000;
const SEM_BOUNDARY_GUARD_MS = 250;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function parseTs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t) {
      const n = /^\d+$/.test(t) ? Number(t) : Date.parse(t);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallbackMs;
}

function charUtf8Step(text: string, i: number): [number, number] {
  const code = text.charCodeAt(i);
  if (code < 0x80) return [1, 1];
  if (code < 0x800) return [2, 1];
  if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
    const next = text.charCodeAt(i + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return [4, 2];
  }
  return [3, 1];
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const [b, step] = charUtf8Step(text, i);
    bytes += b;
    i += step;
  }
  return bytes;
}

function sliceUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length * 3 <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const [b, step] = charUtf8Step(text, i);
    if (bytes + b > maxBytes) return { text: text.slice(0, i), truncated: true };
    bytes += b;
    i += step;
  }
  return { text, truncated: false };
}

function appendCapped(
  existing: string,
  existingBytes: number | undefined,
  wasTruncated: boolean | undefined,
  delta: string,
  maxBytes: number,
): { text: string; bytes: number; truncated: boolean } {
  const prevBytes = existingBytes ?? (existing.length === 0 ? 0 : utf8ByteLength(existing));
  if (wasTruncated) return { text: existing, bytes: prevBytes, truncated: true };
  if (!delta) return { text: existing, bytes: prevBytes, truncated: false };
  const deltaBytes = utf8ByteLength(delta);
  const totalBytes = prevBytes + deltaBytes;
  if (totalBytes <= maxBytes) {
    return { text: existing + delta, bytes: totalBytes, truncated: false };
  }
  const combined = existing + delta;
  if (maxBytes > TRUNC_SUFFIX_BYTES + 16) {
    const kept = sliceUtf8(combined, maxBytes - TRUNC_SUFFIX_BYTES).text;
    const text = `${kept}${TRUNC_SUFFIX}`;
    return { text, bytes: utf8ByteLength(text), truncated: true };
  }
  const full = sliceUtf8(combined, maxBytes);
  return { text: full.text, bytes: utf8ByteLength(full.text), truncated: full.truncated };
}

const capPreview = (s: string, maxBytes: number): string => sliceUtf8(s, maxBytes).text;

function singleLine(text: string, max = MAX_SUMMARY_CHARS): string {
  const flat = (text.length > max * 2 ? text.slice(0, max * 2) : text).replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function stringifyCompact(v: unknown, maxBytes: number): string {
  if (typeof v === "string") return capPreview(v, maxBytes);
  try {
    return capPreview(JSON.stringify(v, null, 2) ?? "", maxBytes);
  } catch {
    return capPreview(String(v), maxBytes);
  }
}

function parseSubject(subject: string): { channel: string; laneFromSubject?: string } {
  const parts = subject.split(".").filter(Boolean);
  const idx = parts.indexOf("live");
  const tail = idx >= 0 ? parts.slice(idx + 1) : parts.slice(-1);
  const li = tail.indexOf("lane");
  return { channel: tail.join(".") || "live", laneFromSubject: li >= 0 ? tail[li + 1] : undefined };
}

export function classifyEventCategory(kind: string, subject = ""): EventCategory {
  const k = kind.trim();
  const { channel } = parseSubject(subject);
  if (
    k === "job.output" ||
    k === "prepare_runtime" ||
    k === "job.dispatched" ||
    k === "job.finished" ||
    channel === "job" ||
    channel.endsWith(".job")
  ) {
    return "jobs";
  }
  if (k.startsWith("kb.") || channel === "kb" || channel.endsWith(".kb")) return "kb";
  if (k.startsWith("need.") || channel === "need" || channel.endsWith(".need")) return "needs";
  if (k.startsWith("machine.") || channel === "machine" || channel.endsWith(".machine")) {
    return "machines";
  }
  if (AGENT_EVENT_KINDS.has(k)) return "agent";
  return "control";
}

function isBootstrapOrigin(
  laneId?: string,
  role?: string,
  channel?: string,
  sessionId?: string,
): boolean {
  return (
    laneId === "bootstrap" ||
    role === "bootstrap" ||
    channel === "bootstrap" ||
    Boolean(channel?.startsWith("bootstrap.")) ||
    Boolean(sessionId?.startsWith("boot-"))
  );
}

function canonicalLane(laneId?: string, role?: string, channel?: string): string {
  const lid = laneId?.trim();
  const r = role?.trim();
  if (lid && lid !== "all" && lid !== "*") {
    if (lid === "planner") return "control";
    if (SPECIALIST_AGENT_ROLES.has(lid) || lid === "bootstrap") return lid;
    if (LEGACY_ADVISOR_ROLES.has(lid)) {
      if (r && (SPECIALIST_AGENT_ROLES.has(r) || r === "bootstrap")) return r;
      return "advisor";
    }
    return lid;
  }
  if (r === "planner") return "control";
  if (r && (SPECIALIST_AGENT_ROLES.has(r) || r === "bootstrap")) return r;
  if (r && LEGACY_ADVISOR_ROLES.has(r)) return "advisor";
  if (r && r !== "worker" && r !== "agent") return r;
  const seg = channel?.split(".").at(-1)?.trim();
  if (seg) {
    if (SPECIALIST_AGENT_ROLES.has(seg) || seg === "bootstrap") return seg;
    if (LEGACY_ADVISOR_ROLES.has(seg)) return "advisor";
    if (seg === "planner") return "control";
    if (!GENERIC_CHANS.has(seg)) return seg;
  }
  return "agent";
}

function extractUsage(raw: unknown): TurnUsageTotals | null {
  if (!isObj(raw)) return null;
  const calls = num(raw.calls);
  const modelId = str(raw.modelId);
  const effort = str(raw.effort);
  const outputTokens = num(raw.tokensOut) ?? num(raw.outputTokens) ?? 0;
  const rawServerMs = num(raw.serverCompletionMs);
  const hasServerTiming = rawServerMs !== undefined && rawServerMs > 0 && outputTokens > 0;
  const serverTps = hasServerTiming ? outputTokens / (rawServerMs / 1000) : undefined;
  return {
    calls: calls !== undefined && calls > 0 ? calls : 1,
    inputTokens: num(raw.tokensIn) ?? num(raw.inputTokens) ?? 0,
    outputTokens,
    cacheReadTokens: num(raw.cachedIn) ?? num(raw.cacheReadTokens) ?? 0,
    cacheWriteTokens: num(raw.cacheWriteIn) ?? num(raw.cacheWriteTokens) ?? 0,
    costUsd: num(raw.costUsd) ?? 0,
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
    ...(hasServerTiming && serverTps !== undefined && Number.isFinite(serverTps)
      ? { serverCompletionMs: rawServerMs, serverTpsSum: serverTps, serverTpsCount: 1 }
      : {}),
  };
}

function mergeUsage(prev: TurnUsageTotals | undefined, inc: TurnUsageTotals): TurnUsageTotals {
  if (!prev) return inc;
  const modelId = inc.modelId ?? prev.modelId;
  const effort = inc.effort ?? prev.effort;
  const serverCompletionMs = (prev.serverCompletionMs ?? 0) + (inc.serverCompletionMs ?? 0);
  const serverTpsSum = (prev.serverTpsSum ?? 0) + (inc.serverTpsSum ?? 0);
  const serverTpsCount = (prev.serverTpsCount ?? 0) + (inc.serverTpsCount ?? 0);
  return {
    calls: prev.calls + inc.calls,
    inputTokens: prev.inputTokens + inc.inputTokens,
    outputTokens: prev.outputTokens + inc.outputTokens,
    cacheReadTokens: prev.cacheReadTokens + inc.cacheReadTokens,
    cacheWriteTokens: prev.cacheWriteTokens + inc.cacheWriteTokens,
    costUsd: prev.costUsd + inc.costUsd,
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
    ...(serverTpsCount > 0 ? { serverCompletionMs, serverTpsSum, serverTpsCount } : {}),
  };
}

function formatModel(v: unknown): string {
  if (typeof v === "string") return v;
  if (isObj(v)) {
    const prov = str(v.providerId);
    const mod = str(v.modelId) ?? str(v.id);
    if (prov && mod) return `${prov}/${mod}`;
    if (mod) return mod;
  }
  return "fallback model";
}

function closeOpenTools(steps: readonly ThreadStep[], atMs: number): readonly ThreadStep[] {
  let changed = false;
  const next = steps.map((s) => {
    if (s.type !== "tool" || s.done) return s;
    changed = true;
    const durationMs = s.startedAtMs !== undefined ? Math.max(0, atMs - s.startedAtMs) : undefined;
    return {
      ...s,
      done: true,
      interrupted: true,
      endedAtMs: atMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  });
  return changed ? next : steps;
}

function outcomeTone(outcome: string): ThreadTone {
  if (outcome === "pass" || outcome === "improve" || outcome === "promoted") return "good";
  if (
    outcome === "fail" ||
    outcome === "failed" ||
    outcome === "invalid" ||
    outcome === "regress" ||
    outcome === "rejected"
  ) {
    return "wrong";
  }
  return "needs";
}

export function createInitialThreadState(options?: AgentThreadOptions): AgentThreadState {
  return {
    turns: [],
    activeTurnBySession: {},
    events: [],
    maxTurns: Math.max(1, options?.maxTurns ?? DEFAULT_MAX_TURNS),
    maxEvents: Math.max(1, options?.maxEvents ?? DEFAULT_MAX_EVENTS),
    maxTextBytes: Math.max(64, options?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES),
    maxReasoningBytes: Math.max(64, options?.maxReasoningBytes ?? DEFAULT_MAX_REASONING_BYTES),
    maxToolPreviewBytes: Math.max(
      64,
      options?.maxToolPreviewBytes ?? DEFAULT_MAX_TOOL_PREVIEW_BYTES,
    ),
    connected: false,
    hasOpenedOnce: false,
    sseStatus: "connecting",
    nextSeq: 1,
    attemptLaneById: {},
    seenDomainKeys: new Set<string>(),
    seenLiveKeys: new Set<string>(),
    seenTraceTurnKeys: new Set<string>(),
  };
}

interface Draft {
  turns: ThreadTurn[];
  active: Record<string, string>;
  events: EventRow[];
  attemptLane: Record<string, string>;
  seenDomain: Set<string>;
  seenLive: Set<string>;
  seenTrace: Set<string>;
  externalDedup: ThreadDedupStore | undefined;
  nextSeq: number;
  dirty: number; // bitmask: 1=turns, 2=active, 4=events, 8=attemptLane, 16=seenDomain, 32=seenLive, 64=seenTrace
  turnsOutOfOrder: boolean;
  eventsOutOfOrder: boolean;
  turnPushed: boolean;
  eventPushed: boolean;
  advisorDirty: boolean;
  readonly s: AgentThreadState;
}

const mkDraft = (s: AgentThreadState, externalDedup?: ThreadDedupStore): Draft => ({
  turns: s.turns as ThreadTurn[],
  active: s.activeTurnBySession as Record<string, string>,
  events: s.events as EventRow[],
  attemptLane: s.attemptLaneById as Record<string, string>,
  seenDomain: externalDedup ? externalDedup.seenDomain : (s.seenDomainKeys as Set<string>),
  seenLive: externalDedup ? externalDedup.seenLive : (s.seenLiveKeys as Set<string>),
  seenTrace: externalDedup ? externalDedup.seenTrace : (s.seenTraceTurnKeys as Set<string>),
  externalDedup,
  nextSeq: s.nextSeq,
  dirty: 0,
  turnsOutOfOrder: false,
  eventsOutOfOrder: false,
  turnPushed: false,
  eventPushed: false,
  advisorDirty: false,
  s,
});

function mutTurns(d: Draft): ThreadTurn[] {
  if (!(d.dirty & 1)) {
    d.turns = d.turns.slice();
    d.dirty |= 1;
  }
  return d.turns;
}
function mutActive(d: Draft): Record<string, string> {
  if (!(d.dirty & 2)) {
    d.active = { ...d.active };
    d.dirty |= 2;
  }
  return d.active;
}
function mutEvents(d: Draft): EventRow[] {
  if (!(d.dirty & 4)) {
    d.events = d.events.slice();
    d.dirty |= 4;
  }
  return d.events;
}
function mutAttempt(d: Draft): Record<string, string> {
  if (!(d.dirty & 8)) {
    d.attemptLane = { ...d.attemptLane };
    d.dirty |= 8;
  }
  return d.attemptLane;
}
function mutDomain(d: Draft): Set<string> {
  if (d.externalDedup) return d.seenDomain;
  if (!(d.dirty & 16)) {
    d.seenDomain = new Set(d.seenDomain);
    d.dirty |= 16;
  }
  return d.seenDomain;
}
function mutLive(d: Draft): Set<string> {
  if (d.externalDedup) return d.seenLive;
  if (!(d.dirty & 32)) {
    d.seenLive = new Set(d.seenLive);
    d.dirty |= 32;
  }
  return d.seenLive;
}
function mutTrace(d: Draft): Set<string> {
  if (d.externalDedup) return d.seenTrace;
  if (!(d.dirty & 64)) {
    d.seenTrace = new Set(d.seenTrace);
    d.dirty |= 64;
  }
  return d.seenTrace;
}
function nextOrderSeq(d: Draft): number {
  const n = d.nextSeq;
  d.nextSeq = n + 1;
  return n;
}
function nextId(d: Draft, prefix: string): string {
  return `${prefix}-${nextOrderSeq(d)}`;
}
const compareTurns = (a: ThreadTurn, b: ThreadTurn): number =>
  a.startedAtMs - b.startedAtMs || (a.orderSeq ?? 0) - (b.orderSeq ?? 0);
const compareEvents = (a: EventRow, b: EventRow): number =>
  a.atMs - b.atMs || (a.orderSeq ?? 0) - (b.orderSeq ?? 0);

function isTurnVisibleInLane(t: ThreadTurn, laneKey: string): boolean {
  return t.laneKey === laneKey || (t.laneKey === "*" && t.kind === "operator");
}

function recordAttemptLane(d: Draft, attemptId?: string, laneId?: string): void {
  if (
    attemptId &&
    laneId &&
    laneId !== "*" &&
    laneId !== "all" &&
    d.attemptLane[attemptId] !== laneId
  ) {
    mutAttempt(d)[attemptId] = laneId;
  }
}

function findTurnIdx(turns: readonly ThreadTurn[], pred: (t: ThreadTurn) => boolean): number {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t && pred(t)) return i;
  }
  return -1;
}

function trimBuffers(d: Draft): void {
  if (!d.turnsOutOfOrder && d.turns.length > d.s.maxTurns) {
    const counts = new Map<string, number>();
    let overCap = false;
    for (const t of d.turns) {
      const n = (counts.get(t.laneKey) ?? 0) + 1;
      counts.set(t.laneKey, n);
      if (n > d.s.maxTurns) overCap = true;
    }
    if (overCap) {
      const dropByLane = new Map<string, number>();
      for (const [lk, cnt] of counts) {
        if (cnt > d.s.maxTurns) dropByLane.set(lk, cnt - d.s.maxTurns);
      }
      const turns = mutTurns(d);
      const kept: ThreadTurn[] = [];
      const removedIds: string[] = [];
      for (const t of turns) {
        const toDrop = dropByLane.get(t.laneKey) ?? 0;
        if (toDrop > 0) {
          dropByLane.set(t.laneKey, toDrop - 1);
          removedIds.push(t.id);
        } else {
          kept.push(t);
        }
      }
      turns.length = 0;
      turns.push(...kept);
      if (removedIds.length > 0 && Object.keys(d.active).length > 0) {
        const dead = new Set(removedIds);
        for (const [sid, tid] of Object.entries(d.active)) {
          if (dead.has(tid)) delete mutActive(d)[sid];
        }
      }
    }
  }
  if (!d.eventsOutOfOrder && d.events.length > d.s.maxEvents) {
    mutEvents(d).splice(0, d.events.length - d.s.maxEvents);
  }
}

function pushTurn(d: Draft, turn: ThreadTurn): number {
  const turns = mutTurns(d);
  const prev = turns[turns.length - 1];
  if (prev && turn.startedAtMs < prev.startedAtMs) d.turnsOutOfOrder = true;
  const stamped: ThreadTurn =
    turn.orderSeq !== undefined ? turn : { ...turn, orderSeq: nextOrderSeq(d) };
  turns.push(stamped);
  d.turnPushed = true;
  if (
    stamped.advisorOutcome ||
    ALL_ADVISOR_ROLES.has(stamped.laneKey) ||
    (stamped.role !== undefined && ALL_ADVISOR_ROLES.has(stamped.role)) ||
    stamped.notices.some((n) => n.eventType === "advisor.completed")
  ) {
    d.advisorDirty = true;
  }
  return d.turns.length - 1;
}

function resolveSpecificLane(d: Draft, rawLane?: string, attemptId?: string): string | undefined {
  recordAttemptLane(d, attemptId, rawLane);
  const mapped = rawLane ?? (attemptId ? d.attemptLane[attemptId] : undefined);
  return mapped && mapped !== "all" && mapped !== "*" ? mapped : undefined;
}

function summarizeJobLines(body: string, fallback: string, minLines = 1): string {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? fallback;
  const clean = first.length > 140 ? `${first.slice(0, 137)}…` : first;
  const total = Math.max(lines.length, minLines);
  return total > 1 ? `${clean} (+${total - 1} lines)` : clean;
}

function appendEvent(
  d: Draft,
  row: EventRow,
  coalesce?: { key: string; delta: string; mode?: "delta" | "job" },
): void {
  const events = mutEvents(d);
  const last = events[events.length - 1];
  if (coalesce && last && last.kind === row.kind && row.atMs >= last.atMs) {
    const matches =
      coalesce.mode === "job"
        ? (last.jobId ?? last.actor) === coalesce.key && last.stream === row.stream
        : (last.sessionId ?? last.laneKey) === coalesce.key;
    if (matches) {
      const prevBody = last.body ?? "";
      const sep = coalesce.mode === "job" && prevBody ? "\n" : "";
      const body =
        prevBody.length >= d.s.maxToolPreviewBytes
          ? prevBody
          : capPreview(`${prevBody}${sep}${coalesce.delta}`, d.s.maxToolPreviewBytes);
      const nextCount = (last.coalescedCount ?? 1) + 1;
      const summary =
        coalesce.mode === "job"
          ? summarizeJobLines(body, row.summary, nextCount)
          : body || row.summary;
      events[events.length - 1] = {
        ...last,
        atMs: Math.max(last.atMs, row.atMs),
        summary: singleLine(summary),
        body,
        coalescedCount: nextCount,
      };
      return;
    }
  }
  if (last && row.atMs < last.atMs) d.eventsOutOfOrder = true;
  events.push({
    ...row,
    ...(coalesce ? { coalescedCount: 1 } : {}),
    orderSeq: row.orderSeq ?? nextOrderSeq(d),
  });
  d.eventPushed = true;
}

function emitMilestone(
  d: Draft,
  opts: {
    id?: string;
    eventId?: string;
    subject: string;
    evType: string;
    noticeKind: ThreadNoticeKind;
    actor: string;
    role?: string;
    laneKey: string;
    laneId?: string;
    attemptId?: string;
    sessionId?: string;
    sessionIds?: readonly string[];
    source: "live" | "domain";
    atMs: number;
    text: string;
    badge?: string;
    tone: ThreadTone;
    status?: ThreadTurnStatus;
    error?: string;
    body?: string;
    category?: EventCategory;
  },
): void {
  const category = opts.category ?? classifyEventCategory(opts.evType, opts.subject);
  if (opts.laneKey && opts.laneKey !== "*") {
    const turnId = opts.id ?? nextId(d, "milestone");
    const notice: ThreadNotice = {
      id: `${turnId}:n`,
      kind: opts.noticeKind,
      text: capPreview(opts.text, d.s.maxToolPreviewBytes),
      atMs: opts.atMs,
      ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
      tone: opts.tone,
      eventType: opts.evType,
    };
    pushTurn(d, {
      id: turnId,
      kind: "milestone",
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.sessionIds?.length ? { sessionIds: opts.sessionIds } : {}),
      actor: opts.actor,
      laneKey: opts.laneKey,
      ...(opts.role ? { role: opts.role } : {}),
      ...(opts.laneId ? { laneId: opts.laneId } : {}),
      ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
      source: opts.source,
      startedAtMs: opts.atMs,
      updatedAtMs: opts.atMs,
      endedAtMs: opts.atMs,
      status: opts.status ?? "done",
      steps: [],
      text: capPreview(opts.text, d.s.maxTextBytes),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.badge ? { badge: opts.badge } : {}),
      tone: opts.tone,
      ...(opts.error ? { error: opts.error } : {}),
      notices: [notice],
    });
  }
  appendEvent(d, {
    id: opts.eventId ?? nextId(d, "ev"),
    atMs: opts.atMs,
    subject: opts.subject,
    ...(opts.laneId ? { laneId: opts.laneId } : {}),
    laneKey: opts.laneKey,
    actor: opts.actor,
    kind: opts.evType,
    category,
    summary: singleLine(opts.text),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    tone: opts.tone,
    ...(opts.attemptId ? { attemptId: opts.attemptId } : {}),
  });
}

interface Attr {
  sessionId: string;
  role: string;
  laneId?: string;
  attemptId?: string;
  laneKey: string;
  actor: string;
}

function extractAttr(obj: Obj, subject: string, d: Draft): Attr {
  const { channel, laneFromSubject } = parseSubject(subject);
  const rawLaneId = str(obj.laneId) ?? laneFromSubject;
  const rawRole = str(obj.role);
  const rawSessionId = str(obj.sessionId);
  const attemptId = str(obj.attemptId);
  if (isBootstrapOrigin(rawLaneId, rawRole, channel, rawSessionId)) {
    return {
      sessionId: rawSessionId ?? "fallback:bootstrap",
      role: "bootstrap",
      laneId: "bootstrap",
      attemptId,
      laneKey: "bootstrap",
      actor: "bootstrap",
    };
  }
  const laneKey = canonicalLane(rawLaneId, rawRole, channel);
  const role =
    rawRole ??
    (ALL_ADVISOR_ROLES.has(laneKey) ? laneKey : laneKey.startsWith("lane-") ? "worker" : "agent");
  const laneId = rawLaneId ?? (laneKey.startsWith("lane-") ? laneKey : undefined);
  recordAttemptLane(d, attemptId, laneId);
  return {
    sessionId: rawSessionId ?? `fallback:${laneKey}`,
    role,
    laneId,
    attemptId,
    laneKey,
    actor: rawRole && SPECIALIST_AGENT_ROLES.has(rawRole) ? rawRole : laneKey,
  };
}

function hasInterveningVisibleTurn(
  d: Draft,
  idx: number,
  cur: ThreadTurn,
  laneKey: string,
  atMs: number,
): boolean {
  const turns = d.turns;
  for (let j = idx + 1; j < turns.length; j += 1) {
    const t = turns[j];
    if (t && isTurnVisibleInLane(t, laneKey) && t.startedAtMs <= atMs) return true;
  }
  if (d.turnsOutOfOrder) {
    for (let j = 0; j < idx; j += 1) {
      const t = turns[j];
      if (
        t &&
        isTurnVisibleInLane(t, laneKey) &&
        t.startedAtMs > cur.startedAtMs &&
        t.startedAtMs <= atMs
      ) {
        return true;
      }
    }
  }
  return false;
}

function findSessionTool(
  turns: readonly ThreadTurn[],
  sessionId: string,
  callId: string,
): { turnIdx: number; stepIdx: number } | null {
  if (!callId) return null;
  let closedMatch: { turnIdx: number; stepIdx: number } | null = null;
  for (let ti = turns.length - 1; ti >= 0; ti -= 1) {
    const t = turns[ti];
    if (t?.kind !== "agent" || t.sessionId !== sessionId) continue;
    for (let si = t.steps.length - 1; si >= 0; si -= 1) {
      const s = t.steps[si];
      if (s?.type === "tool" && s.id === callId) {
        if (!s.done) return { turnIdx: ti, stepIdx: si };
        if (!closedMatch) closedMatch = { turnIdx: ti, stepIdx: si };
      }
    }
  }
  return closedMatch;
}

function getOrCreateTurn(d: Draft, attr: Attr, atMs: number): number {
  const activeId = d.active[attr.sessionId];
  let sealedPrev: ThreadTurn | undefined;
  if (activeId) {
    const idx = findTurnIdx(d.turns, (t) => t.id === activeId);
    if (idx >= 0) {
      const cur = d.turns[idx];
      if (cur && !hasInterveningVisibleTurn(d, idx, cur, attr.laneKey, atMs)) {
        if ((!cur.attemptId && attr.attemptId) || (!cur.laneId && attr.laneId)) {
          mutTurns(d)[idx] = {
            ...cur,
            ...(attr.attemptId && !cur.attemptId ? { attemptId: attr.attemptId } : {}),
            ...(attr.laneId && !cur.laneId ? { laneId: attr.laneId } : {}),
          };
        }
        return idx;
      }
      if (cur) {
        sealedPrev = cur;
        mutTurns(d)[idx] = {
          ...cur,
          status: cur.status === "streaming" || cur.status === "waiting" ? "done" : cur.status,
          endedAtMs: cur.endedAtMs ?? cur.updatedAtMs,
          ...(attr.attemptId && !cur.attemptId ? { attemptId: attr.attemptId } : {}),
          ...(attr.laneId && !cur.laneId ? { laneId: attr.laneId } : {}),
        };
      }
    }
  }
  const attemptId = attr.attemptId ?? sealedPrev?.attemptId;
  const laneId = attr.laneId ?? sealedPrev?.laneId;
  const id = nextId(d, "turn");
  const turn: ThreadTurn = {
    id,
    kind: "agent",
    sessionId: attr.sessionId,
    actor: attr.actor,
    laneKey: attr.laneKey,
    role: attr.role,
    ...(laneId ? { laneId } : {}),
    ...(attemptId ? { attemptId } : {}),
    source: "live",
    startedAtMs: atMs,
    updatedAtMs: atMs,
    status: "streaming",
    steps: [],
    text: "",
    notices: [],
  };
  const domIdx =
    !sealedPrev && attemptId
      ? findTurnIdx(
          d.turns,
          (t) => t.source === "domain" && t.kind === "agent" && t.attemptId === attemptId,
        )
      : -1;
  let idx: number;
  if (domIdx >= 0) {
    const prevDom = d.turns[domIdx];
    const stamped: ThreadTurn = { ...turn, orderSeq: prevDom?.orderSeq ?? nextOrderSeq(d) };
    const left = domIdx > 0 ? d.turns[domIdx - 1] : undefined;
    const right = domIdx + 1 < d.turns.length ? d.turns[domIdx + 1] : undefined;
    if (
      (left && stamped.startedAtMs < left.startedAtMs) ||
      (right && stamped.startedAtMs > right.startedAtMs)
    ) {
      d.turnsOutOfOrder = true;
    }
    mutTurns(d)[domIdx] = stamped;
    idx = domIdx;
  } else {
    idx = pushTurn(d, turn);
  }
  mutActive(d)[attr.sessionId] = id;
  return idx;
}

function liveDedupKey(msg: LiveMessage, fromSnap: boolean): string | null {
  if (msg.seq !== undefined && Number.isFinite(msg.seq)) return `seq:${msg.seq}`;
  const obj = isObj(msg.data) ? msg.data : null;
  const liveSeq = num(obj?.liveSeq);
  if (liveSeq !== undefined) return `seq:${liveSeq}`;
  if (msg.id !== undefined && msg.id !== "") return `id:${String(msg.id)}`;
  const evId = str(obj?.eventId);
  if (evId) return `ev:${evId}`;
  if (!fromSnap) return null;
  const body =
    typeof obj?.delta === "string"
      ? `${obj.delta.length}:${obj.delta.slice(0, 64)}`
      : (str(obj?.data) ?? str(obj?.message) ?? str(obj?.summary) ?? "").slice(0, 64);
  return `snap:${msg.subject}|${msg.at ?? ""}|${str(obj?.type) ?? ""}|${str(obj?.sessionId) ?? ""}|${str(obj?.callId) ?? ""}|${str(obj?.attemptId) ?? ""}|${body}`;
}

function emitHarnessRow(
  d: Draft,
  attr: Attr,
  subject: string,
  atMs: number,
  kind: string,
  summary: string,
  tone: ThreadTone,
  body?: string,
  coalesceDelta?: string,
): void {
  appendEvent(
    d,
    {
      id: nextId(d, "ev"),
      atMs,
      subject,
      sessionId: attr.sessionId,
      ...(attr.laneId ? { laneId: attr.laneId } : {}),
      laneKey: attr.laneKey,
      actor: attr.actor,
      kind,
      category: "agent",
      summary: singleLine(summary),
      ...(body !== undefined ? { body } : {}),
      tone,
      ...(attr.attemptId ? { attemptId: attr.attemptId } : {}),
    },
    coalesceDelta !== undefined ? { key: attr.sessionId, delta: coalesceDelta } : undefined,
  );
}

function applyHarness(
  d: Draft,
  evType: string,
  obj: Obj,
  attr: Attr,
  subject: string,
  atMs: number,
): void {
  if (evType === "text_delta" || evType === "reasoning_delta") {
    const delta = typeof obj.delta === "string" ? obj.delta : "";
    const idx = getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    const prev = turns[idx];
    if (!prev) return;
    if (evType === "text_delta") {
      const next = appendCapped(
        prev.text,
        prev.textBytes,
        prev.textTruncated,
        delta,
        d.s.maxTextBytes,
      );
      turns[idx] = {
        ...prev,
        status: "streaming",
        updatedAtMs: Math.max(prev.updatedAtMs, atMs),
        text: next.text,
        textBytes: next.bytes,
        ...(next.truncated ? { textTruncated: true } : {}),
      };
    } else {
      const steps = prev.steps.slice();
      const last = steps[steps.length - 1];
      if (last?.type === "reasoning") {
        const r = appendCapped(
          last.text,
          last.textBytes,
          last.truncated,
          delta,
          d.s.maxReasoningBytes,
        );
        steps[steps.length - 1] = {
          type: "reasoning",
          text: r.text,
          textBytes: r.bytes,
          ...(r.truncated ? { truncated: true } : {}),
        };
      } else {
        const r = appendCapped("", 0, false, delta, d.s.maxReasoningBytes);
        steps.push({
          type: "reasoning",
          text: r.text,
          textBytes: r.bytes,
          ...(r.truncated ? { truncated: true } : {}),
        });
      }
      turns[idx] = {
        ...prev,
        status: "streaming",
        updatedAtMs: Math.max(prev.updatedAtMs, atMs),
        steps,
      };
    }
    emitHarnessRow(
      d,
      attr,
      subject,
      atMs,
      evType,
      delta || evType,
      "working",
      capPreview(delta, d.s.maxToolPreviewBytes),
      delta,
    );
    return;
  }

  if (evType === "tool_start") {
    const idx = getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    const prev = turns[idx];
    if (!prev) return;
    const id =
      str(obj.callId) ?? str(obj.toolCallId) ?? str(obj.id) ?? `tool-${prev.steps.length + 1}`;
    const name = str(obj.name) ?? str(obj.tool) ?? "tool";
    const input = obj.input ?? obj.args ?? obj.arguments;
    const rawPrev =
      typeof obj.inputPreview === "string"
        ? obj.inputPreview
        : input !== undefined
          ? stringifyCompact(input, d.s.maxToolPreviewBytes)
          : undefined;
    const inputPreview =
      rawPrev !== undefined ? capPreview(rawPrev, d.s.maxToolPreviewBytes) : undefined;
    const step: ThreadToolCall = {
      type: "tool",
      id,
      name,
      ...(input !== undefined ? { input } : {}),
      ...(inputPreview !== undefined ? { inputPreview } : {}),
      done: false,
      startedAtMs: atMs,
    };
    turns[idx] = {
      ...prev,
      status: "streaming",
      updatedAtMs: Math.max(prev.updatedAtMs, atMs),
      steps: [...prev.steps, step],
    };
    emitHarnessRow(
      d,
      attr,
      subject,
      atMs,
      "tool_start",
      inputPreview ? `${name} ${inputPreview}` : `Running ${name}`,
      "working",
      inputPreview,
    );
    return;
  }

  if (evType === "tool_end") {
    const callId = str(obj.callId) ?? str(obj.toolCallId) ?? str(obj.id) ?? "";
    const name = str(obj.name) ?? str(obj.tool) ?? "tool";
    const isError =
      obj.isError === true ||
      obj.ok === false ||
      (typeof obj.error === "boolean" ? obj.error : Boolean(obj.error));
    const rawOut =
      obj.outputPreview ??
      obj.output ??
      obj.result ??
      (isError && typeof obj.error === "string" ? obj.error : undefined);
    const output = rawOut !== undefined ? stringifyCompact(rawOut, d.s.maxToolPreviewBytes) : "";
    const expDur = num(obj.durationMs);
    const found = findSessionTool(d.turns, attr.sessionId, callId);
    const idx = found ? found.turnIdx : getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    const prev = turns[idx];
    if (!prev) return;
    const steps = prev.steps.slice();
    let durationMs: number | undefined;
    if (found) {
      const ex = steps[found.stepIdx] as ThreadToolCall;
      durationMs =
        expDur !== undefined
          ? Math.max(0, Math.round(expDur))
          : ex.startedAtMs !== undefined
            ? Math.max(0, atMs - ex.startedAtMs)
            : undefined;
      steps[found.stepIdx] = {
        ...ex,
        name: ex.name || name,
        output,
        error: isError,
        done: true,
        endedAtMs: atMs,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    } else {
      durationMs = expDur !== undefined ? Math.max(0, Math.round(expDur)) : undefined;
      steps.push({
        type: "tool",
        id: callId || `orphan-tool-${steps.length + 1}`,
        name,
        output,
        error: isError,
        done: true,
        endedAtMs: atMs,
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    }
    const isActive = prev.id === d.active[attr.sessionId];
    turns[idx] = {
      ...prev,
      ...(isActive ? { status: "streaming" as const } : {}),
      updatedAtMs: Math.max(prev.updatedAtMs, atMs),
      steps,
    };
    const dur = durationMs !== undefined ? ` (${durationMs}ms)` : "";
    emitHarnessRow(
      d,
      attr,
      subject,
      atMs,
      "tool_end",
      `${name} ${isError ? "failed" : "done"}${dur}${output ? `: ${output}` : ""}`,
      isError ? "wrong" : "good",
      output,
    );
    return;
  }

  if (evType === "model_usage") {
    const inc = extractUsage(obj.usage ?? obj);
    if (!inc) return;
    const activeId = d.active[attr.sessionId];
    let idx = activeId ? findTurnIdx(d.turns, (t) => t.id === activeId) : -1;
    if (idx < 0) idx = findTurnIdx(d.turns, (t) => t.sessionId === attr.sessionId);
    if (idx < 0) idx = getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    const prev = turns[idx];
    if (!prev) return;
    turns[idx] = {
      ...prev,
      updatedAtMs: Math.max(prev.updatedAtMs, atMs),
      usage: mergeUsage(prev.usage, inc),
    };
    const incTpsStr =
      inc.serverTpsCount && inc.serverTpsCount > 0 && inc.serverTpsSum
        ? ` · ${Math.round(inc.serverTpsSum / inc.serverTpsCount).toLocaleString()} tok/s`
        : "";
    emitHarnessRow(
      d,
      attr,
      subject,
      atMs,
      "model_usage",
      `${inc.inputTokens} in / ${inc.outputTokens} out${incTpsStr}${inc.modelId ? ` (${inc.modelId})` : ""}`,
      "none",
      stringifyCompact(obj.usage ?? obj, d.s.maxToolPreviewBytes),
    );
    return;
  }

  if (evType === "compacted" || evType === "provider_wait") {
    const idx = getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    const prev = turns[idx];
    if (!prev) return;
    const isWait = evType === "provider_wait";
    const untilIso = isWait ? str(obj.untilIso) : undefined;
    const text = isWait
      ? `Waiting on provider (${str(obj.reason) ?? "rate limit"})${untilIso ? ` until ${untilIso}` : ""}`
      : `Context compacted${num(obj.tokensBefore) !== undefined && num(obj.tokensAfter) !== undefined ? ` (${num(obj.tokensBefore)} → ${num(obj.tokensAfter)} tokens)` : ""}${str(obj.summary) ? `: ${str(obj.summary)}` : ""}`;
    const notice: ThreadNotice = {
      id: nextId(d, "notice"),
      kind: isWait ? "provider_wait" : "compacted",
      text: capPreview(text, d.s.maxToolPreviewBytes),
      atMs,
      ...(untilIso ? { untilIso } : {}),
      tone: isWait ? "needs" : "none",
      eventType: evType,
    };
    turns[idx] = {
      ...prev,
      ...(isWait ? { status: "waiting" as const } : {}),
      updatedAtMs: Math.max(prev.updatedAtMs, atMs),
      notices: [...prev.notices, notice],
    };
    emitHarnessRow(d, attr, subject, atMs, evType, notice.text, isWait ? "needs" : "none");
    return;
  }

  if (evType === "turn_end") {
    const stopReason = str(obj.stopReason) ?? "end_turn";
    const errText = str(obj.error);
    const status: ThreadTurnStatus =
      stopReason === "cancelled" ? "cancelled" : stopReason === "error" ? "error" : "done";
    const activeId = d.active[attr.sessionId];
    let idx = activeId ? findTurnIdx(d.turns, (t) => t.id === activeId) : -1;
    if (idx < 0) idx = getOrCreateTurn(d, attr, atMs);
    const turns = mutTurns(d);
    for (let i = 0; i < turns.length; i += 1) {
      if (i === idx) continue;
      const seg = turns[i];
      if (seg?.kind !== "agent" || seg.sessionId !== attr.sessionId) continue;
      const closed = closeOpenTools(seg.steps, atMs);
      if (closed !== seg.steps || seg.status === "streaming" || seg.status === "waiting") {
        turns[i] = {
          ...seg,
          status: seg.status === "streaming" || seg.status === "waiting" ? "done" : seg.status,
          endedAtMs: seg.endedAtMs ?? atMs,
          updatedAtMs: Math.max(seg.updatedAtMs, atMs),
          steps: closed,
        };
      }
    }
    const prev = turns[idx];
    if (prev) {
      if (ALL_ADVISOR_ROLES.has(prev.laneKey)) d.advisorDirty = true;
      turns[idx] = {
        ...prev,
        status,
        stopReason,
        ...(errText ? { error: errText } : {}),
        endedAtMs: atMs,
        updatedAtMs: Math.max(prev.updatedAtMs, atMs),
        steps: closeOpenTools(prev.steps, atMs),
      };
    }
    if (d.active[attr.sessionId] !== undefined) delete mutActive(d)[attr.sessionId];
    emitHarnessRow(
      d,
      attr,
      subject,
      atMs,
      "turn_end",
      errText ? `Turn ended (${stopReason}): ${errText}` : `Turn ended (${stopReason})`,
      status === "error" ? "wrong" : status === "cancelled" ? "needs" : "good",
      errText ? capPreview(errText, d.s.maxToolPreviewBytes) : undefined,
    );
  }
}

function applyLiveMsg(d: Draft, msg: LiveMessage, nowMs: number, fromSnap: boolean): void {
  const key = liveDedupKey(msg, fromSnap);
  if (key) {
    if (d.seenLive.has(key)) return;
    addBounded(mutLive(d), key);
  }
  if (d.externalDedup && typeof msg.seq === "number" && Number.isFinite(msg.seq) && msg.seq > 0) {
    if (msg.seq > d.externalDedup.lastLiveSeq) d.externalDedup.lastLiveSeq = msg.seq;
  }
  const obj = isObj(msg.data) ? msg.data : null;
  const atMs = parseTs(msg.at ?? obj?.at ?? obj?.atMs, nowMs);
  const { channel, laneFromSubject } = parseSubject(msg.subject);
  const evType = str(obj?.type) ?? "";

  if (obj && HARNESS_TYPES.has(evType)) {
    applyHarness(d, evType, obj, extractAttr(obj, msg.subject, d), msg.subject, atMs);
    return;
  }

  if (channel === "terminal" || channel.endsWith(".terminal") || evType === "terminal.input") {
    const raw =
      (obj && typeof obj.data === "string" ? obj.data : undefined) ??
      (typeof msg.data === "string" ? msg.data : "");
    const rl = str(obj?.laneId) ?? laneFromSubject;
    const laneId = rl && rl !== "all" && rl !== "*" ? rl : undefined;
    const laneKey = laneId ?? "*";
    const actor = str(obj?.actor) ?? "operator";
    const delivery =
      obj?.delivery === "live" || obj?.delivery === "queued" || obj?.delivery === "rule"
        ? obj.delivery
        : undefined;
    const capped = sliceUtf8(raw, d.s.maxTextBytes);
    pushTurn(d, {
      id: nextId(d, "steer"),
      kind: "operator",
      actor,
      laneKey,
      role: "operator",
      ...(laneId ? { laneId } : {}),
      source: "live",
      startedAtMs: atMs,
      updatedAtMs: atMs,
      endedAtMs: atMs,
      status: "done",
      steps: [],
      text: capped.text,
      ...(capped.truncated ? { textTruncated: true } : {}),
      ...(delivery ? { delivery } : {}),
      notices: [],
    });
    appendEvent(d, {
      id: nextId(d, "ev"),
      atMs,
      subject: msg.subject,
      ...(laneId ? { laneId } : {}),
      laneKey,
      actor,
      kind: "terminal.input",
      category: "agent",
      summary: singleLine(
        delivery ? `[${delivery}] ${capped.text}` : capped.text || "Operator steer",
      ),
      body: capPreview(raw, d.s.maxToolPreviewBytes),
      tone: "none",
    });
    return;
  }

  if (obj && evType.startsWith("control.")) {
    const attemptId = str(obj.attemptId);
    const rl = str(obj.laneId) ?? laneFromSubject;
    recordAttemptLane(d, attemptId, rl);
    const mapped = rl ?? (attemptId ? d.attemptLane[attemptId] : undefined);
    const laneKey = mapped && mapped !== "all" && mapped !== "*" ? mapped : "*";
    const body = stringifyCompact(obj, d.s.maxToolPreviewBytes);
    let text = str(obj.summary) ?? str(obj.message) ?? evType;
    let badge: string | undefined;
    let tone: ThreadTone = "none";
    let status: ThreadTurnStatus = "done";
    let error: string | undefined;
    if (evType === "control.started") {
      text = str(obj.mode) ? `Run started (${str(obj.mode)})` : "Run started";
      badge = "Started";
      tone = "working";
    } else if (evType === "control.blocked") {
      const r = str(obj.reason) ?? "blocked";
      text = str(obj.summary) ? `Run blocked (${r}): ${str(obj.summary)}` : `Run blocked: ${r}`;
      badge = "Blocked";
      tone = "needs";
    } else if (evType === "control.attempt_switched") {
      text = attemptId ? `Attempt ${attemptId} switched` : "Attempt switched";
      badge = "Switched";
      tone = "needs";
    } else if (evType === "control.lane_reset") {
      const modeLabel = str(obj.mode) ?? "fresh_session";
      text = mapped ? `Lane ${mapped} reset (${modeLabel})` : `Lane reset (${modeLabel})`;
      badge = "Reset";
      tone = "needs";
    } else if (evType === "control.attempt_done") {
      const v = str(obj.verdict) ?? "done";
      const prom = obj.promoted === true;
      text = `${attemptId ? `Attempt ${attemptId}` : "Attempt"} ${prom ? "promoted" : v}`;
      badge = prom ? "Promoted" : v;
      tone = prom ? "good" : outcomeTone(v);
    } else if (evType === "control.trial_error") {
      const m = str(obj.message) ?? str(obj.error) ?? "Trial error";
      const tr = obj.transient === true;
      text =
        tr && num(obj.retryInMs) !== undefined
          ? `Transient error (retrying in ${num(obj.retryInMs)}ms): ${m}`
          : `Trial error: ${m}`;
      badge = tr ? "Retrying" : "Trial error";
      tone = tr ? "needs" : "wrong";
      error = m;
    } else if (evType === "control.completed") {
      text =
        str(obj.summary) ??
        (str(obj.reason) ? `Run completed (${str(obj.reason)})` : "Run completed");
      badge = "Completed";
      tone = "good";
    } else if (evType === "control.model_fallback") {
      const r = str(obj.reason);
      text = `Model fallback: ${formatModel(obj.fromModel)} → ${formatModel(obj.fallbackModel)}${r ? ` (${r})` : ""}`;
      badge = "Fallback";
      tone = "needs";
    } else if (evType === "control.error") {
      const m = str(obj.message) ?? str(obj.error) ?? "Control error";
      text = `Control error: ${m}`;
      badge = "Error";
      tone = "wrong";
      status = "error";
      error = m;
    }
    if (AGENT_CONTROL_TURN_TYPES.has(evType) && laneKey !== "*") {
      emitMilestone(d, {
        subject: msg.subject,
        evType,
        noticeKind: status === "error" ? "error" : "control",
        actor: "control",
        role: "control",
        laneKey,
        laneId: mapped,
        attemptId,
        source: "live",
        atMs,
        text,
        badge,
        tone,
        status,
        error,
        body,
        category: classifyEventCategory(evType, msg.subject),
      });
    } else {
      appendEvent(d, {
        id: nextId(d, "ev"),
        atMs,
        subject: msg.subject,
        ...(mapped && mapped !== "*" ? { laneId: mapped } : {}),
        laneKey,
        actor: "control",
        kind: evType,
        category: classifyEventCategory(evType, msg.subject),
        summary: singleLine(text),
        body,
        tone,
        ...(attemptId ? { attemptId } : {}),
      });
    }
    return;
  }

  if (obj && evType === "advisor.started") {
    const roleName = normalizeSpecialistRole(str(obj.role));
    const roleLabel = formatAgentRoleLabel(roleName);
    const targetId = str(obj.targetId);
    const text = [
      `${roleLabel} started`,
      (num(obj.teacherCount) ?? 0) > 1 ? `${num(obj.teacherCount)} teachers` : "",
      str(obj.reason) ?? "",
    ]
      .filter(Boolean)
      .join(" · ");
    appendEvent(d, {
      id: nextId(d, "ev"),
      atMs,
      subject: msg.subject,
      laneKey: roleName,
      actor: roleName,
      kind: evType,
      category: "agent",
      summary: singleLine(text),
      body: stringifyCompact(obj, d.s.maxToolPreviewBytes),
      tone: "working",
      ...(targetId ? { attemptId: targetId } : {}),
    });
    return;
  }

  if (obj && PERSISTED_DOMAIN_TYPES.has(evType)) {
    const sem = domainSemKey(evType, obj, atMs);
    if (hasSemKey(d.seenDomain, sem)) return;
    if (sem) addBounded(mutDomain(d), sem.key);
    applyDomainEvent(d, {
      key: sem?.key ?? nextId(d, "dom"),
      atMs,
      type: evType,
      p: obj,
      subject: msg.subject,
    });
    return;
  }

  if (
    evType.startsWith("bootstrap.") ||
    channel === "bootstrap" ||
    channel.startsWith("bootstrap.")
  ) {
    const k = evType || channel;
    const isErr = k === "bootstrap.error" || k.endsWith(".error");
    const stage = str(obj?.stage) ?? str(obj?.label);
    const msgTxt = str(obj?.error) ?? str(obj?.message) ?? str(obj?.detail) ?? stage ?? k;
    const text = isErr
      ? `Bootstrap error: ${msgTxt}`
      : stage && msgTxt !== stage
        ? `Bootstrap (${stage}): ${msgTxt}`
        : `Bootstrap: ${msgTxt}`;
    appendEvent(d, {
      id: nextId(d, "ev"),
      atMs,
      subject: msg.subject,
      laneKey: "bootstrap",
      actor: "bootstrap",
      kind: k,
      category: "control",
      summary: singleLine(text),
      ...(obj ? { body: stringifyCompact(obj, d.s.maxToolPreviewBytes) } : {}),
      tone: isErr ? "wrong" : "working",
    });
    return;
  }

  if (channel === "kb" || channel.endsWith(".kb") || evType.startsWith("kb.")) {
    const k = evType || "kb.event";
    const title = str(obj?.title) ?? str(obj?.summary);
    const text = title
      ? `KB (${k}): ${title}`
      : str(obj?.collectionId) && obj?.itemId !== undefined
        ? `KB ${k}: item #${String(obj.itemId)} in ${str(obj?.collectionId)}`
        : `KB ${k}`;
    appendEvent(d, {
      id: nextId(d, "ev"),
      atMs,
      subject: msg.subject,
      laneKey: "*",
      actor: "kb",
      kind: k,
      category: "kb",
      summary: singleLine(text),
      ...(obj ? { body: stringifyCompact(obj, d.s.maxToolPreviewBytes) } : {}),
      tone: "none",
    });
    return;
  }

  if (
    (channel === "job" || channel.endsWith(".job")) &&
    obj &&
    typeof obj.data === "string" &&
    (!evType || evType === "job.output" || evType === "prepare_runtime")
  ) {
    const raw = obj.data.trim();
    if (!raw) return;
    const stream: "stdout" | "stderr" = obj.stream === "stderr" ? "stderr" : "stdout";
    const jobId = str(obj.jobId);
    const attemptId = str(obj.attemptId);
    const mapped = resolveSpecificLane(d, str(obj.laneId) ?? laneFromSubject, attemptId);
    const isPrep = evType === "prepare_runtime" || raw.startsWith("[prepare_runtime]");
    const actor = str(obj.machineId) ?? (jobId ? `job:${jobId.slice(-8)}` : "runner");
    appendEvent(
      d,
      {
        id: nextId(d, "ev"),
        atMs,
        subject: msg.subject,
        ...(mapped ? { laneId: mapped } : {}),
        laneKey: mapped ?? "*",
        actor,
        kind: isPrep ? "prepare_runtime" : "job.output",
        category: "jobs",
        summary: singleLine(summarizeJobLines(raw, raw)),
        body: capPreview(raw, d.s.maxToolPreviewBytes),
        tone: isPrep ? "working" : stream === "stderr" ? "needs" : "none",
        ...(attemptId ? { attemptId } : {}),
        ...(jobId ? { jobId } : {}),
        stream,
      },
      { key: jobId ?? actor, delta: raw, mode: "job" },
    );
    return;
  }

  const attemptId = str(obj?.attemptId);
  const mapped = resolveSpecificLane(d, str(obj?.laneId) ?? laneFromSubject, attemptId);
  const summary =
    str(obj?.summary) ??
    str(obj?.message) ??
    (str(obj?.status) ? `Status updated: ${str(obj?.status)}` : undefined) ??
    (typeof msg.data === "string" && msg.data.trim() ? msg.data.trim() : undefined) ??
    `${evType || "notify_live"} (${channel})`;
  const fallbackKind = evType || "notify_live";
  appendEvent(d, {
    id: nextId(d, "ev"),
    atMs,
    subject: msg.subject,
    ...(mapped ? { laneId: mapped } : {}),
    laneKey: mapped ?? "*",
    actor: mapped ?? (channel === "judge" ? "judge" : "control"),
    kind: fallbackKind,
    category: classifyEventCategory(fallbackKind, msg.subject),
    summary: singleLine(summary),
    body: stringifyCompact(msg.data, d.s.maxToolPreviewBytes),
    tone: "none",
    ...(attemptId ? { attemptId } : {}),
  });
}

const ADVISOR_MERGE_BEFORE_MS = 20_000;
const ADVISOR_MERGE_AFTER_MS = 5_000;

function turnMatchesSessionIds(
  candSessionId: string | undefined,
  sessionId: string | undefined,
  sessionIds: readonly string[] | undefined,
): boolean {
  if (!candSessionId) return false;
  if (sessionId && candSessionId === sessionId) return true;
  if (sessionIds?.includes(candSessionId)) return true;
  return false;
}

function reconcileAdvisorTurns(d: Draft): void {
  if (!(d.dirty & 1) || d.turns.length === 0) return;
  let hasDomOutcome = false;
  let hasAdvMilestone = false;
  for (const t of d.turns) {
    if (t.source === "domain" && t.kind === "agent" && t.advisorOutcome) {
      hasDomOutcome = true;
    } else if (
      t.kind === "milestone" &&
      t.notices.some((n) => n.eventType === "advisor.completed")
    ) {
      hasAdvMilestone = true;
    }
  }
  if (!hasDomOutcome && !hasAdvMilestone) return;

  const removeIndices = new Set<number>();

  // Pass 1: fold standalone domain advisor.completed turns onto matching live/trace advisor turns.
  if (hasDomOutcome) {
    for (let i = 0; i < d.turns.length; i += 1) {
      const dom = d.turns[i];
      if (dom?.source !== "domain" || dom.kind !== "agent" || !dom.advisorOutcome) continue;
      const hasExplicitSession = Boolean(dom.sessionId || dom.sessionIds?.length);
      let matchIdx = -1;

      if (hasExplicitSession) {
        for (let j = d.turns.length - 1; j >= 0; j -= 1) {
          if (j === i || removeIndices.has(j)) continue;
          const cand = d.turns[j];
          if (cand?.kind !== "agent" || cand.laneKey !== dom.laneKey) continue;
          if (cand.source === "domain" || cand.advisorOutcome) continue;
          if (turnMatchesSessionIds(cand.sessionId, dom.sessionId, dom.sessionIds)) {
            matchIdx = j;
            break;
          }
        }
      }

      if (matchIdx < 0) {
        let bestDelta = Number.POSITIVE_INFINITY;
        for (let j = d.turns.length - 1; j >= 0; j -= 1) {
          if (j === i || removeIndices.has(j)) continue;
          const cand = d.turns[j];
          if (cand?.kind !== "agent" || cand.laneKey !== dom.laneKey) continue;
          if (cand.source === "domain" || cand.advisorOutcome) continue;
          // Do not mis-attach an explicit-session domain outcome onto a different sessionId.
          if (hasExplicitSession && cand.sessionId) continue;
          const refTs = cand.endedAtMs ?? cand.updatedAtMs;
          if (
            refTs >= dom.startedAtMs - ADVISOR_MERGE_BEFORE_MS &&
            refTs <= dom.startedAtMs + ADVISOR_MERGE_AFTER_MS
          ) {
            const delta = Math.abs(dom.startedAtMs - refTs);
            if (delta < bestDelta) {
              bestDelta = delta;
              matchIdx = j;
            }
          }
        }
      }

      if (matchIdx >= 0) {
        const turns = mutTurns(d);
        const target = turns[matchIdx];
        if (target) {
          turns[matchIdx] = {
            ...target,
            badge: dom.badge ?? target.badge,
            tone: "good",
            advisorOutcome: dom.advisorOutcome,
            updatedAtMs: Math.max(target.updatedAtMs, dom.startedAtMs),
          };
          removeIndices.add(i);
        }
      }
    }
  }

  // Pass 2: suppress duplicate live advisor.completed summary milestones once a real turn exists.
  if (hasAdvMilestone) {
    for (let i = 0; i < d.turns.length; i += 1) {
      if (removeIndices.has(i)) continue;
      const ms = d.turns[i];
      if (
        ms?.kind !== "milestone" ||
        !ms.notices.some((n) => n.eventType === "advisor.completed")
      ) {
        continue;
      }
      const hasExplicitSession = Boolean(ms.sessionId || ms.sessionIds?.length);
      let matched = false;
      for (let j = d.turns.length - 1; j >= 0; j -= 1) {
        if (j === i || removeIndices.has(j)) continue;
        const cand = d.turns[j];
        if (cand?.kind !== "agent" || cand.laneKey !== ms.laneKey) continue;
        if (cand.source === "domain" && !cand.advisorOutcome) continue;
        if (
          hasExplicitSession &&
          turnMatchesSessionIds(cand.sessionId, ms.sessionId, ms.sessionIds)
        ) {
          matched = true;
          break;
        }
        if (hasExplicitSession && cand.sessionId) continue;
        const refTs = cand.endedAtMs ?? cand.updatedAtMs;
        if (
          refTs >= ms.startedAtMs - ADVISOR_MERGE_BEFORE_MS &&
          refTs <= ms.startedAtMs + ADVISOR_MERGE_AFTER_MS
        ) {
          matched = true;
          break;
        }
      }
      if (matched) removeIndices.add(i);
    }
  }

  if (removeIndices.size > 0) {
    const turns = mutTurns(d);
    d.turns = turns.filter((_, idx) => !removeIndices.has(idx));
  }
}

function isDuplicateTraceTurn(
  existing: ThreadTurn,
  cand: ThreadTurn,
  isCollidingSession: boolean,
): boolean {
  if (existing.kind !== "agent" || existing.laneKey !== cand.laneKey) return false;
  if (existing.source !== "live" && existing.source !== "trace") return false;
  const eSid = existing.sessionId;
  const cSid = cand.sessionId;
  // Distinct non-empty sessionIds represent distinct turns (e.g., concurrent multi-teacher rounds).
  if (eSid && cSid && eSid !== cSid) return false;
  const eStart = existing.startedAtMs;
  const eEnd = existing.endedAtMs ?? existing.updatedAtMs;
  const cStart = cand.startedAtMs;
  const cEnd = cand.endedAtMs ?? cand.updatedAtMs;
  const overlaps = eStart <= cEnd + 2_000 && cStart <= eEnd + 2_000;
  if (eSid && cSid && eSid === cSid) {
    if (overlaps) return true;
    if (!isCollidingSession && (existing.status === "streaming" || existing.status === "waiting")) {
      return cStart >= eStart - 2_000;
    }
    return false;
  }
  return overlaps;
}

function finalize(s: AgentThreadState, d: Draft): AgentThreadState {
  const needTrim = d.turnsOutOfOrder || d.eventsOutOfOrder || d.turnPushed || d.eventPushed;
  if (d.turnsOutOfOrder) {
    mutTurns(d).sort(compareTurns);
    d.turnsOutOfOrder = false;
  }
  if (d.advisorDirty && d.dirty & 1) {
    reconcileAdvisorTurns(d);
  }
  if (d.eventsOutOfOrder) {
    mutEvents(d).sort(compareEvents);
    d.eventsOutOfOrder = false;
  }
  if (needTrim) trimBuffers(d);
  if (d.dirty === 0 && d.nextSeq === s.nextSeq) return s;
  return {
    ...s,
    turns: d.turns,
    activeTurnBySession: d.active,
    events: d.events,
    attemptLaneById: d.attemptLane,
    seenDomainKeys: d.externalDedup ? s.seenDomainKeys : d.seenDomain,
    seenLiveKeys: d.externalDedup ? s.seenLiveKeys : d.seenLive,
    seenTraceTurnKeys: d.externalDedup ? s.seenTraceTurnKeys : d.seenTrace,
    nextSeq: d.nextSeq,
  };
}

export function seedPersistedTrace(
  state: AgentThreadState,
  laneKey: string,
  entries: readonly TraceLogEntry[],
  _nowMs = 0,
  dedup?: ThreadDedupStore,
): AgentThreadState {
  const lane = laneKey.trim();
  if (!lane || lane === "all" || lane === "*" || entries.length === 0) return state;
  const reconstructed = rehydrateAgentTraceLogs(entries, lane, {
    maxTextBytes: state.maxTextBytes,
    maxReasoningBytes: state.maxReasoningBytes,
    maxToolPreviewBytes: state.maxToolPreviewBytes,
  });
  if (reconstructed.length === 0) return state;

  const sessionCounts = new Map<string, number>();
  for (const t of reconstructed) {
    if (t.sessionId) {
      sessionCounts.set(t.sessionId, (sessionCounts.get(t.sessionId) ?? 0) + 1);
    }
  }

  const d = mkDraft(state, dedup);
  let inserted = false;

  for (const traceTurn of reconstructed) {
    const traceKey = `trace:${traceTurn.laneKey}|${traceTurn.sessionId ?? ""}|${traceTurn.startedAtMs}|${traceTurn.endedAtMs ?? traceTurn.updatedAtMs}`;
    if (d.seenTrace.has(traceKey)) continue;
    const isColliding = traceTurn.sessionId
      ? (sessionCounts.get(traceTurn.sessionId) ?? 0) >= 2
      : false;
    if (d.turns.some((existing) => isDuplicateTraceTurn(existing, traceTurn, isColliding))) {
      continue;
    }

    const domIdx = traceTurn.attemptId
      ? findTurnIdx(
          d.turns,
          (t) =>
            t.source === "domain" &&
            t.kind === "agent" &&
            !t.advisorOutcome &&
            t.laneKey === traceTurn.laneKey &&
            t.attemptId === traceTurn.attemptId,
        )
      : -1;
    if (domIdx >= 0) {
      const prevDom = d.turns[domIdx];
      const replacement: ThreadTurn = {
        ...traceTurn,
        ...(prevDom?.badge && !traceTurn.badge ? { badge: prevDom.badge } : {}),
        orderSeq: prevDom?.orderSeq ?? nextOrderSeq(d),
      };
      mutTurns(d)[domIdx] = replacement;
      d.turnsOutOfOrder = true;
      if (ALL_ADVISOR_ROLES.has(traceTurn.laneKey)) d.advisorDirty = true;
    } else {
      pushTurn(d, traceTurn);
    }
    addBounded(mutTrace(d), traceKey);
    inserted = true;
  }

  if (!inserted) return state;
  return finalize(state, d);
}

export function reduceLiveMessage(
  state: AgentThreadState,
  msg: LiveMessage,
  nowMs = 0,
  dedup?: ThreadDedupStore,
): AgentThreadState {
  const d = mkDraft(state, dedup);
  applyLiveMsg(d, msg, nowMs, false);
  return finalize(state, d);
}

export function reduceLiveBatch(
  state: AgentThreadState,
  msgs: readonly LiveMessage[],
  nowMs = 0,
  dedup?: ThreadDedupStore,
): AgentThreadState {
  if (msgs.length === 0) return state;
  const d = mkDraft(state, dedup);
  for (const msg of msgs) applyLiveMsg(d, msg, nowMs, false);
  return finalize(state, d);
}

export function applySnapshot(
  state: AgentThreadState,
  snapshotEvents: SnapshotInput,
  nowMs = 0,
  dedup?: ThreadDedupStore,
): AgentThreadState {
  const env = snapshotEvents as R<{
    entries?: readonly LiveMessage[];
    events?: readonly LiveMessage[];
  }>;
  const list: readonly LiveMessage[] = Array.isArray(snapshotEvents)
    ? snapshotEvents
    : (env.entries ?? env.events ?? []);
  if (list.length === 0) return state;
  const d = mkDraft(state, dedup);
  for (const msg of list) applyLiveMsg(d, msg, nowMs, true);
  return finalize(state, d);
}

type SemKeySpec = R<{ key: string; altKey?: string }>;

function bucketedSemKey(prefix: string, atMs: number): SemKeySpec {
  const b = Math.floor(atMs / SEM_BUCKET_MS);
  const rem = ((atMs % SEM_BUCKET_MS) + SEM_BUCKET_MS) % SEM_BUCKET_MS;
  const key = `${prefix}:${b}`;
  if (rem < SEM_BOUNDARY_GUARD_MS) return { key, altKey: `${prefix}:${b - 1}` };
  if (rem > SEM_BUCKET_MS - SEM_BOUNDARY_GUARD_MS) return { key, altKey: `${prefix}:${b + 1}` };
  return { key };
}

const hasSemKey = (seen: ReadonlySet<string>, spec: SemKeySpec | null): boolean =>
  Boolean(spec && (seen.has(spec.key) || (spec.altKey !== undefined && seen.has(spec.altKey))));

const ID_FIELD_BY_DOMAIN_TYPE: R<Record<string, string>> = {
  "attempt.submitted": "attemptId",
  "attempt.promoted": "attemptId",
  "attempt.invalidated": "attemptId",
  "job.dispatched": "jobId",
  "job.finished": "jobId",
};

function domainSemKey(type: string, p: Obj, atMs: number): SemKeySpec | null {
  const directField = ID_FIELD_BY_DOMAIN_TYPE[type];
  if (directField)
    return str(p[directField]) ? { key: `sem:${type}:${str(p[directField])}` } : null;
  if (type === "need.opened" || type === "need.resolved") {
    return str(p.needId)
      ? { key: `sem:${type}:${str(p.needId)}` }
      : bucketedSemKey(`sem:${type}:${str(p.kind) ?? str(p.resolution) ?? ""}`, atMs);
  }
  if (type === "attempt.judged") {
    const aid = str(p.attemptId);
    const vObj = isObj(p.verdict) ? p.verdict : p;
    return aid ? { key: `sem:attempt.judged:${aid}:${str(vObj.outcome) ?? "judged"}` } : null;
  }
  if (type === "idea.enqueued" || type === "idea.completed" || type === "idea.dismissed") {
    return str(p.ideaId)
      ? { key: `sem:${type}:${str(p.ideaId)}` }
      : bucketedSemKey(`sem:${type}:${str(p.title) ?? str(p.reason) ?? ""}`, atMs);
  }
  if (
    type === "idea.updated" ||
    type === "idea.claimed" ||
    type === "idea.renewed" ||
    type === "idea.released"
  ) {
    return bucketedSemKey(
      `sem:${type}:${str(p.ideaId) ?? ""}:${str(p.laneId) ?? str(p.priority) ?? str(p.reason) ?? ""}`,
      atMs,
    );
  }
  if (type === "run.frontier_updated") {
    return bucketedSemKey(
      `sem:${type}:${str(p.attemptId) ?? "clear"}:${str(p.laneId) ?? ""}`,
      atMs,
    );
  }
  if (type === "run.directive_added") {
    const dir = isObj(p.directive) ? p.directive : null;
    return str(dir?.id)
      ? { key: `sem:${type}:${str(dir?.id)}` }
      : bucketedSemKey(`sem:${type}:${str(dir?.instruction) ?? ""}`, atMs);
  }
  if (type === "run.handoff_recorded") {
    return str(p.handoffRef)
      ? { key: `sem:${type}:${str(p.handoffRef)}` }
      : bucketedSemKey(`sem:${type}`, atMs);
  }
  if (type === "teacher.triggered" || type === "teacher.timed_out") {
    return str(p.token)
      ? { key: `sem:${type}:${str(p.token)}` }
      : bucketedSemKey(`sem:${type}:${str(p.reason) ?? ""}`, atMs);
  }
  if (type === "planner.epoch_completed") {
    return num(p.epoch) !== undefined
      ? { key: `sem:${type}:${num(p.epoch)}` }
      : bucketedSemKey(`sem:${type}`, atMs);
  }
  if (type === "run.created") return { key: "sem:run.created" };
  if (type === "run.campaign_updated") {
    const rev = num(p.revision);
    const sha = str(p.yamlSha256);
    return rev !== undefined || sha
      ? { key: `sem:${type}:${rev ?? ""}:${sha ?? ""}` }
      : bucketedSemKey(`sem:${type}`, atMs);
  }
  if (type === "run.epoch_baseline_recorded") {
    return {
      key: `sem:${type}:${num(p.judgeEpoch) ?? ""}:${num(p.campaignRevision) ?? ""}:${str(p.status) ?? ""}`,
    };
  }
  if (type === "research.round_recorded") {
    const hyp = str(p.hypothesisId) ?? "";
    const rnd = num(p.round);
    return hyp && rnd !== undefined
      ? { key: `sem:${type}:${hyp}:${rnd}` }
      : bucketedSemKey(`sem:${type}:${hyp}`, atMs);
  }
  if (type === "research.question_proposed") {
    const q = isObj(p.question) ? p.question : null;
    const qid = str(q?.id) ?? str(p.needId) ?? "";
    return qid
      ? { key: `sem:${type}:${qid}` }
      : bucketedSemKey(`sem:${type}:${str(q?.text) ?? str(p.summary) ?? ""}`, atMs);
  }
  if (type === "research.grade_updated") {
    return bucketedSemKey(`sem:${type}:${str(p.questionId) ?? ""}:${str(p.grade) ?? ""}`, atMs);
  }
  if (type === "research.wrap_up_requested") {
    return bucketedSemKey(`sem:${type}:${str(p.reason) ?? ""}`, atMs);
  }
  if (type === "run.archived_changed") {
    return bucketedSemKey(`sem:${type}:${p.archived === true ? "1" : "0"}`, atMs);
  }
  if (type === "run.status_changed") {
    return bucketedSemKey(`sem:${type}:${str(p.status) ?? ""}:${str(p.reason) ?? ""}`, atMs);
  }
  if (type === "run.runtime_prepare_updated") {
    return bucketedSemKey(
      `sem:${type}:${str(p.status) ?? ""}:${str(p.stage) ?? ""}:${str(p.machineId) ?? ""}`,
      atMs,
    );
  }
  if (type === "advisor.completed") {
    const detailKind = isObj(p.finding) || Array.isArray(p.directives) ? "full" : "summary";
    return bucketedSemKey(
      `sem:${type}:${detailKind}:${str(p.role) ?? "advisor"}:${str(p.targetId) ?? ""}`,
      atMs,
    );
  }
  if (type === "usage.recorded") {
    const u = isObj(p.usage) ? p.usage : null;
    const tIn = num(u?.tokensIn) ?? num(u?.inputTokens) ?? "";
    const tOut = num(u?.tokensOut) ?? num(u?.outputTokens) ?? "";
    return bucketedSemKey(
      `sem:${type}:${str(p.attemptId) ?? ""}:${str(p.laneId) ?? ""}:${str(p.role) ?? ""}:${tIn}:${tOut}`,
      atMs,
    );
  }
  if (type === "git.sync_finished") {
    return bucketedSemKey(
      `sem:${type}:${str(p.branch) ?? str(p.ref) ?? ""}:${String(p.ok ?? "")}`,
      atMs,
    );
  }
  if (!PERSISTED_DOMAIN_TYPES.has(type)) return null;
  const tag =
    str(p.attemptId) ??
    str(p.applyMode) ??
    str(p.machineId) ??
    str(p.yamlSha256) ??
    str(p.error) ??
    "";
  return bucketedSemKey(`sem:${type}:${tag}:${str(p.reason) ?? ""}`, atMs);
}

export function seedPersistedEvents(
  state: AgentThreadState,
  events: readonly PersistedEventInput[],
  nowMs = 0,
  dedup?: ThreadDedupStore,
): AgentThreadState {
  if (events.length === 0) return state;
  const activeSeenDomain = dedup ? dedup.seenDomain : state.seenDomainKeys;
  const norm: Array<{
    key: string;
    sem: SemKeySpec | null;
    seq?: number;
    atMs: number;
    type: string;
    p: Obj;
  }> = [];
  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i];
    if (!isObj(raw)) continue;
    const rec: Obj = raw;
    const inner = isObj(rec.event) ? rec.event : null;
    const p = inner ?? (isObj(rec.payload) ? rec.payload : rec);
    const type = str(inner ? inner.type : rec.type);
    if (!type) continue;
    const seq = num(rec.seq) ?? (inner ? num(inner.seq) : undefined);
    const atMs = parseTs(rec.at ?? inner?.at, nowMs);
    const id = str(rec.id) ?? (inner ? str(inner.id) : undefined);
    const key =
      seq !== undefined
        ? `seq:${seq}`
        : id
          ? `id:${id}`
          : `dom:${type}|${atMs}|${str(p.attemptId) ?? str(p.targetId) ?? ""}|${str(p.needId) ?? ""}|${str(p.status) ?? ""}|${num(p.epoch) ?? ""}|${i}`;
    const sem = domainSemKey(type, p, atMs);
    if (!activeSeenDomain.has(key) && !hasSemKey(activeSeenDomain, sem)) {
      norm.push({ key, sem, seq, atMs, type, p });
    }
  }
  if (norm.length === 0) return state;
  norm.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : (a.seq ?? 0) - (b.seq ?? 0)));

  const d = mkDraft(state, dedup);
  const seen = mutDomain(d);

  for (const ev of norm) {
    if (ev.type === "attempt.submitted") {
      recordAttemptLane(d, str(ev.p.attemptId), str(ev.p.laneId));
    }
  }

  for (const { key, sem, atMs, type, p } of norm) {
    if (seen.has(key) || hasSemKey(seen, sem)) continue;
    addBounded(seen, key);
    if (sem) addBounded(seen, sem.key);
    applyDomainEvent(d, { key: sem?.key ?? key, atMs, type, p, subject: `domain.${type}` });
  }

  return finalize(state, d);
}

function applyDomainEvent(
  d: Draft,
  opts: { key: string; atMs: number; type: string; p: Obj; subject: string },
): void {
  const { key, atMs, type, p, subject } = opts;
  const id = `domain:${key}`;
  const eventId = `domain-ev:${key}`;
  const body = stringifyCompact(p, d.s.maxToolPreviewBytes);

  if (type === "attempt.submitted") {
    const attemptId = str(p.attemptId);
    const laneId = str(p.laneId) ?? "lane-1";
    recordAttemptLane(d, attemptId, laneId);
    const summary = str(p.summary) ?? `Submitted attempt ${attemptId ?? ""}`.trim();
    const usage = extractUsage(p.usage);
    const hasLive = attemptId
      ? findTurnIdx(
          d.turns,
          (t) => t.source === "live" && t.kind === "agent" && t.attemptId === attemptId,
        ) >= 0
      : false;
    if (!hasLive) {
      pushTurn(d, {
        id,
        kind: "agent",
        actor: laneId,
        laneKey: laneId,
        role: "worker",
        laneId,
        ...(attemptId ? { attemptId } : {}),
        source: "domain",
        startedAtMs: atMs,
        updatedAtMs: atMs,
        endedAtMs: atMs,
        status: "done",
        steps: [],
        text: capPreview(summary, d.s.maxTextBytes),
        ...(usage ? { usage } : {}),
        badge: "Submitted",
        tone: "working",
        notices: [],
      });
    }
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneId,
      laneKey: laneId,
      actor: laneId,
      kind: type,
      category: "agent",
      summary: singleLine(summary),
      body,
      tone: "working",
      ...(attemptId ? { attemptId } : {}),
    });
  } else if (type === "attempt.judged") {
    const attemptId = str(p.attemptId);
    const specificLane = resolveSpecificLane(d, str(p.laneId), attemptId);
    const vObj = isObj(p.verdict) ? p.verdict : p;
    const outcome = str(vObj.outcome) ?? "judged";
    const delta = num(vObj.metricDelta) ?? num(p.metricDelta);
    const reason = str(vObj.summary) ?? str(p.reason);
    const text =
      `Attempt ${attemptId ?? ""} judged: ${outcome}${delta !== undefined ? ` (Δ ${delta >= 0 ? "+" : ""}${delta})` : ""}${reason ? ` — ${reason}` : ""}`.trim();
    emitMilestone(d, {
      id,
      eventId,
      subject,
      evType: type,
      noticeKind: "control",
      actor: "judge",
      role: "judge",
      laneKey: specificLane ?? "*",
      laneId: specificLane,
      attemptId,
      source: "domain",
      atMs,
      text,
      badge: outcome,
      tone: outcomeTone(outcome),
      body,
      category: "agent",
    });
  } else if (type === "attempt.promoted") {
    const attemptId = str(p.attemptId);
    const specificLane = resolveSpecificLane(d, str(p.laneId), attemptId);
    const delta = num(p.metricDelta);
    const ref = str(p.commitRef);
    const text = [
      `Promoted ${attemptId ?? "attempt"}`,
      delta !== undefined ? `Δ ${delta >= 0 ? "+" : ""}${delta}` : "",
      ref ? ref.slice(0, 12) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    emitMilestone(d, {
      id,
      eventId,
      subject,
      evType: type,
      noticeKind: "control",
      actor: "judge",
      role: "judge",
      laneKey: specificLane ?? "*",
      laneId: specificLane,
      attemptId,
      source: "domain",
      atMs,
      text,
      badge: "Promoted",
      tone: "good",
      body,
      category: "agent",
    });
  } else if (type === "attempt.invalidated" || type === "attempt.rejudge_requested") {
    const attemptId = str(p.attemptId);
    const specificLane = resolveSpecificLane(d, str(p.laneId), attemptId);
    const reason = str(p.reason);
    const inv = type === "attempt.invalidated";
    const text =
      `${inv ? `Attempt ${attemptId ?? ""} invalidated` : `Rejudge requested for ${attemptId ?? "attempt"}`}${reason ? `: ${reason}` : ""}`.trim();
    emitMilestone(d, {
      id,
      eventId,
      subject,
      evType: type,
      noticeKind: "control",
      actor: "judge",
      role: "judge",
      laneKey: inv ? (specificLane ?? "*") : "*",
      laneId: specificLane,
      attemptId,
      source: "domain",
      atMs,
      text,
      badge: inv ? "Invalidated" : "Rejudge",
      tone: inv ? "wrong" : "needs",
      body,
      category: "agent",
    });
  } else if (type === "advisor.completed") {
    const roleName = normalizeSpecialistRole(str(p.role));
    const roleLabel = formatAgentRoleLabel(roleName);
    const targetId = str(p.targetId);
    const evSessionId = str(p.sessionId);
    const evSessionIds = Array.isArray(p.sessionIds)
      ? p.sessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    if (isObj(p.finding) || Array.isArray(p.directives)) {
      const fKind = isObj(p.finding) ? str(p.finding.kind) : undefined;
      const fSum = isObj(p.finding) ? str(p.finding.summary) : undefined;
      const rawDirs = Array.isArray(p.directives) ? p.directives : [];
      const parsedDirs: ThreadAdvisorDirective[] = rawDirs
        .filter(isObj)
        .map((x) => {
          const instruction = str(x.instruction) ?? "";
          if (!instruction) return null;
          const dirId = str(x.id);
          const laneId = str(x.laneId);
          return {
            ...(dirId ? { id: dirId } : {}),
            kind: str(x.kind) ?? "focus",
            ...(laneId ? { laneId } : {}),
            instruction,
          };
        })
        .filter((x): x is ThreadAdvisorDirective => x !== null);
      const outcome: ThreadAdvisorOutcome = {
        ...(fKind ? { findingKind: fKind } : {}),
        ...(fSum ? { findingSummary: fSum } : {}),
        directives: parsedDirs,
      };
      const lines = [
        ...(fSum ? [fSum] : []),
        ...parsedDirs.map((x) => `- [${x.kind}] ${x.instruction}`),
      ];
      const text = lines.length > 0 ? lines.join("\n") : `${roleLabel} completed review.`;
      const badge =
        parsedDirs.length > 0
          ? `${parsedDirs.length} directive${parsedDirs.length === 1 ? "" : "s"}`
          : (fKind ?? roleLabel);
      pushTurn(d, {
        id,
        kind: "agent",
        ...(evSessionId ? { sessionId: evSessionId } : {}),
        ...(evSessionIds.length > 0 ? { sessionIds: evSessionIds } : {}),
        actor: roleName,
        laneKey: roleName,
        role: roleName,
        ...(targetId ? { attemptId: targetId } : {}),
        source: "domain",
        startedAtMs: atMs,
        updatedAtMs: atMs,
        endedAtMs: atMs,
        status: "done",
        steps: [],
        text: capPreview(text, d.s.maxTextBytes),
        badge,
        tone: "good",
        advisorOutcome: outcome,
        notices: [],
      });
      appendEvent(d, {
        id: eventId,
        atMs,
        subject,
        laneKey: roleName,
        actor: roleName,
        kind: type,
        category: "agent",
        summary: singleLine(text),
        body,
        tone: "good",
        ...(targetId ? { attemptId: targetId } : {}),
      });
    } else {
      const dc = num(p.directiveCount);
      const text = [
        `${roleLabel} completed`,
        dc !== undefined ? `${dc} directive${dc === 1 ? "" : "s"}` : "",
        str(p.findingKind) ? `finding: ${str(p.findingKind)}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      emitMilestone(d, {
        id,
        eventId,
        subject,
        evType: type,
        noticeKind: "advisor",
        actor: roleName,
        role: roleName,
        laneKey: roleName,
        attemptId: targetId,
        ...(evSessionId ? { sessionId: evSessionId } : {}),
        ...(evSessionIds.length > 0 ? { sessionIds: evSessionIds } : {}),
        source: "domain",
        atMs,
        text,
        badge: dc && dc > 0 ? `${dc} directive${dc === 1 ? "" : "s"}` : roleLabel,
        tone: "good",
        body,
        category: "agent",
      });
    }
  } else if (type === "advisor.failed") {
    const roleName = normalizeSpecialistRole(str(p.role));
    const roleLabel = formatAgentRoleLabel(roleName);
    const targetId = str(p.targetId);
    const errText = str(p.reason) ?? str(p.error);
    const text = `${roleLabel} failed${errText ? `: ${errText}` : ""}`;
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: roleName,
      actor: roleName,
      kind: type,
      category: "agent",
      summary: singleLine(text),
      body,
      tone: "wrong",
      ...(targetId ? { attemptId: targetId } : {}),
    });
  } else if (type === "idea.enqueued") {
    const ideaId = str(p.ideaId);
    const title = str(p.title) ?? "Untitled idea";
    const priority = str(p.priority) ?? "normal";
    const laneId = str(p.laneId);
    const prov = isObj(p.provenance) ? p.provenance : null;
    const producer = str(prov?.producer) ?? "control";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(laneId ? { laneId } : {}),
      laneKey: laneId ?? "*",
      actor: producer,
      kind: type,
      category: "control",
      summary: singleLine(`Idea enqueued [${priority}]${ideaId ? ` (${ideaId})` : ""}: ${title}`),
      body,
      tone: priority === "urgent" ? "needs" : "working",
    });
  } else if (type === "idea.updated") {
    const ideaId = str(p.ideaId) ?? "";
    const priority = str(p.priority);
    const title = str(p.title);
    const laneId = str(p.laneId);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(laneId ? { laneId } : {}),
      laneKey: laneId ?? "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(
        `Idea ${ideaId || "item"} updated${priority ? ` → ${priority}` : ""}${title ? `: ${title}` : ""}`,
      ),
      body,
      tone: "none",
    });
  } else if (type === "idea.claimed" || type === "idea.renewed") {
    const ideaId = str(p.ideaId);
    const laneId = str(p.laneId) ?? "lane-1";
    const isClaim = type === "idea.claimed";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneId,
      laneKey: laneId,
      actor: laneId,
      kind: type,
      category: "agent",
      summary: singleLine(
        isClaim
          ? `${laneId} claimed idea${ideaId ? ` ${ideaId}` : ""}`
          : `${laneId} renewed lease on idea${ideaId ? ` ${ideaId}` : ""}`,
      ),
      body,
      tone: isClaim ? "working" : "none",
    });
  } else if (type === "idea.released") {
    const ideaId = str(p.ideaId) ?? "";
    const reason = str(p.reason);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(`Idea ${ideaId || "item"} released${reason ? `: ${reason}` : ""}`),
      body,
      tone: "needs",
    });
  } else if (type === "idea.completed") {
    const ideaId = str(p.ideaId) ?? "";
    const attemptId = str(p.attemptId);
    const outcome = str(p.outcome);
    const specificLane = resolveSpecificLane(d, str(p.laneId), attemptId);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(specificLane ? { laneId: specificLane } : {}),
      laneKey: specificLane ?? "*",
      actor: specificLane ?? "control",
      kind: type,
      category: "agent",
      summary: singleLine(
        `Idea ${ideaId || "item"} completed${outcome ? ` (${outcome})` : ""}${attemptId ? ` · ${attemptId}` : ""}`,
      ),
      body,
      tone: outcome ? outcomeTone(outcome) : "good",
      ...(attemptId ? { attemptId } : {}),
    });
  } else if (type === "idea.dismissed") {
    const ideaId = str(p.ideaId) ?? "";
    const reason = str(p.reason);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(`Idea ${ideaId || "item"} dismissed${reason ? `: ${reason}` : ""}`),
      body,
      tone: "none",
    });
  } else if (type === "run.frontier_updated") {
    const attemptId = str(p.attemptId);
    const specificLane = resolveSpecificLane(d, str(p.laneId), attemptId);
    const reason = str(p.reason);
    const text = attemptId
      ? `Frontier set to ${attemptId}${reason ? ` — ${reason}` : ""}`
      : `Frontier cleared${reason ? ` — ${reason}` : ""}`;
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(specificLane ? { laneId: specificLane } : {}),
      laneKey: specificLane ?? "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(text),
      body,
      tone: "good",
      ...(attemptId ? { attemptId } : {}),
    });
  } else if (type === "run.directive_added") {
    const dir = isObj(p.directive) ? p.directive : null;
    const dirKind = str(dir?.kind) ?? str(p.kind);
    const instr = str(dir?.instruction) ?? str(p.instruction);
    const laneId = str(dir?.laneId) ?? str(p.laneId);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(laneId ? { laneId } : {}),
      laneKey: laneId ?? "*",
      actor: "operator",
      kind: type,
      category: "control",
      summary: singleLine(
        `Steer rule added${dirKind ? ` [${dirKind}]` : ""}${instr ? `: ${instr}` : ""}`,
      ),
      body,
      tone: "working",
    });
  } else if (type === "run.handoff_recorded") {
    const handoffRef = str(p.handoffRef);
    const handoffSummary = str(p.handoffSummary);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(
        `Handoff recorded${handoffRef ? ` (${handoffRef})` : ""}${handoffSummary ? `: ${handoffSummary}` : ""}`,
      ),
      body,
      tone: "good",
    });
  } else if (type === "teacher.triggered" || type === "teacher.timed_out") {
    const isTrigger = type === "teacher.triggered";
    const reason = str(p.reason);
    const targetId = str(p.targetId);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "teacher",
      actor: "teacher",
      kind: type,
      category: "agent",
      summary: singleLine(
        isTrigger
          ? `Teacher triggered${reason ? `: ${reason}` : ""}${targetId ? ` (${targetId})` : ""}`
          : `Teacher timed out${reason ? `: ${reason}` : ""}`,
      ),
      body,
      tone: isTrigger ? "working" : "needs",
      ...(targetId ? { attemptId: targetId } : {}),
    });
  } else if (type === "planner.epoch_completed") {
    // Gracefully tolerate historical persisted planner events without spawning a dead planner lane.
    const epoch = num(p.epoch);
    const valid = p.valid !== false;
    const errText = str(p.error);
    const text = [
      epoch !== undefined
        ? `Historical epoch ${epoch}${valid ? "" : " (invalid)"}`
        : "Historical epoch event",
      ...(errText ? [errText] : []),
    ].join(" — ");
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(text),
      body,
      tone: valid ? "none" : "wrong",
    });
  } else if (type === "research.round_recorded") {
    const hypId = str(p.hypothesisId) ?? str(p.laneId) ?? "hyp-1";
    const roundNum = num(p.round);
    const decision = str(p.decision) ?? "inconclusive";
    const certainty = str(p.certainty);
    const settled = p.settled === true;
    const sum = str(p.summary);
    const header = [
      roundNum !== undefined ? `Round ${roundNum}` : "Research round",
      decision,
      certainty ? `(${certainty})` : "",
      settled ? "· settled" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const text = sum ? `${header} — ${sum}` : header;
    const tone: ThreadTone =
      decision === "support" || settled ? "good" : decision === "refute" ? "wrong" : "working";
    emitMilestone(d, {
      id,
      eventId,
      subject,
      evType: type,
      noticeKind: "control",
      actor: hypId,
      role: "research",
      laneKey: hypId,
      laneId: hypId,
      source: "domain",
      atMs,
      text,
      badge: settled ? "Settled" : roundNum !== undefined ? `R${roundNum} · ${decision}` : decision,
      tone,
      body,
      category: "agent",
    });
  } else if (type === "research.question_proposed") {
    const q = isObj(p.question) ? p.question : null;
    const qId = str(q?.id);
    const qText = str(q?.text) ?? str(p.summary);
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "research",
      kind: type,
      category: "agent",
      summary: singleLine(
        `Research question proposed${qId ? ` (${qId})` : ""}${qText ? `: ${qText}` : ""}`,
      ),
      body,
      tone: "needs",
    });
  } else if (type === "research.grade_updated") {
    const qId = str(p.questionId);
    const grade = str(p.grade);
    const rationale = str(p.rationale);
    const gradeTone: ThreadTone =
      grade === "verified" || grade === "thorough" || grade === "solid"
        ? "good"
        : grade === "minimal"
          ? "working"
          : "none";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "reviewer",
      actor: "reviewer",
      kind: type,
      category: "agent",
      summary: singleLine(
        `Question ${qId ?? "item"} graded ${grade ?? "updated"}${rationale ? ` — ${rationale}` : ""}`,
      ),
      body,
      tone: gradeTone,
    });
  } else if (type === "research.wrap_up_requested") {
    const reason = str(p.reason);
    const reasonLabel =
      reason === "target_grades_met"
        ? "target grades met"
        : reason === "no_progress_cooldown"
          ? "no-progress cooldown elapsed"
          : reason === "operator_requested"
            ? "requested by operator"
            : (reason ?? "ready");
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(`Research wrap-up requested (${reasonLabel})`),
      body,
      tone: "working",
    });
  } else if (type === "need.opened" || type === "need.resolved") {
    const opened = type === "need.opened";
    const text = opened
      ? `Need opened (${str(p.kind) ?? "input"}): ${str(p.summary) ?? "Operator input needed"}`
      : `Need resolved (${str(p.resolution) ?? "resolved"})${str(p.note) ? `: ${str(p.note)}` : ""}`;
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "needs",
      summary: singleLine(text),
      body,
      tone: opened ? "needs" : "good",
    });
  } else if (type === "run.archived_changed") {
    const archived = p.archived === true;
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: archived ? "Run archived" : "Run unarchived",
      body,
      tone: "none",
    });
  } else if (type === "run.status_changed") {
    const nextSt = str(p.status) ?? "updated";
    const text = str(p.reason) ? `Run ${nextSt}: ${str(p.reason)}` : `Run status → ${nextSt}`;
    const tone: ThreadTone =
      nextSt === "completed"
        ? "good"
        : nextSt === "paused" || nextSt === "awaiting_confirmation"
          ? "needs"
          : nextSt === "running"
            ? "working"
            : "none";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: "control",
      kind: type,
      category: "control",
      summary: singleLine(text),
      body,
      tone,
    });
  } else if (type === "run.runtime_prepare_updated") {
    const prepSt = str(p.status) ?? "updated";
    const stage = str(p.stage);
    const detail = str(p.detail);
    const machineId = str(p.machineId);
    const text = [`Runtime prepare${stage ? ` (${stage})` : ""}: ${prepSt}`, detail ?? ""]
      .filter(Boolean)
      .join(" — ");
    const tone: ThreadTone =
      prepSt === "failed" ? "wrong" : prepSt === "ready" ? "good" : "working";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      laneKey: "*",
      actor: machineId ?? "control",
      kind: type,
      category: "control",
      summary: singleLine(text),
      body,
      tone,
    });
  } else if (type === "job.dispatched" || type === "job.finished") {
    const jobId = str(p.jobId);
    const attemptId = str(p.attemptId);
    const laneId = str(p.laneId);
    const machineId = str(p.machineId);
    recordAttemptLane(d, attemptId, laneId);
    const mapped = laneId ?? (attemptId ? d.attemptLane[attemptId] : undefined);
    const specificLane = mapped && mapped !== "all" && mapped !== "*" ? mapped : undefined;
    const outcome = str(p.outcome);
    const text =
      type === "job.dispatched"
        ? `Dispatched job ${jobId ?? ""}${machineId ? ` on ${machineId}` : ""}`.trim()
        : `Job ${jobId ?? ""} finished${outcome ? ` (${outcome})` : ""}`.trim();
    const tone: ThreadTone =
      type === "job.finished"
        ? outcome === "ok"
          ? "good"
          : outcome && outcome !== "cancelled"
            ? "wrong"
            : "none"
        : "none";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(specificLane ? { laneId: specificLane } : {}),
      laneKey: specificLane ?? "*",
      actor: machineId ?? specificLane ?? "runner",
      kind: type,
      category: "jobs",
      summary: singleLine(text),
      body,
      tone,
      ...(attemptId ? { attemptId } : {}),
      ...(jobId ? { jobId } : {}),
    });
  } else {
    const laneId = str(p.laneId);
    const role = str(p.role);
    const attemptId = str(p.attemptId);
    const machineId = str(p.machineId);
    const resolvedRole = role ? normalizeSpecialistRole(role) : undefined;
    const laneKey =
      laneId && laneId !== "all" && laneId !== "*"
        ? canonicalLane(laneId, role)
        : resolvedRole && (ALL_ADVISOR_ROLES.has(resolvedRole) || resolvedRole === "bootstrap")
          ? resolvedRole
          : "*";
    appendEvent(d, {
      id: eventId,
      atMs,
      subject,
      ...(laneId ? { laneId } : {}),
      laneKey,
      actor: laneId ?? machineId ?? role ?? "control",
      kind: type,
      category: classifyEventCategory(type, subject),
      summary: singleLine(str(p.summary) ?? str(p.reason) ?? str(p.error) ?? type),
      body,
      tone: type.includes("failed") ? "wrong" : "none",
      ...(attemptId ? { attemptId } : {}),
    });
  }
}

export function reduceLiveReconnect(state: AgentThreadState, nowMs?: number): AgentThreadState {
  const activeIds = new Set(Object.values(state.activeTurnBySession));
  const activeSessions = new Set(Object.keys(state.activeTurnBySession));
  let changed = activeSessions.size > 0;
  const turns = state.turns.map((t) => {
    const endMs = nowMs ?? t.updatedAtMs;
    if (t.status !== "streaming" && t.status !== "waiting" && !activeIds.has(t.id)) {
      if (!t.sessionId || !activeSessions.has(t.sessionId)) return t;
      const closed = closeOpenTools(t.steps, endMs);
      if (closed === t.steps) return t;
      changed = true;
      return { ...t, steps: closed };
    }
    changed = true;
    return {
      ...t,
      status: "interrupted" as const,
      endedAtMs: t.endedAtMs ?? endMs,
      updatedAtMs: Math.max(t.updatedAtMs, endMs),
      steps: closeOpenTools(t.steps, endMs),
    };
  });
  return {
    ...state,
    ...(changed ? { turns, activeTurnBySession: {} } : {}),
    connected: true,
    hasOpenedOnce: true,
    sseStatus: "open",
  };
}

export function handleSseStatusChange(
  state: AgentThreadState,
  status: SseStatus,
  nowMs?: number,
): AgentThreadState {
  if (status === "connecting" || status === "error") {
    return state.sseStatus === status && !state.connected
      ? state
      : { ...state, sseStatus: status, connected: false };
  }
  if (state.hasOpenedOnce) return reduceLiveReconnect(state, nowMs);
  return { ...state, connected: true, hasOpenedOnce: true, sseStatus: "open" };
}

export function laneOrderTuple(id: string): [number, number, string] {
  const m = /^lane-(\d+)$/.exec(id);
  if (m?.[1]) return [1, Number.parseInt(m[1], 10), id];
  const h = /^hyp-(\d+)$/.exec(id);
  if (h?.[1]) return [1, Number.parseInt(h[1], 10), id];
  if (id === "synthesis") return [2, 50, id];
  if (id === "teacher") return [3, 0, id];
  if (id === "reviewer") return [3, 1, id];
  if (id === "auditor") return [3, 2, id];
  if (id === "combiner") return [3, 3, id];
  if (id === "advisor") return [3, 9, id];
  if (id === "bootstrap") return [4, 0, id];
  if (id === "control") return [5, 0, id];
  return [2, 0, id];
}

const laneOrder = laneOrderTuple;
const laneLabel = formatAgentRoleLabel;

export function selectLanes(state: AgentThreadState): readonly LaneDescriptor[] {
  const map = new Map<
    string,
    {
      role: string;
      streaming: boolean;
      waiting: boolean;
      lastActivityMs: number;
      turnCount: number;
    }
  >();
  let bcCount = 0;
  let bcLast = 0;
  for (const t of state.turns) {
    const ts = t.endedAtMs ?? t.updatedAtMs ?? t.startedAtMs;
    if (t.laneKey === "*") {
      bcCount += 1;
      if (ts > bcLast) bcLast = ts;
      continue;
    }
    const cur = map.get(t.laneKey);
    if (cur) {
      if (t.status === "streaming") cur.streaming = true;
      if (t.status === "waiting") cur.waiting = true;
      if (ts > cur.lastActivityMs) cur.lastActivityMs = ts;
      cur.turnCount += 1;
      if (cur.role === "agent" && t.role && t.role !== "operator") cur.role = t.role;
    } else {
      const defRole =
        ALL_ADVISOR_ROLES.has(t.laneKey) || t.laneKey === "bootstrap" || t.laneKey === "control"
          ? t.laneKey
          : t.laneKey.startsWith("lane-")
            ? "worker"
            : t.laneKey.startsWith("hyp-") || t.laneKey === "synthesis"
              ? "research"
              : "agent";
      map.set(t.laneKey, {
        role: t.role && t.role !== "operator" ? t.role : defRole,
        streaming: t.status === "streaming",
        waiting: t.status === "waiting",
        lastActivityMs: ts,
        turnCount: 1,
      });
    }
  }
  if (map.size === 0 && bcCount > 0) {
    return [
      {
        id: "control",
        label: "Control",
        role: "control",
        streaming: false,
        status: "idle",
        lastActivityMs: bcLast,
        turnCount: bcCount,
      },
    ];
  }
  return [...map.entries()]
    .map(
      ([id, v]): LaneDescriptor => ({
        id,
        label: laneLabel(id),
        role: v.role,
        streaming: v.streaming,
        status: v.streaming ? "streaming" : v.waiting ? "waiting" : "idle",
        lastActivityMs: v.lastActivityMs,
        turnCount: v.turnCount,
      }),
    )
    .sort((a, b) => {
      const [ap, an, as] = laneOrder(a.id);
      const [bp, bn, bs] = laneOrder(b.id);
      return ap - bp || an - bn || as.localeCompare(bs);
    });
}

/** Single-lane scoped selector for Agent view (rejects `"all"` / `"*"` — no interleaved feed). */
export function selectTurnsForLane(
  state: AgentThreadState,
  laneKey: string,
): readonly ThreadTurn[] {
  const key = laneKey.trim();
  if (!key || key === "all" || key === "*") return [];
  return state.turns.filter((t) => isTurnVisibleInLane(t, key));
}

export function selectEventCategoryCounts(
  state: AgentThreadState,
): R<Record<"all" | EventCategory, number>> {
  const c: Record<"all" | EventCategory, number> = {
    all: state.events.length,
    agent: 0,
    jobs: 0,
    control: 0,
    kb: 0,
    needs: 0,
    machines: 0,
  };
  for (const row of state.events) c[row.category] += 1;
  return c;
}

export function selectActiveRunnerJob(
  state: AgentThreadState,
  laneId?: string,
): ActiveRunnerJob | null {
  const open = new Map<string, ActiveRunnerJob>();
  const finished = new Set<string>();
  const upsert = (jid: string, ev: EventRow) =>
    open.set(jid, {
      jobId: jid,
      actor: ev.actor,
      ...(ev.laneKey !== "*" ? { laneKey: ev.laneKey } : {}),
      ...(ev.attemptId ? { attemptId: ev.attemptId } : {}),
    });
  for (const ev of state.events) {
    if (ev.kind === "run.status_changed") {
      if (!ev.summary.includes("running")) open.clear();
    } else if (ev.kind === "job.dispatched") {
      const jid = ev.jobId ?? ev.id;
      finished.delete(jid);
      upsert(jid, ev);
    } else if (ev.kind === "job.output" || ev.kind === "prepare_runtime") {
      const jid = ev.jobId ?? `anon:${ev.actor}`;
      if (!finished.has(jid)) upsert(jid, ev);
    } else if (ev.kind === "job.finished") {
      if (ev.jobId) {
        finished.add(ev.jobId);
        open.delete(ev.jobId);
      } else open.clear();
    } else if (
      ev.attemptId &&
      (ev.kind === "attempt.judged" ||
        ev.kind === "attempt.promoted" ||
        ev.kind === "control.attempt_done")
    ) {
      for (const [k, job] of open) if (job.attemptId === ev.attemptId) open.delete(k);
    }
  }
  const values = [...open.values()];
  if (laneId) {
    const match = [...values].reverse().find((v) => v.laneKey === laneId);
    if (match) return match;
  }
  return values.at(-1) ?? null;
}

export function selectEventRows(
  state: AgentThreadState,
  options?: SelectEventRowsOptions,
): EventRowsWindow {
  const cat = options?.category;
  const hasCat = Boolean(cat) && cat !== "all";
  const lf = options?.laneFilter?.trim();
  const hasLane = Boolean(lf) && lf !== "all" && lf !== "*";
  const q = options?.search?.trim().toLowerCase() ?? "";
  const limit =
    options?.visibleLimit !== undefined
      ? Math.max(0, Math.floor(options.visibleLimit))
      : DEFAULT_VISIBLE_EVENT_LIMIT;
  const filtered =
    !hasCat && !hasLane && !q
      ? state.events
      : state.events.filter((r) => {
          if (hasCat && r.category !== cat) return false;
          if (hasLane && r.laneKey !== lf && r.laneId !== lf && r.actor !== lf) return false;
          if (!q) return true;
          return `${r.summary}\n${r.body ?? ""}\n${r.kind}\n${r.category}\n${r.actor}\n${r.subject}\n${r.laneKey}\n${r.attemptId ?? ""}`
            .toLowerCase()
            .includes(q);
        });
  const totalCount = filtered.length;
  if (limit === 0) return { rows: [], hiddenCount: totalCount, totalCount };
  if (totalCount <= limit) return { rows: filtered, hiddenCount: 0, totalCount };
  const start = totalCount - limit;
  return { rows: filtered.slice(start), hiddenCount: start, totalCount };
}
