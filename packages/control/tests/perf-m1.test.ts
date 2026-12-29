import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import { estimateApiModelCostUsd } from "@thermite/core/providers";
import {
  authenticateRequest,
  bootstrapOwner,
  changeOwnerPassword,
  createGrantToken,
  isOwnerCredentialRoute,
  loginOwner,
  logoutOwner,
  revokeGrant,
  SESSION_COOKIE_NAME,
  updateOwnerProfile,
} from "../src/auth/index.ts";
import { createControlServer } from "../src/index.ts";
import { createKnowledgeStore, projectVirtualAttemptLogTreeFiles } from "../src/kb/index.ts";
import {
  CONTROL_TABLES,
  createControlRecord,
  getControlStateIndex,
  migrateControlDb,
} from "../src/record/index.ts";
import {
  backfillLlmPerfColumns,
  CURRENT_PRICING_VERSION,
  compileAnalyticsQuery,
  createLlmExchangeStore,
  createLogIngestWriter,
  createTelemetryQueryStore,
  gcExpiredAuditRows,
  loadEffectiveAttemptCosts,
  loadEffectiveRunCosts,
  runAnalyticsQuery,
  runTelemetryGc,
} from "../src/telemetry/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

function wrapCountingSql(inner: PluginSql): {
  sql: PluginSql;
  queries: string[];
  reset(): void;
} {
  const queries: string[] = [];
  const exec: PluginSql = async (strings, ...values) => {
    queries.push(strings.join("?"));
    return inner(strings, ...values);
  };
  if (inner.unsafe) {
    const innerUnsafe = inner.unsafe.bind(inner);
    exec.unsafe = async (query, params) => {
      queries.push(query);
      return innerUnsafe(query, params);
    };
  }
  if (inner.begin) {
    const innerBegin = inner.begin.bind(inner);
    exec.begin = (fn) => innerBegin((tx) => fn(wrapCountingSql(tx).sql));
  }
  return {
    sql: exec,
    queries,
    reset() {
      queries.length = 0;
    },
  };
}

test("M1.1: migration 019 creates all 32 tables, 4 LLM columns, 12 hot-path indexes & opt-in ledger skips 017 on restart", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql, { useLedger: true });

    assert.equal(CONTROL_TABLES.length, 32);
    assert.ok(CONTROL_TABLES.includes("thermite_schema_migrations"));

    const colRows = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'thermite_llm_requests'
    `;
    const cols = new Set(colRows.map((r) => r.column_name));
    for (const c of [
      "modeled_cost_usd",
      "pricing_version",
      "stored_payload_bytes",
      "content_preview",
    ]) {
      assert.ok(cols.has(c), `expected column thermite_llm_requests.${c}`);
    }

    const idxRows = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `;
    const idxs = new Set(idxRows.map((r) => r.indexname));
    const expectedIndexes = [
      "idx_kb_items_run_slot_kind_id",
      "idx_kb_items_blob_sha256",
      "idx_thermite_events_usage_run_at",
      "idx_thermite_events_run_type_seq",
      "idx_thermite_events_run_at_seq",
      "idx_thermite_events_type_at",
      "idx_log_chunks_run_ms",
      "idx_log_chunks_err_warn_ms",
      "idx_llm_requests_thermy_ms",
      "idx_llm_requests_gc_payload",
      "idx_llm_requests_run_duration",
      "idx_projections_table_updated",
    ];
    for (const idx of expectedIndexes) {
      assert.ok(idxs.has(idx), `expected index ${idx} to exist`);
    }

    const ledgerRows = await sql<{ id: string }>`
      SELECT id FROM thermite_schema_migrations ORDER BY id ASC
    `;
    assert.ok(ledgerRows.some((r) => r.id === "017_unwrap_double_encoded_jsonb"));
    assert.ok(ledgerRows.some((r) => r.id === "019_perf_indexes_and_cost_columns"));

    // Insert a double-encoded JSONB row; ledger-enabled restart MUST skip 017 (< 50 ms)
    const dbl = JSON.stringify({ type: "test.double", marker: 1 });
    await sql`
      INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
      VALUES (99001, 1000, 'test.double', 'run_mig', NULL, to_jsonb(${dbl}::text))
    `;

    const t0 = performance.now();
    await migrateControlDb(sql, { useLedger: true });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 250, `Expected fast ledger restart, took ${elapsedMs.toFixed(1)}ms`);

    const [afterLedger] = await sql<{ kind: string }>`
      SELECT jsonb_typeof(payload) AS kind FROM thermite_events WHERE seq = 99001
    `;
    assert.equal(
      afterLedger?.kind,
      "string",
      "useLedger: true must skip already-applied 017_unwrap_double_encoded_jsonb",
    );

    // Bare migrateControlDb(sql) remains 100% idempotent and unwraps 017
    await migrateControlDb(sql);
    const [afterBare] = await sql<{ kind: string }>`
      SELECT jsonb_typeof(payload) AS kind FROM thermite_events WHERE seq = 99001
    `;
    assert.equal(
      afterBare?.kind,
      "object",
      "bare migrateControlDb(sql) must still run 017_unwrap_double_encoded_jsonb",
    );
  } finally {
    await sql.end();
  }
});

