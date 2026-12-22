import type {
  ThreadNotice,
  ThreadStep,
  ThreadToolCall,
  ThreadTurn,
  ThreadTurnStatus,
  TurnUsageTotals,
} from "./agentThreadReducer.ts";

type R<T> = Readonly<T>;
type Obj = Record<string, unknown>;

const DEFAULT_TEXT_BYTES = 64 * 1024;
const DEFAULT_REASONING_BYTES = 64 * 1024;
const DEFAULT_TOOL_PREVIEW_BYTES = 16 * 1024;
const TRUNC_SUFFIX = "\n… [truncated]";
const TRUNC_SUFFIX_BYTES = 17;

const SPECIALIST_ROLES = new Set(["teacher", "reviewer", "auditor", "combiner"]);
const LEGACY_ADVISOR_ROLES = new Set(["advisor", "strategist"]);

const TOOL_START_RE = /^\[([^\]:]+)\]\s+tool_start\s+(\S+)(?:\s+([\s\S]*))?$/;
const TOOL_END_RE = /^\[([^\]:]+)\]\s+tool_end\s+(\S+)(\s+\(error\))?(?:\s+([\s\S]*))?$/;
const REASONING_RE = /^\[([^\]:]+):reasoning\]\s*([\s\S]*)$/;
const TEXT_RE = /^\[([^\]:]+):text\]\s*([\s\S]*)$/;
const MODEL_USAGE_RE =
  /^\[([^\]:]+)\]\s+model_usage\s+(\d+)\s+in\s*\/\s*(\d+)\s+out(?:\s+\(([^)]+)\))?/;
const COMPACTED_RE = /^\[([^\]:]+)\]\s+compacted(?:\s+(\d+)->(\d+|\?)\s+tok)?(?::\s*([\s\S]*))?$/;
const PROVIDER_WAIT_RE = /^\[([^\]:]+)\]\s+provider_wait\s+([\s\S]*)$/;
const TURN_END_RE = /^\[([^\]:]+)\]\s+turn_end\s+stop=(\S+)(?:\s+error=([\s\S]*))?$/;
const UNTIL_RE = /\(until\s+([^)]+)\)\s*$/;

export type TraceLogEntry = R<{
  id?: string;
  atMs: number;
  seq: number;
  source?: string;
  level?: string;
  laneId?: string | null;
  attemptId?: string | null;
  message: string;
  meta?: R<Record<string, unknown>>;
}>;

export type TraceRehydrateCaps = R<{
  maxTextBytes?: number;
  maxReasoningBytes?: number;
  maxToolPreviewBytes?: number;
}>;

type OpenBlock =
  | { kind: "text" }
  | { kind: "reasoning" }
  | { kind: "tool_start"; callId: string; stepIdx: number }
  | { kind: "tool_end"; callId: string; stepIdx: number }
  | null;

type MutableTraceTurn = {
  sessionId?: string;
  turnOrdinal: number;
  laneKey: string;
  role: string;
  actor: string;
  laneId?: string;
  attemptId?: string;
  startedAtMs: number;
  updatedAtMs: number;
  endedAtMs?: number;
  status: ThreadTurnStatus;
  hasTurnEnd: boolean;
  stopReason?: string;
  error?: string;
  steps: ThreadStep[];
  text: string;
  textTruncated?: boolean;
  usage?: TurnUsageTotals;
  notices: ThreadNotice[];
  openBlock: OpenBlock;
};

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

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
  wasTruncated: boolean | undefined,
  delta: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (wasTruncated) return { text: existing, truncated: true };
  if (!delta) return { text: existing, truncated: false };
  const combined = existing + delta;
  const full = sliceUtf8(combined, maxBytes);
  if (!full.truncated) return full;
  if (maxBytes > TRUNC_SUFFIX_BYTES + 16) {
    return {
      text: `${sliceUtf8(combined, maxBytes - TRUNC_SUFFIX_BYTES).text}${TRUNC_SUFFIX}`,
      truncated: true,
    };
  }
  return full;
}

const capPreview = (s: string, maxBytes: number): string => sliceUtf8(s, maxBytes).text;

