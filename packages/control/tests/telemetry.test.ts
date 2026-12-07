import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getCoreAction } from "@thermite/core/api";
import type { PluginSql } from "@thermite/core/plugin";
import {
  DEFAULT_MAX_JOB_LOG_BYTES,
  type LogEntry,
  MAX_FULL_LLM_PAYLOAD_BYTES,
  type ObservabilitySettings,
  resolveObservabilitySettings,
  utf8ByteLength,
} from "@thermite/core/telemetry";
import type { LlmExchangeRecord } from "@thermite/harness-libfx";
import { createTaskScope } from "../src/lib/task-scope.ts";
import { migrateControlDb } from "../src/record/index.ts";
import {
  createLlmExchangeStore,
  createLogIngestWriter,
  createTelemetryQueryStore,
  runTelemetryGc,
  startTelemetryGcTask,
  type TelemetryScopeContext,
} from "../src/telemetry/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const BASE_NOW = Date.parse("2026-12-07T08:00:00Z");

// Programmatically assemble synthetic secrets so tracked files hold zero key-shaped literals.
function buildSynthSecrets() {
  return {
    bearer: ["Bearer ", "tok_live_9876543210abcdef"].join(""),
    thm: ["thm_", "wire_v2_abcdef1234567890"].join(""),
    sk: ["sk", "-", "ant-api03-abcdef1234567890xyz"].join(""),
    ghp: ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUv0123456789"].join(""),
    urlCred: ["https://ciuser", ":", "s3cr3tP4ss", "@git.example.com/org/repo.git"].join(""),
    pem: [
      "-----BEGIN ",
      "OPENSSH PRIVATE ",
      "KEY-----\nMIIEFAKEKEYBODYLINE1\nMIIEFAKEKEYBODYLINE2\n-----END ",
      "OPENSSH PRIVATE ",
      "KEY-----",
    ].join(""),
  };
}

function makeExchange(overrides: Partial<LlmExchangeRecord> = {}): LlmExchangeRecord {
  return {
    requestId: "req_default_1",
    runId: "run-a1",
    campaignId: "camp-a",
    attemptId: "att-a1",
    laneId: "lane-0",
    role: "worker",
    sessionId: "sess-1",
    turnId: "turn-1",
    providerId: "anthropic",
    modelId: "claude-sonnet-4",
    apiShape: "anthropic_messages",
    purpose: "agent",
    retryAttempt: 0,
    httpStatus: 200,
    startedAtMs: BASE_NOW + 1_000,
    ttftMs: 180,
    durationMs: 920,
    tokensIn: 1200,
    tokensOut: 340,
    cacheReadTokens: 800,
    cacheWriteTokens: 100,
    reasoningTokens: 50,
    costUsd: 0.0125,
    stopReason: "end_turn",
    errorMessage: null,
    requestBody: {
      system: "You are a kernel optimization agent.",
      messages: [{ role: "user", content: "Optimize matmul tile size." }],
    },
    responseBody: {
      text: "Trying 32x32 tile size.",
      toolCalls: [{ id: "tc_1", name: "edit_file", arguments: "{}" }],
    },
    safeHeaders: { "x-request-id": "req_safe_hdr_1" },
    ...overrides,
  };
}

function createGateableSql(inner: PluginSql): {
  sql: PluginSql;
  pause(): void;
  resume(): void;
} {
  let gate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;

  const waitGate = async () => {
    while (gate) await gate;
  };

  const wrapped = (async <T extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    await waitGate();
    return inner<T>(strings, ...values);
  }) as PluginSql;

  wrapped.unsafe = async <T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params?: readonly unknown[],
  ): Promise<T[]> => {
    await waitGate();
    if (!inner.unsafe) throw new Error("missing unsafe");
    return inner.unsafe<T>(query, params);
  };

  wrapped.begin = async <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> => {
    await waitGate();
    if (!inner.begin) return fn(wrapped);
    return inner.begin(fn);
  };

  return {
    sql: wrapped,
    pause() {
      if (!gate) {
        gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
      }
    },
    resume() {
      const rel = releaseGate;
      gate = null;
      releaseGate = null;
      rel?.();
    },
  };
}