test("M1.2: unconditional write-time cost/bytes/preview, resumable backfill, zero-regex analytics & audit GC", async () => {
  const sql = await createTestPgSql();
  const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
  const DAY = 86_400_000;
  try {
    await migrateControlDb(sql);

    await sql`
      INSERT INTO thermite_providers (id, kind, name, auth_kind, api_shape, base_url, headers, config, enabled)
      VALUES
        ('prv_sub_metered', 'openai-chatgpt', 'Sub Metered Shape', 'chatgpt_plan', 'openai_chat', 'https://chatgpt.com/backend-api/codex', '{}'::jsonb, '{}'::jsonb, TRUE),
        ('prv_grok', 'grok', 'Grok Plan', 'grok_plan', 'plan', 'https://api.x.ai/v1', '{}'::jsonb, '{}'::jsonb, TRUE),
        ('prv_paid', 'openrouter', 'OpenRouter', 'api_key', 'openai_chat', 'https://openrouter.ai/api/v1', '{}'::jsonb, '{}'::jsonb, TRUE)
    `;

    // 1. LlmExchangeStore populates modeled_cost_usd, pricing_version, stored_payload_bytes, content_preview unconditionally
    const store = createLlmExchangeStore({ sql, now: () => nowMs });
    store.record({
      requestId: "req_sub_m1",
      runId: "run_m1",
      campaignId: "cmp_m1",
      attemptId: "att_m1",
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess-1",
      providerId: "prv_sub_metered",
      modelId: "gpt-6.2-sol",
      apiShape: "openai_chat", // NOT "plan", but provider has auth_kind = 'chatgpt_plan'!
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: nowMs - 60_000,
      ttftMs: 120,
      durationMs: 1_200,
      tokensIn: 100_000,
      tokensOut: 10_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      stopReason: "stop",
      errorMessage: null,
      requestBody: { messages: [{ role: "user", content: "Optimize matmul tile size" }] },
      responseBody: { text: "Switched to 64x64 register blocking." },
    });
    store.record({
      requestId: "req_grok_long",
      runId: "run_m1",
      campaignId: "cmp_m1",
      attemptId: "att_m1",
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess-1",
      providerId: "prv_grok",
      modelId: "grok-4.7",
      apiShape: "plan",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: nowMs - 50_000,
      ttftMs: 200,
      durationMs: 2_000,
      tokensIn: 250_000, // > 200k Grok long-context threshold (2x in / 2x out)!
      tokensOut: 10_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      stopReason: "stop",
      errorMessage: null,
      requestBody: { messages: [{ role: "user", content: "Long context Grok check" }] },
      responseBody: { text: "Verified long context pricing." },
    });
    await store.flush();

    const [rowSub] = await sql<{
      modeled_cost_usd: number | null;
      pricing_version: number;
      stored_payload_bytes: number;
      content_preview: string | null;
    }>`
      SELECT modeled_cost_usd, pricing_version, stored_payload_bytes, content_preview
        FROM thermite_llm_requests WHERE request_id = 'req_sub_m1'
    `;
    const expSol = estimateApiModelCostUsd("gpt-6.2-sol", {
      tokensIn: 100_000,
      cacheReadTokens: 80_000,
      tokensOut: 10_000,
    });
    const expGrokLong = estimateApiModelCostUsd("grok-4.7", {
      tokensIn: 250_000,
      cacheReadTokens: 50_000,
      tokensOut: 10_000,
    });
    assert.equal(Number(rowSub?.modeled_cost_usd), expSol);
    assert.equal(Number(rowSub?.pricing_version), CURRENT_PRICING_VERSION);
    assert.ok(Number(rowSub?.stored_payload_bytes) > 0);
    assert.match(String(rowSub?.content_preview ?? ""), /Optimize matmul tile size/);
    assert.match(String(rowSub?.content_preview ?? ""), /64x64 register blocking/);

    // 2. Insert raw-SQL unbackfilled rows (`pricing_version = 0`) and verify exact cost BEFORE backfill
    const retainMs = nowMs + 14 * DAY;
    for (let i = 0; i < 5; i += 1) {
      await sql`
        INSERT INTO thermite_llm_requests (
          request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id,
          provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
          started_at_ms, duration_ms, tokens_in, tokens_out, cache_read_tokens,
          cache_write_tokens, reasoning_tokens, cost_usd, payload_mode,
          request_bytes, response_bytes, request_truncated, response_truncated,
          request_body, response_body, retained_until_ms
        ) VALUES (
          ${`req_raw_${i}`}, 'run_m1', 'cmp_m1', 'att_raw', 'lane-1', 'worker', 'sess-raw',
          'prv_sub_metered', 'gpt-6-luna', 'plan', 'agent', 0, 200,
          ${nowMs - 40_000 + i * 1_000}, 500, 100000, 10000, 0, 0, 0, NULL, 'truncated',
          500, 500, FALSE, FALSE,
          ${JSON.stringify({ prompt: `raw prompt ${i}` })}::text::jsonb,
          ${JSON.stringify({ text: `raw reply ${i}` })}::text::jsonb,
          ${retainMs}
        )
      `;
    }
    const expRawOne = estimateApiModelCostUsd("gpt-6-luna", {
      tokensIn: 100_000,
      tokensOut: 10_000,
    });
    assert.ok(expSol !== null && expGrokLong !== null && expRawOne !== null);
    const expTotal = Math.round((expSol + expGrokLong + expRawOne * 5) * 1e6) / 1e6;

    // Compiled analytics SQL must be compact (< 4 KiB) with ZERO REGEXP_REPLACE and ZERO correlated NOT EXISTS
    const compiled = compileAnalyticsQuery(
      {
        dataset: "llm_requests",
        measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
        groupBy: [],
        filters: [],
        orderBy: [],
        limit: 10,
        timeRange: "30d",
      },
      { unrestricted: true, allowAudit: true },
      nowMs,
      { modelSubscriptionCostWithApiPricing: true, includeUsageEvents: false },
    );
    assert.ok(
      compiled.sqlText.length < 4_096,
      `Expected compact analytics SQL (< 4 KiB), got ${compiled.sqlText.length} bytes`,
    );
    assert.equal(compiled.sqlText.includes("REGEXP_REPLACE"), false);
    assert.equal(compiled.sqlText.includes("NOT EXISTS"), false);

    // Exact cost via analytics.query & loadEffectiveRunCosts BEFORE backfill (mixed pricing_version 0 & 1)
    const analyticsBefore = await runAnalyticsQuery(
      sql,
      {
        dataset: "llm_requests",
        measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
        groupBy: [],
        filters: [],
        orderBy: [],
        limit: 10,
        timeRange: "30d",
      },
      { unrestricted: true, allowAudit: true },
      { nowMs, modelSubscriptionCostWithApiPricing: true },
    );
    assert.ok(
      Math.abs(Number(analyticsBefore.rows[0]?.cost_usd) - expTotal) < 1e-6,
      `Expected ${expTotal}, got ${String(analyticsBefore.rows[0]?.cost_usd)}`,
    );

    const runCostsOn = await loadEffectiveRunCosts(sql, ["run_m1"], true);
    assert.equal(runCostsOn.get("run_m1")?.effectiveCostUsd, expTotal);
    assert.equal(runCostsOn.get("run_m1")?.hasSubscriptionRows, true);

    const runCostsOff = await loadEffectiveRunCosts(sql, ["run_m1"], false);
    assert.equal(runCostsOff.get("run_m1")?.effectiveCostUsd, null);
    assert.equal(runCostsOff.get("run_m1")?.hasSubscriptionRows, true);

    const attCostsOn = await loadEffectiveAttemptCosts(sql, "run_m1", ["att_m1", "att_raw"], true);
    assert.equal(
      attCostsOn.get("att_m1")?.effectiveCostUsd,
      Math.round((expSol + expGrokLong) * 1e6) / 1e6,
    );
    assert.equal(
      attCostsOn.get("att_raw")?.effectiveCostUsd,
      Math.round(expRawOne * 5 * 1e6) / 1e6,
    );

    // 3. Resumable batched backfill populates all 5 unbackfilled rows in batches of 2
    const bf = await backfillLlmPerfColumns(sql, { batchSize: 2 });
    assert.equal(bf.updated, 5);
    assert.equal(bf.batches, 3);
    assert.equal(bf.completed, true);

    const [bfCheck] = await sql<{
      pricing_version: number;
      modeled_cost_usd: number;
      stored_payload_bytes: number;
      content_preview: string | null;
    }>`
      SELECT pricing_version, modeled_cost_usd, stored_payload_bytes, content_preview
        FROM thermite_llm_requests WHERE request_id = 'req_raw_0'
    `;
    assert.equal(Number(bfCheck?.pricing_version), CURRENT_PRICING_VERSION);
    assert.equal(Number(bfCheck?.modeled_cost_usd), expRawOne);
    assert.ok(Number(bfCheck?.stored_payload_bytes) > 0);
    assert.match(String(bfCheck?.content_preview ?? ""), /raw prompt 0/);

    // Second backfill call is a no-op
    const bf2 = await backfillLlmPerfColumns(sql, { batchSize: 2 });
    assert.equal(bf2.updated, 0);
    assert.equal(bf2.completed, true);

    // 4. Audit retention GC prunes rows older than 90d while preserving fresh rows,
    //    and LLM payload stripping zeroes stored_payload_bytes & content_preview.
    await sql`
      INSERT INTO thermite_audit (at, action, capability, principal_id, principal_kind, ok)
      VALUES
        (${new Date(nowMs - 120 * DAY).toISOString()}::timestamptz, 'old.act1', 'runs:read', 'owner:a', 'owner_session', TRUE),
        (${new Date(nowMs - 95 * DAY).toISOString()}::timestamptz, 'old.act2', 'runs:read', 'owner:a', 'owner_session', TRUE),
        (${new Date(nowMs - 10 * DAY).toISOString()}::timestamptz, 'fresh.act', 'runs:read', 'owner:a', 'owner_session', TRUE)
    `;
    const gcRes = await runTelemetryGc({
      sql,
      nowMs,
      maxTotalLlmBytes: 100, // Force stripping populated rows
      auditRetentionDays: 90,
      auditBatchSize: 1,
    });
    assert.equal(gcRes.expiredAuditRows, 2);
    assert.ok(gcRes.evictedLlmRequests >= 1);

    const remAudits = await sql<{ action: string }>`SELECT action FROM thermite_audit`;
    assert.deepEqual(
      remAudits.map((r) => r.action),
      ["fresh.act"],
    );
    assert.equal(await gcExpiredAuditRows(sql, { nowMs, retentionDays: 90 }), 0);

    const [stripped] = await sql<{
      payload_mode: string;
      stored_payload_bytes: number;
      content_preview: string | null;
    }>`
      SELECT payload_mode, stored_payload_bytes, content_preview
        FROM thermite_llm_requests WHERE request_id = 'req_sub_m1'
    `;
    assert.equal(stripped?.payload_mode, "metadata_only");
    assert.equal(Number(stripped?.stored_payload_bytes), 0);
    assert.equal(stripped?.content_preview, null);
  } finally {
    await sql.end();
  }
});

