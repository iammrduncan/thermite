import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  calculateModelCostUsd,
  DEFAULT_PRICING_SETTINGS,
  estimateApiModelCostUsd,
  isSubscriptionPlanProvider,
  lookupApiModelPricing,
  normalizePricingModelId,
  resolveEffectiveModelCostUsd,
  resolvePricingSettings,
} from "../src/providers/pricing.ts";

describe("core providers pricing & subscription cost modeling", () => {
  test("resolvePricingSettings defaults modelSubscriptionCostWithApiPricing to true and honors explicit booleans", () => {
    assert.deepEqual(DEFAULT_PRICING_SETTINGS, { modelSubscriptionCostWithApiPricing: true });
    assert.deepEqual(resolvePricingSettings(undefined), {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(resolvePricingSettings(null), {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(resolvePricingSettings({}), {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(resolvePricingSettings({ modelSubscriptionCostWithApiPricing: "nope" }), {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(resolvePricingSettings({ modelSubscriptionCostWithApiPricing: false }), {
      modelSubscriptionCostWithApiPricing: false,
    });
    assert.deepEqual(resolvePricingSettings({ modelSubscriptionCostWithApiPricing: true }), {
      modelSubscriptionCostWithApiPricing: true,
    });
  });

  test("isSubscriptionPlanProvider classifies subscription plans separately from API keys and local endpoints", () => {
    assert.equal(isSubscriptionPlanProvider({ authKind: "chatgpt_plan" }), true);
    assert.equal(isSubscriptionPlanProvider({ authKind: "grok_plan" }), true);
    assert.equal(isSubscriptionPlanProvider({ authKind: "claude_subscription" }), true);
    assert.equal(isSubscriptionPlanProvider({ apiShape: "plan" }), true);
    assert.equal(isSubscriptionPlanProvider({ providerKind: "openai-chatgpt" }), true);
    assert.equal(isSubscriptionPlanProvider({ providerKind: "grok" }), true);

    assert.equal(
      isSubscriptionPlanProvider({
        authKind: "api_key",
        apiShape: "openai_chat",
        providerKind: "openai",
      }),
      false,
    );
    assert.equal(
      isSubscriptionPlanProvider({
        authKind: "local_http",
        apiShape: "openai_chat",
        providerKind: "ollama",
      }),
      false,
    );
    assert.equal(
      isSubscriptionPlanProvider({
        authKind: "gateway",
        apiShape: "gateway",
        providerKind: "vercel",
      }),
      false,
    );
  });

  test("lookupApiModelPricing resolves OpenAI GPT-6/Codex, GPT-5, Grok, and Claude models cleanly", () => {
    assert.equal(normalizePricingModelId("openai/GPT-6.2-Sol:latest"), "gpt-6.2-sol");
    assert.equal(lookupApiModelPricing("gpt-6.3-astra")?.inputPer1M, 8.0);
    assert.equal(lookupApiModelPricing("gpt-6.2-sol")?.inputPer1M, 2.0);
    assert.equal(lookupApiModelPricing("gpt-6.2-sol")?.cachedInputPer1M, 0.1);
    assert.equal(lookupApiModelPricing("gpt-6.2-sol")?.outputPer1M, 10.0);
    assert.equal(lookupApiModelPricing("gpt-6.1-terra")?.inputPer1M, 1.0);
    assert.equal(lookupApiModelPricing("gpt-6-luna")?.inputPer1M, 0.1);
    assert.equal(lookupApiModelPricing("gpt-5.6-luna")?.inputPer1M, 0.2);

    // Date snapshots, provider namespaces, and future minor versions in the GPT-6 family
    assert.equal(lookupApiModelPricing("openai/gpt-6.2-sol-2026-08-01")?.id, "gpt-6.2-sol");
    assert.equal(lookupApiModelPricing("gpt-6.4-sol")?.inputPer1M, 2.0);
    assert.equal(lookupApiModelPricing("gpt-6.5-astra")?.outputPer1M, 40.0);

    // Ensure shorter prefix `gpt-5` never shadows `gpt-5-mini` or `gpt-5-nano`
    assert.equal(lookupApiModelPricing("gpt-5-mini")?.inputPer1M, 0.25);
    assert.equal(lookupApiModelPricing("gpt-5-nano")?.inputPer1M, 0.05);
    assert.equal(lookupApiModelPricing("gpt-5.3-codex")?.inputPer1M, 1.75);

    // Grok & Claude subscription models
    assert.equal(lookupApiModelPricing("grok-4.7")?.inputPer1M, 2.0);
    assert.equal(lookupApiModelPricing("grok-3")?.inputPer1M, 3.0);
    assert.equal(lookupApiModelPricing("claude-sonnet-4-5")?.inputPer1M, 3.0);
    assert.equal(lookupApiModelPricing("claude-opus-5-6")?.inputPer1M, 4.0);

    // Unknown local model returns null
    assert.equal(lookupApiModelPricing("custom-local-gguf-q4"), null);
  });

  test("calculateModelCostUsd splits cached reads, cache writes, uncached inputs, and applies long-context multipliers", () => {
    const sol = lookupApiModelPricing("gpt-6.2-sol");
    assert.ok(sol);

    // 100k total input = 80k cached ($0.10/1M) + 20k uncached ($2.00/1M), 10k output ($10.00/1M)
    // = $0.008 + $0.04 + $0.10 = $0.148
    const shortCost = calculateModelCostUsd(sol, {
      tokensIn: 100_000,
      cacheReadTokens: 80_000,
      tokensOut: 10_000,
    });
    assert.equal(shortCost, 0.148);

    // Boundary check: exactly 272,000 input tokens stays on standard rate
    const boundaryCost = calculateModelCostUsd(sol, {
      tokensIn: 272_000,
      cacheReadTokens: 200_000,
      tokensOut: 10_000,
    });
    // 72k * $2/1M = 0.144; 200k * $0.10/1M = 0.02; 10k * $10/1M = 0.10 -> 0.264
    assert.equal(boundaryCost, 0.264);

    // Long context (> 272,000 input tokens): 2x input/cached, 1.5x output
    const longCost = calculateModelCostUsd(sol, {
      tokensIn: 300_000,
      cacheReadTokens: 200_000,
      tokensOut: 10_000,
    });
    // (100k * 2 + 200k * 0.1) * 2 / 1e6 = 0.44; 10k * 10 * 1.5 / 1e6 = 0.15 -> 0.59
    assert.equal(longCost, 0.59);

    // Cache writes are priced at cacheWritePer1M and NOT double-counted as uncached input
    const claude = lookupApiModelPricing("claude-sonnet-4-5");
    assert.ok(claude);
    const writeCost = calculateModelCostUsd(claude, {
      tokensIn: 140_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 40_000,
      tokensOut: 0,
    });
    // 100k * $3/1M + 40k * $3.75/1M = 0.30 + 0.15 = 0.45
    assert.equal(writeCost, 0.45);

    // Aggregate multi-call fallback disables single-request long-context multiplier
    const aggNoLong = calculateModelCostUsd(sol, {
      tokensIn: 300_000,
      cacheReadTokens: 200_000,
      tokensOut: 10_000,
      applyLongContext: false,
    });
    // 100k * 2 + 200k * 0.1 = 0.22; 10k * 10 = 0.10 -> 0.32
    assert.equal(aggNoLong, 0.32);

    // Zero-token calls return null from estimateApiModelCostUsd
    assert.equal(estimateApiModelCostUsd("gpt-6.2-sol", { tokensIn: 0, tokensOut: 0 }), null);
  });

  test("resolveEffectiveModelCostUsd respects the subscription modeling toggle across all auth kinds", () => {
    const subOn = resolveEffectiveModelCostUsd({
      reportedCostUsd: null,
      modelId: "gpt-6-luna",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      tokensIn: 200_000,
      cacheReadTokens: 180_000,
      tokensOut: 100_000,
      modelSubscriptionCostWithApiPricing: true,
    });
    // Short context (<= 272k): 20k * $0.10/1M (0.002) + 180k * $0.01/1M (0.0018) + 100k * $0.50/1M (0.05) = 0.0538
    assert.equal(subOn, 0.0538);

    // Turning the toggle OFF returns null even if a previously modeled value was stored
    const subOff = resolveEffectiveModelCostUsd({
      reportedCostUsd: 0.0538,
      modelId: "gpt-6-luna",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      tokensIn: 200_000,
      cacheReadTokens: 180_000,
      tokensOut: 100_000,
      modelSubscriptionCostWithApiPricing: false,
    });
    assert.equal(subOff, null);

    // Non-subscription api_key stays unmetered (null) unless provider reports cost
    assert.equal(
      resolveEffectiveModelCostUsd({
        reportedCostUsd: null,
        modelId: "gpt-6.2-sol",
        authKind: "api_key",
        apiShape: "openai_chat",
        tokensIn: 50_000,
        tokensOut: 5_000,
        modelSubscriptionCostWithApiPricing: true,
      }),
      null,
    );
    assert.equal(
      resolveEffectiveModelCostUsd({
        reportedCostUsd: 0.0175,
        modelId: "gpt-6.2-sol",
        authKind: "api_key",
        apiShape: "openai_chat",
        tokensIn: 50_000,
        tokensOut: 5_000,
        modelSubscriptionCostWithApiPricing: false,
      }),
      0.0175,
    );

    // Local HTTP stays 0
    assert.equal(
      resolveEffectiveModelCostUsd({
        reportedCostUsd: null,
        modelId: "qwen3-coder:30b",
        authKind: "local_http",
        apiShape: "openai_chat",
        tokensIn: 10_000,
        tokensOut: 500,
        modelSubscriptionCostWithApiPricing: true,
      }),
      0,
    );
  });
});