describe("Control Telemetry Ingest Writer (Head+Tail, Scrubbing, Backpressure)", () => {
  it("enforces 2 MiB head (1.5 MiB) + rolling tail (512 KiB) cap with synthetic truncation marker", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const writer = createLogIngestWriter({
        sql,
        now: () => BASE_NOW,
        flushIntervalMs: 60_000,
      });

      const streamId = "job:big-stream-1";
      const totalLines = 14_000;
      const pad = "x".repeat(175); // ~200 bytes/line -> ~2.8 MiB total (> 2.5 MiB)

      let batchText = "";
      for (let i = 1; i <= totalLines; i += 1) {
        batchText += `LINE-${String(i).padStart(5, "0")} ${pad}\n`;
        if (i % 200 === 0) {
          writer.push({
            streamId,
            source: "attempt_log",
            stream: "stdout",
            runId: "run-big",
            campaignId: "camp-big",
            attemptId: "att-big",
            jobId: "big-stream-1",
            machineId: "m-1",
            text: batchText,
            atMs: BASE_NOW + i,
          });
          batchText = "";
        }
      }

      // First flush mid-stream, then finalize via markStreamOutcome to verify replaceable tail slot.
      await writer.flush(streamId);
      await writer.markStreamOutcome(streamId, "invalid", BASE_NOW + totalLines + 50);
      await writer.close();

      const [streamRow] = await sql<{
        truncated: boolean;
        total_bytes: string | number;
        kept_bytes: string | number;
        dropped_bytes: string | number;
        line_count: string | number;
        outcome: string | null;
      }>`SELECT truncated, total_bytes, kept_bytes, dropped_bytes, line_count, outcome
         FROM thermite_log_streams WHERE id = ${streamId}`;

      assert.ok(streamRow, "expected thermite_log_streams row");
      assert.equal(streamRow.truncated, true);
      assert.equal(streamRow.outcome, "invalid");
      assert.equal(Number(streamRow.line_count), totalLines);
      assert.ok(
        Number(streamRow.total_bytes) > 2_500_000,
        `expected total_bytes > 2.5 MiB, got ${streamRow.total_bytes}`,
      );
      assert.ok(
        Number(streamRow.kept_bytes) <= DEFAULT_MAX_JOB_LOG_BYTES,
        `expected kept_bytes <= 2 MiB, got ${streamRow.kept_bytes}`,
      );
      assert.ok(
        Number(streamRow.kept_bytes) > 1_800_000,
        `expected head + tail kept > 1.8 MiB, got ${streamRow.kept_bytes}`,
      );
      assert.ok(
        Number(streamRow.dropped_bytes) > 400_000,
        `expected dropped_bytes > 400 KiB, got ${streamRow.dropped_bytes}`,
      );

      const chunks = await sql<{
        id: string | number;
        level: string;
        stream: string;
        seq_start: string | number;
        seq_end: string | number;
        byte_count: string | number;
        body: string;
        meta: Record<string, unknown>;
      }>`SELECT id, level, stream, seq_start, seq_end, byte_count, body, meta
         FROM thermite_log_chunks WHERE stream_id = ${streamId} ORDER BY seq_start ASC, id ASC`;

      assert.ok(chunks.length >= 10, "expected multiple head + marker + tail chunks");

      const sumChunkBytes = chunks.reduce((acc, c) => acc + Number(c.byte_count), 0);
      assert.equal(sumChunkBytes, Number(streamRow.kept_bytes));
      assert.ok(sumChunkBytes <= DEFAULT_MAX_JOB_LOG_BYTES);

      // Head preserved
      assert.ok(chunks[0]?.body.includes("LINE-00001"), "earliest head line must be preserved");
      // Tail preserved
      const lastChunk = chunks[chunks.length - 1];
      assert.ok(
        lastChunk?.body.includes(`LINE-${String(totalLines).padStart(5, "0")}`),
        "latest tail line must be preserved",
      );

      // Exactly one synthetic truncation marker chunk (even after mid-stream flush + finalize)
      const markers = chunks.filter((c) => {
        const m = typeof c.meta === "string" ? JSON.parse(c.meta) : c.meta;
        return m?.synthetic === "truncation_marker";
      });
      assert.equal(markers.length, 1, "expected exactly 1 synthetic truncation marker chunk");
      const marker = markers[0];
      assert.ok(marker);
      assert.equal(marker.level, "warn");
      const markerMeta = typeof marker.meta === "string" ? JSON.parse(marker.meta) : marker.meta;
      assert.ok(Number(markerMeta.droppedBytes) > 0);
      assert.ok(Number(markerMeta.droppedLines) > 0);

      // Middle lines were evicted between head and tail
      const hasMidLine = chunks.some((c) => c.body.includes("LINE-09500"));
      assert.equal(hasMidLine, false, "middle line between head and tail should have been evicted");

      // Verify store reports truncatedStreams & Context includes truncation marker cleanly
      const store = createTelemetryQueryStore({ sql, now: () => BASE_NOW + 20_000 });
      const unrestricted: TelemetryScopeContext = { unrestricted: true, allowAudit: true };
      const qRes = await store.queryLogs(
        { runId: "run-big", limit: 20, order: "desc" },
        unrestricted,
      );
      assert.ok(qRes.truncatedStreams && qRes.truncatedStreams.length === 1);
      assert.equal(qRes.truncatedStreams[0]?.streamId, streamId);

      const ctxRes = await store.getLogContext(
        { entryId: `chunk:${marker.id}:0`, before: 2, after: 2 },
        unrestricted,
      );
      assert.equal(ctxRes.status, "ok");
      if (ctxRes.status === "ok") {
        assert.equal(ctxRes.data.truncated, true);
        assert.ok(ctxRes.data.droppedBytes > 0);
        assert.ok(
          ctxRes.data.lines.some((l) => l.isTarget && l.meta?.synthetic === "truncation_marker"),
        );
        assert.ok(ctxRes.data.lines.length >= 3, "expected head & tail lines surrounding marker");
      }
    } finally {
      await sql.end();
    }
  });

  it("scrubs secrets pre-write on PG and live frames, parses [step:<id>], and drops oldest non-error chunks under backpressure", async () => {
    const sql = await createTestPgSql();
    const synth = buildSynthSecrets();
    try {
      await migrateControlDb(sql);
      const liveFrames: LogEntry[] = [];
      const writer = createLogIngestWriter({
        sql,
        now: () => BASE_NOW,
        flushIntervalMs: 60_000,
        onLiveFrame: (frame) => liveFrames.push(frame),
      });

      writer.push({
        streamId: "job:scrub-1",
        source: "attempt_log",
        stream: "stdout",
        runId: "run-s",
        campaignId: "camp-s",
        attemptId: "att-s",
        jobId: "scrub-1",
        text: [
          `[step:build] auth=${synth.bearer} wire=${synth.thm}`,
          `[step:build] sk=${synth.sk} gh=${synth.ghp}`,
          `[step:goal_2] git fetch ${synth.urlCred}`,
          synth.pem,
        ].join("\n"),
        atMs: BASE_NOW + 10,
      });
      await writer.flush();
      await writer.close();

      const chunks = await sql<{ step_id: string | null; body: string }>`
        SELECT step_id, body FROM thermite_log_chunks
        WHERE stream_id = ${"job:scrub-1"} ORDER BY seq_start ASC
      `;
      assert.ok(chunks.length >= 2, "stepId change must split chunks");
      assert.equal(chunks[0]?.step_id, "build");
      assert.equal(chunks[1]?.step_id, "goal_2");

      const combinedStored = chunks.map((c) => c.body).join("\n");
      const combinedLive = liveFrames.map((f) => f.message).join("\n");
      for (const leaked of [
        "tok_live_9876543210abcdef",
        synth.thm,
        synth.sk,
        synth.ghp,
        "s3cr3tP4ss",
        "MIIEFAKEKEYBODYLINE1",
      ]) {
        assert.equal(combinedStored.includes(leaked), false, `PG leaked secret: ${leaked}`);
        assert.equal(
          combinedLive.includes(leaked),
          false,
          `SSE live frame leaked secret: ${leaked}`,
        );
      }
      assert.ok(combinedStored.includes("[REDACTED]"));
      assert.ok(combinedLive.includes("[REDACTED]"));

      // Backpressure test: pause SQL, overflow small maxPendingBytes queue with info + error chunks.
      const gated = createGateableSql(sql);
      const degradedMsgs: string[] = [];
      const bpWriter = createLogIngestWriter({
        sql: gated.sql,
        now: () => BASE_NOW,
        flushIntervalMs: 60_000,
        maxChunkBytes: 1_024,
        maxChunkLines: 1,
        maxPendingBytes: 4_096,
        degradedThrottleMs: 0,
        onDegraded: (msg) => degradedMsgs.push(msg),
      });

      gated.pause();
      for (let i = 0; i < 8; i += 1) {
        bpWriter.push({
          streamId: "job:bp-1",
          source: "attempt_log",
          stream: "stdout",
          level: "info",
          runId: "run-bp",
          text: `INFO-${i} ${"a".repeat(900)}\n`,
          atMs: BASE_NOW + i,
        });
      }
      bpWriter.push({
        streamId: "job:bp-1",
        source: "attempt_log",
        stream: "stderr",
        level: "error",
        runId: "run-bp",
        text: `CRITICAL-ERR ${"e".repeat(900)}\n`,
        atMs: BASE_NOW + 100,
      });

      const midStats = bpWriter.stats();
      assert.ok(
        midStats.pendingBytes <= 4_096,
        `pendingBytes exceeded cap: ${midStats.pendingBytes}`,
      );
      assert.ok(midStats.droppedQueueChunks > 0, "expected oldest non-error chunks to be dropped");
      assert.ok(degradedMsgs.length > 0, "expected onDegraded callback to fire");

      gated.resume();
      await bpWriter.close();

      const bpRows = await sql<{ body: string; level: string }>`
        SELECT body, level FROM thermite_log_chunks WHERE stream_id = ${"job:bp-1"}
      `;
      assert.ok(
        bpRows.some((r) => r.body.includes("CRITICAL-ERR") && r.level === "error"),
        "error chunk must survive while oldest non-error chunks are evicted",
      );

      // Verify periodic interval timer auto-flushes buffered chunks without manual flush()
      const autoWriter = createLogIngestWriter({
        sql,
        flushIntervalMs: 30,
      });
      autoWriter.push({
        streamId: "job:timer-flush",
        source: "attempt_log",
        stream: "stdout",
        runId: "run-timer",
        text: "auto flushed via interval\n",
        atMs: BASE_NOW + 500,
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const timerRows = await sql<{ body: string }>`
        SELECT body FROM thermite_log_chunks WHERE stream_id = ${"job:timer-flush"}
      `;
      assert.equal(timerRows.length, 1);
      assert.equal(timerRows[0]?.body, "auto flushed via interval");
      await autoWriter.close();
    } finally {
      await sql.end();
    }
  });
});

