import { z } from "zod";

export const PRICING_SETTING_KEY = "pricing" as const;

export const PricingSettingsSchema = z.object({
  modelSubscriptionCostWithApiPricing: z.boolean().default(true),
});
export type PricingSettings = z.output<typeof PricingSettingsSchema>;

export const PricingSettingsPatchSchema = z
  .object({
    modelSubscriptionCostWithApiPricing: z.boolean().optional(),
  })
  .strict();
export type PricingSettingsPatch = z.output<typeof PricingSettingsPatchSchema>;

export const DEFAULT_PRICING_SETTINGS: PricingSettings = Object.freeze({
  modelSubscriptionCostWithApiPricing: true,
});

export function resolvePricingSettings(raw?: unknown): PricingSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_PRICING_SETTINGS;
  }
  const rec = raw as Record<string, unknown>;
  const flag = rec.modelSubscriptionCostWithApiPricing;
  return {
    modelSubscriptionCostWithApiPricing: typeof flag === "boolean" ? flag : true,
  };
}

export const SUBSCRIPTION_AUTH_KINDS = [
  "chatgpt_plan",
  "grok_plan",
  "claude_subscription",
] as const;
export type SubscriptionAuthKind = (typeof SUBSCRIPTION_AUTH_KINDS)[number];

export const SUBSCRIPTION_PROVIDER_KINDS = ["openai-chatgpt", "grok"] as const;

const SUBSCRIPTION_AUTH_KIND_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_AUTH_KINDS);
const SUBSCRIPTION_PROVIDER_KIND_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_PROVIDER_KINDS);

export function isSubscriptionPlanProvider(
  info: Readonly<{
    authKind?: string | null;
    apiShape?: string | null;
    providerKind?: string | null;
  }>,
): boolean {
  if (typeof info.authKind === "string" && SUBSCRIPTION_AUTH_KIND_SET.has(info.authKind)) {
    return true;
  }
  if (info.apiShape === "plan") {
    return true;
  }
  if (
    typeof info.providerKind === "string" &&
    SUBSCRIPTION_PROVIDER_KIND_SET.has(info.providerKind)
  ) {
    return true;
  }
  return false;
}

export type ModelApiPricing = Readonly<{
  /** Canonical lowercase model identifier (exact or delimiter-bounded prefix). */
  id: string;
  /** Additional lowercase exact/prefix aliases matched against the same rates. */
  aliases?: readonly string[];
  /** Standard public API price in USD per 1M uncached input tokens. */
  inputPer1M: number;
  /** Public API price in USD per 1M cached input (cache read) tokens. */
  cachedInputPer1M: number;
  /** Optional public API price in USD per 1M cache write tokens (defaults to `inputPer1M`). */
  cacheWritePer1M?: number;
  /** Standard public API price in USD per 1M output tokens (includes reasoning tokens). */
  outputPer1M: number;
  /** Optional prompt-token threshold above which long-context multipliers apply to the call. */
  longContextThresholdTokens?: number;
  /** Input / cache multiplier when `tokensIn > longContextThresholdTokens`. */
  longInputMultiplier?: number;
  /** Output multiplier when `tokensIn > longContextThresholdTokens`. */
  longOutputMultiplier?: number;
}>;

const OPENAI_LONG_CTX = Object.freeze({
  longContextThresholdTokens: 272_000,
  longInputMultiplier: 2,
  longOutputMultiplier: 1.5,
});

const XAI_LONG_CTX = Object.freeze({
  longContextThresholdTokens: 200_000,
  longInputMultiplier: 2,
  longOutputMultiplier: 2,
});

/**
 * Bundled public API list pricing (USD per 1M tokens) used to model subscription-plan token
 * consumption (e.g. OpenAI API rates for ChatGPT/Codex subscription usage, xAI API rates for Grok
 * Plan, and Anthropic API rates for Claude subscription).
 *
 * Ordered with more specific model IDs ahead of shorter prefixes.
 */
