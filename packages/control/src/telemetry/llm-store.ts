import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  DEFAULT_PRICING_SETTINGS,
  estimateApiModelCostUsd,
  type PricingSettings,
  resolveEffectiveModelCostUsd,
} from "@thermite/core/providers";
import {
  computeRetainedUntilMs,
  type LlmPayloadCaptureMode,
  type LogEntry,
  type LogLevel,
  MAX_FULL_LLM_PAYLOAD_BYTES,
  MAX_LOG_CONTENT_PREVIEW_CHARS,
  MAX_LOG_ENTRY_MESSAGE_BYTES,
  type ObservabilitySettings,
  pickSafeLlmHeaders,
  resolveObservabilitySettings,
  scrubLlmPayload,
  scrubLogText,
  sliceUtf8HeadTail,
  utf8ByteLength,
} from "@thermite/core/telemetry";
import type { LlmExchangeRecord } from "@thermite/harness-libfx";
import { CURRENT_PRICING_VERSION, invalidateRunCostCache } from "./analytics.ts";

export const DEFAULT_MAX_LLM_PENDING = 256;
export const DEFAULT_MAX_LLM_PENDING_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_DEGRADED_THROTTLE_MS = 30_000;
const MAX_ERROR_MESSAGE_BYTES = 4_096;

export type LlmExchangeLiveListener = (frame: LogEntry) => void;

export type LlmExchangeStoreOptions = Readonly<{
  sql: PluginSql;
  getSettings?: () => ObservabilitySettings;
  getPricingSettings?: () => PricingSettings;
  now?: () => number;
  maxPending?: number;
  maxPendingBytes?: number;
  degradedThrottleMs?: number;
  onDegraded?: (message: string) => void;
  onLiveFrame?: LlmExchangeLiveListener;
}>;

export type LlmExchangeStoreStats = Readonly<{
  pendingCount: number;
  pendingBytes: number;
  droppedCount: number;
  writtenCount: number;
}>;

export type LlmExchangeStore = Readonly<{
  record(exchange: LlmExchangeRecord): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: LlmExchangeLiveListener): () => void;
  stats(): LlmExchangeStoreStats;
}>;

export type LlmSummaryInput = Readonly<{
  role: string;
  modelId: string;
  providerId: string;
  httpStatus: number | null;
  retryAttempt: number;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  ttftMs: number | null;
  serverCompletionMs?: number | null;
  costUsd: number | null;
  stopReason: string | null;
  errorMessage: string | null;
}>;

type PreparedLlmRow = {
  requestId: string;
  runId: string;
  campaignId: string | null;
  attemptId: string | null;
  laneId: string | null;
  role: string;
  sessionId: string;
  turnId: string | null;
  providerId: string;
  modelId: string;
  apiShape: string;
  purpose: string;
  retryAttempt: number;
  httpStatus: number | null;
  startedAtMs: number;
  ttftMs: number | null;
  durationMs: number;
  serverCompletionMs: number | null;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
  modeledCostUsd: number | null;
  pricingVersion: number;
  storedPayloadBytes: number;
  contentPreview: string | null;
  stopReason: string | null;
  errorMessage: string | null;
  payloadMode: LlmPayloadCaptureMode;
  requestBytes: number;
  responseBytes: number;
  requestTruncated: boolean;
  responseTruncated: boolean;
  requestBodyJson: string | null;
  responseBodyJson: string | null;
  retainedUntilMs: number;
  queuedBytes: number;
};

