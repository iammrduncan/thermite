import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { resolveModelFamilyMetadata as resolveFromCoreRoot } from "@thermite/core";
import { CORE_ACTIONS } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { normalizeModelFamilyId, resolveModelFamilyMetadata } from "@thermite/core/providers";
import { createControlServer } from "../src/index.ts";
import {
  createProviderModelCache,
  DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS,
} from "../src/providers/cache.ts";
import type { ProviderRecord } from "../src/providers/store.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const HILL_CLIMB_YAML = [
  "name: Alpha Kernel Bench",
  "mode: hill_climb",
  "repo: https://example.test/alpha.git",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: gflops",
  "  direction: max",
].join("\n");

const GOAL_YAML = [
  "name: Beta Goal Solver",
  "mode: goal",
  "repo: https://example.test/beta.git",
  "device: cpu",
  "editable_paths: [solver.c]",
  "goals:",
  '  - { id: pass_unit, run: "echo ok" }',
  "git: { onChampion: none }",
].join("\n");

const RESEARCH_YAML = [
  "name: Gamma Literature Survey",
  "mode: research",
  "topic: Compare caching strategies across GPU kernels",
  "questions:",
  "  - Which thread-local caching designs avoid lock contention?",
].join("\n");

const isForbidden = (err: unknown): boolean =>
  isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403;

const isNotFound = (err: unknown): boolean =>
  isThermiteError(err) && err.code === "NOT_FOUND" && err.status === 404;