function normalizeRole(raw: string | undefined, laneKey: string): string {
  const clean = raw?.trim().toLowerCase();
  if (clean) {
    if (SPECIALIST_ROLES.has(clean) || clean === "bootstrap") return clean;
    if (LEGACY_ADVISOR_ROLES.has(clean)) return "advisor";
    return clean;
  }
  if (SPECIALIST_ROLES.has(laneKey) || laneKey === "bootstrap" || laneKey === "advisor") {
    return laneKey;
  }
  if (laneKey.startsWith("lane-")) return "worker";
  if (laneKey.startsWith("hyp-") || laneKey === "synthesis") return "research";
  return "agent";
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

function parseUsageFromEntry(meta: Obj | undefined, message: string): TurnUsageTotals | null {
  const metaIn = num(meta?.tokensIn) ?? num(meta?.inputTokens);
  const metaOut = num(meta?.tokensOut) ?? num(meta?.outputTokens);
  if (metaIn !== undefined || metaOut !== undefined) {
    const calls = num(meta?.calls);
    const outputTokens = metaOut ?? 0;
    const rawServerMs = num(meta?.serverCompletionMs);
    const hasServerTiming = rawServerMs !== undefined && rawServerMs > 0 && outputTokens > 0;
    const serverTps = hasServerTiming ? outputTokens / (rawServerMs / 1000) : undefined;
    const modelId = str(meta?.modelId);
    const effort = str(meta?.effort);
    return {
      calls: calls !== undefined && calls > 0 ? calls : 1,
      inputTokens: metaIn ?? 0,
      outputTokens,
      cacheReadTokens: num(meta?.cacheReadTokens) ?? num(meta?.cachedIn) ?? 0,
      cacheWriteTokens: num(meta?.cacheWriteTokens) ?? num(meta?.cacheWriteIn) ?? 0,
      costUsd: num(meta?.costUsd) ?? 0,
      ...(modelId ? { modelId } : {}),
      ...(effort ? { effort } : {}),
      ...(hasServerTiming && serverTps !== undefined && Number.isFinite(serverTps)
        ? { serverCompletionMs: rawServerMs, serverTpsSum: serverTps, serverTpsCount: 1 }
        : {}),
    };
  }
  const m = MODEL_USAGE_RE.exec(message);
  if (!m) return null;
  const inputTokens = Number.parseInt(m[2] ?? "0", 10);
  const outputTokens = Number.parseInt(m[3] ?? "0", 10);
  const modelId = str(m[4]);
  return {
    calls: 1,
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...(modelId ? { modelId } : {}),
  };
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

function findMatchingToolIdx(
  steps: readonly ThreadStep[],
  callId: string | undefined,
  toolName: string,
): number {
  if (callId) {
    let closedMatch = -1;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s?.type === "tool" && s.id === callId) {
        if (!s.done) return i;
        if (closedMatch < 0) closedMatch = i;
      }
    }
    if (closedMatch >= 0) return closedMatch;
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s?.type === "tool" && !s.done && s.name === toolName) return i;
  }
  return -1;
}

/**
 * Pure Sans-I/O parser reconstructing `ThreadTurn` objects (`source: "trace"`) from persisted
 * `agent_trace` `LogEntry` rows. Understands both structured `meta.evType` rows and legacy
 * flat-line rows, handles exploded multiline chunks, and splits legacy colliding `sessionId`s
 * cleanly at `turn_end`.
 */