describe("Control LLM Exchange Store (Modes, Scrubbing, Live Frames, Bounded Queue)", () => {
  it("scrubs secrets/auth headers/base64 images across truncated, metadata_only, and full modes", async () => {
    const sql = await createTestPgSql();
    const synth = buildSynthSecrets();
    try {
      await migrateControlDb(sql);
      let currentSettings: ObservabilitySettings = resolveObservabilitySettings({
        captureLlmPayloads: "truncated",
        maxLlmPayloadBytes: 65_536,
        logRetentionDays: 14,
      });

      const liveFrames: LogEntry[] = [];
      const llmStore = createLlmExchangeStore({
        sql,
        getSettings: () => currentSettings,
        now: () => BASE_NOW,
        onLiveFrame: (f) => liveFrames.push(f),
      });

      // 1. "truncated" mode with > 100 KiB payload, secrets, auth headers, and base64 image.
      const bigPromptChunk = "kernel optimization context ".repeat(4_500); // ~126 KiB
      const fakeBase64Img = `data:image/png;base64,${"AAAA".repeat(1_000)}`;
      llmStore.record(
        makeExchange({
          requestId: "req_trunc_1",
          requestBody: {
            headers: {
              Authorization: synth.bearer,
              "x-api-key": synth.sk,
              Cookie: "sid=secret_cookie_value",
              "x-request-id": "req_hdr_keep",
            },
            apiKey: synth.sk,
            refreshToken: "rt_secret_999999",
            system: `System prompt with ${synth.ghp}`,
            messages: [
              { role: "user", content: bigPromptChunk },
              {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: fakeBase64Img } },
                  { type: "text", text: `Inspect url ${synth.urlCred}` },
                ],
              },
            ],
          },
          responseBody: {
            text: `Response ${"R".repeat(90_000)} token=${synth.thm}`,
            headers: { "set-cookie": "auth=secret", "anthropic-request-id": "ant_safe_1" },
          },
          safeHeaders: {
            "x-request-id": "req_safe_99",
            "retry-after": "3",
          },
          errorMessage: null,
        }),
      );

      // Verify live frame is strictly lightweight metadata-only (zero raw bodies or prompt text!).
      assert.equal(liveFrames.length, 1);
      const frame0 = liveFrames[0];
      assert.ok(frame0);
      assert.equal(frame0.source, "llm_request");
      assert.equal(frame0.stream, "llm");
      assert.equal(frame0.requestId, "req_trunc_1");
      assert.equal(frame0.truncated, true);
      const frameJson = JSON.stringify(frame0);
      assert.equal(frameJson.includes("kernel optimization context"), false);
      assert.equal(frameJson.includes("requestBody"), false);
      assert.equal(frameJson.includes("responseBody"), false);
      assert.equal(frameJson.includes(synth.sk), false);

      // 2. "metadata_only" mode -> NULL bodies, preserved pre-bytes & token metadata.
      currentSettings = resolveObservabilitySettings({
        captureLlmPayloads: "metadata_only",
        logRetentionDays: 14,
      });
      llmStore.record(
        makeExchange({
          requestId: "req_meta_1",
          startedAtMs: BASE_NOW + 2_000,
          tokensIn: 500,
          tokensOut: 200,
          httpStatus: 429,
          errorMessage: `Rate limited using ${synth.bearer}`,
        }),
      );

      // 3. "full" mode -> keeps 120 KiB untruncated (still scrubbed!), caps > 1.2 MiB at <= 1 MiB.
      currentSettings = resolveObservabilitySettings({
        captureLlmPayloads: "full",
        logRetentionDays: 14,
      });
      llmStore.record(
        makeExchange({
          requestId: "req_full_ok",
          startedAtMs: BASE_NOW + 3_000,
          requestBody: {
            headers: { authorization: synth.bearer, "x-request-id": "full_hdr" },
            messages: [{ role: "user", content: `${"F".repeat(120_000)} ${synth.sk}` }],
          },
          responseBody: { text: "Full mode response ok" },
        }),
      );
      llmStore.record(
        makeExchange({
          requestId: "req_full_capped",
          startedAtMs: BASE_NOW + 4_000,
          requestBody: {
            messages: [{ role: "user", content: "Z".repeat(1_250_000) }],
          },
          responseBody: { text: "Huge response ".repeat(90_000) },
        }),
      );

      await llmStore.flush();
      await llmStore.close();

      const rows = await sql<{
        request_id: string;
        total_tokens: string | number;
        payload_mode: string;
        request_bytes: string | number;
        response_bytes: string | number;
        request_truncated: boolean;
        response_truncated: boolean;
        request_body: Record<string, unknown> | null;
        response_body: Record<string, unknown> | null;
        error_message: string | null;
      }>`SELECT request_id, total_tokens, payload_mode, request_bytes, response_bytes,
                request_truncated, response_truncated, request_body, response_body, error_message
         FROM thermite_llm_requests ORDER BY started_at_ms ASC`;

      const byId = new Map(rows.map((r) => [r.request_id, r]));

      // Verify "truncated" row
      const rTrunc = byId.get("req_trunc_1");
      assert.ok(rTrunc);
      assert.equal(rTrunc.payload_mode, "truncated");
      assert.equal(Number(rTrunc.total_tokens), 1540);
      assert.equal(rTrunc.request_truncated, true);
      assert.equal(rTrunc.response_truncated, true);
      assert.ok(rTrunc.request_body !== null);
      assert.ok(rTrunc.response_body !== null);
      const reqStr = JSON.stringify(rTrunc.request_body);
      const resStr = JSON.stringify(rTrunc.response_body);
      assert.ok(
        utf8ByteLength(reqStr) <= 65_536,
        `truncated request exceeded 64 KiB: ${utf8ByteLength(reqStr)}`,
      );
      assert.ok(
        utf8ByteLength(resStr) <= 65_536,
        `truncated response exceeded 64 KiB: ${utf8ByteLength(resStr)}`,
      );
      for (const secret of [
        "tok_live_9876543210abcdef",
        synth.sk,
        synth.ghp,
        synth.thm,
        "s3cr3tP4ss",
        "secret_cookie_value",
        "rt_secret_999999",
        "AAAA".repeat(20),
      ]) {
        assert.equal(reqStr.includes(secret), false, `request_body leaked ${secret}`);
        assert.equal(resStr.includes(secret), false, `response_body leaked ${secret}`);
      }
      assert.ok(reqStr.includes("req_hdr_keep"), "allowlisted x-request-id header should survive");
      assert.ok(reqStr.includes("[image omitted:"), "base64 image must be omitted");
      assert.equal(reqStr.toLowerCase().includes("authorization"), false);
      assert.equal(reqStr.toLowerCase().includes("x-api-key"), false);
      assert.equal(reqStr.toLowerCase().includes("cookie"), false);

      // Verify "metadata_only" row
      const rMeta = byId.get("req_meta_1");
      assert.ok(rMeta);
      assert.equal(rMeta.payload_mode, "metadata_only");
      assert.equal(rMeta.request_body, null);
      assert.equal(rMeta.response_body, null);
      assert.equal(rMeta.request_truncated, false);
      assert.equal(rMeta.response_truncated, false);
      assert.ok(Number(rMeta.request_bytes) > 0);
      assert.equal(Number(rMeta.total_tokens), 700);
      assert.ok(rMeta.error_message?.includes("[REDACTED]"));
      assert.equal(rMeta.error_message?.includes("tok_live_9876543210abcdef"), false);

      // Verify "full" untruncated 120 KiB row (still scrubbed!)
      const rFullOk = byId.get("req_full_ok");
      assert.ok(rFullOk);
      assert.equal(rFullOk.payload_mode, "full");
      assert.equal(rFullOk.request_truncated, false);
      const fullOkStr = JSON.stringify(rFullOk.request_body);
      assert.ok(utf8ByteLength(fullOkStr) > 120_000);
      assert.equal(fullOkStr.includes(synth.sk), false);
      assert.equal(fullOkStr.toLowerCase().includes("authorization"), false);

      // Verify "full" hard 1 MiB cap
      const rFullCap = byId.get("req_full_capped");
      assert.ok(rFullCap);
      assert.equal(rFullCap.payload_mode, "full");
      assert.equal(rFullCap.request_truncated, true);
      assert.equal(rFullCap.response_truncated, true);
      assert.ok(
        utf8ByteLength(JSON.stringify(rFullCap.request_body)) <= MAX_FULL_LLM_PAYLOAD_BYTES,
      );
      assert.ok(
        utf8ByteLength(JSON.stringify(rFullCap.response_body)) <= MAX_FULL_LLM_PAYLOAD_BYTES,
      );

      // Verify bounded fire-and-forget queue drops oldest when saturated
      const gated = createGateableSql(sql);
      const degraded: string[] = [];
      const boundedStore = createLlmExchangeStore({
        sql: gated.sql,
        maxPending: 2,
        degradedThrottleMs: 0,
        onDegraded: (m) => degraded.push(m),
      });
      gated.pause();
      for (let i = 1; i <= 5; i += 1) {
        boundedStore.record(makeExchange({ requestId: `req_q_${i}`, startedAtMs: BASE_NOW + i }));
      }
      assert.ok(
        boundedStore.stats().droppedCount >= 2,
        "expected oldest queued LLM records dropped",
      );
      assert.ok(degraded.length > 0);
      gated.resume();
      await boundedStore.close();
    } finally {
      await sql.end();
    }
  });
});