const INSERT_LLM_SQL = `
INSERT INTO thermite_llm_requests (
  request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id, turn_id,
  provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
  started_at_ms, ttft_ms, duration_ms, server_completion_ms,
  tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, reasoning_tokens,
  cost_usd, modeled_cost_usd, pricing_version, stored_payload_bytes, content_preview,
  stop_reason, error_message, payload_mode,
  request_bytes, response_bytes, request_truncated, response_truncated,
  request_body, response_body, retained_until_ms
) VALUES (
  $1,$2,$3,$4,$5,$6,$7,$8,
  $9,$10,$11,$12,$13,$14,
  $15,$16,$17,$18,
  $19,$20,$21,$22,$23,
  $24,$25,$26,$27,$28,
  $29,$30,$31,
  $32,$33,$34,$35,
  $36::text::jsonb,$37::text::jsonb,$38
)
ON CONFLICT (request_id) DO NOTHING
`;

const MAX_INT32 = 2_147_483_647;

function asNullableRecord(v: unknown): Record<string, unknown> | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function extractMessageText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
        else if (typeof rec.content === "string") parts.push(rec.content);
      }
    }
    return parts.join(" ");
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.content === "string") return rec.content;
  }
  return "";
}

function cleanPreviewText(raw: string): string {
  return raw.replaceAll("\0", "").replace(/\s+/g, " ").trim();
}

function clampPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extracts a bounded (`<= 240` chars) pre-scrubbed snippet from scrubbed LLM request/response JSONB.
 */
export function extractLlmContentPreview(
  rawRequestBody: unknown,
  rawResponseBody: unknown,
): string | null {
  const reqObj = asNullableRecord(rawRequestBody);
  const resObj = asNullableRecord(rawResponseBody);

  let promptSnippet = "";
  if (reqObj) {
    if (Array.isArray(reqObj.messages) && reqObj.messages.length > 0) {
      for (let i = reqObj.messages.length - 1; i >= 0; i -= 1) {
        const msg = reqObj.messages[i];
        if (!msg || typeof msg !== "object") continue;
        const m = msg as Record<string, unknown>;
        if (m.role === "user") {
          const t = cleanPreviewText(extractMessageText(m.content ?? m.text));
          if (t) {
            promptSnippet = t;
            break;
          }
        }
      }
      if (!promptSnippet) {
        for (let i = reqObj.messages.length - 1; i >= 0; i -= 1) {
          const msg = reqObj.messages[i];
          if (!msg || typeof msg !== "object") continue;
          const m = msg as Record<string, unknown>;
          const t = cleanPreviewText(extractMessageText(m.content ?? m.text));
          if (t) {
            promptSnippet = t;
            break;
          }
        }
      }
    }
    if (!promptSnippet) {
      promptSnippet = cleanPreviewText(
        extractMessageText(reqObj.prompt ?? reqObj.input ?? reqObj.system),
      );
    }
  }

  let replySnippet = "";
  if (resObj) {
    replySnippet = cleanPreviewText(
      extractMessageText(resObj.text ?? resObj.content ?? resObj.reasoning ?? resObj.error),
    );
    if (!replySnippet && Array.isArray(resObj.toolCalls) && resObj.toolCalls.length > 0) {
      const names = resObj.toolCalls
        .map((tc) =>
          tc && typeof tc === "object" && typeof (tc as Record<string, unknown>).name === "string"
            ? String((tc as Record<string, unknown>).name)
            : "",
        )
        .filter(Boolean);
      if (names.length > 0) {
        replySnippet = `tools: ${names.join(", ")}`;
      }
    }
  }

  let combined = "";
  if (promptSnippet && replySnippet) {
    combined = `${clampPreview(promptSnippet, 100)} → ${clampPreview(replySnippet, 134)}`;
  } else if (replySnippet) {
    combined = replySnippet;
  } else if (promptSnippet) {
    combined = promptSnippet;
  }

  if (!combined) return null;
  const scrubbed = cleanPreviewText(scrubLogText(combined));
  if (!scrubbed) return null;
  return clampPreview(scrubbed, MAX_LOG_CONTENT_PREVIEW_CHARS);
}

