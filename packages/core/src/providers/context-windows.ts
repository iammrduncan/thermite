import type { ReasoningEffort } from "../machine/types.ts";

export type ModelFamilyMetadata = Readonly<{
  family: string;
  contextWindow: number;
  supportedEfforts: readonly ReasoningEffort[];
  /** Present ONLY when vision capability is known for the model family; omitted for unknown/local models. */
  supportsVision?: boolean;
}>;

type ModelFamilyRule = Readonly<{
  pattern: RegExp;
  metadata: ModelFamilyMetadata;
}>;

const NO_EFFORTS: readonly ReasoningEffort[] = Object.freeze([]);
const CLAUDE_4_EFFORTS: readonly ReasoningEffort[] = Object.freeze([
  "off",
  "low",
  "medium",
  "high",
  "max",
]);
const STANDARD_THINKING_EFFORTS: readonly ReasoningEffort[] = Object.freeze([
  "off",
  "low",
  "medium",
  "high",
]);
const OPENAI_GPT5_EFFORTS: readonly ReasoningEffort[] = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
]);
const OPENAI_O_EFFORTS: readonly ReasoningEffort[] = Object.freeze(["low", "medium", "high"]);
const GROK_3_MINI_EFFORTS: readonly ReasoningEffort[] = Object.freeze(["low", "high"]);

const VENDOR_PREFIX_RE =
  /^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|google|deepseek|xai|x-ai|qwen)\./;

/**
 * Normalizes a provider-qualified or tagged model identifier to its canonical lowercase base name
 * (e.g. `anthropic/claude-sonnet-4-5@20250929` -> `claude-sonnet-4-5`,
 * `Qwen/Qwen3-Coder-480B-A35B-Instruct:free` -> `qwen3-coder-480b-a35b-instruct`).
 */
export function normalizeModelFamilyId(modelId: string): string {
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
  norm = norm.trim().replace(VENDOR_PREFIX_RE, "");
  return norm;
}

function rule(pattern: RegExp, metadata: ModelFamilyMetadata): ModelFamilyRule {
  return Object.freeze({ pattern, metadata: Object.freeze(metadata) });
}

/**
 * Pure Sans-I/O model-family metadata table used as an offline-safe fallback when a provider
 * endpoint omits `context_window` or reasoning capability metadata.
 *
 * Ordered most-specific first. Never hardcodes `supportsVision: true` when unknown.
 */
