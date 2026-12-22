import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { estimateApiModelCostUsd, PRICING_SETTING_KEY } from "@thermite/core/providers";
import { createControlServer, migrateControlDb } from "../src/index.ts";
import { runTelemetryGc } from "../src/telemetry/index.ts";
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

test("30d dashboards recover older/closed runs from usage.recorded without double-counting, GC strips payloads without deleting rows, and migration 017 unwraps double-encoded JSONB", async () => {
  const sql = await createTestPgSql();
  const dir = await mkdtemp(join(tmpdir(), "thermite-history-dash-test-"));
  const DAY = 86_400_000;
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

    await sql`
      INSERT INTO thermite_providers (id, kind, name, auth_kind, api_shape, base_url, headers, config, enabled)
      VALUES
        ('prv_codex', 'openai-chatgpt', 'ChatGPT Plan', 'chatgpt_plan', 'plan', 'https://chatgpt.com/backend-api/codex', '{}'::jsonb, '{}'::jsonb, TRUE),
        ('prv_local', 'ollama', 'Local LLM', 'local_http', 'openai_chat', 'http://127.0.0.1:11434/v1', '{}'::jsonb, '{}'::jsonb, TRUE)
    `;
    await sql`
      INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, created_at)
      VALUES
        ('cmp_old', 'older-failed-run', 'hill_climb', 'name: older-failed-run\nmode: hill_climb\n', NOW()),
        ('cmp_cur', 'active-long-run', 'hill_climb', 'name: active-long-run\nmode: hill_climb\n', NOW())
    `;

    // 1. Seed older closed/archived run (18 days old) with ONLY usage.recorded events (no thermite_llm_requests rows)
    await srv.record.dispatch({
      type: "run.created",
      runId: "run_old_failed",
      campaignId: "cmp_old",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    const testActor = { principalId: "owner:test", principalKind: "owner_session" as const };
    await srv.record.dispatch({
      type: "run.status_changed",
      runId: "run_old_failed",
      status: "closed",
      reason: "failed",
      actor: testActor,
    });
    await srv.record.dispatch({
      type: "run.archived_changed",
      runId: "run_old_failed",
      archived: true,
      actor: testActor,
    });
    // Seed active run
    await srv.record.dispatch({
      type: "run.created",
      runId: "run_cur_active",
      campaignId: "cmp_cur",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });

    // Insert historical usage.recorded events directly with historical timestamps:
    // - seq 9001: 18d ago, run_old_failed, ChatGPT Plan gpt-6-luna, 14 calls, 560k in (40k/call -> short-context!), 500k cached, 2k out
    //   Expected cost = (60k * $0.10 + 500k * $0.01 + 2k * $0.50) / 1e6 = $0.012
    // - seq 9002: 18d ago, run_old_failed, local model ($0)
    // - seq 9003: 5d ago, run_cur_active, uncovered historical usage (gpt-6.2-sol, 2 calls, 100k in, 80k cached, 10k out -> $0.148)
    // - seq 9004: 2m ago, run_cur_active, COVERED by thermite_llm_requests (must NOT be double-counted!)
    const evOldSub = {
      type: "usage.recorded",
      runId: "run_old_failed",
      attemptId: "att_old_1",
      laneId: "lane-1",
      role: "worker",
      model: { providerId: "prv_codex", providerKind: "openai-chatgpt", modelId: "gpt-6-luna" },
      usage: {
        inputTokens: 560_000,
        outputTokens: 2_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        calls: 14,
      },
    };
    const evOldLocal = {
      type: "usage.recorded",
      runId: "run_old_failed",
      attemptId: "att_old_2",
      laneId: "lane-1",
      role: "worker",
      model: { providerId: "prv_local", providerKind: "ollama", modelId: "local-qwen" },
      usage: {
        inputTokens: 400_000,
        outputTokens: 5_000,
        cacheReadTokens: 300_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        calls: 10,
      },
    };
    const evCurOldDay = {
      type: "usage.recorded",
      runId: "run_cur_active",
      attemptId: "att_cur_day5",
      laneId: "lane-1",
      role: "worker",
      model: { providerId: "prv_codex", providerKind: "openai-chatgpt", modelId: "gpt-6.2-sol" },
      usage: {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        calls: 2,
      },
    };
    const evCurCovered = {
      type: "usage.recorded",
      runId: "run_cur_active",
      attemptId: "att_cur_live",
      laneId: "lane-1",
      role: "worker",
      model: { providerId: "prv_codex", providerKind: "openai-chatgpt", modelId: "gpt-6.2-sol" },
      usage: {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        calls: 1,
      },
    };

    await sql`
      INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload) VALUES
        (9001, ${nowMs - 18 * DAY}, 'usage.recorded', 'run_old_failed', NULL, ${JSON.stringify(evOldSub)}::text::jsonb),
        (9002, ${nowMs - 18 * DAY + 60_000}, 'usage.recorded', 'run_old_failed', NULL, ${JSON.stringify(evOldLocal)}::text::jsonb),
        (9003, ${nowMs - 5 * DAY}, 'usage.recorded', 'run_cur_active', NULL, ${JSON.stringify(evCurOldDay)}::text::jsonb),
        (9004, ${nowMs - 120_000}, 'usage.recorded', 'run_cur_active', NULL, ${JSON.stringify(evCurCovered)}::text::jsonb)
    `;

    // Seed live thermite_llm_requests row covering att_cur_live (2m ago)
    const retainMs = nowMs + 14 * DAY;
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id,
        provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
        started_at_ms, duration_ms, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, cost_usd, payload_mode,
        request_bytes, response_bytes, request_truncated, response_truncated,
        request_body, response_body, retained_until_ms
      ) VALUES (
        'req_cur_live', 'run_cur_active', 'cmp_cur', 'att_cur_live', 'lane-1', 'worker', 'sess-cur',
        'prv_codex', 'gpt-6.2-sol', 'plan', 'agent', 0, 200,
        ${nowMs - 150_000}, 1500, 100000, 10000, 80000, 0, 0, NULL, 'truncated',
        650000, 50000, TRUE, FALSE,
        ${JSON.stringify({ prompt: "x".repeat(4000) })}::text::jsonb,
        ${JSON.stringify({ output: "y".repeat(2000) })}::text::jsonb,
        ${retainMs}
      )
    `;

    // Query 30d analytics grouped by run_id: BOTH older closed/archived run AND active run appear!
    const byRun30d = await client.call("analytics.query", {
      dataset: "llm_requests",
      measures: [
        { agg: "sum", field: "cost_usd", alias: "cost_usd" },
        { agg: "sum", field: "total_tokens", alias: "total_tokens" },
        { agg: "count", alias: "requests" },
      ],
      groupBy: ["run_id"],
      filters: [],
      orderBy: [{ field: "total_tokens", dir: "desc" }],
      limit: 20,
      timeRange: "30d",
    });

    const oldRow = byRun30d.rows.find((r) => r.run_id === "run_old_failed");
    const curRow = byRun30d.rows.find((r) => r.run_id === "run_cur_active");
    assert.ok(oldRow, "Older failed/archived run must appear in 30d llm_requests analytics");
    assert.ok(curRow, "Active run must appear in 30d llm_requests analytics");

    // Older run: 562k (sub) + 405k (local) = 967k total tokens, 14 + 10 = 24 requests, $0.012 cost (short-context!)
    assert.equal(oldRow.total_tokens, 967_000);
    assert.equal(oldRow.requests, 24);
    assert.ok(
      Math.abs(Number(oldRow.cost_usd) - 0.012) < 1e-6,
      `Expected older run modeled cost $0.012, got ${String(oldRow.cost_usd)}`,
    );

    // Active run: 110k (5d ago uncovered) + 110k (2m ago live) = 220k (NOT 330k — zero double-counting!),
    // requests = 2 + 1 = 3, cost = $0.148 + $0.148 = $0.296
    assert.equal(curRow.total_tokens, 220_000);
    assert.equal(curRow.requests, 3);
    assert.ok(
      Math.abs(Number(curRow.cost_usd) - 0.296) < 1e-6,
      `Expected active run cost $0.296 without double-counting, got ${String(curRow.cost_usd)}`,
    );

    // 2. Verify GC strips heavy JSONB bodies to metadata_only instead of deleting stopped-run rows
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id,
        provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
        started_at_ms, duration_ms, tokens_in, tokens_out, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, cost_usd, payload_mode,
        request_bytes, response_bytes, request_truncated, response_truncated,
        request_body, response_body, retained_until_ms
      ) VALUES (
        'req_stopped_heavy', 'run_stopped_recent', 'cmp_old', 'att_s1', 'lane-1', 'worker', 'sess-s',
        'prv_codex', 'gpt-6-luna', 'plan', 'agent', 0, 200,
        ${nowMs - 3_600_000}, 900, 100000, 10000, 80000, 0, 0, NULL, 'truncated',
        800000, 100000, TRUE, FALSE,
        ${JSON.stringify({ prompt: "z".repeat(4000) })}::text::jsonb,
        ${JSON.stringify({ output: "w".repeat(2000) })}::text::jsonb,
        ${retainMs}
      )
    `;
    const gcRes = await runTelemetryGc({
      sql,
      nowMs,
      activeRunningRunIds: ["run_cur_active"],
      maxTotalLlmBytes: 8_000,
    });
    assert.ok(
      gcRes.evictedLlmRequests >= 1,
      "GC must strip payload from stopped run under byte cap",
    );
    const [strippedRow] = await sql<{
      request_id: string;
      payload_mode: string;
      request_body: unknown;
      response_body: unknown;
      tokens_in: number;
    }>`
      SELECT request_id, payload_mode, request_body, response_body, tokens_in
        FROM thermite_llm_requests
       WHERE request_id = 'req_stopped_heavy'
    `;
    assert.ok(strippedRow, "Stopped run row must be preserved after GC payload stripping");
    assert.equal(strippedRow.payload_mode, "metadata_only");
    assert.equal(strippedRow.request_body, null);
    assert.equal(strippedRow.response_body, null);
    assert.equal(Number(strippedRow.tokens_in), 100_000);

    // 3. Verify migration 017 unwraps double-encoded JSONB strings (postgres.js regression)
    const doubleAttJson = JSON.stringify({
      attemptId: "att_dbl_1",
      runId: "run_old_failed",
      status: "judged",
      verdict: { outcome: "fail", score: -1.5 },
    });
    const doubleEvJson = JSON.stringify({
      type: "attempt.judged",
      runId: "run_old_failed",
      attemptId: "att_dbl_1",
      verdict: { outcome: "fail" },
    });
    await sql`
      INSERT INTO thermite_projections (table_name, id, run_id, data, updated_at)
      VALUES ('attempts', 'att_dbl_1', 'run_old_failed', to_jsonb(${doubleAttJson}::text), ${nowMs - 2 * DAY})
    `;
    await sql`
      INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
      VALUES (9010, ${nowMs - 2 * DAY}, 'attempt.judged', 'run_old_failed', NULL, to_jsonb(${doubleEvJson}::text))
    `;

    // Re-run idempotent migrations -> unwraps double-encoded JSONB strings in place
    await migrateControlDb(sql);

    const attAnalytics = await client.call("analytics.query", {
      dataset: "attempts",
      measures: [{ agg: "count", alias: "attempts" }],
      groupBy: ["run_id", "outcome"],
      filters: [{ field: "run_id", op: "eq", value: "run_old_failed" }],
      orderBy: [],
      limit: 10,
      timeRange: "30d",
    });
    assert.deepEqual(attAnalytics.rows, [
      { run_id: "run_old_failed", outcome: "fail", attempts: 1 },
    ]);
  } finally {
    await srv.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