async function bootstrapOwner(baseUrl: string) {
  const res = await fetch(`${baseUrl}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
  });
  assert.equal(res.status, 201);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.ok(cookie.length > 0);
  return createThermiteClient({ baseUrl, headers: { cookie } });
}

function makeProvider(overrides: Partial<ProviderRecord> = {}): ProviderRecord {
  return {
    id: "prv_test",
    kind: "openai",
    name: "OpenAI",
    authKind: "api_key",
    apiShape: "openai_chat",
    baseUrl: "https://api.openai.com/v1",
    headers: {},
    config: {},
    enabled: true,
    hasSecret: true,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

test("resolveModelFamilyMetadata: covers major families, normalizes prefixes/tags, and never fabricates vision for unknown/local models", () => {
  assert.equal(resolveModelFamilyMetadata, resolveFromCoreRoot);
  assert.equal(normalizeModelFamilyId("anthropic/claude-sonnet-4-5@20250929"), "claude-sonnet-4-5");
  assert.equal(
    normalizeModelFamilyId("us.anthropic.claude-sonnet-4-20250514-v1:0"),
    "claude-sonnet-4-20250514-v1",
  );
  assert.equal(
    normalizeModelFamilyId("Qwen/Qwen3-Coder-480B-A35B-Instruct:free"),
    "qwen3-coder-480b-a35b-instruct",
  );

  // Claude 3.5 / 3.7 / 4.x / 5.x (200k)
  const c35 = resolveModelFamilyMetadata("claude-3-5-sonnet-20241022");
  assert.equal(c35?.contextWindow, 200_000);
  assert.deepEqual(c35?.supportedEfforts, []);
  assert.equal(c35?.supportsVision, true);

  const c35h = resolveModelFamilyMetadata("claude-3.5-haiku");
  assert.equal(c35h?.contextWindow, 200_000);
  assert.equal(c35h?.supportsVision, false);

  const c4 = resolveModelFamilyMetadata("anthropic/claude-opus-4-6");
  assert.equal(c4?.contextWindow, 200_000);
  assert.ok(c4?.supportedEfforts.includes("high"));
  assert.ok(c4?.supportedEfforts.includes("max"));
  assert.equal(c4?.supportsVision, true);

  const c4Bedrock = resolveModelFamilyMetadata("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
  assert.equal(c4Bedrock?.contextWindow, 200_000);
  assert.equal(c4Bedrock?.supportsVision, true);

  // GPT-4o (128k), GPT-4.1 (1M), GPT-5/6 (400k), o3/o4 (200k)
  const g4o = resolveModelFamilyMetadata("openai/gpt-4o-2024-11-20");
  assert.equal(g4o?.contextWindow, 128_000);
  assert.deepEqual(g4o?.supportedEfforts, []);
  assert.equal(g4o?.supportsVision, true);

  const g41 = resolveModelFamilyMetadata("gpt-4.1-mini");
  assert.equal(g41?.contextWindow, 1_000_000);
  assert.deepEqual(g41?.supportedEfforts, []);
  assert.equal(g41?.supportsVision, true);

  for (const id of ["gpt-5", "openai/gpt-5.4-codex", "gpt-6.2-sol", "gpt-6.3-astra"]) {
    const m = resolveModelFamilyMetadata(id);
    assert.equal(m?.contextWindow, 400_000, id);
    assert.ok(m?.supportedEfforts.includes("high"), id);
    assert.ok(m?.supportedEfforts.includes("xhigh"), id);
    assert.equal(m?.supportsVision, true, id);
  }

  const o3 = resolveModelFamilyMetadata("openai/o3");
  assert.equal(o3?.contextWindow, 200_000);
  assert.deepEqual(o3?.supportedEfforts, ["low", "medium", "high"]);
  assert.equal(o3?.supportsVision, true);

  const o3Mini = resolveModelFamilyMetadata("o3-mini");
  assert.equal(o3Mini?.contextWindow, 200_000);
  assert.equal(o3Mini?.supportsVision, false);

  const o4Mini = resolveModelFamilyMetadata("o4-mini");
  assert.equal(o4Mini?.contextWindow, 200_000);
  assert.equal(o4Mini?.supportsVision, true);

  // Gemini 2.5 (1M)
  const gem = resolveModelFamilyMetadata("google/gemini-2.5-pro");
  assert.equal(gem?.contextWindow, 1_000_000);
  assert.ok(gem?.supportedEfforts.includes("high"));
  assert.equal(gem?.supportsVision, true);

  // DeepSeek (128k, vision omitted)
  const dsR1 = resolveModelFamilyMetadata("accounts/fireworks/models/deepseek-r1:70b");
  assert.equal(dsR1?.contextWindow, 128_000);
  assert.ok(dsR1?.supportedEfforts.includes("high"));
  assert.equal(dsR1?.supportsVision, undefined);

  const dsChat = resolveModelFamilyMetadata("deepseek-ai/DeepSeek-V3-0324");
  assert.equal(dsChat?.contextWindow, 128_000);
  assert.deepEqual(dsChat?.supportedEfforts, []);
  assert.equal(dsChat?.supportsVision, undefined);

  // Grok 3 (131,072) & Grok 4 (256,000)
  const grok3 = resolveModelFamilyMetadata("grok-3");
  assert.equal(grok3?.contextWindow, 131_072);
  assert.equal(grok3?.supportsVision, undefined);

  const grok3Mini = resolveModelFamilyMetadata("grok-3-mini");
  assert.equal(grok3Mini?.contextWindow, 131_072);
  assert.ok(grok3Mini?.supportedEfforts.includes("high"));
  assert.equal(grok3Mini?.supportsVision, undefined);

  const grok4 = resolveModelFamilyMetadata("grok-4.7");
  assert.equal(grok4?.contextWindow, 256_000);
  assert.ok(grok4?.supportedEfforts.includes("high"));
  assert.equal(grok4?.supportsVision, true);

  // Qwen3 (128k–256k; vision ONLY on explicit VL)
  const qwenCoder = resolveModelFamilyMetadata("Qwen/Qwen3-Coder-480B-A35B-Instruct");
  assert.equal(qwenCoder?.contextWindow, 256_000);
  assert.equal(qwenCoder?.supportsVision, undefined);

  const qwen3Local = resolveModelFamilyMetadata("qwen3:8b");
  assert.equal(qwen3Local?.contextWindow, 128_000);
  assert.equal(qwen3Local?.supportsVision, undefined);

  const qwen3Vl = resolveModelFamilyMetadata("qwen3-vl-32b");
  assert.equal(qwen3Vl?.contextWindow, 128_000);
  assert.equal(qwen3Vl?.supportsVision, true);

  // Unknown / local / boundary-collision models return null
  for (const unknown of [
    "",
    "   ",
    null,
    undefined,
    "my-local-finetune:q4_k_m",
    "llama-3.3-70b-instruct",
    "o300-custom",
  ]) {
    assert.equal(resolveModelFamilyMetadata(unknown), null, String(unknown));
  }
});

test("ProviderModelCache.peekModels(): strictly zero-network on miss, hit, TTL expiry, error, and invalidation", async () => {
  let nowMs = 1_700_000_000_000;
  let probeCalls = 0;
  let credCalls = 0;
  let fetchCalls = 0;

  const cache = createProviderModelCache({
    now: () => nowMs,
    fetch: async () => {
      fetchCalls += 1;
      throw new Error("network fetch must never run during peekModels");
    },
  });

  const provider = makeProvider({ id: "prv_oa" });
  const resolveCreds = async () => {
    credCalls += 1;
    return { apiKey: "test-key" };
  };

  // 1. Cold cache miss: returns undefined with 0 fetches/probes/creds
  assert.equal(cache.peekModels("prv_oa"), undefined);
  assert.deepEqual(
    { probeCalls, credCalls, fetchCalls },
    { probeCalls: 0, credCalls: 0, fetchCalls: 0 },
  );

  // 2. Populate via live getModels()
  await cache.getModels(provider, resolveCreds, {
    probeFn: async () => {
      probeCalls += 1;
      return {
        models: [
          { id: "gpt-5", contextWindow: 400_000, supportedEfforts: ["low", "medium", "high"] },
        ],
        latencyMs: 12,
      };
    },
  });
  assert.equal(probeCalls, 1);
  assert.equal(credCalls, 1);

  const peekedHit = cache.peekModels("prv_oa");
  assert.deepEqual(peekedHit, [
    { id: "gpt-5", contextWindow: 400_000, supportedEfforts: ["low", "medium", "high"] },
  ]);
  // Returned array is a defensive copy
  (peekedHit as unknown[]).push({ id: "tampered" });
  assert.equal(cache.peekModels("prv_oa")?.length, 1);

  // 3. Advance clock far past success TTL: peekModels still returns cached models with 0 network calls
  nowMs += DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS + 600_000;
  assert.deepEqual(cache.peekModels("prv_oa"), [
    { id: "gpt-5", contextWindow: 400_000, supportedEfforts: ["low", "medium", "high"] },
  ]);
  assert.deepEqual(
    { probeCalls, credCalls, fetchCalls },
    { probeCalls: 1, credCalls: 1, fetchCalls: 0 },
  );

  // 4. Failed refresh keeps prior liveModels visible to peekModels without triggering new fetches
  await cache.getModels(provider, resolveCreds, {
    refresh: true,
    probeFn: async () => {
      probeCalls += 1;
      throw new Error("offline");
    },
  });
  assert.equal(probeCalls, 2);
  assert.equal(cache.peekModels("prv_oa")?.[0]?.id, "gpt-5");
  assert.equal(probeCalls, 2);

  // 5. Provider that only ever failed has no liveModels -> peekModels returns undefined (0 fetches)
  const failProv = makeProvider({ id: "prv_fail" });
  await cache.getModels(failProv, resolveCreds, {
    probeFn: async () => {
      probeCalls += 1;
      throw new Error("offline");
    },
  });
  assert.equal(probeCalls, 3);
  assert.equal(cache.peekModels("prv_fail"), undefined);
  assert.equal(probeCalls, 3);
  assert.equal(fetchCalls, 0);

  // 6. invalidate / invalidateAll clear peekModels cleanly
  cache.invalidate("prv_oa");
  assert.equal(cache.peekModels("prv_oa"), undefined);

  await cache.getModels(provider, resolveCreds, {
    probeFn: async () => {
      probeCalls += 1;
      return { models: [{ id: "gpt-5.4", contextWindow: 400_000 }], latencyMs: 5 };
    },
  });
  assert.equal(cache.peekModels("prv_oa")?.[0]?.id, "gpt-5.4");
  cache.invalidateAll();
  assert.equal(cache.peekModels("prv_oa"), undefined);
  assert.equal(fetchCalls, 0);
});

test("kb.item_get slicing/includeVersions/defaults and kb.search headingPath/lanes/suggestions", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
  });

  try {
    const owner = await bootstrapOwner(ctl.url);
    const col = await owner.call("kb.collection_create", {
      name: "gpu-notes",
      kind: "shared",
    });

    const sectionA = `## Memory Coalescing\n\n${"Coalesced 128-byte warp loads double memory bandwidth across stride-1 kernels. ".repeat(10)}\n\n`;
    const sectionB = `## Warp Occupancy\n\n${"Keeping register usage below 64 per thread sustains four active warps per SM. ".repeat(10)}`;
    const fullContent = `# CUDA Optimization Guide\n\n${sectionA}${sectionB}`;

    const created = await owner.call("kb.item_write", {
      collectionId: col.collectionId,
      title: "Warp Register Tuning",
      content: "Initial draft note.",
      kind: "lesson",
      path: "gpu/warp-tuning.md",
    });
    await owner.call("kb.item_update", {
      itemId: created.itemId,
      content: fullContent,
    });

    // 1. Backward-compatible defaults: full content + all versions
    const full = await owner.call("kb.item_get", { itemId: created.itemId });
    assert.equal(full.item.content, fullContent);
    assert.equal(full.item.versions?.length, 2);
    assert.equal(full.truncated, false);
    assert.equal(full.totalChars, fullContent.length);
    assert.equal(full.nextOffset, null);

    // 2. Bounded slice + includeVersions: false + multi-page round-trip
    const chunks: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const curOffset: number = offset;
      const page = await owner.call("kb.item_get", {
        itemId: created.itemId,
        offset: curOffset,
        maxChars: 350,
        includeVersions: false,
      });
      pages += 1;
      assert.equal(page.item.versions, undefined);
      assert.equal(page.totalChars, fullContent.length);
      assert.ok(page.item.content.length <= 350);
      chunks.push(page.item.content);
      if (page.truncated) {
        assert.equal(typeof page.nextOffset, "number");
        assert.ok((page.nextOffset ?? 0) > curOffset);
      } else {
        assert.equal(page.nextOffset, null);
      }
      offset = page.nextOffset ?? null;
      assert.ok(pages < 20, "pagination must terminate");
    }
    assert.ok(pages >= 3);
    assert.equal(chunks.join(""), fullContent);

    // 3. Offset beyond end returns empty content, truncated: false, nextOffset: null
    const pastEnd = await owner.call("kb.item_get", {
      itemId: created.itemId,
      offset: fullContent.length + 500,
      maxChars: 300,
      includeVersions: false,
    });
    assert.equal(pastEnd.item.content, "");
    assert.equal(pastEnd.truncated, false);
    assert.equal(pastEnd.nextOffset, null);
    assert.equal(pastEnd.totalChars, fullContent.length);

    // 4. Input validation rejects maxChars < 200
    await assert.rejects(
      () => owner.call("kb.item_get", { itemId: created.itemId, maxChars: 50 }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 5. kb.search returns headingPath and lanes on matching hits
    const searchHit = await owner.call("kb.search", {
      query: "coalesced bandwidth",
      collectionIds: [col.collectionId],
      include_transcripts: false,
      limit: 5,
    });
    assert.equal(searchHit.hits.length, 1);
    assert.match(searchHit.hits[0]?.headingPath ?? "", /Memory Coalescing/);
    assert.ok(Array.isArray(searchHit.hits[0]?.lanes) && searchHit.hits[0].lanes.length > 0);
    assert.equal(searchHit.suggestions, undefined);

    // 6. kb.search returns fuzzy title suggestions on 0-hit typo query
    const zeroHit = await owner.call("kb.search", {
      query: "Warp Regster Tunng",
      collectionIds: [col.collectionId],
      include_transcripts: false,
      limit: 5,
    });
    assert.equal(zeroHit.hits.length, 0);
    assert.ok(zeroHit.suggestions?.includes("Warp Register Tuning"));
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("runs.list mode/q filters and newest-first ordering before limit", async () => {
  let clockMs = 1_760_000_000_000;
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
    now: () => clockMs,
  });

  try {
    const owner = await bootstrapOwner(ctl.url);
    const cmpAlpha = await owner.call("campaigns.create", {
      name: "Alpha Kernel Bench",
      yaml: HILL_CLIMB_YAML,
    });
    const cmpBeta = await owner.call("campaigns.create", {
      name: "Beta Goal Solver",
      yaml: GOAL_YAML,
    });
    const cmpGamma = await owner.call("campaigns.create", {
      name: "Gamma Literature Survey",
      yaml: RESEARCH_YAML,
    });

    clockMs += 10_000;
    const run1 = await owner.call("runs.start", { campaignId: cmpAlpha.campaignId });
    clockMs += 10_000;
    const run2 = await owner.call("runs.start", { campaignId: cmpBeta.campaignId });
    clockMs += 10_000;
    const run3 = await owner.call("runs.start", { campaignId: cmpGamma.campaignId });
    clockMs += 10_000;
    const run4 = await owner.call("runs.start", { campaignId: cmpAlpha.campaignId });

    // Newest-first overall
    const all = await owner.call("runs.list", {});
    assert.deepEqual(
      all.runs.map((r) => r.runId),
      [run4.runId, run3.runId, run2.runId, run1.runId],
    );

    // Limit slices AFTER newest-first sort
    const top2 = await owner.call("runs.list", { limit: 2 });
    assert.deepEqual(
      top2.runs.map((r) => r.runId),
      [run4.runId, run3.runId],
    );

    // Mode filters
    const goalOnly = await owner.call("runs.list", { mode: "goal" });
    assert.deepEqual(
      goalOnly.runs.map((r) => r.runId),
      [run2.runId],
    );
    const researchOnly = await owner.call("runs.list", { mode: "research" });
    assert.deepEqual(
      researchOnly.runs.map((r) => r.runId),
      [run3.runId],
    );
    const hcOnly = await owner.call("runs.list", { mode: "hill_climb" });
    assert.deepEqual(
      hcOnly.runs.map((r) => r.runId),
      [run4.runId, run1.runId],
    );

    // Case-insensitive substring q across campaignName, runId, and campaignId
    const byName = await owner.call("runs.list", { q: "bEtA gOaL" });
    assert.deepEqual(
      byName.runs.map((r) => r.runId),
      [run2.runId],
    );
    const byRunId = await owner.call("runs.list", { q: run3.runId.slice(4, 12).toUpperCase() });
    assert.deepEqual(
      byRunId.runs.map((r) => r.runId),
      [run3.runId],
    );
    const byCampaignId = await owner.call("runs.list", { q: cmpAlpha.campaignId.toUpperCase() });
    assert.deepEqual(
      byCampaignId.runs.map((r) => r.runId),
      [run4.runId, run1.runId],
    );

    // Combined mode + q + limit
    const combined = await owner.call("runs.list", { mode: "hill_climb", q: "alpha", limit: 1 });
    assert.deepEqual(
      combined.runs.map((r) => r.runId),
      [run4.runId],
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("PolicyScope enforcement on all 6 deferred read actions: authorized reads succeed, out-of-scope & unknown runId return 403 (never 404)", async () => {
  // Verify CORE_ACTIONS declarations mark all 6 actions deferScopeToHandler: true
  const deferredNames = [
    "campaigns.list",
    "runs.list",
    "runs.get",
    "runs.get_campaign",
    "attempts.list",
    "attempts.diff",
  ] as const;
  for (const name of deferredNames) {
    const def = CORE_ACTIONS.find((a) => a.name === name);
    assert.ok(def, `missing CORE_ACTIONS entry for ${name}`);
    assert.equal(def.deferScopeToHandler, true, `${name} must set deferScopeToHandler: true`);
  }

  let clockMs = 1_760_100_000_000;
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    gitPreflightCache: createMockGitPreflightCache(),
    noAuthLoopback: false,
    now: () => clockMs,
  });

  try {
    const owner = await bootstrapOwner(ctl.url);
    const cmpA = await owner.call("campaigns.create", {
      name: "Scoped Camp A",
      yaml: HILL_CLIMB_YAML,
    });
    const cmpB = await owner.call("campaigns.create", {
      name: "Scoped Camp B",
      yaml: GOAL_YAML,
    });

    clockMs += 1_000;
    const runA1 = await owner.call("runs.start", { campaignId: cmpA.campaignId });
    clockMs += 1_000;
    const runA2 = await owner.call("runs.start", { campaignId: cmpA.campaignId });
    clockMs += 1_000;
    const runB1 = await owner.call("runs.start", { campaignId: cmpB.campaignId });

    for (const [runId, attemptId] of [
      [runA1.runId, "att_a1"],
      [runA2.runId, "att_a2"],
      [runB1.runId, "att_b1"],
    ] as const) {
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId,
        laneId: "lane-1",
        commitRef: "abc1234",
        summary: `attempt ${attemptId}`,
      });
    }

    const campATok = await owner.call("tokens.create", {
      label: "camp-a-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { campaignIds: [cmpA.campaignId] },
    });
    const runA1Tok = await owner.call("tokens.create", {
      label: "run-a1-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: [runA1.runId] },
    });
    const bothTok = await owner.call("tokens.create", {
      label: "camp-a-run-a1-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { campaignIds: [cmpA.campaignId], runIds: [runA1.runId] },
    });
    const colOnlyTok = await owner.call("tokens.create", {
      label: "col-only-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { collectionIds: [cmpA.collectionId ?? "col_fallback"] },
    });

    const campAClient = createThermiteClient({ baseUrl: ctl.url, token: campATok.token });
    const runA1Client = createThermiteClient({ baseUrl: ctl.url, token: runA1Tok.token });
    const bothClient = createThermiteClient({ baseUrl: ctl.url, token: bothTok.token });
    const colOnlyClient = createThermiteClient({ baseUrl: ctl.url, token: colOnlyTok.token });

    // --- 1. Campaign-scoped grant (campaignIds: [cmpA]) ---
    const campACamps = await campAClient.call("campaigns.list", {});
    assert.deepEqual(
      campACamps.campaigns.map((c) => c.campaignId),
      [cmpA.campaignId],
    );

    const campARuns = await campAClient.call("runs.list", {});
    assert.deepEqual(
      campARuns.runs.map((r) => r.runId),
      [runA2.runId, runA1.runId],
    );
    const campARunsExplicit = await campAClient.call("runs.list", { campaignId: cmpA.campaignId });
    assert.equal(campARunsExplicit.runs.length, 2);
    await assert.rejects(
      () => campAClient.call("runs.list", { campaignId: cmpB.campaignId }),
      isForbidden,
    );

    // Authorized single-run reads succeed under campaignIds scope (previously failed Door pre-check!)
    assert.equal((await campAClient.call("runs.get", { runId: runA1.runId })).runId, runA1.runId);
    assert.equal(
      (await campAClient.call("runs.get_campaign", { runId: runA1.runId })).runId,
      runA1.runId,
    );
    assert.deepEqual(
      (await campAClient.call("attempts.list", { runId: runA1.runId })).attempts.map(
        (a) => a.attemptId,
      ),
      ["att_a1"],
    );
    assert.equal(
      (await campAClient.call("attempts.diff", { runId: runA1.runId, attemptId: "att_a1" }))
        .attemptId,
      "att_a1",
    );

    // Out-of-scope existing run AND nonexistent run MUST both return 403 FORBIDDEN (never 404!)
    for (const deniedRunId of [runB1.runId, "run_nonexistent_probe"]) {
      await assert.rejects(
        () => campAClient.call("runs.get", { runId: deniedRunId }),
        isForbidden,
        `campAClient runs.get(${deniedRunId})`,
      );
      await assert.rejects(
        () => campAClient.call("runs.get_campaign", { runId: deniedRunId }),
        isForbidden,
        `campAClient runs.get_campaign(${deniedRunId})`,
      );
      await assert.rejects(
        () => campAClient.call("attempts.list", { runId: deniedRunId }),
        isForbidden,
        `campAClient attempts.list(${deniedRunId})`,
      );
      await assert.rejects(
        () => campAClient.call("attempts.diff", { runId: deniedRunId, attemptId: "att_b1" }),
        isForbidden,
        `campAClient attempts.diff(${deniedRunId})`,
      );
    }

    // --- 2. Run-scoped grant (runIds: [runA1]) ---
    const runA1Camps = await runA1Client.call("campaigns.list", {});
    assert.deepEqual(
      runA1Camps.campaigns.map((c) => c.campaignId),
      [cmpA.campaignId],
    );

    const runA1List = await runA1Client.call("runs.list", {});
    assert.deepEqual(
      runA1List.runs.map((r) => r.runId),
      [runA1.runId],
    );
    const runA1ListCmpA = await runA1Client.call("runs.list", { campaignId: cmpA.campaignId });
    assert.deepEqual(
      runA1ListCmpA.runs.map((r) => r.runId),
      [runA1.runId],
    );
    await assert.rejects(
      () => runA1Client.call("runs.list", { campaignId: cmpB.campaignId }),
      isForbidden,
    );

    assert.equal((await runA1Client.call("runs.get", { runId: runA1.runId })).runId, runA1.runId);
    assert.equal(
      (await runA1Client.call("runs.get_campaign", { runId: runA1.runId })).runId,
      runA1.runId,
    );
    assert.equal(
      (await runA1Client.call("attempts.list", { runId: runA1.runId })).attempts.length,
      1,
    );
    assert.equal(
      (await runA1Client.call("attempts.diff", { runId: runA1.runId, attemptId: "att_a1" }))
        .attemptId,
      "att_a1",
    );

    for (const deniedRunId of [runA2.runId, runB1.runId, "run_nonexistent_probe"]) {
      await assert.rejects(
        () => runA1Client.call("runs.get", { runId: deniedRunId }),
        isForbidden,
        `runA1Client runs.get(${deniedRunId})`,
      );
      await assert.rejects(
        () => runA1Client.call("runs.get_campaign", { runId: deniedRunId }),
        isForbidden,
        `runA1Client runs.get_campaign(${deniedRunId})`,
      );
      await assert.rejects(
        () => runA1Client.call("attempts.list", { runId: deniedRunId }),
        isForbidden,
        `runA1Client attempts.list(${deniedRunId})`,
      );
      await assert.rejects(
        () => runA1Client.call("attempts.diff", { runId: deniedRunId, attemptId: "att_a2" }),
        isForbidden,
        `runA1Client attempts.diff(${deniedRunId})`,
      );
    }

    // --- 3. Combined campaignIds + runIds scope ---
    assert.deepEqual(
      (await bothClient.call("campaigns.list", {})).campaigns.map((c) => c.campaignId),
      [cmpA.campaignId],
    );
    assert.deepEqual(
      (await bothClient.call("runs.list", {})).runs.map((r) => r.runId),
      [runA1.runId],
    );
    await assert.rejects(() => bothClient.call("runs.get", { runId: runA2.runId }), isForbidden);
    await assert.rejects(
      () => bothClient.call("runs.get", { runId: "run_nonexistent_probe" }),
      isForbidden,
    );

    // --- 4. Collection-only grant remains 403 FORBIDDEN on all 6 non-KB runs:read actions ---
    await assert.rejects(() => colOnlyClient.call("campaigns.list", {}), isForbidden);
    await assert.rejects(() => colOnlyClient.call("runs.list", {}), isForbidden);
    await assert.rejects(() => colOnlyClient.call("runs.get", { runId: runA1.runId }), isForbidden);
    await assert.rejects(
      () => colOnlyClient.call("runs.get_campaign", { runId: runA1.runId }),
      isForbidden,
    );
    await assert.rejects(
      () => colOnlyClient.call("attempts.list", { runId: runA1.runId }),
      isForbidden,
    );
    await assert.rejects(
      () => colOnlyClient.call("attempts.diff", { runId: runA1.runId, attemptId: "att_a1" }),
      isForbidden,
    );

    // --- 5. Unrestricted owner still receives 404 NOT_FOUND for nonexistent runs ---
    await assert.rejects(
      () => owner.call("runs.get", { runId: "run_nonexistent_probe" }),
      isNotFound,
    );
    await assert.rejects(
      () => owner.call("runs.get_campaign", { runId: "run_nonexistent_probe" }),
      isNotFound,
    );
    await assert.rejects(
      () => owner.call("attempts.list", { runId: "run_nonexistent_probe" }),
      isNotFound,
    );
    await assert.rejects(
      () =>
        owner.call("attempts.diff", { runId: "run_nonexistent_probe", attemptId: "att_missing" }),
      isNotFound,
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("deploy/Dockerfile runtime stage copies only curated v1 docs (never docs/plan/v1 wholesale)", async () => {
  const dockerfile = await readFile(new URL("../../../deploy/Dockerfile", import.meta.url), "utf8");
  const runtimeSection = dockerfile.split("AS runtime")[1] ?? "";
  assert.ok(runtimeSection.length > 0, "runtime stage must exist");

  for (const line of [
    "COPY --from=builder /app/README.md ./README.md",
    "COPY --from=builder /app/agent-setup.txt ./agent-setup.txt",
    "COPY --from=builder /app/SECURITY.md ./SECURITY.md",
    "COPY --from=builder /app/releases.json ./releases.json",
    "COPY --from=builder /app/docs/manifest.json ./docs/manifest.json",
    "COPY --from=builder /app/docs/tutorials ./docs/tutorials",
    "COPY --from=builder /app/docs/how-to ./docs/how-to",
    "COPY --from=builder /app/docs/reference ./docs/reference",
    "COPY --from=builder /app/docs/explanation ./docs/explanation",
    "COPY --from=builder /app/docs/plan/v1/README.md /app/docs/plan/v1/decisions.md ./docs/plan/v1/",
  ]) {
    assert.ok(runtimeSection.includes(line), `runtime stage missing: ${line}`);
  }
  assert.equal(
    /COPY --from=builder \/app\/docs\/plan\/v1\s+\.\/docs\/plan\/v1/.test(runtimeSection),
    false,
    "runtime stage must NOT copy docs/plan/v1 wholesale",
  );
});