export function rehydrateAgentTraceLogs(
  entries: readonly TraceLogEntry[],
  laneKey: string,
  caps?: TraceRehydrateCaps,
): readonly ThreadTurn[] {
  const lane = laneKey.trim();
  if (!lane || lane === "all" || lane === "*" || entries.length === 0) return [];

  const maxTextBytes = Math.max(64, caps?.maxTextBytes ?? DEFAULT_TEXT_BYTES);
  const maxReasoningBytes = Math.max(64, caps?.maxReasoningBytes ?? DEFAULT_REASONING_BYTES);
  const maxToolPreviewBytes = Math.max(64, caps?.maxToolPreviewBytes ?? DEFAULT_TOOL_PREVIEW_BYTES);

  const ordered = entries
    .filter((e) => e.source === undefined || e.source === "agent_trace")
    .slice()
    .sort((a, b) => a.atMs - b.atMs || a.seq - b.seq || (a.id ?? "").localeCompare(b.id ?? ""));

  if (ordered.length === 0) return [];

  const turns: MutableTraceTurn[] = [];
  const activeBySession = new Map<string, MutableTraceTurn>();
  const ordinalBySession = new Map<string, number>();

  const getOrCreateTurn = (
    sidKey: string,
    rawSid: string | undefined,
    entry: TraceLogEntry,
    parsedRole?: string,
  ): MutableTraceTurn => {
    const existing = activeBySession.get(sidKey);
    if (existing) {
      existing.updatedAtMs = Math.max(existing.updatedAtMs, entry.atMs);
      if (!existing.attemptId && entry.attemptId) existing.attemptId = entry.attemptId;
      if (!existing.laneId && entry.laneId) existing.laneId = entry.laneId;
      return existing;
    }
    const nextOrd = (ordinalBySession.get(sidKey) ?? 0) + 1;
    ordinalBySession.set(sidKey, nextOrd);
    const metaRole = str(entry.meta?.role);
    const role = normalizeRole(metaRole ?? parsedRole, lane);
    const actor = SPECIALIST_ROLES.has(role) ? role : lane;
    const laneId =
      entry.laneId?.trim() ||
      (lane.startsWith("lane-") || lane.startsWith("hyp-") ? lane : undefined);
    const created: MutableTraceTurn = {
      ...(rawSid ? { sessionId: rawSid } : {}),
      turnOrdinal: nextOrd,
      laneKey: lane,
      role,
      actor,
      ...(laneId ? { laneId } : {}),
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      startedAtMs: entry.atMs,
      updatedAtMs: entry.atMs,
      status: "done",
      hasTurnEnd: false,
      steps: [],
      text: "",
      notices: [],
      openBlock: null,
    };
    turns.push(created);
    activeBySession.set(sidKey, created);
    return created;
  };

  const appendToOpenBlock = (turn: MutableTraceTurn, line: string): boolean => {
    const ob = turn.openBlock;
    if (!ob) return false;
    if (ob.kind === "text") {
      const next = appendCapped(
        turn.text,
        turn.textTruncated,
        turn.text ? `\n${line}` : line,
        maxTextBytes,
      );
      turn.text = next.text;
      if (next.truncated) turn.textTruncated = true;
      return true;
    }
    if (ob.kind === "reasoning") {
      const last = turn.steps[turn.steps.length - 1];
      if (last?.type === "reasoning") {
        const next = appendCapped(
          last.text,
          last.truncated,
          last.text ? `\n${line}` : line,
          maxReasoningBytes,
        );
        turn.steps[turn.steps.length - 1] = {
          type: "reasoning",
          text: next.text,
          ...(next.truncated ? { truncated: true } : {}),
        };
        return true;
      }
      return false;
    }
    if (ob.kind === "tool_end") {
      const step = turn.steps[ob.stepIdx];
      if (step?.type === "tool") {
        const prevOut = step.output ?? "";
        const nextOut = capPreview(prevOut ? `${prevOut}\n${line}` : line, maxToolPreviewBytes);
        turn.steps[ob.stepIdx] = { ...step, output: nextOut };
        return true;
      }
      return false;
    }
    if (ob.kind === "tool_start") {
      const step = turn.steps[ob.stepIdx];
      if (step?.type === "tool") {
        const prevIn = step.inputPreview ?? "";
        const nextIn = capPreview(prevIn ? `${prevIn}\n${line}` : line, maxToolPreviewBytes);
        turn.steps[ob.stepIdx] = { ...step, inputPreview: nextIn };
        return true;
      }
      return false;
    }
    return false;
  };

  for (const entry of ordered) {
    const meta = entry.meta;
    const msg = entry.message ?? "";
    const rawSid = str(meta?.sessionId);
    const sidKey = rawSid ?? `fallback:${lane}`;
    const metaEvType = str(meta?.evType);

    const isStructured = metaEvType !== undefined;
    const toolStartM =
      !isStructured || metaEvType === "tool_start" ? TOOL_START_RE.exec(msg) : null;
    const toolEndM =
      (!isStructured && !toolStartM) || metaEvType === "tool_end" ? TOOL_END_RE.exec(msg) : null;
    const reasoningM =
      (!isStructured && !toolStartM && !toolEndM) || metaEvType === "reasoning"
        ? REASONING_RE.exec(msg)
        : null;
    const textM =
      (!isStructured && !toolStartM && !toolEndM && !reasoningM) || metaEvType === "text"
        ? TEXT_RE.exec(msg)
        : null;
    const usageM =
      (!isStructured && !toolStartM && !toolEndM && !reasoningM && !textM) ||
      metaEvType === "model_usage"
        ? MODEL_USAGE_RE.exec(msg)
        : null;
    const compactM =
      (!isStructured && !toolStartM && !toolEndM && !reasoningM && !textM && !usageM) ||
      metaEvType === "compacted"
        ? COMPACTED_RE.exec(msg)
        : null;
    const waitM =
      (!isStructured &&
        !toolStartM &&
        !toolEndM &&
        !reasoningM &&
        !textM &&
        !usageM &&
        !compactM) ||
      metaEvType === "provider_wait"
        ? PROVIDER_WAIT_RE.exec(msg)
        : null;
    const turnEndM =
      (!isStructured &&
        !toolStartM &&
        !toolEndM &&
        !reasoningM &&
        !textM &&
        !usageM &&
        !compactM &&
        !waitM) ||
      metaEvType === "turn_end"
        ? TURN_END_RE.exec(msg)
        : null;

    // 1. tool_start (structured or legacy)
    if (toolStartM || metaEvType === "tool_start") {
      if (toolStartM) {
        const turn = getOrCreateTurn(sidKey, rawSid, entry, toolStartM[1]);
        const name = str(meta?.toolName) ?? toolStartM[2] ?? "tool";
        const callId = str(meta?.callId) ?? `trace-tool-${turn.steps.length + 1}`;
        const rawPreview = toolStartM[3];
        const inputPreview =
          rawPreview !== undefined ? capPreview(rawPreview, maxToolPreviewBytes) : undefined;
        const step: ThreadToolCall = {
          type: "tool",
          id: callId,
          name,
          ...(inputPreview !== undefined ? { inputPreview } : {}),
          done: false,
          startedAtMs: entry.atMs,
        };
        turn.steps.push(step);
        turn.openBlock = { kind: "tool_start", callId, stepIdx: turn.steps.length - 1 };
      } else {
        const active = activeBySession.get(sidKey);
        if (active) {
          active.updatedAtMs = Math.max(active.updatedAtMs, entry.atMs);
          appendToOpenBlock(active, msg);
        }
      }
      continue;
    }

    // 2. tool_end (structured or legacy)
    if (toolEndM || metaEvType === "tool_end") {
      if (toolEndM) {
        const turn = getOrCreateTurn(sidKey, rawSid, entry, toolEndM[1]);
        const name = str(meta?.toolName) ?? toolEndM[2] ?? "tool";
        const callId = str(meta?.callId);
        const isError =
          typeof meta?.isError === "boolean"
            ? meta.isError
            : Boolean(toolEndM[3]) || entry.level === "error";
        const output =
          toolEndM[4] !== undefined ? capPreview(toolEndM[4], maxToolPreviewBytes) : "";
        const expDur = num(meta?.durationMs);
        const matchIdx = findMatchingToolIdx(turn.steps, callId, name);
        let stepIdx: number;
        let finalCallId: string;
        if (matchIdx >= 0) {
          const prev = turn.steps[matchIdx] as ThreadToolCall;
          const durationMs =
            expDur !== undefined
              ? Math.max(0, Math.round(expDur))
              : prev.startedAtMs !== undefined
                ? Math.max(0, entry.atMs - prev.startedAtMs)
                : undefined;
          turn.steps[matchIdx] = {
            ...prev,
            name: prev.name || name,
            output,
            error: isError,
            done: true,
            endedAtMs: entry.atMs,
            ...(durationMs !== undefined ? { durationMs } : {}),
          };
          stepIdx = matchIdx;
          finalCallId = prev.id;
        } else {
          finalCallId = callId ?? `trace-orphan-tool-${turn.steps.length + 1}`;
          const durationMs = expDur !== undefined ? Math.max(0, Math.round(expDur)) : undefined;
          turn.steps.push({
            type: "tool",
            id: finalCallId,
            name,
            output,
            error: isError,
            done: true,
            endedAtMs: entry.atMs,
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
          stepIdx = turn.steps.length - 1;
        }
        turn.openBlock = { kind: "tool_end", callId: finalCallId, stepIdx };
      } else {
        const active = activeBySession.get(sidKey);
        if (active) {
          active.updatedAtMs = Math.max(active.updatedAtMs, entry.atMs);
          appendToOpenBlock(active, msg);
        }
      }
      continue;
    }

    // 3. reasoning (structured or legacy)
    if (reasoningM || metaEvType === "reasoning") {
      const turn = getOrCreateTurn(sidKey, rawSid, entry, reasoningM?.[1]);
      if (reasoningM) {
        const chunk = reasoningM[2] ?? "";
        const last = turn.steps[turn.steps.length - 1];
        if (last?.type === "reasoning") {
          const next = appendCapped(last.text, last.truncated, chunk, maxReasoningBytes);
          turn.steps[turn.steps.length - 1] = {
            type: "reasoning",
            text: next.text,
            ...(next.truncated ? { truncated: true } : {}),
          };
        } else {
          const next = appendCapped("", false, chunk, maxReasoningBytes);
          turn.steps.push({
            type: "reasoning",
            text: next.text,
            ...(next.truncated ? { truncated: true } : {}),
          });
        }
        turn.openBlock = { kind: "reasoning" };
      } else {
        const last = turn.steps[turn.steps.length - 1];
        if (last?.type === "reasoning") {
          const next = appendCapped(
            last.text,
            last.truncated,
            last.text ? `\n${msg}` : msg,
            maxReasoningBytes,
          );
          turn.steps[turn.steps.length - 1] = {
            type: "reasoning",
            text: next.text,
            ...(next.truncated ? { truncated: true } : {}),
          };
        } else {
          const next = appendCapped("", false, msg, maxReasoningBytes);
          turn.steps.push({
            type: "reasoning",
            text: next.text,
            ...(next.truncated ? { truncated: true } : {}),
          });
        }
        turn.openBlock = { kind: "reasoning" };
      }
      continue;
    }

    // 4. text (structured or legacy)
    if (textM || metaEvType === "text") {
      const turn = getOrCreateTurn(sidKey, rawSid, entry, textM?.[1]);
      if (textM) {
        const chunk = textM[2] ?? "";
        const sep =
          turn.text &&
          turn.openBlock?.kind !== "text" &&
          !turn.text.endsWith("\n") &&
          !chunk.startsWith("\n")
            ? "\n"
            : "";
        const next = appendCapped(turn.text, turn.textTruncated, `${sep}${chunk}`, maxTextBytes);
        turn.text = next.text;
        if (next.truncated) turn.textTruncated = true;
      } else {
        const next = appendCapped(
          turn.text,
          turn.textTruncated,
          turn.text ? `\n${msg}` : msg,
          maxTextBytes,
        );
        turn.text = next.text;
        if (next.truncated) turn.textTruncated = true;
      }
      turn.openBlock = { kind: "text" };
      continue;
    }

    // 5. model_usage (structured or legacy)
    if (usageM || metaEvType === "model_usage") {
      const inc = parseUsageFromEntry(meta, msg);
      if (inc) {
        const turn = getOrCreateTurn(sidKey, rawSid, entry, usageM?.[1]);
        turn.usage = mergeUsage(turn.usage, inc);
        turn.openBlock = null;
      }
      continue;
    }

    // 6. compacted
    if (compactM || metaEvType === "compacted") {
      const turn = getOrCreateTurn(sidKey, rawSid, entry, compactM?.[1]);
      const before = num(meta?.tokensBefore) ?? (compactM?.[2] ? Number(compactM[2]) : undefined);
      const after =
        num(meta?.tokensAfter) ??
        (compactM?.[3] && compactM[3] !== "?" ? Number(compactM[3]) : undefined);
      const sum = compactM?.[4]?.trim();
      const text = `Context compacted${before !== undefined && after !== undefined ? ` (${before} → ${after} tokens)` : ""}${sum ? `: ${sum}` : ""}`;
      turn.notices.push({
        id: `trace-notice-${turn.turnOrdinal}-${turn.notices.length + 1}`,
        kind: "compacted",
        text: capPreview(text, maxToolPreviewBytes),
        atMs: entry.atMs,
        tone: "none",
        eventType: "compacted",
      });
      turn.openBlock = null;
      continue;
    }

    // 7. provider_wait
    if (waitM || metaEvType === "provider_wait") {
      const turn = getOrCreateTurn(sidKey, rawSid, entry, waitM?.[1]);
      const body = waitM?.[2]?.trim() ?? "";
      const untilM = UNTIL_RE.exec(body);
      const untilIso = str(meta?.untilIso) ?? str(untilM?.[1]);
      const reason =
        str(meta?.reason) ?? (untilM ? body.slice(0, untilM.index).trim() : body) ?? "rate limit";
      const text = `Waiting on provider (${reason || "rate limit"})${untilIso ? ` until ${untilIso}` : ""}`;
      turn.notices.push({
        id: `trace-notice-${turn.turnOrdinal}-${turn.notices.length + 1}`,
        kind: "provider_wait",
        text: capPreview(text, maxToolPreviewBytes),
        atMs: entry.atMs,
        ...(untilIso ? { untilIso } : {}),
        tone: "needs",
        eventType: "provider_wait",
      });
      turn.openBlock = null;
      continue;
    }

    // 8. turn_end (splits legacy colliding sessions into distinct turns!)
    if (turnEndM || metaEvType === "turn_end") {
      const turn = getOrCreateTurn(sidKey, rawSid, entry, turnEndM?.[1]);
      const stopReason = str(meta?.stopReason) ?? str(turnEndM?.[2]) ?? "end_turn";
      const errText = str(meta?.error) ?? str(turnEndM?.[3]);
      const status: ThreadTurnStatus =
        stopReason === "cancelled" ? "cancelled" : stopReason === "error" ? "error" : "done";
      turn.status = status;
      turn.stopReason = stopReason;
      if (errText) turn.error = errText;
      turn.endedAtMs = entry.atMs;
      turn.updatedAtMs = Math.max(turn.updatedAtMs, entry.atMs);
      turn.steps = [...closeOpenTools(turn.steps, entry.atMs)];
      turn.hasTurnEnd = true;
      turn.openBlock = null;
      activeBySession.delete(sidKey);
      continue;
    }

    // 9. Legacy flat-line continuation (no [role...] header and no meta.evType)
    const active = activeBySession.get(sidKey);
    if (active && active.openBlock !== null) {
      active.updatedAtMs = Math.max(active.updatedAtMs, entry.atMs);
      appendToOpenBlock(active, msg);
    }
  }

  const out: ThreadTurn[] = [];
  for (const t of turns) {
    if (t.steps.length === 0 && !t.text && t.notices.length === 0 && !t.usage && !t.hasTurnEnd) {
      continue;
    }
    const status: ThreadTurnStatus = t.hasTurnEnd ? t.status : "interrupted";
    const endedAtMs = t.endedAtMs ?? t.updatedAtMs;
    const steps = t.hasTurnEnd ? t.steps : closeOpenTools(t.steps, endedAtMs);
    out.push({
      id: `trace:${lane}:${t.sessionId ?? "anon"}:${t.turnOrdinal}:${t.startedAtMs}`,
      kind: "agent",
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      actor: t.actor,
      laneKey: t.laneKey,
      role: t.role,
      ...(t.laneId ? { laneId: t.laneId } : {}),
      ...(t.attemptId ? { attemptId: t.attemptId } : {}),
      source: "trace",
      startedAtMs: t.startedAtMs,
      updatedAtMs: t.updatedAtMs,
      endedAtMs,
      status,
      steps,
      text: t.text,
      ...(t.textTruncated ? { textTruncated: true } : {}),
      ...(t.usage ? { usage: t.usage } : {}),
      ...(t.stopReason ? { stopReason: t.stopReason } : {}),
      ...(t.error ? { error: t.error } : {}),
      notices: t.notices,
    });
  }

  return out;
}
