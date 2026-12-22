import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { estimateApiModelCostUsd, PRICING_SETTING_KEY } from "@thermite/core/providers";
import { createControlServer } from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

test("subscription API pricing toggle defaults ON and models Codex/subscription cost across analytics, Explorer, runs, and attempts", async () => {
  const sql = await createTestPgSql();
  const dir = await mkdtemp(join(tmpdir(), "thermite-pricing-test-"));
  const nowMs = Date.UTC(2026, 11, 22, 18, 0, 0);
  const srv = await createControlServer({
    sql,
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    noAuthLoopback: true,
    now: () => nowMs,
  });

  try {
    const client = createThermiteClient({ baseUrl: srv.url });

    // 1. Fresh DB defaults pricing.modelSubscriptionCostWithApiPricing = true
    const initAll = await client.call("settings.get", {});
    assert.deepEqual(initAll.settings[PRICING_SETTING_KEY], {
      modelSubscriptionCostWithApiPricing: true,
    });
    const initSec = await client.call("settings.get", { section: PRICING_SETTING_KEY });
    assert.deepEqual(initSec.settings, {
      pricing: { modelSubscriptionCostWithApiPricing: true },
    });

    // Reject malformed pricing patch (unknown key / non-boolean)
    await assert.rejects(
      () =>
        client.call("settings.update", {
          patch: { pricing: { modelSubscriptionCostWithApiPricing: "yes" } },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 2. Seed subscription provider (ChatGPT Plan / Codex) and metered API-key provider
    await sql`
      INSERT INTO thermite_providers (id, kind, name, auth_kind, api_shape, base_url, headers, config, enabled)
      VALUES
        ('prv_codex', 'openai-chatgpt', 'ChatGPT Plan', 'chatgpt_plan', 'plan', 'https://chatgpt.com/backend-api/codex', '{}'::jsonb, '{}'::jsonb, TRUE),
        ('prv_metered', 'openrouter', 'OpenRouter', 'api_key', 'openai_chat', 'https://openrouter.ai/api/v1', '{}'::jsonb, '{}'::jsonb, TRUE)
    `;

    // Seed two runs (one pure subscription run with historical costUsd: null, one API-key run)
    await sql`
      INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, created_at)
      VALUES
        ('cmp_sub', 'codex-benchmark', 'hill_climb', 'name: codex-benchmark\nmode: hill_climb\n', NOW()),
        ('cmp_api', 'metered-benchmark', 'hill_climb', 'name: metered-benchmark\nmode: hill_climb\n', NOW())
    `;

    await srv.record.dispatch({
      type: "run.created",
      runId: "run_sub_1",
      campaignId: "cmp_sub",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    await srv.record.dispatch({
      type: "attempt.submitted",
      runId: "run_sub_1",
      attemptId: "att_sub_1",
      laneId: "lane-1",
      commitRef: "abc123",
      summary: "codex subscription attempt",
      model: { providerId: "prv_codex", modelId: "gpt-6.2-sol", harness: "libfx" },
      usage: {
        inputTokens: 400_000,
        outputTokens: 20_000,
        cacheReadTokens: 280_000,
        cacheWriteTokens: 0,
        costUsd: null,
        calls: 2,
      },
    });
    await srv.record.dispatch({
      type: "run.created",
      runId: "run_api_1",
      campaignId: "cmp_api",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    await srv.record.dispatch({
      type: "attempt.submitted",
      runId: "run_api_1",
      attemptId: "att_api_1",
      laneId: "lane-1",
      commitRef: "def456",
      summary: "metered api attempt",
      model: { providerId: "prv_metered", modelId: "openai/gpt-6.2-sol", harness: "libfx" },
      usage: {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.25,
        calls: 1,
      },
    });

    // Historical LLM requests:
    // - req_sub_sol: gpt-6.2-sol short-context (100k in, 80k cached, 10k out) -> $0.148
    // - req_sub_long: gpt-6.2-sol long-context (>272k: 300k in, 200k cached, 10k out) -> $0.59
    // - req_sub_luna: gpt-6-luna short-context (200k in, 180k cached, 100k out) -> $0.0538
    // - req_api_paid: api_key metered ($0.25)
    const retainMs = nowMs + 30 * 86_400_000;
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id,
        provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
        started_at_ms, duration_ms, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, cost_usd, payload_mode,
        request_bytes, response_bytes, request_truncated, response_truncated, retained_until_ms
      ) VALUES
        ('req_sub_sol', 'run_sub_1', 'cmp_sub', 'att_sub_1', 'lane-1', 'worker', 'sess-1',
         'prv_codex', 'gpt-6.2-sol', 'plan', 'agent', 0, 200,
         ${nowMs - 30_000}, 1200, 100000, 10000, 80000, 0, 0, NULL, 'metadata_only',
         100, 100, FALSE, FALSE, ${retainMs}),
        ('req_sub_long', 'run_sub_1', 'cmp_sub', 'att_sub_1', 'lane-1', 'worker', 'sess-1',
         'prv_codex', 'openai/gpt-6.2-sol-2026-06-01', 'plan', 'agent', 0, 200,
         ${nowMs - 20_000}, 2400, 300000, 10000, 200000, 0, 0, NULL, 'metadata_only',
         100, 100, FALSE, FALSE, ${retainMs}),
        ('req_sub_luna', 'run_sub_1', 'cmp_sub', NULL, 'teacher', 'teacher', 'sess-2',
         'prv_codex', 'gpt-6-luna', 'plan', 'agent', 0, 200,
         ${nowMs - 10_000}, 900, 200000, 100000, 180000, 0, 0, 0, 'metadata_only',
         100, 100, FALSE, FALSE, ${retainMs}),
        ('req_api_paid', 'run_api_1', 'cmp_api', 'att_api_1', 'lane-1', 'worker', 'sess-3',
         'prv_metered', 'openai/gpt-6.2-sol', 'openai_chat', 'agent', 0, 200,
         ${nowMs - 5_000}, 800, 100000, 10000, 0, 0, 0, 0.25, 'metadata_only',
         100, 100, FALSE, FALSE, ${retainMs})
    `;

    const expectedSol = estimateApiModelCostUsd("gpt-6.2-sol", {
      tokensIn: 100_000,
      cacheReadTokens: 80_000,
      tokensOut: 10_000,
    });
    const expectedLong = estimateApiModelCostUsd("openai/gpt-6.2-sol-2026-06-01", {
      tokensIn: 300_000,
      cacheReadTokens: 200_000,
      tokensOut: 10_000,
    });
    const expectedLuna = estimateApiModelCostUsd("gpt-6-luna", {
      tokensIn: 200_000,
      cacheReadTokens: 180_000,
      tokensOut: 100_000,
    });
    assert.equal(expectedSol, 0.148);
    assert.equal(expectedLong, 0.59);
    assert.equal(expectedLuna, 0.0538);

    const expectedSubTotal = Math.round((expectedSol + expectedLong + expectedLuna) * 1e6) / 1e6; // 0.7918
    const expectedAttSubTotal = Math.round((expectedSol + expectedLong) * 1e6) / 1e6; // 0.738
    const expectedGrandTotal = Math.round((expectedSubTotal + 0.25) * 1e6) / 1e6; // 1.0418

    // 3. Toggle ON (default): verify exact SQL/TS parity across analytics, llm_requests, logs, runs, attempts
    const analyticsOn = await client.call("analytics.query", {
      dataset: "llm_requests",
      measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
      groupBy: [],
      filters: [],
      orderBy: [],
      limit: 10,
      timeRange: "24h",
    });
    assert.ok(
      Math.abs(Number(analyticsOn.rows[0]?.cost_usd) - expectedGrandTotal) < 1e-6,
      `Expected analytics sum ${expectedGrandTotal}, got ${String(analyticsOn.rows[0]?.cost_usd)}`,
    );

    const reqListOn = await client.call("llm_requests.list", {
      runId: "run_sub_1",
      errorsOnly: false,
      limit: 10,
    });
    const byReqOn = new Map(reqListOn.requests.map((r) => [r.requestId, r.costUsd]));
    assert.equal(byReqOn.get("req_sub_sol"), expectedSol);
    assert.equal(byReqOn.get("req_sub_long"), expectedLong);
    assert.equal(byReqOn.get("req_sub_luna"), expectedLuna);

    const reqGetOn = await client.call("llm_requests.get", { requestId: "req_sub_sol" });
    assert.equal(reqGetOn.costUsd, expectedSol);

    const logsOn = await client.call("logs.query", {
      runId: "run_sub_1",
      sources: ["llm_request"],
      limit: 10,
      order: "desc",
      includeHistogram: false,
      buckets: 24,
    });
    const solLogOn = logsOn.entries.find((e) => e.requestId === "req_sub_sol");
    assert.ok(solLogOn);
    assert.equal((solLogOn.meta as Record<string, unknown>)?.costUsd, expectedSol);
    assert.match(solLogOn.message, /\$0\.1480/);

    const runsListOn = await client.call("runs.list", {});
    const subRunOn = runsListOn.runs.find((r) => r.runId === "run_sub_1");
    const apiRunOn = runsListOn.runs.find((r) => r.runId === "run_api_1");
    assert.equal(subRunOn?.usage?.costUsd, expectedSubTotal);
    assert.equal(apiRunOn?.usage?.costUsd, 0.25);

    const runGetOn = await client.call("runs.get", { runId: "run_sub_1" });
    assert.equal(runGetOn.usage?.costUsd, expectedSubTotal);

    const attsOn = await client.call("attempts.list", { runId: "run_sub_1" });
    assert.equal(attsOn.attempts[0]?.usage?.costUsd, expectedAttSubTotal);

    // 4. Flip toggle OFF via settings.update -> every surface immediately stops modeling subscription cost
    const updatedOff = await client.call("settings.update", {
      patch: { pricing: { modelSubscriptionCostWithApiPricing: false } },
    });
    assert.deepEqual(updatedOff.settings.pricing, {
      modelSubscriptionCostWithApiPricing: false,
    });

    const analyticsOff = await client.call("analytics.query", {
      dataset: "llm_requests",
      measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
      groupBy: [],
      filters: [],
      orderBy: [],
      limit: 10,
      timeRange: "24h",
    });
    assert.ok(
      Math.abs(Number(analyticsOff.rows[0]?.cost_usd) - 0.25) < 1e-6,
      `Expected analytics sum 0.25 when toggle OFF, got ${String(analyticsOff.rows[0]?.cost_usd)}`,
    );

    const reqListOff = await client.call("llm_requests.list", {
      runId: "run_sub_1",
      errorsOnly: false,
      limit: 10,
    });
    for (const r of reqListOff.requests) {
      assert.equal(r.costUsd, null, `Subscription request ${r.requestId} must be null when OFF`);
    }

    const reqGetOff = await client.call("llm_requests.get", { requestId: "req_sub_sol" });
    assert.equal(reqGetOff.costUsd, null);

    const runsListOff = await client.call("runs.list", {});
    assert.equal(runsListOff.runs.find((r) => r.runId === "run_sub_1")?.usage?.costUsd, null);
    assert.equal(runsListOff.runs.find((r) => r.runId === "run_api_1")?.usage?.costUsd, 0.25);

    const runGetOff = await client.call("runs.get", { runId: "run_sub_1" });
    assert.equal(runGetOff.usage?.costUsd, null);

    const attsOff = await client.call("attempts.list", { runId: "run_sub_1" });
    assert.equal(attsOff.attempts[0]?.usage?.costUsd, null);

    // Audit row was written for settings.pricing_updated
    const audits = await sql<{ action: string }>`
      SELECT action FROM thermite_audit WHERE action = 'settings.pricing_updated'
    `;
    assert.equal(audits.length, 1);

    // 5. Flip toggle back ON -> modeled costs immediately reappear
    await client.call("settings.update", {
      patch: { pricing: { modelSubscriptionCostWithApiPricing: true } },
    });
    const runGetBackOn = await client.call("runs.get", { runId: "run_sub_1" });
    assert.equal(runGetBackOn.usage?.costUsd, expectedSubTotal);
  } finally {
    await srv.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