describe("Control Telemetry Query Store & Strict PolicyGrant SQL Scoping", () => {
  it("supports queryLogs, queryFacets, getLogContext, getAttemptLogs, llm_requests, and strict PolicyGrant isolation", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);

      const settings = resolveObservabilitySettings();
      const ingest = createLogIngestWriter({
        sql,
        getSettings: () => settings,
        now: () => BASE_NOW,
        flushIntervalMs: 60_000,
        maxChunkLines: 3, // force multiple chunks per stream to test cross-chunk Context (±N)
      });
      const llmStore = createLlmExchangeStore({
        sql,
        getSettings: () => settings,
        now: () => BASE_NOW,
      });

      // Seed thermite_projections run rows so campaign-scoped thermite_events JOIN resolves campaignId.
      await sql`
        INSERT INTO thermite_projections (table_name, id, run_id, data, updated_at)
        VALUES
          (${"runs"}, ${"run-a1"}, ${"run-a1"}, ${JSON.stringify({ runId: "run-a1", campaignId: "camp-a", status: "running" })}::jsonb, ${BASE_NOW}),
          (${"runs"}, ${"run-b1"}, ${"run-b1"}, ${JSON.stringify({ runId: "run-b1", campaignId: "camp-b", status: "running" })}::jsonb, ${BASE_NOW})
      `;

      // Seed attempt logs for run-a1 (camp-a): multi-step build -> goal_2 (stderr failure)
      for (let i = 1; i <= 6; i += 1) {
        ingest.push({
          streamId: "job:a1-measure",
          source: "attempt_log",
          stream: "stdout",
          runId: "run-a1",
          campaignId: "camp-a",
          attemptId: "att-a1",
          jobId: "a1-measure",
          stepId: "build",
          machineId: "mach-gpu-1",
          laneId: "lane-0",
          text: `build line ${i} compiling triton kernel\n`,
          atMs: BASE_NOW + i * 100,
        });
      }
      ingest.push({
        streamId: "job:a1-measure",
        source: "attempt_log",
        stream: "stderr",
        runId: "run-a1",
        campaignId: "camp-a",
        attemptId: "att-a1",
        jobId: "a1-measure",
        stepId: "goal_2",
        machineId: "mach-gpu-1",
        laneId: "lane-0",
        text: "cudaErrorIllegalAddress in matmul_kernel exit=134\nstack frame #1\n",
        atMs: BASE_NOW + 900,
      });
      ingest.push({
        streamId: "trace:a1-turn-1",
        source: "agent_trace",
        stream: "trace",
        runId: "run-a1",
        campaignId: "camp-a",
        attemptId: "att-a1",
        laneId: "lane-0",
        text: "tool_end edit_file ok\n",
        atMs: BASE_NOW + 950,
      });
      ingest.push({
        streamId: "job:a1-prep",
        source: "prepare_log",
        stream: "stdout",
        runId: "run-a1",
        campaignId: "camp-a",
        attemptId: "att-a1",
        jobId: "a1-prep",
        machineId: "mach-gpu-1",
        text: "runtime image verified\n",
        atMs: BASE_NOW + 50,
      });

      // Seed attempt logs for run-b1 (camp-b)
      ingest.push({
        streamId: "job:b1-measure",
        source: "attempt_log",
        stream: "stdout",
        runId: "run-b1",
        campaignId: "camp-b",
        attemptId: "att-b1",
        jobId: "b1-measure",
        stepId: "build",
        machineId: "mach-cpu-2",
        text: "run-b1 private benchmark output\n",
        atMs: BASE_NOW + 1_100,
      });

      // Seed system_log (run_id IS NULL)
      ingest.push({
        streamId: "job:self_test:mach-gpu-1",
        source: "system_log",
        stream: "system",
        runId: null,
        campaignId: null,
        machineId: "mach-gpu-1",
        text: "wall self-test passed on mach-gpu-1\n",
        atMs: BASE_NOW + 1_200,
      });

      await ingest.markStreamOutcome("job:a1-measure", "invalid", BASE_NOW + 910);
      await ingest.markStreamOutcome("job:b1-measure", "ok", BASE_NOW + 1_110);
      await ingest.flush();
      await ingest.close();

      // Seed LLM requests for run-a1 and run-b1
      llmStore.record(
        makeExchange({
          requestId: "req_a1_1",
          runId: "run-a1",
          campaignId: "camp-a",
          attemptId: "att-a1",
          providerId: "anthropic",
          modelId: "claude-sonnet-4",
          httpStatus: 200,
          startedAtMs: BASE_NOW + 1_300,
        }),
      );
      llmStore.record(
        makeExchange({
          requestId: "req_a1_2",
          runId: "run-a1",
          campaignId: "camp-a",
          attemptId: "att-a1",
          providerId: "openai",
          modelId: "gpt-4.1",
          httpStatus: 429,
          retryAttempt: 1,
          stopReason: null,
          errorMessage: "rate limit exceeded",
          startedAtMs: BASE_NOW + 1_400,
        }),
      );
      llmStore.record(
        makeExchange({
          requestId: "req_b1_1",
          runId: "run-b1",
          campaignId: "camp-b",
          attemptId: "att-b1",
          providerId: "openai",
          modelId: "o3-mini",
          httpStatus: 200,
          startedAtMs: BASE_NOW + 1_500,
        }),
      );
      await llmStore.flush();
      await llmStore.close();

      // Seed domain events (run-a1, run-b1, and global machine event with run_id IS NULL)
      await sql`
        INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
        VALUES
          (${1}, ${BASE_NOW + 1_600}, ${"attempt.judged"}, ${"run-a1"}, ${"mach-gpu-1"},
           ${JSON.stringify({ attemptId: "att-a1", outcome: "invalid", summary: "cuda crash" })}::jsonb),
          (${2}, ${BASE_NOW + 1_700}, ${"attempt.judged"}, ${"run-b1"}, ${"mach-cpu-2"},
           ${JSON.stringify({ attemptId: "att-b1", outcome: "ok", summary: "camp-b win" })}::jsonb),
          (${3}, ${BASE_NOW + 1_800}, ${"machine.enrolled"}, ${null}, ${"mach-gpu-1"},
           ${JSON.stringify({ machineId: "mach-gpu-1" })}::jsonb)
      `;

      // Seed thermite_audit row
      const [auditRow] = await sql<{ id: string | number }>`
        INSERT INTO thermite_audit (at, action, capability, principal_id, principal_kind, grant_id, ok, scope)
        VALUES (${new Date(BASE_NOW + 1_900).toISOString()}, ${"settings.update"}, ${"settings:write"}, ${"owner-1"}, ${"owner_session"}, ${null}, ${true}, ${JSON.stringify({ section: "observability" })}::jsonb)
        RETURNING id
      `;
      const auditId = Number(auditRow?.id);
      assert.ok(auditId > 0);

      const store = createTelemetryQueryStore({
        sql,
        getSettings: () => settings,
        now: () => BASE_NOW + 5_000,
      });

      const ownerCtx: TelemetryScopeContext = { unrestricted: true, allowAudit: true };
      const noAuditCtx: TelemetryScopeContext = { unrestricted: true, allowAudit: false };
      const runScopedCtx: TelemetryScopeContext = {
        unrestricted: false,
        allowedRunIds: ["run-a1"],
        allowedCampaignIds: [],
        allowAudit: false,
      };
      const campScopedCtx: TelemetryScopeContext = {
        unrestricted: false,
        allowedRunIds: [],
        allowedCampaignIds: ["camp-a"],
        allowAudit: false,
      };
      const emptyScopedCtx: TelemetryScopeContext = {
        unrestricted: false,
        allowedRunIds: [],
        allowedCampaignIds: [],
        allowAudit: false,
      };

      // 1. Unified queryLogs + Zod contract parity
      const allLogs = await store.queryLogs(
        { limit: 100, includeHistogram: true, buckets: 12 },
        ownerCtx,
      );
      getCoreAction("logs.query").output.parse(allLogs);
      assert.ok(allLogs.entries.some((e) => e.source === "attempt_log"));
      assert.ok(allLogs.entries.some((e) => e.source === "llm_request"));
      assert.ok(allLogs.entries.some((e) => e.source === "agent_trace"));
      assert.ok(allLogs.entries.some((e) => e.source === "prepare_log"));
      assert.ok(allLogs.entries.some((e) => e.source === "domain_event"));
      assert.ok(allLogs.entries.some((e) => e.source === "system_log" && e.stream === "system"));
      assert.ok(allLogs.entries.some((e) => e.source === "system_log" && e.stream === "audit"));
      assert.equal(allLogs.histogram?.length, 12);
      const histSum = (allLogs.histogram ?? []).reduce((a, b) => a + b.total, 0);
      assert.equal(histSum, allLogs.entries.length);

      // 2. Audit gating when allowAudit = false
      const noAuditRes = await store.queryLogs({ sources: ["system_log"] }, noAuditCtx);
      assert.ok(noAuditRes.entries.some((e) => e.stream === "system"));
      assert.equal(
        noAuditRes.entries.some((e) => e.stream === "audit"),
        false,
        "thermite_audit must be excluded when allowAudit=false",
      );
      const audForbidden = await store.getLogContext({ entryId: `aud:${auditId}` }, noAuditCtx);
      assert.equal(audForbidden.status, "forbidden");
      const audOk = await store.getLogContext({ entryId: `aud:${auditId}` }, ownerCtx);
      assert.equal(audOk.status, "ok");

      // 3. FTS match + scoped fallback substring match + q chips + exclude
      const ftsHit = await store.queryLogs({ q: "triton", runId: "run-a1" }, runScopedCtx);
      assert.equal(ftsHit.entries.length, 6);

      // Substring not matching a full simple lexeme ("IllegalAddr" inside "cudaErrorIllegalAddress")
      const substrHit = await store.queryLogs(
        { q: "step:goal_2 IllegalAddr -stack" },
        runScopedCtx,
      );
      assert.equal(substrHit.entries.length, 1);
      assert.ok(substrHit.entries[0]?.message.includes("cudaErrorIllegalAddress"));

      const excludedStdout = await store.queryLogs(
        { runId: "run-a1", sources: ["attempt_log"], exclude: ["stream:stdout"] },
        runScopedCtx,
      );
      assert.equal(excludedStdout.entries.length, 2);
      assert.ok(excludedStdout.entries.every((e) => e.stream === "stderr"));

      // 4. Cursor pagination (zero duplicates, full coverage)
      const p1 = await store.queryLogs({ runId: "run-a1", limit: 4, order: "asc" }, runScopedCtx);
      assert.equal(p1.entries.length, 4);
      assert.ok(p1.nextCursor);
      const p2 = await store.queryLogs(
        { runId: "run-a1", limit: 4, order: "asc", cursor: p1.nextCursor ?? undefined },
        runScopedCtx,
      );
      assert.equal(p2.entries.length, 4);
      const p1Ids = new Set(p1.entries.map((e) => e.id));
      for (const e of p2.entries) {
        assert.equal(p1Ids.has(e.id), false, `cursor pagination duplicated id ${e.id}`);
      }

      // 5. queryFacets + Zod validation
      const facetsOwner = await store.queryFacets({ buckets: 12, topN: 10 }, ownerCtx);
      getCoreAction("logs.facets").output.parse(facetsOwner);
      assert.ok(facetsOwner.totalMatched >= allLogs.entries.length);
      assert.ok(facetsOwner.facets.modelId.some((b) => b.value === "claude-sonnet-4"));
      assert.ok(facetsOwner.facets.providerId.some((b) => b.value === "anthropic"));
      assert.ok(facetsOwner.facets.stepId.some((b) => b.value === "goal_2"));
      assert.ok(facetsOwner.facets.machineId.some((b) => b.value === "mach-gpu-1"));

      // 6. getLogContext across chunk boundaries + event + llm
      const a1BuildLines = await store.queryLogs(
        { runId: "run-a1", stepId: "build", order: "asc" },
        runScopedCtx,
      );
      const line4 = a1BuildLines.entries[3]; // 4th line sits in chunk 2 (since maxChunkLines=3)
      assert.ok(line4);
      const chunkCtx = await store.getLogContext(
        { entryId: line4.id, before: 2, after: 2 },
        runScopedCtx,
      );
      assert.equal(chunkCtx.status, "ok");
      if (chunkCtx.status === "ok") {
        getCoreAction("logs.context").output.parse(chunkCtx.data);
        assert.equal(chunkCtx.data.lines.length, 5);
        assert.equal(chunkCtx.data.lines.filter((l) => l.isTarget).length, 1);
        assert.equal(chunkCtx.data.lines[2]?.isTarget, true);
        assert.equal(chunkCtx.data.lines[2]?.id, line4.id);
      }

      const evCtx = await store.getLogContext(
        { entryId: "ev:1", before: 5, after: 5 },
        campScopedCtx,
      );
      assert.equal(evCtx.status, "ok");
      const llmCtx = await store.getLogContext(
        { entryId: "llm:req_a1_2", before: 5, after: 5 },
        runScopedCtx,
      );
      assert.equal(llmCtx.status, "ok");
      if (llmCtx.status === "ok") {
        assert.equal(llmCtx.data.lines.length, 2);
        assert.equal(llmCtx.data.lines[1]?.isTarget, true);
      }

      // 7. getAttemptLogs (stepId, stream, includeAgentTrace, tailLines, cursor) + Zod validation
      const attAll = await store.getAttemptLogs(
        { runId: "run-a1", attemptId: "att-a1", includeAgentTrace: false },
        runScopedCtx,
      );
      getCoreAction("attempts.logs").output.parse(attAll);
      assert.equal(
        attAll.entries.some((e) => e.source === "agent_trace"),
        false,
        "agent_trace must be excluded when includeAgentTrace=false",
      );

      const attWithTrace = await store.getAttemptLogs(
        { runId: "run-a1", attemptId: "att-a1", includeAgentTrace: true },
        runScopedCtx,
      );
      assert.ok(attWithTrace.entries.some((e) => e.source === "agent_trace"));

      const attStepStderr = await store.getAttemptLogs(
        { runId: "run-a1", attemptId: "att-a1", stepId: "goal_2", stream: "stderr" },
        runScopedCtx,
      );
      assert.equal(attStepStderr.entries.length, 2);
      assert.ok(attStepStderr.entries.every((e) => e.stepId === "goal_2" && e.stream === "stderr"));

      const attTail = await store.getAttemptLogs(
        { runId: "run-a1", attemptId: "att-a1", jobId: "a1-measure", tailLines: 3 },
        runScopedCtx,
      );
      assert.equal(attTail.entries.length, 3);
      assert.ok(attTail.entries[0]?.message.includes("build line 6"));
      assert.ok(attTail.entries[2]?.message.includes("stack frame #1"));

      // Forward cursor pagination on getAttemptLogs
      const attPage1 = await store.getAttemptLogs(
        { runId: "run-a1", attemptId: "att-a1", jobId: "a1-measure", limit: 3 },
        runScopedCtx,
      );
      assert.equal(attPage1.entries.length, 3);
      assert.ok(attPage1.nextCursor);
      const attPage2 = await store.getAttemptLogs(
        {
          runId: "run-a1",
          attemptId: "att-a1",
          jobId: "a1-measure",
          limit: 10,
          cursor: attPage1.nextCursor ?? undefined,
        },
        runScopedCtx,
      );
      assert.equal(attPage2.entries.length, 5);
      assert.equal(attPage2.nextCursor, null);

      // Overlapping time-window facet test
      const facetsWindow = await store.queryFacets(
        { runId: "run-a1", fromMs: BASE_NOW + 250, toMs: BASE_NOW + 950, buckets: 8 },
        runScopedCtx,
      );
      assert.ok(facetsWindow.totalMatched > 0);
      assert.equal(facetsWindow.histogram.length, 8);

      // 8. listLlmRequests (metadata-only + cursor pagination) + getLlmRequest (full scrubbed body) + Zod validation
      const llmPage1 = await store.listLlmRequests({ limit: 1 }, runScopedCtx);
      assert.equal(llmPage1.requests.length, 1);
      assert.ok(llmPage1.nextCursor);
      const llmPage2 = await store.listLlmRequests(
        { limit: 5, cursor: llmPage1.nextCursor ?? undefined },
        runScopedCtx,
      );
      assert.equal(llmPage2.requests.length, 1);
      assert.equal(llmPage2.nextCursor, null);
      assert.notEqual(llmPage1.requests[0]?.requestId, llmPage2.requests[0]?.requestId);

      const llmList = await store.listLlmRequests({ errorsOnly: true }, runScopedCtx);
      getCoreAction("llm_requests.list").output.parse(llmList);
      assert.equal(llmList.requests.length, 1);
      assert.equal(llmList.requests[0]?.requestId, "req_a1_2");
      assert.equal("requestBody" in (llmList.requests[0] as Record<string, unknown>), false);
      assert.equal("responseBody" in (llmList.requests[0] as Record<string, unknown>), false);

      const llmFull = await store.getLlmRequest("req_a1_1", runScopedCtx);
      assert.equal(llmFull.status, "ok");
      if (llmFull.status === "ok") {
        getCoreAction("llm_requests.get").output.parse(llmFull.data);
        assert.ok(llmFull.data.requestBody !== null);
        assert.ok(llmFull.data.responseBody !== null);
      }

      // 9. Strict PolicyGrant SQL Scoping Adversarial Checks
      // 9a. Run-scoped caller sees ZERO run-b1 rows and ZERO run_id IS NULL (system/audit/global event) rows
      const runScopedLogs = await store.queryLogs({ limit: 500 }, runScopedCtx);
      assert.ok(runScopedLogs.entries.length > 0);
      for (const e of runScopedLogs.entries) {
        assert.equal(e.runId, "run-a1", `run-scoped leaked entry: ${JSON.stringify(e)}`);
        assert.notEqual(e.source, "system_log");
        assert.notEqual(e.stream, "audit");
      }
      assert.equal(
        (await store.queryLogs({ sources: ["system_log"] }, runScopedCtx)).entries.length,
        0,
      );
      assert.equal((await store.queryLogs({ runId: "run-b1" }, runScopedCtx)).entries.length, 0);
      const runScopedFacets = await store.queryFacets({}, runScopedCtx);
      assert.equal(
        runScopedFacets.facets.runId.some((b) => b.value === "run-b1"),
        false,
      );
      assert.equal(
        runScopedFacets.facets.source.some((b) => b.value === "system_log"),
        false,
      );
      const runScopedLlms = await store.listLlmRequests({}, runScopedCtx);
      assert.ok(runScopedLlms.requests.every((r) => r.runId === "run-a1"));

      // Direct context/get against out-of-scope run-b1, system_log, global event, and audit -> "forbidden"
      const b1ChunkRow = await sql<{ id: string | number }>`
        SELECT id FROM thermite_log_chunks WHERE run_id = ${"run-b1"} LIMIT 1
      `;
      const sysChunkRow = await sql<{ id: string | number }>`
        SELECT id FROM thermite_log_chunks WHERE run_id IS NULL LIMIT 1
      `;
      assert.equal(
        (await store.getLogContext({ entryId: `chunk:${b1ChunkRow[0]?.id}:0` }, runScopedCtx))
          .status,
        "forbidden",
      );
      assert.equal(
        (await store.getLogContext({ entryId: `chunk:${sysChunkRow[0]?.id}:0` }, runScopedCtx))
          .status,
        "forbidden",
      );
      assert.equal(
        (await store.getLogContext({ entryId: "ev:2" }, runScopedCtx)).status,
        "forbidden",
      );
      assert.equal(
        (await store.getLogContext({ entryId: "ev:3" }, runScopedCtx)).status,
        "forbidden",
      );
      assert.equal(
        (await store.getLogContext({ entryId: "llm:req_b1_1" }, runScopedCtx)).status,
        "forbidden",
      );
      assert.equal(
        (await store.getLogContext({ entryId: `aud:${auditId}` }, runScopedCtx)).status,
        "forbidden",
      );
      assert.equal((await store.getLlmRequest("req_b1_1", runScopedCtx)).status, "forbidden");
      assert.equal(
        (await store.getAttemptLogs({ runId: "run-b1", attemptId: "att-b1" }, runScopedCtx)).entries
          .length,
        0,
      );

      // 9b. Campaign-scoped caller sees camp-a logs, LLM requests, AND domain events, and ZERO camp-b / NULL rows
      const campScopedLogs = await store.queryLogs({ limit: 500 }, campScopedCtx);
      assert.ok(
        campScopedLogs.entries.some((e) => e.source === "attempt_log" && e.runId === "run-a1"),
      );
      assert.ok(
        campScopedLogs.entries.some((e) => e.source === "llm_request" && e.runId === "run-a1"),
      );
      assert.ok(campScopedLogs.entries.some((e) => e.source === "domain_event" && e.id === "ev:1"));
      for (const e of campScopedLogs.entries) {
        assert.equal(e.runId, "run-a1", `campaign-scoped leaked entry: ${JSON.stringify(e)}`);
        assert.notEqual(e.source, "system_log");
      }
      assert.equal((await store.getLlmRequest("req_a1_1", campScopedCtx)).status, "ok");
      assert.equal((await store.getLlmRequest("req_b1_1", campScopedCtx)).status, "forbidden");

      // 9c. Empty-scoped caller sees 0 rows everywhere
      assert.equal((await store.queryLogs({}, emptyScopedCtx)).entries.length, 0);
      assert.equal((await store.queryFacets({}, emptyScopedCtx)).totalMatched, 0);
      assert.equal((await store.listLlmRequests({}, emptyScopedCtx)).requests.length, 0);
      assert.equal(
        (await store.getAttemptLogs({ runId: "run-a1", attemptId: "att-a1" }, emptyScopedCtx))
          .entries.length,
        0,
      );
      assert.equal((await store.getLlmRequest("req_a1_1", emptyScopedCtx)).status, "forbidden");
    } finally {
      await sql.end();
    }
  });
});

