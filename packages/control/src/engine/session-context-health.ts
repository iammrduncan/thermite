import type * as P from "@thermite/core/plugin";
import { resolveModelFamilyMetadata } from "@thermite/core/providers";

export type SessionRotateReason =
  | "compaction_thrash"
  | "compaction_ineffective"
  | "context_saturated";

export type SessionContextHealthSnapshot = Readonly<{
  contextWindow: number | null;
  compactions: number;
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
}>;

/**
 * Post-compaction `agent` input tokens above this fraction of the model's context window
 * (with `< 20%` reduction vs. the compaction call's input) indicate that native compaction
 * failed to shrink the retained prompt below the compaction threshold.
 */
export const COMPACTION_INEFFECTIVE_WINDOW_RATIO = 0.65;
export const COMPACTION_INEFFECTIVE_RETAIN_RATIO = 0.8;
export const UNKNOWN_WINDOW_COMPACTION_MIN_TOKENS = 100_000;
export const UNKNOWN_WINDOW_COMPACTION_RETAIN_RATIO = 0.85;
/**
 * Rotate a persistent worker session cleanly after a turn if live agent input tokens reach
 * 85% of the model's context window (preventing unbounded append-only compaction growth).
 */
export const CONTEXT_SATURATED_WINDOW_RATIO = 0.85;

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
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
 * Detects native compaction thrash loops (where `<compacted_conversation>` stays bloated
 * above the compaction threshold and busts prompt cache every turn) and context saturation,
 * signaling either an immediate mid-turn clean handoff (`shouldCancelMidTurn`) or end-of-turn
 * session rotation (`shouldRotateSession`).
 */
export function createSessionContextTracker(opts: SessionContextTrackerOptions) {
  const contextWindow = resolveEffectiveContextWindow(opts);
  let compactions = 0;
  let pendingCompactionUsage = false;
  let lastCompactionTokensIn: number | null = null;
  let postCompactionAgentTokensIn: number | null = null;
  let maxAgentTokensIn = 0;
  let lastAgentTokensIn: number | null = null;
  let compactionIneffective = false;
  let sawIneffectivePostCompactionAgent = false;
  let shouldCancelMidTurn = false;

  const isIneffectiveAfterCompaction = (agentTokensIn: number): boolean => {
    if (contextWindow !== null) {
      const overFloor =
        agentTokensIn >= Math.round(contextWindow * COMPACTION_INEFFECTIVE_WINDOW_RATIO);
      if (!overFloor) return false;
      if (lastCompactionTokensIn === null) return true;
      return (
        agentTokensIn >= Math.round(lastCompactionTokensIn * COMPACTION_INEFFECTIVE_RETAIN_RATIO)
      );
    }
    return (
      lastCompactionTokensIn !== null &&
      lastCompactionTokensIn >= UNKNOWN_WINDOW_COMPACTION_MIN_TOKENS &&
      agentTokensIn >= Math.round(lastCompactionTokensIn * UNKNOWN_WINDOW_COMPACTION_RETAIN_RATIO)
    );
  };

  const recordCompaction = (tokensBefore: number | null) => {
    compactions += 1;
    if (tokensBefore !== null) {
      lastCompactionTokensIn = tokensBefore;
    }
    if (sawIneffectivePostCompactionAgent) {
      shouldCancelMidTurn = true;
    } else if (
      compactions >= 3 &&
      maxAgentTokensIn >=
        (contextWindow !== null
          ? Math.round(contextWindow * COMPACTION_INEFFECTIVE_WINDOW_RATIO)
          : UNKNOWN_WINDOW_COMPACTION_MIN_TOKENS)
    ) {
      shouldCancelMidTurn = true;
    }
  };

  const snapshot = (): SessionContextHealthSnapshot => {
    const contextSaturated =
      contextWindow !== null &&
      lastAgentTokensIn !== null &&
      lastAgentTokensIn >= Math.round(contextWindow * CONTEXT_SATURATED_WINDOW_RATIO);
    const rotateReason: SessionRotateReason | null = shouldCancelMidTurn
      ? "compaction_thrash"
      : compactionIneffective
        ? "compaction_ineffective"
        : contextSaturated
          ? "context_saturated"
          : null;
    return {
      contextWindow,
      compactions,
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
        if (before !== null) lastCompactionTokensIn = before;
      }
      pendingCompactionUsage = false;
    }
    return snapshot();
  };

  return { observe, snapshot };
}