export const API_MODEL_PRICING_TABLE: readonly ModelApiPricing[] = Object.freeze([
  // OpenAI GPT-6 / Codex generation (standard short context <= 272k; long-context 2x in / 1.5x out)
  Object.freeze({
    id: "gpt-6.3-astra",
    inputPer1M: 8.0,
    cachedInputPer1M: 0.4,
    outputPer1M: 40.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-6.2-astra",
    inputPer1M: 8.0,
    cachedInputPer1M: 0.4,
    outputPer1M: 40.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-6-astra",
    aliases: ["gpt-6.0-astra", "gpt-6.1-astra"],
    inputPer1M: 10.0,
    cachedInputPer1M: 1.0,
    outputPer1M: 50.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-6.2-sol",
    aliases: ["gpt-6.1-sol", "gpt-6-sol", "gpt-6.0-sol"],
    inputPer1M: 2.0,
    cachedInputPer1M: 0.1,
    outputPer1M: 10.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-6.1-terra",
    aliases: ["gpt-6.2-terra", "gpt-6-terra", "gpt-6.0-terra"],
    inputPer1M: 1.0,
    cachedInputPer1M: 0.05,
    outputPer1M: 5.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-6-luna",
    aliases: ["gpt-6.0-luna", "gpt-6.1-luna", "gpt-6.2-luna"],
    inputPer1M: 0.1,
    cachedInputPer1M: 0.01,
    outputPer1M: 0.5,
    ...OPENAI_LONG_CTX,
  }),

  // OpenAI GPT-5.x / Codex generation
  Object.freeze({
    id: "gpt-5.6-sol",
    inputPer1M: 5.0,
    cachedInputPer1M: 0.5,
    outputPer1M: 30.0,
  }),
  Object.freeze({
    id: "gpt-5.6-luna",
    inputPer1M: 0.2,
    cachedInputPer1M: 0.02,
    outputPer1M: 1.2,
  }),
  Object.freeze({
    id: "gpt-5.4",
    aliases: ["gpt-5.4-codex"],
    inputPer1M: 2.5,
    cachedInputPer1M: 0.25,
    outputPer1M: 15.0,
    ...OPENAI_LONG_CTX,
  }),
  Object.freeze({
    id: "gpt-5.3-codex",
    aliases: ["gpt-5.3"],
    inputPer1M: 1.75,
    cachedInputPer1M: 0.175,
    outputPer1M: 14.0,
  }),
  Object.freeze({
    id: "gpt-5.2-codex",
    aliases: ["gpt-5.2"],
    inputPer1M: 1.75,
    cachedInputPer1M: 0.175,
    outputPer1M: 14.0,
  }),
  Object.freeze({
    id: "gpt-5.1-codex-mini",
    aliases: ["gpt-5-codex-mini", "gpt-5-mini"],
    inputPer1M: 0.25,
    cachedInputPer1M: 0.025,
    outputPer1M: 2.0,
  }),
  Object.freeze({
    id: "gpt-5.1-codex",
    aliases: ["gpt-5.1", "gpt-5-codex"],
    inputPer1M: 1.25,
    cachedInputPer1M: 0.125,
    outputPer1M: 10.0,
  }),
  Object.freeze({
    id: "gpt-5-pro",
    inputPer1M: 15.0,
    cachedInputPer1M: 15.0,
    outputPer1M: 120.0,
  }),
  Object.freeze({
    id: "gpt-5-nano",
    inputPer1M: 0.05,
    cachedInputPer1M: 0.005,
    outputPer1M: 0.4,
  }),
  Object.freeze({
    id: "gpt-5",
    inputPer1M: 1.25,
    cachedInputPer1M: 0.125,
    outputPer1M: 10.0,
  }),

  // OpenAI GPT-4.1 / GPT-4o / o-series
  Object.freeze({
    id: "gpt-4.1-nano",
    inputPer1M: 0.1,
    cachedInputPer1M: 0.025,
    outputPer1M: 0.4,
  }),
  Object.freeze({
    id: "gpt-4.1-mini",
    inputPer1M: 0.4,
    cachedInputPer1M: 0.1,
    outputPer1M: 1.6,
  }),
  Object.freeze({
    id: "gpt-4.1",
    inputPer1M: 2.0,
    cachedInputPer1M: 0.5,
    outputPer1M: 8.0,
  }),
  Object.freeze({
    id: "gpt-4o-mini",
    inputPer1M: 0.15,
    cachedInputPer1M: 0.075,
    outputPer1M: 0.6,
  }),
  Object.freeze({
    id: "gpt-4o",
    inputPer1M: 2.5,
    cachedInputPer1M: 1.25,
    outputPer1M: 10.0,
  }),
  Object.freeze({
    id: "o4-mini",
    inputPer1M: 1.1,
    cachedInputPer1M: 0.275,
    outputPer1M: 4.4,
  }),
  Object.freeze({
    id: "o3-mini",
    inputPer1M: 1.1,
    cachedInputPer1M: 0.55,
    outputPer1M: 4.4,
  }),
  Object.freeze({
    id: "o3",
    inputPer1M: 2.0,
    cachedInputPer1M: 0.5,
    outputPer1M: 8.0,
  }),

  // xAI Grok API (for Grok Plan)
  Object.freeze({
    id: "grok-4.7",
    aliases: ["grok-4.6"],
    inputPer1M: 2.0,
    cachedInputPer1M: 0.5,
    outputPer1M: 6.0,
    ...XAI_LONG_CTX,
  }),
  Object.freeze({
    id: "grok-4.3",
    aliases: ["grok-4.20"],
    inputPer1M: 1.25,
    cachedInputPer1M: 0.2,
    outputPer1M: 2.5,
    ...XAI_LONG_CTX,
  }),
  Object.freeze({
    id: "grok-4",
    inputPer1M: 3.0,
    cachedInputPer1M: 0.75,
    outputPer1M: 15.0,
  }),
  Object.freeze({
    id: "grok-3-mini",
    inputPer1M: 0.3,
    cachedInputPer1M: 0.075,
    outputPer1M: 0.5,
  }),
  Object.freeze({
    id: "grok-3",
    inputPer1M: 3.0,
    cachedInputPer1M: 0.75,
    outputPer1M: 15.0,
  }),

  // Anthropic Claude API (for Claude subscription)
  Object.freeze({
    id: "claude-opus-5-6",
    aliases: ["claude-opus-5.6", "claude-opus-5-5", "claude-opus-5.5"],
    inputPer1M: 4.0,
    cachedInputPer1M: 0.2,
    cacheWritePer1M: 5.0,
    outputPer1M: 20.0,
  }),
  Object.freeze({
    id: "claude-sonnet-5-6",
    aliases: ["claude-sonnet-5.6", "claude-sonnet-5-5", "claude-sonnet-5.5"],
    inputPer1M: 2.0,
    cachedInputPer1M: 0.1,
    cacheWritePer1M: 2.5,
    outputPer1M: 10.0,
  }),
  Object.freeze({
    id: "claude-haiku-5-5",
    aliases: ["claude-haiku-5.5"],
    inputPer1M: 0.1,
    cachedInputPer1M: 0.01,
    cacheWritePer1M: 0.125,
    outputPer1M: 0.5,
  }),
  Object.freeze({
    id: "claude-opus-4-6",
    aliases: ["claude-opus-4.6", "claude-opus-4-5", "claude-opus-4.5"],
    inputPer1M: 5.0,
    cachedInputPer1M: 0.5,
    cacheWritePer1M: 6.25,
    outputPer1M: 25.0,
  }),
  Object.freeze({
    id: "claude-opus-4-1",
    aliases: ["claude-opus-4.1", "claude-opus-4"],
    inputPer1M: 15.0,
    cachedInputPer1M: 1.5,
    cacheWritePer1M: 18.75,
    outputPer1M: 75.0,
  }),
  Object.freeze({
    id: "claude-sonnet-4-6",
    aliases: ["claude-sonnet-4.6", "claude-sonnet-4-5", "claude-sonnet-4.5", "claude-sonnet-4"],
    inputPer1M: 3.0,
    cachedInputPer1M: 0.3,
    cacheWritePer1M: 3.75,
    outputPer1M: 15.0,
  }),
  Object.freeze({
    id: "claude-haiku-4-5",
    aliases: ["claude-haiku-4.5"],
    inputPer1M: 1.0,
    cachedInputPer1M: 0.1,
    cacheWritePer1M: 1.25,
    outputPer1M: 5.0,
  }),
]);

