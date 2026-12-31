import type * as P from "@thermite/core/plugin";
import { resolveModelFamilyMetadata } from "@thermite/core/providers";

export type SessionRotateReason =
  "compaction_thrash" | "compaction_ineffective" | "context_saturated" | "tool_loop";

export type PriorSessionCompactionState = Readonly<{
  compactions: number;
  consecutiveCompactingTurns: number;
}>;

export type SessionContextHealthSnapshot = Readonly<{
  contextWindow: number | null;
  compactions: number;
  sessionCompactions: number;
  consecutiveCompactingTurns: number;
  lastCompactionTokensIn: number | null;
  postCompactionAgentTokensIn: number | null;
  maxAgentTokensIn: number;
  lastAgentTokensIn: number | null;
  compactionIneffective: boolean;
  contextSaturated: boolean;
  shouldCancelMidTurn: boolean;
  shouldRotateSession: boolean;
  rotateReason: SessionRotateReason | null;
}>;

export type SessionContextTrackerOptions = Readonly<{
  contextWindow?: number;
  modelId?: string;
  priorSession?: PriorSessionCompactionState;
}>;

/**
 * Post-compaction `agent` input tokens retaining `>= 80%` of a compaction call of at least
 * `32,000` tokens indicate that native compaction failed to shrink the retained prompt
 * (decoupled from catalog `contextWindow` floors when providers compact earlier).
 */
export const COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS = 32_000;
export const COMPACTION_INEFFECTIVE_WINDOW_RATIO = 0.65;
export const COMPACTION_INEFFECTIVE_RETAIN_RATIO = 0.8;
export const UNKNOWN_WINDOW_COMPACTION_MIN_TOKENS = 100_000;
export const UNKNOWN_WINDOW_COMPACTION_RETAIN_RATIO = 0.85;
/**
 * Rotate a persistent worker session cleanly after a turn if live agent input tokens reach
 * 85% of the model's context window (preventing unbounded append-only compaction growth).
 */
export const CONTEXT_SATURATED_WINDOW_RATIO = 0.85;

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_files",
  "search_files",
  "list_attempts",
  "read_attempt_diff",
  "read_attempt_logs",
  "list_ideas",
  "kb_search",
  "kb_read",
  "read_tool_output",
]);

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function normalizeToolPreview(preview: string): { normalized: string; parsed: unknown } {
  try {
    const parsed: unknown = JSON.parse(preview);
    return { normalized: stableJson(parsed), parsed };
  } catch {
    return { normalized: preview.trim(), parsed: undefined };
  }
}

function isReadOnlyBashParsed(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const cmd = (parsed as Record<string, unknown>).command;
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  return !cmd.includes("chmod") && !cmd.includes(">");
}

export function resolveEffectiveContextWindow(opts: SessionContextTrackerOptions): number | null {
  const explicit = positiveInt(opts.contextWindow);
  if (explicit !== null) return explicit;
  if (opts.modelId) {
    const family = resolveModelFamilyMetadata(opts.modelId);
    const famWin = positiveInt(family?.contextWindow);
    if (famWin !== null) return famWin;
  }
  return null;
}

/**
 * Stateful per-turn observer for persistent worker LLM sessions (`resume: true`).
 * Detects native compaction thrash loops (both single-turn and across turns on the same
 * `sessionGen`), context saturation, and same-turn repeated read-only tool loops, signaling
 * either an immediate mid-turn clean handoff (`shouldCancelMidTurn`) or end-of-turn session
 * rotation (`shouldRotateSession`).
 */