function nonNegInt(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function nullableInt(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

function nullableNum(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function deriveLlmLogLevel(
  httpStatus: number | null,
  errorMessage: string | null,
): LogLevel {
  if (httpStatus === null || httpStatus >= 500) return "error";
  if (httpStatus === 429) return "warn";
  if (httpStatus >= 400) return errorMessage ? "error" : "warn";
  if (errorMessage) return "error";
  return "info";
}

export function formatLlmSummaryMessage(info: LlmSummaryInput): string {
  const statusStr = info.httpStatus === null ? "ERR" : `HTTP ${info.httpStatus}`;
  const retryStr = info.retryAttempt > 0 ? ` retry#${info.retryAttempt}` : "";
  const ttftStr = info.ttftMs !== null ? ` ttft ${info.ttftMs}ms` : "";
  const tpsStr =
    typeof info.serverCompletionMs === "number" &&
    Number.isFinite(info.serverCompletionMs) &&
    info.serverCompletionMs > 0 &&
    info.tokensOut > 0
      ? ` · ${Math.round(info.tokensOut / (info.serverCompletionMs / 1000))} tok/s`
      : "";
  const costStr = info.costUsd !== null ? ` · $${info.costUsd.toFixed(4)}` : "";
  const stopStr = info.stopReason ? ` · ${info.stopReason}` : "";
  const errStr = info.errorMessage ? ` · ${info.errorMessage}` : "";
  const raw = `${info.role} ${info.modelId} (${info.providerId}) ${statusStr}${retryStr} · ${info.tokensIn}/${info.tokensOut} tok · ${info.durationMs}ms${ttftStr}${tpsStr}${costStr}${stopStr}${errStr}`;
  return sliceUtf8HeadTail(scrubLogText(raw), MAX_LOG_ENTRY_MESSAGE_BYTES);
}

function buildLiveLlmFrame(row: PreparedLlmRow): LogEntry {
  const totalTokens = row.tokensIn + row.tokensOut;
  const level = deriveLlmLogLevel(row.httpStatus, row.errorMessage);
  const outcome = row.stopReason ?? (row.httpStatus !== null ? String(row.httpStatus) : "error");
  const message = formatLlmSummaryMessage({
    role: row.role,
    modelId: row.modelId,
    providerId: row.providerId,
    httpStatus: row.httpStatus,
    retryAttempt: row.retryAttempt,
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    durationMs: row.durationMs,
    ttftMs: row.ttftMs,
    serverCompletionMs: row.serverCompletionMs,
    costUsd: row.costUsd,
    stopReason: row.stopReason,
    errorMessage: row.errorMessage,
  });

  // Strictly lightweight metadata-only frame — NEVER include requestBody or responseBody.
  return {
    id: `llm:${row.requestId}`,
    atMs: row.startedAtMs,
    seq: row.retryAttempt,
    source: "llm_request",
    stream: "llm",
    level,
    runId: row.runId,
    campaignId: row.campaignId,
    attemptId: row.attemptId,
    jobId: null,
    stepId: null,
    machineId: null,
    laneId: row.laneId,
    modelId: row.modelId,
    providerId: row.providerId,
    requestId: row.requestId,
    outcome,
    message,
    ...(row.requestTruncated || row.responseTruncated ? { truncated: true } : {}),
    meta: {
      role: row.role,
      sessionId: row.sessionId,
      turnId: row.turnId,
      apiShape: row.apiShape,
      purpose: row.purpose,
      retryAttempt: row.retryAttempt,
      httpStatus: row.httpStatus,
      ttftMs: row.ttftMs,
      durationMs: row.durationMs,
      ...(row.serverCompletionMs !== null ? { serverCompletionMs: row.serverCompletionMs } : {}),
      tokensIn: row.tokensIn,
      tokensOut: row.tokensOut,
      totalTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      reasoningTokens: row.reasoningTokens,
      costUsd: row.costUsd,
      stopReason: row.stopReason,
      errorMessage: row.errorMessage,
      payloadMode: row.payloadMode,
      requestBytes: row.requestBytes,
      responseBytes: row.responseBytes,
      requestTruncated: row.requestTruncated,
      responseTruncated: row.responseTruncated,
    },
  };
}

export function createLlmExchangeStore(opts: LlmExchangeStoreOptions): LlmExchangeStore {
  const { sql } = opts;
  const now = opts.now ?? (() => Date.now());
  const getSettings = opts.getSettings ?? (() => resolveObservabilitySettings());
  const getPricingSettings = opts.getPricingSettings ?? (() => DEFAULT_PRICING_SETTINGS);
  const maxPending = Math.max(1, Math.floor(opts.maxPending ?? DEFAULT_MAX_LLM_PENDING));
  const maxPendingBytes = Math.max(
    4_096,
    Math.floor(opts.maxPendingBytes ?? DEFAULT_MAX_LLM_PENDING_BYTES),
  );
  const degradedThrottleMs = Math.max(
    0,
    Math.floor(opts.degradedThrottleMs ?? DEFAULT_DEGRADED_THROTTLE_MS),
  );

  const listeners = new Set<LlmExchangeLiveListener>();
  if (opts.onLiveFrame) listeners.add(opts.onLiveFrame);

  const queue: PreparedLlmRow[] = [];
  let pendingBytes = 0;
  let droppedCount = 0;
  let writtenCount = 0;
  let lastDegradedAtMs = Number.NEGATIVE_INFINITY;
  let drainPromise: Promise<void> | null = null;
  let closed = false;

  const emitDegraded = (message: string): void => {
    if (!opts.onDegraded) return;
    const t = now();
    if (degradedThrottleMs > 0 && t - lastDegradedAtMs < degradedThrottleMs) return;
    lastDegradedAtMs = t;
    try {
      opts.onDegraded(message);
    } catch {
      // Never allow degraded-warning callbacks to disrupt LLM capture.
    }
  };

  const emitLive = (frame: LogEntry): void => {
    if (listeners.size === 0) return;
    for (const fn of listeners) {
      try {
        fn(frame);
      } catch {
        // Isolate subscriber exceptions from store writes.
      }
    }
  };

  const prepareRow = (exchange: LlmExchangeRecord): PreparedLlmRow => {
    const settings = getSettings();
    const mode = settings.captureLlmPayloads;
    const payloadLimit = mode === "full" ? MAX_FULL_LLM_PAYLOAD_BYTES : settings.maxLlmPayloadBytes;

    const reqScrub = scrubLlmPayload(exchange.requestBody, {
      mode,
      maxBytes: payloadLimit,
    });

    const safeHeaders = pickSafeLlmHeaders(exchange.safeHeaders);
    const hasSafeHeaders = Object.keys(safeHeaders).length > 0;
    const rawResponseInput =
      exchange.responseBody !== null && exchange.responseBody !== undefined
        ? hasSafeHeaders
          ? { ...exchange.responseBody, safeHeaders }
          : exchange.responseBody
        : null;

    const resScrub = scrubLlmPayload(rawResponseInput, {
      mode,
      maxBytes: payloadLimit,
    });

    const requestBodyJson = reqScrub.body !== null ? JSON.stringify(reqScrub.body) : null;
    const responseBodyJson = resScrub.body !== null ? JSON.stringify(resScrub.body) : null;

    const cleanError =
      typeof exchange.errorMessage === "string" && exchange.errorMessage.trim()
        ? sliceUtf8HeadTail(
            scrubLogText(exchange.errorMessage.replaceAll("\0", "")),
            MAX_ERROR_MESSAGE_BYTES,
          )
        : null;
    const cleanStop =
      typeof exchange.stopReason === "string" && exchange.stopReason.trim()
        ? scrubLogText(exchange.stopReason.replaceAll("\0", "")).slice(0, 128)
        : null;

    const startedAtMs = Math.max(0, Math.round(exchange.startedAtMs));
    const durationMs = nonNegInt(exchange.durationMs);
    const retainedUntilMs = computeRetainedUntilMs(
      startedAtMs + durationMs,
      settings.logRetentionDays,
    );

    const storedPayloadBytes =
      mode === "metadata_only"
        ? 0
        : Math.min(
            MAX_INT32,
            (requestBodyJson ? utf8ByteLength(requestBodyJson) : 0) +
              (responseBodyJson ? utf8ByteLength(responseBodyJson) : 0),
          );
    const queuedBytes = 512 + storedPayloadBytes;
    const contentPreview =
      mode !== "metadata_only" ? extractLlmContentPreview(reqScrub.body, resScrub.body) : null;

    const tokensIn = nonNegInt(exchange.tokensIn);
    const tokensOut = nonNegInt(exchange.tokensOut);
    const cacheReadTokens = nonNegInt(exchange.cacheReadTokens);
    const cacheWriteTokens = nonNegInt(exchange.cacheWriteTokens);
    const rawCostUsd = nullableNum(exchange.costUsd);
    // Compute modeled API cost unconditionally for ALL rows (not just apiShape === "plan") so
    // metered-shape calls on subscription-provider auth_kind also benefit from precomputed cost.
    const modeledCostUsd = estimateApiModelCostUsd(exchange.modelId, {
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheWriteTokens,
    });
    const costUsd =
      exchange.apiShape === "plan"
        ? resolveEffectiveModelCostUsd({
            reportedCostUsd: rawCostUsd,
            modelId: exchange.modelId,
            apiShape: exchange.apiShape,
            tokensIn,
            tokensOut,
            cacheReadTokens,
            cacheWriteTokens,
            modelSubscriptionCostWithApiPricing:
              getPricingSettings().modelSubscriptionCostWithApiPricing,
          })
        : rawCostUsd;

    return {
      requestId: exchange.requestId,
      runId: exchange.runId,
      campaignId: exchange.campaignId ?? null,
      attemptId: exchange.attemptId ?? null,
      laneId: exchange.laneId ?? null,
      role: exchange.role,
      sessionId: exchange.sessionId,
      turnId: exchange.turnId ?? null,
      providerId: exchange.providerId,
      modelId: exchange.modelId,
      apiShape: exchange.apiShape,
      purpose: exchange.purpose || "agent",
      retryAttempt: nonNegInt(exchange.retryAttempt),
      httpStatus: nullableInt(exchange.httpStatus),
      startedAtMs,
      ttftMs: nullableInt(exchange.ttftMs),
      durationMs,
      serverCompletionMs:
        typeof exchange.serverCompletionMs === "number" &&
        Number.isFinite(exchange.serverCompletionMs) &&
        exchange.serverCompletionMs > 0
          ? exchange.serverCompletionMs
          : null,
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: nonNegInt(exchange.reasoningTokens),
      costUsd,
      modeledCostUsd,
      pricingVersion: CURRENT_PRICING_VERSION,
      storedPayloadBytes,
      contentPreview,
      stopReason: cleanStop,
      errorMessage: cleanError,
      payloadMode: mode,
      requestBytes: nonNegInt(reqScrub.bytes),
      responseBytes: nonNegInt(resScrub.bytes),
      requestTruncated: reqScrub.truncated,
      responseTruncated: resScrub.truncated,
      requestBodyJson,
      responseBodyJson,
      retainedUntilMs,
      queuedBytes,
    };
  };

  async function persistRow(row: PreparedLlmRow): Promise<void> {
    if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
    await sql.unsafe(INSERT_LLM_SQL, [
      row.requestId,
      row.runId,
      row.campaignId,
      row.attemptId,
      row.laneId,
      row.role,
      row.sessionId,
      row.turnId,
      row.providerId,
      row.modelId,
      row.apiShape,
      row.purpose,
      row.retryAttempt,
      row.httpStatus,
      row.startedAtMs,
      row.ttftMs,
      row.durationMs,
      row.serverCompletionMs,
      row.tokensIn,
      row.tokensOut,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.reasoningTokens,
      row.costUsd,
      row.modeledCostUsd,
      row.pricingVersion,
      row.storedPayloadBytes,
      row.contentPreview,
      row.stopReason,
      row.errorMessage,
      row.payloadMode,
      row.requestBytes,
      row.responseBytes,
      row.requestTruncated,
      row.responseTruncated,
      row.requestBodyJson,
      row.responseBodyJson,
      row.retainedUntilMs,
    ]);
    writtenCount += 1;
    invalidateRunCostCache(sql, row.runId);
  }

  const scheduleDrain = (): Promise<void> => {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (queue.length > 0) {
        const row = queue.shift();
        if (!row) break;
        pendingBytes = Math.max(0, pendingBytes - row.queuedBytes);
        try {
          await persistRow(row);
        } catch (err) {
          emitDegraded(
            `control.llm_store_degraded: write failed for ${row.requestId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    })().finally(() => {
      drainPromise = null;
      if (queue.length > 0) {
        void scheduleDrain();
      }
    });
    return drainPromise;
  };

  const record = (exchange: LlmExchangeRecord): void => {
    if (closed || !exchange.requestId || !exchange.runId) return;
    const row = prepareRow(exchange);

    // Emit lightweight metadata-only live SSE frame immediately (zero raw payloads).
    emitLive(buildLiveLlmFrame(row));

    // Enforce bounded pending queue (count + byte ceiling) by dropping oldest queued items.
    let droppedNow = 0;
    while (
      queue.length > 0 &&
      (queue.length >= maxPending || pendingBytes + row.queuedBytes > maxPendingBytes)
    ) {
      const dropped = queue.shift();
      if (dropped) {
        pendingBytes = Math.max(0, pendingBytes - dropped.queuedBytes);
        droppedCount += 1;
        droppedNow += 1;
      }
    }

    if (row.queuedBytes > maxPendingBytes) {
      // Single payload still above configured queue ceiling: drop bodies to metadata-only rather than OOMing.
      row.requestBodyJson = null;
      row.responseBodyJson = null;
      row.storedPayloadBytes = 0;
      row.contentPreview = null;
      row.payloadMode = "metadata_only";
      row.queuedBytes = 512;
      emitDegraded(
        `control.llm_store_degraded: exchange ${row.requestId} exceeded queue cap (${maxPendingBytes} bytes); downgraded to metadata_only`,
      );
    } else if (droppedNow > 0) {
      emitDegraded(
        `control.llm_store_degraded: pending LLM queue saturated (dropped ${droppedCount} oldest records)`,
      );
    }

    queue.push(row);
    pendingBytes += row.queuedBytes;
    void scheduleDrain();
  };

  const flush = async (): Promise<void> => {
    while (drainPromise || queue.length > 0) {
      await scheduleDrain();
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await flush();
  };

  const subscribe = (listener: LlmExchangeLiveListener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const stats = (): LlmExchangeStoreStats => ({
    pendingCount: queue.length,
    pendingBytes,
    droppedCount,
    writtenCount,
  });

  return { record, flush, close, subscribe, stats };
}

export type BackfillLlmPerfColumnsOptions = Readonly<{
  batchSize?: number;
  signal?: AbortSignal;
  pricingVersion?: number;
  onBatch?: (info: Readonly<{ updated: number; totalUpdated: number }>) => void;
}>;

export type BackfillLlmPerfColumnsResult = Readonly<{
  updated: number;
  batches: number;
  completed: boolean;
}>;

type BackfillRow = {
  request_id: string;
  model_id: string;
  tokens_in: string | number;
  tokens_out: string | number;
  cache_read_tokens: string | number;
  cache_write_tokens: string | number;
  payload_mode: string;
  stored_payload_bytes: string | number;
  content_preview: string | null;
  request_body: unknown;
  response_body: unknown;
};

function serializedJsonBytes(val: unknown): number {
  if (val === null || val === undefined) return 0;
  const s = typeof val === "string" ? val : JSON.stringify(val);
  return s ? utf8ByteLength(s) : 0;
}

/**
 * Resumable batched async backfill for migration `019_perf_indexes_and_cost_columns`.
 * Populates `modeled_cost_usd`, `pricing_version`, `stored_payload_bytes`, and `content_preview`
 * in 1,000-row batches (newest first) while yielding between batches so live Control reads stay fast.
 */
export async function backfillLlmPerfColumns(
  sql: PluginSql,
  opts?: BackfillLlmPerfColumnsOptions,
): Promise<BackfillLlmPerfColumnsResult> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  const targetVersion = Math.max(1, Math.floor(opts?.pricingVersion ?? CURRENT_PRICING_VERSION));
  const batchSize = Math.max(1, Math.min(5_000, Math.floor(opts?.batchSize ?? 1_000)));
  let totalUpdated = 0;
  let batches = 0;

  while (!opts?.signal?.aborted) {
    const rows = await sql.unsafe<BackfillRow>(
      `SELECT request_id, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
              payload_mode, stored_payload_bytes, content_preview,
              CASE WHEN payload_mode <> 'metadata_only' THEN request_body ELSE NULL END AS request_body,
              CASE WHEN payload_mode <> 'metadata_only' THEN response_body ELSE NULL END AS response_body
         FROM thermite_llm_requests
        WHERE pricing_version < $1::smallint
        ORDER BY started_at_ms DESC, request_id DESC
        LIMIT $2::int`,
      [targetVersion, batchSize],
    );
    if (rows.length === 0) {
      if (totalUpdated > 0) invalidateRunCostCache(sql);
      return { updated: totalUpdated, batches, completed: true };
    }

    const reqIds: string[] = [];
    const modeledCosts: (number | null)[] = [];
    const storedBytesArr: number[] = [];
    const previews: (string | null)[] = [];

    for (const r of rows) {
      reqIds.push(r.request_id);
      modeledCosts.push(
        estimateApiModelCostUsd(r.model_id, {
          tokensIn: Number(r.tokens_in ?? 0),
          tokensOut: Number(r.tokens_out ?? 0),
          cacheReadTokens: Number(r.cache_read_tokens ?? 0),
          cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
        }),
      );
      const isMetaOnly = r.payload_mode === "metadata_only";
      const existingBytes = Number(r.stored_payload_bytes ?? 0);
      const computedBytes = isMetaOnly
        ? 0
        : existingBytes > 0
          ? existingBytes
          : Math.min(
              MAX_INT32,
              serializedJsonBytes(r.request_body) + serializedJsonBytes(r.response_body),
            );
      storedBytesArr.push(computedBytes);

      const preview = isMetaOnly
        ? null
        : typeof r.content_preview === "string" && r.content_preview.length > 0
          ? r.content_preview
          : extractLlmContentPreview(r.request_body, r.response_body);
      previews.push(preview);
    }

    await sql.unsafe(
      `UPDATE thermite_llm_requests AS t
          SET modeled_cost_usd = v.modeled_cost_usd,
              pricing_version = $1::smallint,
              stored_payload_bytes = v.stored_payload_bytes,
              content_preview = v.content_preview
         FROM (
           SELECT *
             FROM UNNEST($2::text[], $3::double precision[], $4::int[], $5::text[])
               AS u(request_id, modeled_cost_usd, stored_payload_bytes, content_preview)
         ) AS v
        WHERE t.request_id = v.request_id`,
      [targetVersion, reqIds, modeledCosts, storedBytesArr, previews],
    );

    totalUpdated += rows.length;
    batches += 1;
    opts?.onBatch?.({ updated: rows.length, totalUpdated });

    if (rows.length < batchSize) {
      invalidateRunCostCache(sql);
      return { updated: totalUpdated, batches, completed: true };
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  if (totalUpdated > 0) invalidateRunCostCache(sql);
  return { updated: totalUpdated, batches, completed: false };
}