export type PricingKeyEntry = Readonly<{ key: string; pricing: ModelApiPricing }>;

/**
 * Flattened lookup list of every canonical model key & alias sorted longest-first so prefix
 * matching never lets a shorter prefix (e.g. `gpt-5`) shadow a longer key (e.g. `gpt-5-mini`).
 */
export const SORTED_API_MODEL_PRICING_KEYS: readonly PricingKeyEntry[] = Object.freeze(
  API_MODEL_PRICING_TABLE.flatMap((pricing) => [
    { key: pricing.id, pricing },
    ...(pricing.aliases ?? []).map((key) => ({ key, pricing })),
  ]).sort((a, b) => b.key.length - a.key.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
);

const EXACT_PRICING_MAP: ReadonlyMap<string, ModelApiPricing> = new Map(
  SORTED_API_MODEL_PRICING_KEYS.map((e) => [e.key, e.pricing]),
);

export const GPT6_FAMILY_TIER_PRICING: Readonly<Record<string, ModelApiPricing>> = Object.freeze({
  astra: API_MODEL_PRICING_TABLE.find((p) => p.id === "gpt-6.3-astra") as ModelApiPricing,
  sol: API_MODEL_PRICING_TABLE.find((p) => p.id === "gpt-6.2-sol") as ModelApiPricing,
  terra: API_MODEL_PRICING_TABLE.find((p) => p.id === "gpt-6.1-terra") as ModelApiPricing,
  luna: API_MODEL_PRICING_TABLE.find((p) => p.id === "gpt-6-luna") as ModelApiPricing,
});

const DATE_SNAPSHOT_SUFFIX_RE = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;
const GPT6_FAMILY_RE = /^gpt-6(?:\.\d+)?-(astra|sol|terra|luna)(?:$|-)/;

export function normalizePricingModelId(modelId: string): string {
  let norm = modelId.trim().toLowerCase();
  const slashIdx = norm.lastIndexOf("/");
  if (slashIdx >= 0) {
    norm = norm.slice(slashIdx + 1);
  }
  const atIdx = norm.indexOf("@");
  if (atIdx >= 0) {
    norm = norm.slice(0, atIdx);
  }
  const colonIdx = norm.indexOf(":");
  if (colonIdx >= 0) {
    norm = norm.slice(0, colonIdx);
  }
  return norm.trim();
}

export function lookupApiModelPricing(modelId?: string | null): ModelApiPricing | null {
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  const norm = normalizePricingModelId(modelId);
  if (!norm) return null;

  const exact = EXACT_PRICING_MAP.get(norm);
  if (exact) return exact;

  const withoutDate = norm.replace(DATE_SNAPSHOT_SUFFIX_RE, "");
  if (withoutDate !== norm) {
    const exactNoDate = EXACT_PRICING_MAP.get(withoutDate);
    if (exactNoDate) return exactNoDate;
  }

  for (const { key, pricing } of SORTED_API_MODEL_PRICING_KEYS) {
    if (norm.startsWith(key)) {
      const nextCh = norm[key.length];
      if (nextCh === undefined || nextCh === "-" || nextCh === "." || nextCh === "_") {
        return pricing;
      }
    }
  }

  const gpt6Match = GPT6_FAMILY_RE.exec(norm);
  if (gpt6Match?.[1]) {
    return GPT6_FAMILY_TIER_PRICING[gpt6Match[1]] ?? null;
  }

  return null;
}

export type ModelTokenUsageForPricing = Readonly<{
  tokensIn?: number | null;
  tokensOut?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  /** Apply single-request long-context multipliers when `tokensIn > longContextThresholdTokens` (defaults to `true`). Set `false` for multi-call aggregate totals. */
  applyLongContext?: boolean;
}>;

function nonNegTokens(v?: number | null): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function finiteNonNegCost(v?: number | null): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Computes USD cost for one model call from its token counts and public API rate card.
 * `tokensIn` is treated as total input tokens (including cached reads and cache writes, matching
 * OpenAI/Codex and Thermite's normalized `sse-usage` totals), and `tokensOut` includes reasoning
 * tokens.
 */
export function calculateModelCostUsd(
  pricing: ModelApiPricing,
  usage: ModelTokenUsageForPricing,
): number {
  const tokensIn = nonNegTokens(usage.tokensIn);
  const tokensOut = nonNegTokens(usage.tokensOut);
  const cachedRead = Math.min(nonNegTokens(usage.cacheReadTokens), tokensIn);
  const cacheWrite = Math.min(
    nonNegTokens(usage.cacheWriteTokens),
    Math.max(0, tokensIn - cachedRead),
  );
  const uncachedIn = Math.max(0, tokensIn - cachedRead - cacheWrite);

  const isLongContext =
    usage.applyLongContext !== false &&
    pricing.longContextThresholdTokens !== undefined &&
    tokensIn > pricing.longContextThresholdTokens;
  const inMult = isLongContext ? (pricing.longInputMultiplier ?? 1) : 1;
  const outMult = isLongContext ? (pricing.longOutputMultiplier ?? 1) : 1;

  const writePer1M = pricing.cacheWritePer1M ?? pricing.inputPer1M;
  const inputUsd =
    ((uncachedIn * pricing.inputPer1M +
      cachedRead * pricing.cachedInputPer1M +
      cacheWrite * writePer1M) *
      inMult) /
    1_000_000;
  const outputUsd = (tokensOut * pricing.outputPer1M * outMult) / 1_000_000;
  return Math.round((inputUsd + outputUsd) * 1e8) / 1e8;
}

/**
 * Estimates USD cost for one model call using the bundled API rate card.
 * Returns `null` when the model has no known API rate card or when zero tokens were consumed.
 */
export function estimateApiModelCostUsd(
  modelId: string | null | undefined,
  usage: ModelTokenUsageForPricing,
): number | null {
  const pricing = lookupApiModelPricing(modelId);
  if (!pricing) return null;
  const totalTok = nonNegTokens(usage.tokensIn) + nonNegTokens(usage.tokensOut);
  if (totalTok <= 0) return null;
  return calculateModelCostUsd(pricing, usage);
}

export type ResolveEffectiveModelCostInput = Readonly<{
  reportedCostUsd?: number | null;
  modelId?: string | null;
  authKind?: string | null;
  apiShape?: string | null;
  providerKind?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  modelSubscriptionCostWithApiPricing: boolean;
}>;

/**
 * Single source of truth for resolving effective USD cost across live harness events, persisted
 * `thermite_llm_requests`, Explorer views, and run/attempt summaries.
 */
export function resolveEffectiveModelCostUsd(input: ResolveEffectiveModelCostInput): number | null {
  const isSub = isSubscriptionPlanProvider({
    authKind: input.authKind,
    apiShape: input.apiShape,
    providerKind: input.providerKind,
  });
  const reported = finiteNonNegCost(input.reportedCostUsd);
  if (isSub) {
    if (!input.modelSubscriptionCostWithApiPricing) return null;
    const modeled = estimateApiModelCostUsd(input.modelId, {
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
    });
    return modeled ?? (reported !== null && reported > 0 ? reported : null);
  }
  if (reported !== null) return reported;
  if (input.authKind === "local_http") return 0;
  return null;
}