export const MODEL_FAMILY_METADATA_TABLE: readonly ModelFamilyRule[] = Object.freeze([
  // Anthropic Claude 4.x / 5.x (200k)
  rule(/^claude-(?:opus|sonnet)-[45](?:$|[._-])/, {
    family: "claude-4",
    contextWindow: 200_000,
    supportedEfforts: CLAUDE_4_EFFORTS,
    supportsVision: true,
  }),
  rule(/^claude-haiku-[45](?:$|[._-])/, {
    family: "claude-4-haiku",
    contextWindow: 200_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
    supportsVision: true,
  }),
  rule(/^claude-[45](?:$|[._-])/, {
    family: "claude-4",
    contextWindow: 200_000,
    supportedEfforts: CLAUDE_4_EFFORTS,
    supportsVision: true,
  }),
  // Anthropic Claude 3.7 (200k)
  rule(/^claude-3[._-]7(?:$|[._-])/, {
    family: "claude-3.7",
    contextWindow: 200_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
    supportsVision: true,
  }),
  // Anthropic Claude 3.5 Haiku (200k, text-only) & Sonnet/general (200k, vision)
  rule(/^claude-3[._-]5-haiku(?:$|[._-])/, {
    family: "claude-3.5-haiku",
    contextWindow: 200_000,
    supportedEfforts: NO_EFFORTS,
    supportsVision: false,
  }),
  rule(/^claude-3[._-]5(?:$|[._-])/, {
    family: "claude-3.5",
    contextWindow: 200_000,
    supportedEfforts: NO_EFFORTS,
    supportsVision: true,
  }),

  // OpenAI GPT-5 / GPT-6 (400k)
  rule(/^gpt-6(?:$|[._-])/, {
    family: "gpt-6",
    contextWindow: 400_000,
    supportedEfforts: OPENAI_GPT5_EFFORTS,
    supportsVision: true,
  }),
  rule(/^gpt-5(?:$|[._-])/, {
    family: "gpt-5",
    contextWindow: 400_000,
    supportedEfforts: OPENAI_GPT5_EFFORTS,
    supportsVision: true,
  }),

  // OpenAI GPT-4.1 (1M) & GPT-4o (128k)
  rule(/^gpt-4[._-]1(?:$|[._-])/, {
    family: "gpt-4.1",
    contextWindow: 1_000_000,
    supportedEfforts: NO_EFFORTS,
    supportsVision: true,
  }),
  rule(/^gpt-4o(?:$|[._-])/, {
    family: "gpt-4o",
    contextWindow: 128_000,
    supportedEfforts: NO_EFFORTS,
    supportsVision: true,
  }),

  // OpenAI o3 / o4 (200k)
  rule(/^o3-mini(?:$|[._-])/, {
    family: "o3-mini",
    contextWindow: 200_000,
    supportedEfforts: OPENAI_O_EFFORTS,
    supportsVision: false,
  }),
  rule(/^o3(?:$|[._-])/, {
    family: "o3",
    contextWindow: 200_000,
    supportedEfforts: OPENAI_O_EFFORTS,
    supportsVision: true,
  }),
  rule(/^o4(?:$|[._-])/, {
    family: "o4",
    contextWindow: 200_000,
    supportedEfforts: OPENAI_O_EFFORTS,
    supportsVision: true,
  }),

  // Google Gemini 2.5 (1M)
  rule(/^gemini-2[._-]5(?:$|[._-])/, {
    family: "gemini-2.5",
    contextWindow: 1_000_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
    supportsVision: true,
  }),

  // DeepSeek (128k; vision omitted — text-only families)
  rule(/^deepseek-(?:r1|reasoner)(?:$|[._-])/, {
    family: "deepseek-r1",
    contextWindow: 128_000,
    supportedEfforts: OPENAI_O_EFFORTS,
  }),
  rule(/^deepseek(?:$|[._-])/, {
    family: "deepseek",
    contextWindow: 128_000,
    supportedEfforts: NO_EFFORTS,
  }),

  // xAI Grok 4 (256k) & Grok 3 (131,072)
  rule(/^grok-4(?:$|[._-])/, {
    family: "grok-4",
    contextWindow: 256_000,
    supportedEfforts: OPENAI_O_EFFORTS,
    supportsVision: true,
  }),
  rule(/^grok-3-mini(?:$|[._-])/, {
    family: "grok-3-mini",
    contextWindow: 131_072,
    supportedEfforts: GROK_3_MINI_EFFORTS,
  }),
  rule(/^grok-3(?:$|[._-])/, {
    family: "grok-3",
    contextWindow: 131_072,
    supportedEfforts: NO_EFFORTS,
  }),

  // Alibaba Qwen3 (128k–256k; vision set ONLY on explicit VL variants)
  rule(/^qwen-?3-vl(?:$|[._-])/, {
    family: "qwen3-vl",
    contextWindow: 128_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
    supportsVision: true,
  }),
  rule(/^qwen-?3-coder(?:$|[._-])/, {
    family: "qwen3-coder",
    contextWindow: 256_000,
    supportedEfforts: NO_EFFORTS,
  }),
  rule(/^qwen-?3-(?:235b|next|max)(?:$|[._-])/, {
    family: "qwen3-256k",
    contextWindow: 256_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
  }),
  rule(/^qwen-?3(?:$|[._-])/, {
    family: "qwen3",
    contextWindow: 128_000,
    supportedEfforts: STANDARD_THINKING_EFFORTS,
  }),
]);

/**
 * Resolves offline-safe model-family metadata (`contextWindow`, `supportedEfforts`, and optional
 * `supportsVision`) for known model families. Returns `null` for unknown or local models so
 * callers never fabricate unsupported capabilities.
 */
export function resolveModelFamilyMetadata(modelId?: string | null): ModelFamilyMetadata | null {
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  const norm = normalizeModelFamilyId(modelId);
  if (!norm) return null;
  for (const entry of MODEL_FAMILY_METADATA_TABLE) {
    if (entry.pattern.test(norm)) {
      return entry.metadata;
    }
  }
  return null;
}