export function createSessionContextTracker(opts: SessionContextTrackerOptions) {
  const contextWindow = resolveEffectiveContextWindow(opts);
  const priorCompactions = nonNegInt(opts.priorSession?.compactions);
  const priorConsecutive = nonNegInt(opts.priorSession?.consecutiveCompactingTurns);
  let compactions = 0;
  let pendingCompactionUsage = false;
  let lastCompactionTokensIn: number | null = null;
  let postCompactionAgentTokensIn: number | null = null;
  let maxAgentTokensIn = 0;
  let lastAgentTokensIn: number | null = null;
  let compactionIneffective = false;
  let sawIneffectivePostCompactionAgent = false;
  let shouldCancelMidTurn = false;
  let cancelReason: "compaction_thrash" | "tool_loop" | null = null;
  const readOnlyCounts = new Map<string, { count: number; firstCompactions: number }>();

  const isIneffectiveAfterCompaction = (agentTokensIn: number): boolean => {
    if (lastCompactionTokensIn !== null) {
      if (lastCompactionTokensIn < COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS) return false;
      return (
        agentTokensIn >= Math.round(lastCompactionTokensIn * COMPACTION_INEFFECTIVE_RETAIN_RATIO)
      );
    }
    if (contextWindow !== null) {
      return agentTokensIn >= Math.round(contextWindow * COMPACTION_INEFFECTIVE_WINDOW_RATIO);
    }
    return false;
  };

  const maybeCancelOnCompactionThreshold = () => {
    const totalSessionCompactions = priorCompactions + compactions;
    const effectiveTokens = lastCompactionTokensIn ?? maxAgentTokensIn;
    if (
      sawIneffectivePostCompactionAgent ||
      ((compactions >= 3 || totalSessionCompactions >= 3) &&
        effectiveTokens >= COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS)
    ) {
      shouldCancelMidTurn = true;
      cancelReason ??= "compaction_thrash";
    }
  };

  const recordCompaction = (tokensBefore: number | null) => {
    compactions += 1;
    if (tokensBefore !== null) {
      lastCompactionTokensIn = tokensBefore;
    }
    maybeCancelOnCompactionThreshold();
  };

  const observeToolStart = (name: string, inputPreview?: string) => {
    let normalized: string;
    if (name === "bash") {
      if (!inputPreview || inputPreview.endsWith("…")) {
        readOnlyCounts.clear();
        return;
      }
      const res = normalizeToolPreview(inputPreview);
      if (!isReadOnlyBashParsed(res.parsed)) {
        readOnlyCounts.clear();
        return;
      }
      normalized = res.normalized;
    } else if (!READ_ONLY_TOOLS.has(name)) {
      readOnlyCounts.clear();
      return;
    } else {
      if (!inputPreview || inputPreview.endsWith("…")) return;
      normalized = normalizeToolPreview(inputPreview).normalized;
    }
    const key = `${name}\0${normalized}`;
    const prev = readOnlyCounts.get(key);
    const next = prev
      ? { count: prev.count + 1, firstCompactions: prev.firstCompactions }
      : { count: 1, firstCompactions: compactions };
    readOnlyCounts.set(key, next);
    if (next.count >= 4 || (next.count >= 2 && compactions > next.firstCompactions)) {
      shouldCancelMidTurn = true;
      cancelReason ??= "tool_loop";
    }
  };

  const snapshot = (): SessionContextHealthSnapshot => {
    const sessionCompactions = priorCompactions + compactions;
    const consecutiveCompactingTurns = compactions > 0 ? priorConsecutive + 1 : 0;
    const crossTurnThrash = consecutiveCompactingTurns >= 2 || sessionCompactions >= 3;
    const contextSaturated =
      contextWindow !== null &&
      lastAgentTokensIn !== null &&
      lastAgentTokensIn >= Math.round(contextWindow * CONTEXT_SATURATED_WINDOW_RATIO);
    const rotateReason: SessionRotateReason | null = shouldCancelMidTurn
      ? (cancelReason ?? "compaction_thrash")
      : crossTurnThrash
        ? "compaction_thrash"
        : compactionIneffective
          ? "compaction_ineffective"
          : contextSaturated
            ? "context_saturated"
            : null;
    return {
      contextWindow,
      compactions,
      sessionCompactions,
      consecutiveCompactingTurns,
      lastCompactionTokensIn,
      postCompactionAgentTokensIn,
      maxAgentTokensIn,
      lastAgentTokensIn,
      compactionIneffective,
      contextSaturated,
      shouldCancelMidTurn,
      shouldRotateSession: rotateReason !== null,
      rotateReason,
    };
  };

  const observe = (ev: P.HarnessEvent): SessionContextHealthSnapshot => {
    if (ev.type === "model_usage") {
      const purpose = ev.usage.purpose ?? "agent";
      const tokensIn = positiveInt(ev.usage.tokensIn);
      if (purpose === "compaction") {
        pendingCompactionUsage = true;
        recordCompaction(tokensIn);
      } else if (purpose === "agent" && tokensIn !== null) {
        lastAgentTokensIn = tokensIn;
        if (tokensIn > maxAgentTokensIn) maxAgentTokensIn = tokensIn;
        if (compactions > 0) {
          postCompactionAgentTokensIn = tokensIn;
          if (isIneffectiveAfterCompaction(tokensIn)) {
            compactionIneffective = true;
            sawIneffectivePostCompactionAgent = true;
          } else {
            compactionIneffective = false;
            sawIneffectivePostCompactionAgent = false;
          }
        }
      }
    } else if (ev.type === "compacted") {
      if (!pendingCompactionUsage) {
        recordCompaction(positiveInt(ev.tokensBefore));
      } else if (lastCompactionTokensIn === null) {
        const before = positiveInt(ev.tokensBefore);
        if (before !== null) {
          lastCompactionTokensIn = before;
          maybeCancelOnCompactionThreshold();
        }
      }
      pendingCompactionUsage = false;
    } else if (ev.type === "tool_start") {
      observeToolStart(ev.name, ev.inputPreview);
    }
    return snapshot();
  };

  return { observe, snapshot };
}