describe("Control Telemetry Retention & Disk-Ceiling GC", () => {
  it("deletes expired & over-quota completed/system records down to 90% watermark while preserving active running runs", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);

      const nowMs = BASE_NOW + 30 * 86_400_000;
      const expiredAt = nowMs - 10_000;
      const futureAt = nowMs + 7 * 86_400_000;

      // Seed streams:
      // - active-expired & active-live (belong to active running run "run-active" -> MUST NEVER BE DELETED)
      // - done-expired-1, done-expired-2, sys-expired (expired -> deleted by retention pass)
      // - done-keep-old, done-keep-mid, done-keep-new (non-expired completed -> oldest evicted for disk ceiling)
      const seedStreams: readonly [string, string, string | null, number, number, number][] = [
        ["s-active-exp", "attempt_log", "run-active", 5_000, BASE_NOW + 1, expiredAt],
        ["s-active-live", "attempt_log", "run-active", 5_000, BASE_NOW + 2, futureAt],
        ["s-done-exp-1", "attempt_log", "run-done-1", 4_000, BASE_NOW + 3, expiredAt],
        ["s-done-exp-2", "attempt_log", "run-done-2", 4_000, BASE_NOW + 4, expiredAt],
        ["s-sys-exp", "system_log", null, 3_000, BASE_NOW + 5, expiredAt],
        ["s-done-old", "attempt_log", "run-done-3", 6_000, BASE_NOW + 100, futureAt],
        ["s-done-mid", "attempt_log", "run-done-4", 6_000, BASE_NOW + 200, futureAt],
        ["s-done-new", "attempt_log", "run-done-5", 6_000, BASE_NOW + 300, futureAt],
      ];

      for (const [id, source, runId, keptBytes, endedAt, retainedUntil] of seedStreams) {
        await sql`
          INSERT INTO thermite_log_streams (
            id, source, run_id, kept_bytes, total_bytes, line_count,
            started_at_ms, ended_at_ms, retained_until_ms
          ) VALUES (${id}, ${source}, ${runId}, ${keptBytes}, ${keptBytes}, ${1}, ${endedAt}, ${endedAt}, ${retainedUntil})
        `;
        await sql`
          INSERT INTO thermite_log_chunks (
            stream_id, source, stream, seq_start, seq_end, line_count, byte_count,
            start_ms, end_ms, body
          ) VALUES (${id}, ${source}, ${"stdout"}, ${1}, ${1}, ${1}, ${keptBytes}, ${endedAt}, ${endedAt}, ${`body-${id}`})
        `;
      }

      // Seed LLM requests:
      // - llm-active-exp & llm-active-live (belong to "run-active" -> MUST SURVIVE)
      // - llm-done-exp-1, llm-done-exp-2 (expired -> deleted by retention pass)
      // - llm-done-old, llm-done-mid, llm-done-new (non-expired -> oldest evicted for disk ceiling)
      const seedLlm: readonly [string, string, number, number, number][] = [
        ["llm-active-exp", "run-active", 5_000, BASE_NOW + 1, expiredAt],
        ["llm-active-live", "run-active", 5_000, BASE_NOW + 2, futureAt],
        ["llm-done-exp-1", "run-done-1", 4_000, BASE_NOW + 3, expiredAt],
        ["llm-done-exp-2", "run-done-2", 4_000, BASE_NOW + 4, expiredAt],
        ["llm-done-old", "run-done-3", 6_000, BASE_NOW + 100, futureAt],
        ["llm-done-mid", "run-done-4", 6_000, BASE_NOW + 200, futureAt],
        ["llm-done-new", "run-done-5", 6_000, BASE_NOW + 300, futureAt],
      ];

      for (const [reqId, runId, bytes, startedAt, retainedUntil] of seedLlm) {
        await sql`
          INSERT INTO thermite_llm_requests (
            request_id, run_id, role, session_id, provider_id, model_id, api_shape,
            started_at_ms, duration_ms, request_bytes, response_bytes, retained_until_ms
          ) VALUES (
            ${reqId}, ${runId}, ${"worker"}, ${"sess"}, ${"openai"}, ${"gpt-4.1"}, ${"openai_chat"},
            ${startedAt}, ${100}, ${bytes}, ${0}, ${retainedUntil}
          )
        `;
      }

      // After expired deletions:
      // Remaining log streams = s-active-exp (5k) + s-active-live (5k) + s-done-old (6k) + s-done-mid (6k) + s-done-new (6k) = 28k.
      // With maxTotalLogBytes = 20_000 -> 90% watermark = 18_000 -> must evict s-done-old (6k) and s-done-mid (6k), leaving 16k (s-active-* + s-done-new)!
      // Same exact math for LLM requests: 28k -> target 18k -> evicts llm-done-old + llm-done-mid, leaving 16k!
      const res = await runTelemetryGc({
        sql,
        nowMs,
        activeRunningRunIds: ["run-active"],
        maxTotalLogBytes: 20_000,
        maxTotalLlmBytes: 20_000,
        logBatchSize: 2,
        llmBatchSize: 1,
      });

      assert.equal(res.expiredLogStreams, 3, "expected 2 completed + 1 system_log expired streams");
      assert.equal(res.expiredLogBytes, 11_000);
      assert.equal(res.evictedLogStreams, 2);
      assert.equal(res.evictedLogBytes, 12_000);
      assert.equal(res.remainingLogBytes, 16_000);

      assert.equal(res.expiredLlmRequests, 2);
      assert.equal(res.expiredLlmBytes, 8_000);
      assert.equal(res.evictedLlmRequests, 2);
      assert.equal(res.evictedLlmBytes, 12_000);
      assert.equal(res.remainingLlmBytes, 16_000);

      const remStreams = await sql<{ id: string }>`
        SELECT id FROM thermite_log_streams ORDER BY id ASC
      `;
      assert.deepEqual(
        remStreams.map((r) => r.id),
        ["s-active-exp", "s-active-live", "s-done-new"],
      );

      // Verify ON DELETE CASCADE cleared chunks for deleted streams
      const remChunks = await sql<{ stream_id: string }>`
        SELECT stream_id FROM thermite_log_chunks ORDER BY stream_id ASC
      `;
      assert.deepEqual(
        remChunks.map((r) => r.stream_id),
        ["s-active-exp", "s-active-live", "s-done-new"],
      );

      const remLlm = await sql<{ request_id: string }>`
        SELECT request_id FROM thermite_llm_requests ORDER BY request_id ASC
      `;
      assert.deepEqual(
        remLlm.map((r) => r.request_id),
        ["llm-active-exp", "llm-active-live", "llm-done-new"],
      );

      // Verify startTelemetryGcTask wires cleanly into TaskScope and shuts down cleanly
      const scope = createTaskScope({ label: "test-gc" });
      let taskRuns = 0;
      const handle = startTelemetryGcTask({
        scope,
        sql,
        getActiveRunningRunIds: () => ["run-active"],
        now: () => nowMs,
        intervalMs: 60_000,
        jitterMs: 0,
        onResult: () => {
          taskRuns += 1;
        },
      });
      const manualRes = await handle.runNow();
      assert.equal(manualRes.remainingLogBytes, 16_000);
      assert.equal(taskRuns, 1);
      await scope.close();
    } finally {
      await sql.end();
    }
  });
});