test("M1.3: SQL GROUP BY logs.facets exactness, zero-TOAST content_preview fallback & kb.tree SQL depth=1", async () => {
  const sql = await createTestPgSql();
  const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
  try {
    await migrateControlDb(sql);

    // Seed log chunks, LLM requests (1 with content_preview, 1 raw with NULL content_preview), events, audit
    const ingest = createLogIngestWriter({ sql, now: () => nowMs });
    ingest.push({
      streamId: "job:j1",
      source: "attempt_log",
      stream: "stdout",
      level: "info",
      runId: "run_f1",
      campaignId: "cmp_f1",
      attemptId: "att_f1",
      jobId: "j1",
      stepId: "build",
      machineId: "m1",
      outcome: "ok",
      atMs: nowMs - 30_000,
      text: "build line 1\n",
    });
    ingest.push({
      streamId: "job:j1",
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run_f1",
      campaignId: "cmp_f1",
      attemptId: "att_f1",
      jobId: "j1",
      stepId: "build",
      machineId: "m1",
      outcome: "ok",
      atMs: nowMs - 25_000,
      text: "fatal compile warning exit=134\n",
    });
    await ingest.flush();

    const llmStore = createLlmExchangeStore({ sql, now: () => nowMs });
    llmStore.record({
      requestId: "req_f_ok",
      runId: "run_f1",
      campaignId: "cmp_f1",
      attemptId: "att_f1",
      role: "worker",
      sessionId: "s1",
      providerId: "p1",
      modelId: "gpt-6.2-sol",
      apiShape: "openai_chat",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: nowMs - 20_000,
      ttftMs: 50,
      durationMs: 400,
      tokensIn: 1000,
      tokensOut: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      stopReason: "stop",
      errorMessage: null,
      requestBody: { prompt: "fast preview prompt" },
      responseBody: { text: "fast preview answer" },
    });
    llmStore.record({
      requestId: "req_f_429",
      runId: "run_f1",
      campaignId: "cmp_f1",
      attemptId: "att_f1",
      role: "worker",
      sessionId: "s1",
      providerId: "p1",
      modelId: "gpt-6-luna",
      apiShape: "openai_chat",
      purpose: "agent",
      retryAttempt: 1,
      httpStatus: 429,
      startedAtMs: nowMs - 15_000,
      ttftMs: null,
      durationMs: 300,
      tokensIn: 500,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      stopReason: "rate_limited",
      errorMessage: "rate limited",
      requestBody: null,
      responseBody: null,
    });
    await llmStore.flush();

    // Insert raw LLM row with NULL content_preview to verify PK-only fallback on logs.query
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, attempt_id, role, session_id,
        provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
        started_at_ms, duration_ms, tokens_in, tokens_out, payload_mode,
        request_bytes, response_bytes, request_truncated, response_truncated,
        request_body, response_body, retained_until_ms
      ) VALUES (
        'req_f_nullprev', 'run_f1', 'cmp_f1', 'att_f1', 'worker', 's1',
        'p1', 'gpt-6.2-sol', 'openai_chat', 'agent', 0, 200,
        ${nowMs - 10_000}, 250, 100, 50, 'truncated',
        100, 100, FALSE, FALSE,
        ${JSON.stringify({ prompt: "legacy raw prompt" })}::text::jsonb,
        ${JSON.stringify({ text: "legacy raw reply" })}::text::jsonb,
        ${nowMs + 86_400_000}
      )
    `;

    await sql`
      INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
      VALUES (101, ${nowMs - 5_000}, 'attempt.failed', 'run_f1', 'm1', '{"outcome":"invalid"}'::jsonb)
    `;
    await sql`
      INSERT INTO thermite_audit (at, action, capability, principal_id, principal_kind, ok)
      VALUES (${new Date(nowMs - 2_000).toISOString()}::timestamptz, 'runs.list', 'runs:read', 'owner:a', 'owner_session', TRUE)
    `;

    const tel = createTelemetryQueryStore({ sql, now: () => nowMs });
    const scope = { unrestricted: true, allowAudit: true } as const;

    const facets = await tel.queryFacets(
      { fromMs: nowMs - 60_000, toMs: nowMs, buckets: 12, topN: 10 },
      scope,
    );
    // 2 chunk lines + 3 llm rows + 1 event + 1 audit = 7 exact
    assert.equal(facets.totalMatched, 7);
    const histTotal = facets.histogram.reduce((s, b) => s + b.total, 0);
    assert.equal(histTotal, 7);
    const bySource = new Map(facets.facets.source.map((b) => [b.value, b.count]));
    assert.equal(bySource.get("attempt_log"), 2);
    assert.equal(bySource.get("llm_request"), 3);
    assert.equal(bySource.get("domain_event"), 1);
    assert.equal(bySource.get("system_log"), 1);
    const byLevel = new Map(facets.facets.level.map((b) => [b.value, b.count]));
    assert.equal(byLevel.get("error"), 2); // 1 stderr chunk + 1 attempt.failed event
    assert.equal(byLevel.get("warn"), 1); // 1 HTTP 429 LLM row
    assert.equal(byLevel.get("info"), 4); // 1 stdout chunk + 2 HTTP 200 LLM + 1 ok audit

    // Verify logs.query includeContentPreview returns both precomputed AND PK-fallback preview
    const logs = await tel.queryLogs(
      {
        runId: "run_f1",
        sources: ["llm_request"],
        includeContentPreview: true,
        limit: 10,
        order: "desc",
        includeHistogram: false,
        buckets: 12,
      },
      scope,
    );
    const precomputed = logs.entries.find((e) => e.requestId === "req_f_ok");
    const pkFallback = logs.entries.find((e) => e.requestId === "req_f_nullprev");
    assert.match(String(precomputed?.contentPreview ?? ""), /fast preview prompt/);
    assert.match(String(pkFallback?.contentPreview ?? ""), /legacy raw prompt/);

    // Verify punctuation token (`exit=134`) still triggers ILIKE fallback in logs.query
    const punctLogs = await tel.queryLogs(
      {
        runId: "run_f1",
        q: "exit=134",
        sources: ["attempt_log"],
        limit: 10,
        order: "desc",
        includeHistogram: false,
        buckets: 12,
      },
      scope,
    );
    assert.equal(punctLogs.entries.length, 1);

    // Verify kb.tree SQL depth=1 grouping + metadata-only virtual attempt-log projection
    const kbSql = await createTestPgSql();
    try {
      await migrateControlDb(kbSql);
      const kb = createKnowledgeStore({ sql: kbSql });
      const col = await kb.createCollection({
        name: "Campaign KB",
        kind: "campaign",
        campaignId: "cmp_f1",
      });
      await kb.writeItem({
        collectionId: col.collectionId,
        path: "root-note.md",
        title: "Root Note",
        content: "Top-level file",
      });
      await kb.writeItem({
        collectionId: col.collectionId,
        path: "research/papers/p1.md",
        title: "Paper 1",
        content: "Content 1",
      });
      await kb.writeItem({
        collectionId: col.collectionId,
        path: "research/notes/n1.md",
        title: "Note 1",
        content: "Content 2",
      });

      const record = await createControlRecord({ sql: kbSql, now: () => nowMs });
      await record.dispatch({
        type: "run.created",
        runId: "run_kb_1",
        campaignId: "cmp_f1",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId: "run_kb_1",
        attemptId: "att_kb_1",
        laneId: "lane-1",
        commitRef: "aaaa1111",
        summary: "kb test attempt",
      });

      const treeRoot = await kb.listTree({
        collectionId: col.collectionId,
        depth: 1,
        state: record.getState(),
      });
      assert.deepEqual(
        treeRoot.entries.map((e) => ({
          path: e.path,
          type: e.type,
          childCount: e.childCount,
          virtual: Boolean(e.virtual),
        })),
        [
          { path: "attempt-log", type: "folder", childCount: 1, virtual: true },
          { path: "research", type: "folder", childCount: 2, virtual: false },
          { path: "root-note.md", type: "file", childCount: undefined, virtual: false },
        ],
      );

      const treeResearch = await kb.listTree({
        collectionId: col.collectionId,
        prefix: "research",
        depth: 1,
        state: record.getState(),
      });
      assert.deepEqual(
        treeResearch.entries.map((e) => ({ path: e.path, type: e.type, childCount: e.childCount })),
        [
          { path: "research/notes", type: "folder", childCount: 1 },
          { path: "research/papers", type: "folder", childCount: 1 },
        ],
      );

      // Non-attempt-log prefix short-circuits virtual projection to 0 items
      const prunedVirtual = projectVirtualAttemptLogTreeFiles({
        state: record.getState(),
        collectionId: col.collectionId,
        campaignId: "cmp_f1",
        prefix: "research",
        depth: 1,
      });
      assert.equal(prunedVirtual.length, 0);
    } finally {
      await kbSql.end();
    }
  } finally {
    await sql.end();
  }
});

test("M1.4: reducer timestamps (0 event scans), additive CORE_ACTIONS params, events.list dynamic WHERE & attempts.diff LRU", async () => {
  const baseSql = await createTestPgSql();
  const counting = wrapCountingSql(baseSql);
  const dir = await mkdtemp(join(tmpdir(), "thermite-m1-door-"));
  const reposDir = join(dir, "repos");
  const nowMs = Date.UTC(2026, 11, 28, 15, 0, 0);
  let clock = nowMs;

  const srv = await createControlServer({
    sql: counting.sql,
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    reposDir,
    noAuthLoopback: true,
    now: () => clock,
  });

  try {
    const client = createThermiteClient({ baseUrl: srv.url });

    // Create a tiny bare git repo with 2 commits for attempts.diff LRU test
    const workDir = join(dir, "work");
    const bareDir = join(reposDir, "run_ts_1.git");
    await mkdir(workDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    await execFileP("git", ["init", "-q"], { cwd: workDir, env: gitEnv });
    await writeFile(join(workDir, "kernel.c"), "int f(void) { return 1; }\n");
    await execFileP("git", ["add", "kernel.c"], { cwd: workDir, env: gitEnv });
    await execFileP("git", ["commit", "-q", "-m", "base"], { cwd: workDir, env: gitEnv });
    await writeFile(join(workDir, "kernel.c"), "int f(void) { return 2; }\n");
    await execFileP("git", ["add", "kernel.c"], { cwd: workDir, env: gitEnv });
    await execFileP("git", ["commit", "-q", "-m", "candidate"], { cwd: workDir, env: gitEnv });
    const { stdout: headShaOut } = await execFileP("git", ["rev-parse", "HEAD"], {
      cwd: workDir,
      env: gitEnv,
    });
    const headSha = headShaOut.trim();
    await execFileP("git", ["clone", "--bare", "-q", workDir, bareDir], { env: gitEnv });

    const campYaml = [
      "name: perf-m1-camp",
      "mode: hill_climb",
      "device: cpu",
      "runtime:",
      "  dockerfileInline: |",
      "    FROM alpine:3.20",
      "    RUN echo heavy-inline-dockerfile",
      "score:",
      "  metric: time_ms",
      "  direction: min",
      "run: ./bench",
    ].join("\n");

    await baseSql`
      INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, created_at)
      VALUES ('cmp_m1', 'perf-m1-camp', 'hill_climb', ${campYaml}, NOW())
    `;

    await srv.record.dispatch({
      type: "run.created",
      runId: "run_ts_1",
      campaignId: "cmp_m1",
      mode: "hill_climb",
      campaignYaml: campYaml,
      config: {
        mode: "hill_climb",
        live: false,
        gitPolicy: { onChampion: "none" },
        kb: {
          collectionId: "kbc_1",
          briefing: [{ title: "Big Briefing", content: "B".repeat(4000) }],
        },
      },
    });
    await srv.record.dispatch({
      type: "machine.enrolled",
      machineId: "m1",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 8 }],
    });
    await srv.record.dispatch({
      type: "machine.wall_checked",
      machineId: "m1",
      passed: true,
      proofDigest: "sha256:test-proof",
    });

    clock += 1_000;
    for (let i = 1; i <= 3; i += 1) {
      clock += 500;
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId: "run_ts_1",
        attemptId: `att_${i}`,
        laneId: "lane-1",
        commitRef: headSha,
        summary: `candidate ${i}`,
      });
      await srv.record.dispatch({
        type: "job.dispatched",
        machineId: "m1",
        jobId: `job_${i}`,
        runId: "run_ts_1",
        attemptId: `att_${i}`,
        laneId: "lane-1",
        deviceIds: ["cpu-0"],
        kind: "measure",
        deadlineAt: clock + 60_000,
      });
      clock += i === 1 ? 300 : 250;
      await srv.record.dispatch({
        type: "job.finished",
        jobId: `job_${i}`,
        runId: "run_ts_1",
        machineId: "m1",
        outcome: "ok",
        ...(i === 1
          ? {}
          : {
              stepResults: [
                { id: "build", kind: "build", outcome: "ok", durationMs: 100 },
                { id: "measure", kind: "check", outcome: "ok", durationMs: 150 },
              ],
            }),
      });
      clock += 50;
      await srv.record.dispatch({
        type: "attempt.judged",
        runId: "run_ts_1",
        attemptId: `att_${i}`,
        verdict: {
          outcome: "improve",
          metricDelta: -i,
          metrics: { primary: 100 - i, extra: { rss_mb: 128 + i } },
        },
        judgePlugin: "stat",
        judgeVersion: "1.0.0",
      });
    }

    // Open 3 needs to test needs.list pagination
    for (let i = 1; i <= 3; i += 1) {
      await srv.record.dispatch({
        type: "need.opened",
        needId: `need_${i}`,
        runId: "run_ts_1",
        kind: "custom",
        summary: `Need ${i}`,
        scope: { laneId: "lane-1" },
      });
    }

    // Verify secondary index reflects state cleanly
    const sIdx = getControlStateIndex(srv.record.getState());
    assert.equal(sIdx.attemptsByRun.get("run_ts_1")?.length, 3);
    assert.equal(sIdx.openNeedsByRun.get("run_ts_1")?.length, 3);
    assert.equal(sIdx.activeJobsByMachine.get("m1")?.length ?? 0, 0);

    // 1. runs.list({ includeCost: false }) skips LLM cost queries AND thermite_events scan!
    counting.reset();
    const listNoCost = await client.call("runs.list", { includeCost: false });
    assert.equal(listNoCost.runs.length, 1);
    assert.equal(listNoCost.runs[0]?.createdAt, new Date(nowMs).toISOString());
    assert.equal(
      counting.queries.some((q) => q.includes("thermite_llm_requests")),
      false,
      "runs.list({ includeCost: false }) must execute 0 LLM cost queries",
    );
    assert.equal(
      counting.queries.some((q) => q.includes("thermite_events")),
      false,
      "runs.list must read createdAt from RunState with 0 thermite_events queries",
    );

    // 2. runs.get({ view: "summary" }) omits config.kb.briefing & runtime.dockerfileInline; "full" keeps them
    const runSummary = await client.call("runs.get", { runId: "run_ts_1", view: "summary" });
    assert.equal(
      (runSummary.config.kb as Record<string, unknown> | undefined)?.briefing,
      undefined,
    );
    assert.equal(runSummary.runtime?.dockerfileInline, undefined);

    const runFull = await client.call("runs.get", { runId: "run_ts_1", view: "full" });
    assert.ok(Array.isArray((runFull.config.kb as Record<string, unknown> | undefined)?.briefing));
    assert.match(String(runFull.runtime?.dockerfileInline ?? ""), /heavy-inline-dockerfile/);

    // 3. attempts.list({ compact: true, limit: 2, offset: 0 }) -> total=3, hasMore=true, 0 thermite_events scans!
    counting.reset();
    const attCompact = await client.call("attempts.list", {
      runId: "run_ts_1",
      limit: 2,
      offset: 0,
      compact: true,
    });
    assert.equal(attCompact.attempts.length, 2);
    assert.equal(attCompact.total, 3);
    assert.equal(attCompact.hasMore, true);
    assert.equal(attCompact.attempts[0]?.stepResults, undefined);
    assert.equal(attCompact.attempts[0]?.extraMetrics, undefined);
    assert.equal(attCompact.attempts[0]?.durationMs, 300);
    assert.ok(attCompact.attempts[0]?.createdAt);
    assert.equal(
      counting.queries.some(
        (q) =>
          q.includes("attempt.submitted") ||
          q.includes("job.dispatched") ||
          q.includes("job.finished"),
      ),
      false,
      "attempts.list must use reducer timestamps with 0 legacy thermite_events timestamp scans",
    );

    // Page 2 -> hasMore=false, compact=false includes stepResults & extraMetrics
    const attPage2 = await client.call("attempts.list", {
      runId: "run_ts_1",
      limit: 2,
      offset: 2,
      compact: false,
    });
    assert.equal(attPage2.attempts.length, 1);
    assert.equal(attPage2.total, 3);
    assert.equal(attPage2.hasMore, false);
    assert.equal(attPage2.attempts[0]?.stepResults?.length, 2);
    assert.equal(attPage2.attempts[0]?.extraMetrics?.rss_mb, 131);

    // 4. needs.list({ limit, offset }) pagination
    const needsP1 = await client.call("needs.list", { runId: "run_ts_1", limit: 2, offset: 0 });
    const needsP2 = await client.call("needs.list", { runId: "run_ts_1", limit: 2, offset: 2 });
    assert.equal(needsP1.needs.length, 2);
    assert.equal(needsP2.needs.length, 1);

    // 5. campaigns.list({ includeYaml: false }) vs true
    const campsLight = await client.call("campaigns.list", { includeYaml: false });
    assert.equal(campsLight.campaigns.length, 1);
    assert.equal(campsLight.campaigns[0]?.yaml, "");
    const campsFull = await client.call("campaigns.list", { includeYaml: true });
    assert.match(campsFull.campaigns[0]?.yaml ?? "", /heavy-inline-dockerfile/);

    // 6. events.list unscoped dynamic WHERE
    const evsFiltered = await client.call("events.list", {
      runId: "run_ts_1",
      type: "attempt.submitted",
      limit: 10,
    });
    assert.equal(evsFiltered.events.length, 3);
    assert.ok(evsFiltered.events.every((e) => e.type === "attempt.submitted"));

    // 7. attempts.diff returns exact diff & hits LRU cache on repeat call
    const diff1 = await client.call("attempts.diff", { runId: "run_ts_1", attemptId: "att_1" });
    const diff2 = await client.call("attempts.diff", { runId: "run_ts_1", attemptId: "att_1" });
    assert.deepEqual(diff1.files, ["kernel.c"]);
    assert.match(diff1.diffText, /return 2/);
    assert.deepEqual(diff2, diff1);
  } finally {
    await srv.close();
    await baseSql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1.5: auth 10s token-hash cache hits DB once, enforces isGrantActive, bypasses owner credential routes & invalidates synchronously", async () => {
  const baseSql = await createTestPgSql();
  const counting = wrapCountingSql(baseSql);
  const nowMs = Date.UTC(2026, 11, 28, 18, 0, 0);
  try {
    await migrateControlDb(baseSql);
    const owner = await bootstrapOwner(counting.sql, "admin", "super-secret-password-1");
    const login = await loginOwner(counting.sql, "admin", "super-secret-password-1", { nowMs });
    const { grant, token } = await createGrantToken(
      counting.sql,
      {
        label: "expiring-viewer",
        principalKind: "delegated_agent",
        profile: "viewer",
        expiresAt: new Date(nowMs + 4_000).toISOString(),
      },
      owner.ownerId,
    );

    const sessionReq = {
      method: "GET",
      url: "/v1/runs",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${login.token}` },
    };
    const bearerReq = {
      method: "GET",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${token}` },
    };

    // 1. Session cache miss -> hit (0 SQL queries on second call within 10s)
    counting.reset();
    const s1 = await authenticateRequest(sessionReq, counting.sql, { nowMs });
    assert.equal(s1.principalId, "owner:admin");
    assert.equal(counting.queries.length, 1);

    counting.reset();
    const s2 = await authenticateRequest(sessionReq, counting.sql, { nowMs: nowMs + 5_000 });
    assert.equal(s2.principalId, "owner:admin");
    assert.equal(counting.queries.length, 0, "Expected 0 SQL queries on warm session cache hit");

    // 2. Credential routes MUST bypass cache and query DB synchronously
    assert.equal(
      isOwnerCredentialRoute({ method: "GET", url: "/v1/auth/profile", headers: {} }),
      true,
    );
    assert.equal(
      isOwnerCredentialRoute({ method: "POST", url: "/v1/auth/password", headers: {} }),
      true,
    );
    assert.equal(
      isOwnerCredentialRoute({ method: "POST", url: "/v1/providers", headers: {} }),
      true,
    );
    assert.equal(
      isOwnerCredentialRoute({ method: "GET", url: "/v1/git/credentials", headers: {} }),
      true,
    );
    assert.equal(isOwnerCredentialRoute({ method: "GET", url: "/v1/runs", headers: {} }), false);

    counting.reset();
    await authenticateRequest(
      {
        method: "GET",
        url: "/v1/auth/profile",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${login.token}` },
      },
      counting.sql,
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(counting.queries.length, 1, "Owner credential route must bypass auth cache");

    // 3. Bearer grant caches, ALWAYS re-runs isGrantActive so expiry at +4s rejects immediately (< 10s TTL)
    counting.reset();
    const g1 = await authenticateRequest(bearerReq, counting.sql, { nowMs });
    assert.equal(g1.principalId, `token:${grant.id}`);
    assert.equal(counting.queries.length, 1);

    counting.reset();
    const g2 = await authenticateRequest(bearerReq, counting.sql, { nowMs: nowMs + 2_000 });
    assert.equal(g2.principalId, `token:${grant.id}`);
    assert.equal(counting.queries.length, 0, "Expected 0 SQL queries on warm grant cache hit");

    await assert.rejects(
      () => authenticateRequest(bearerReq, counting.sql, { nowMs: nowMs + 5_000 }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      "Expired cached grant must fail immediately via isGrantActive",
    );

    // 4. Synchronous invalidation on revokeGrant
    const { grant: gRev, token: tRev } = await createGrantToken(
      counting.sql,
      { label: "revokable", principalKind: "delegated_agent", profile: "viewer" },
      owner.ownerId,
    );
    const revReq = {
      method: "GET",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${tRev}` },
    };
    await authenticateRequest(revReq, counting.sql, { nowMs }); // prime cache
    await revokeGrant(counting.sql, gRev.id);
    await assert.rejects(
      () => authenticateRequest(revReq, counting.sql, { nowMs: nowMs + 1_000 }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    // 5. Synchronous invalidation on updateOwnerProfile & changeOwnerPassword & logoutOwner
    await updateOwnerProfile(counting.sql, owner.ownerId, { username: "admin2" });
    const afterRename = await authenticateRequest(sessionReq, counting.sql, {
      nowMs: nowMs + 1_000,
    });
    assert.equal(afterRename.principalId, "owner:admin2");

    const login2 = await loginOwner(counting.sql, "admin2", "super-secret-password-1", { nowMs });
    const sessionReq2 = {
      method: "GET",
      url: "/v1/runs",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${login2.token}` },
    };
    await authenticateRequest(sessionReq2, counting.sql, { nowMs }); // prime cache for session 2
    await changeOwnerPassword(
      counting.sql,
      owner.ownerId,
      "super-secret-password-1",
      "new-super-secret-password-2",
      login.token, // keep session 1, revoke session 2
    );
    await assert.rejects(
      () => authenticateRequest(sessionReq2, counting.sql, { nowMs: nowMs + 1_000 }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    await logoutOwner(counting.sql, login.token);
    await assert.rejects(
      () => authenticateRequest(sessionReq, counting.sql, { nowMs: nowMs + 1_000 }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );
  } finally {
    await baseSql.end();
  }
});
