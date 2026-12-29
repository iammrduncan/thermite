import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  DEFAULT_MAX_TOTAL_LLM_BYTES,
  DEFAULT_MAX_TOTAL_LOG_BYTES,
  type ObservabilitySettings,
  resolveObservabilitySettings,
} from "@thermite/core/telemetry";
import type { TaskScope } from "../lib/task-scope.ts";
import { invalidateRunCostCache } from "./analytics.ts";

export const DEFAULT_LOG_GC_BATCH_SIZE = 500;
export const DEFAULT_LLM_GC_BATCH_SIZE = 1_000;
export const DEFAULT_METRIC_GC_BATCH_SIZE = 5_000;
export const DEFAULT_METRIC_RETENTION_DAYS = 30;
export const DEFAULT_AUDIT_GC_BATCH_SIZE = 5_000;
export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const DEFAULT_GC_WATERMARK_RATIO = 0.9;
export const DEFAULT_GC_INTERVAL_MS = 15 * 60 * 1_000;
export const DEFAULT_GC_JITTER_MS = 60_000;

export type TelemetryGcOptions = Readonly<{
  sql: PluginSql;
  nowMs?: number;
  activeRunningRunIds?: readonly string[];
  maxTotalLogBytes?: number;
  maxTotalLlmBytes?: number;
  metricRetentionDays?: number;
  auditRetentionDays?: number;
  watermarkRatio?: number;
  logBatchSize?: number;
  llmBatchSize?: number;
  metricBatchSize?: number;
  auditBatchSize?: number;
  signal?: AbortSignal;
}>;

export type TelemetryGcResult = Readonly<{
  expiredLogStreams: number;
  expiredLogBytes: number;
  expiredLlmRequests: number;
  expiredLlmBytes: number;
  expiredMetricSamples: number;
  expiredAuditRows: number;
  evictedLogStreams: number;
  evictedLogBytes: number;
  evictedLlmRequests: number;
  evictedLlmBytes: number;
  remainingLogBytes: number;
  remainingLlmBytes: number;
}>;

export type TelemetryGcTaskOptions = Readonly<{
  scope: TaskScope;
  sql: PluginSql;
  getSettings?: () => ObservabilitySettings;
  getActiveRunningRunIds: () => readonly string[];
  now?: () => number;
  intervalMs?: number;
  jitterMs?: number;
  immediate?: boolean;
  onResult?: (result: TelemetryGcResult) => void;
  onError?: (err: unknown) => void;
}>;

export type TelemetryGcTaskHandle = Readonly<{
  runNow(): Promise<TelemetryGcResult>;
}>;

function qSql<T extends Record<string, unknown>>(
  sql: PluginSql,
  query: string,
  params: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(query, params);
}

function num(v: unknown): number {
  return Number(v ?? 0);
}

const MS_PER_DAY = 86_400_000;

export type MetricGcOptions = Readonly<{
  nowMs?: number;
  retentionDays?: number;
  batchSize?: number;
  signal?: AbortSignal;
}>;

/**
 * Deletes `thermite_metric_samples` older than `retentionDays` (default 30d) in bounded
 * `LIMIT 5000` CTE batches to avoid long table locks on PostgreSQL 18 and PGlite.
 */
export async function gcExpiredMetricSamples(
  sql: PluginSql,
  opts?: MetricGcOptions,
): Promise<number> {
  const nowMs = Math.floor(opts?.nowMs ?? Date.now());
  const retentionDays = Math.max(
    1,
    Math.floor(opts?.retentionDays ?? DEFAULT_METRIC_RETENTION_DAYS),
  );
  const batchSize = Math.max(1, Math.floor(opts?.batchSize ?? DEFAULT_METRIC_GC_BATCH_SIZE));
  const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
  let deletedTotal = 0;

  while (!opts?.signal?.aborted) {
    const rows = await qSql<{ bucket_ms: string | number }>(
      sql,
      `WITH doomed AS (
         SELECT bucket_ms, metric, scope_key
         FROM thermite_metric_samples
         WHERE bucket_ms < $1::bigint
         ORDER BY bucket_ms ASC, metric ASC, scope_key ASC
         LIMIT $2
       )
       DELETE FROM thermite_metric_samples m
       USING doomed d
       WHERE m.bucket_ms = d.bucket_ms
         AND m.metric = d.metric
         AND m.scope_key = d.scope_key
       RETURNING m.bucket_ms`,
      [cutoffMs, batchSize],
    );
    if (rows.length === 0) break;
    deletedTotal += rows.length;
    if (rows.length < batchSize) break;
  }

  return deletedTotal;
}

export type AuditGcOptions = Readonly<{
  nowMs?: number;
  retentionDays?: number;
  batchSize?: number;
  signal?: AbortSignal;
}>;

/**
 * Deletes `thermite_audit` rows older than `retentionDays` (default 90d) in bounded
 * `LIMIT 5000` CTE batches to keep audit growth bounded without long locks.
 */
export async function gcExpiredAuditRows(sql: PluginSql, opts?: AuditGcOptions): Promise<number> {
  const nowMs = Math.floor(opts?.nowMs ?? Date.now());
  const retentionDays = Math.max(
    1,
    Math.floor(opts?.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS),
  );
  const batchSize = Math.max(1, Math.floor(opts?.batchSize ?? DEFAULT_AUDIT_GC_BATCH_SIZE));
  const cutoffIso = new Date(nowMs - retentionDays * MS_PER_DAY).toISOString();
  let deletedTotal = 0;

  while (!opts?.signal?.aborted) {
    const rows = await qSql<{ id: string | number }>(
      sql,
      `WITH doomed AS (
         SELECT id
         FROM thermite_audit
         WHERE at < $1::timestamptz
         ORDER BY at ASC, id ASC
         LIMIT $2
       )
       DELETE FROM thermite_audit
       WHERE id IN (SELECT id FROM doomed)
       RETURNING id`,
      [cutoffIso, batchSize],
    );
    if (rows.length === 0) break;
    deletedTotal += rows.length;
    if (rows.length < batchSize) break;
  }

  return deletedTotal;
}

export async function runTelemetryGc(opts: TelemetryGcOptions): Promise<TelemetryGcResult> {
  const { sql, signal } = opts;
  const nowMs = Math.floor(opts.nowMs ?? Date.now());
  const activeRunIds = [...new Set(opts.activeRunningRunIds ?? [])];
  const hasActive = activeRunIds.length > 0;
  const maxTotalLogBytes = Math.max(
    0,
    Math.floor(opts.maxTotalLogBytes ?? DEFAULT_MAX_TOTAL_LOG_BYTES),
  );
  const maxTotalLlmBytes = Math.max(
    0,
    Math.floor(opts.maxTotalLlmBytes ?? DEFAULT_MAX_TOTAL_LLM_BYTES),
  );
  const watermarkRatio = Math.max(
    0.1,
    Math.min(0.99, opts.watermarkRatio ?? DEFAULT_GC_WATERMARK_RATIO),
  );
  const logBatchSize = Math.max(1, Math.floor(opts.logBatchSize ?? DEFAULT_LOG_GC_BATCH_SIZE));
  const llmBatchSize = Math.max(1, Math.floor(opts.llmBatchSize ?? DEFAULT_LLM_GC_BATCH_SIZE));

  let expiredLogStreams = 0;
  let expiredLogBytes = 0;
  let expiredLlmRequests = 0;
  let expiredLlmBytes = 0;
  let evictedLogStreams = 0;
  let evictedLogBytes = 0;
  let evictedLlmRequests = 0;
  let evictedLlmBytes = 0;

  // 1. Delete expired log streams (cascading to thermite_log_chunks) in batches of 500,
  //    protecting active running runs while allowing NULL run_id (system_log) expiration.
  while (!signal?.aborted) {
    const rows = hasActive
      ? await qSql<{ id: string; kept_bytes: string | number }>(
          sql,
          `WITH doomed AS (
             SELECT id, kept_bytes FROM thermite_log_streams
             WHERE retained_until_ms < $1::bigint
               AND (run_id IS NULL OR NOT (run_id = ANY($2::text[])))
             ORDER BY retained_until_ms ASC, id ASC
             LIMIT $3
           )
           DELETE FROM thermite_log_streams
           WHERE id IN (SELECT id FROM doomed)
           RETURNING id, kept_bytes`,
          [nowMs, activeRunIds, logBatchSize],
        )
      : await qSql<{ id: string; kept_bytes: string | number }>(
          sql,
          `WITH doomed AS (
             SELECT id, kept_bytes FROM thermite_log_streams
             WHERE retained_until_ms < $1::bigint
             ORDER BY retained_until_ms ASC, id ASC
             LIMIT $2
           )
           DELETE FROM thermite_log_streams
           WHERE id IN (SELECT id FROM doomed)
           RETURNING id, kept_bytes`,
          [nowMs, logBatchSize],
        );

    if (rows.length === 0) break;
    expiredLogStreams += rows.length;
    for (const r of rows) expiredLogBytes += num(r.kept_bytes);
    if (rows.length < logBatchSize) break;
  }

  // 2. Delete expired LLM requests in batches of 1,000, protecting active running runs.
  while (!signal?.aborted) {
    const rows = hasActive
      ? await qSql<{
          request_id: string;
          request_bytes: string | number;
          response_bytes: string | number;
        }>(
          sql,
          `WITH doomed AS (
             SELECT request_id, request_bytes, response_bytes FROM thermite_llm_requests
             WHERE retained_until_ms < $1::bigint
               AND NOT (run_id = ANY($2::text[]))
             ORDER BY retained_until_ms ASC, request_id ASC
             LIMIT $3
           )
           DELETE FROM thermite_llm_requests
           WHERE request_id IN (SELECT request_id FROM doomed)
           RETURNING request_id, request_bytes, response_bytes`,
          [nowMs, activeRunIds, llmBatchSize],
        )
      : await qSql<{
          request_id: string;
          request_bytes: string | number;
          response_bytes: string | number;
        }>(
          sql,
          `WITH doomed AS (
             SELECT request_id, request_bytes, response_bytes FROM thermite_llm_requests
             WHERE retained_until_ms < $1::bigint
             ORDER BY retained_until_ms ASC, request_id ASC
             LIMIT $2
           )
           DELETE FROM thermite_llm_requests
           WHERE request_id IN (SELECT request_id FROM doomed)
           RETURNING request_id, request_bytes, response_bytes`,
          [nowMs, llmBatchSize],
        );

    if (rows.length === 0) break;
    expiredLlmRequests += rows.length;
    for (const r of rows) expiredLlmBytes += num(r.request_bytes) + num(r.response_bytes);
    if (rows.length < llmBatchSize) break;
  }

  // 3. Enforce maxTotalLogBytes ceiling down to 90% watermark (oldest completed/closed first).
  const [logSumRow] = await qSql<{ total: string | number }>(
    sql,
    "SELECT COALESCE(SUM(kept_bytes), 0)::BIGINT AS total FROM thermite_log_streams",
    [],
  );
  let remainingLogBytes = num(logSumRow?.total);

  if (!signal?.aborted && remainingLogBytes > maxTotalLogBytes) {
    const targetLogBytes = Math.floor(maxTotalLogBytes * watermarkRatio);
    while (!signal?.aborted && remainingLogBytes > targetLogBytes) {
      const candidates = hasActive
        ? await qSql<{ id: string; kept_bytes: string | number }>(
            sql,
            `SELECT id, kept_bytes FROM thermite_log_streams
             WHERE run_id IS NULL OR NOT (run_id = ANY($1::text[]))
             ORDER BY ended_at_ms ASC, started_at_ms ASC, id ASC
             LIMIT $2`,
            [activeRunIds, logBatchSize],
          )
        : await qSql<{ id: string; kept_bytes: string | number }>(
            sql,
            `SELECT id, kept_bytes FROM thermite_log_streams
             ORDER BY ended_at_ms ASC, started_at_ms ASC, id ASC
             LIMIT $1`,
            [logBatchSize],
          );

      if (candidates.length === 0) break;

      const idsToDelete: string[] = [];
      let batchBytes = 0;
      for (const c of candidates) {
        if (remainingLogBytes - batchBytes <= targetLogBytes) break;
        idsToDelete.push(c.id);
        batchBytes += num(c.kept_bytes);
      }
      if (idsToDelete.length === 0) break;

      const deleted = await qSql<{ id: string; kept_bytes: string | number }>(
        sql,
        "DELETE FROM thermite_log_streams WHERE id = ANY($1::text[]) RETURNING id, kept_bytes",
        [idsToDelete],
      );
      if (deleted.length === 0) break;

      let reclaimed = 0;
      for (const d of deleted) reclaimed += num(d.kept_bytes);
      evictedLogStreams += deleted.length;
      evictedLogBytes += reclaimed;
      remainingLogBytes = Math.max(0, remainingLogBytes - reclaimed);
    }
  }

  // 4. Enforce maxTotalLlmBytes ceiling down to 90% watermark.
  //    Measure actual stored JSONB payload bytes (not untruncated wire request_bytes/response_bytes),
  //    and strip heavy payloads to `payload_mode = 'metadata_only'` first so completed/failed/archived
  //    runs keep their token, cost, model, and latency telemetry intact for dashboards.
  const llmStoredBytesSql = `(CASE
    WHEN payload_mode = 'metadata_only' THEN 0::BIGINT
    WHEN stored_payload_bytes > 0 THEN stored_payload_bytes::BIGINT
    WHEN request_body IS NOT NULL OR response_body IS NOT NULL THEN
      COALESCE(octet_length(request_body::text), 0)::BIGINT +
      COALESCE(octet_length(response_body::text), 0)::BIGINT
    ELSE request_bytes::BIGINT + response_bytes::BIGINT
  END)`;

  const [llmSumRow] = await qSql<{ total: string | number }>(
    sql,
    `SELECT COALESCE(SUM(${llmStoredBytesSql}), 0)::BIGINT AS total FROM thermite_llm_requests`,
    [],
  );
  let remainingLlmBytes = num(llmSumRow?.total);

  if (!signal?.aborted && remainingLlmBytes > maxTotalLlmBytes) {
    const targetLlmBytes = Math.floor(maxTotalLlmBytes * watermarkRatio);

    // 4A. Strip heavy request_body / response_body JSONB payloads (non-active runs first, then
    //     oldest active-run payloads if active runs alone exceed the ceiling), preserving rows.
    for (const includeActive of hasActive ? [false, true] : [true]) {
      while (!signal?.aborted && remainingLlmBytes > targetLlmBytes) {
        const candidates = !includeActive
          ? await qSql<{ request_id: string; stored_bytes: string | number }>(
              sql,
              `SELECT request_id, ${llmStoredBytesSql} AS stored_bytes
               FROM thermite_llm_requests
               WHERE payload_mode <> 'metadata_only'
                 AND (request_body IS NOT NULL OR response_body IS NOT NULL)
                 AND NOT (run_id = ANY($1::text[]))
               ORDER BY started_at_ms ASC, request_id ASC
               LIMIT $2`,
              [activeRunIds, llmBatchSize],
            )
          : await qSql<{ request_id: string; stored_bytes: string | number }>(
              sql,
              `SELECT request_id, ${llmStoredBytesSql} AS stored_bytes
               FROM thermite_llm_requests
               WHERE payload_mode <> 'metadata_only'
                 AND (request_body IS NOT NULL OR response_body IS NOT NULL)
               ORDER BY started_at_ms ASC, request_id ASC
               LIMIT $1`,
              [llmBatchSize],
            );

        if (candidates.length === 0) break;

        const idsToStrip: string[] = [];
        let batchBytes = 0;
        for (const c of candidates) {
          if (remainingLlmBytes - batchBytes <= targetLlmBytes) break;
          idsToStrip.push(c.request_id);
          batchBytes += num(c.stored_bytes);
        }
        if (idsToStrip.length === 0) break;

        const updated = await qSql<{ request_id: string }>(
          sql,
          `UPDATE thermite_llm_requests
              SET request_body = NULL,
                  response_body = NULL,
                  stored_payload_bytes = 0,
                  content_preview = NULL,
                  payload_mode = 'metadata_only'
            WHERE request_id = ANY($1::text[])
              AND payload_mode <> 'metadata_only'
            RETURNING request_id`,
          [idsToStrip],
        );
        if (updated.length === 0) break;

        const updatedSet = new Set(updated.map((u) => u.request_id));
        let reclaimed = 0;
        for (const c of candidates) {
          if (updatedSet.has(c.request_id)) reclaimed += num(c.stored_bytes);
        }
        evictedLlmRequests += updated.length;
        evictedLlmBytes += reclaimed;
        remainingLlmBytes = Math.max(0, remainingLlmBytes - reclaimed);
      }
    }

    // 4B. Fallback for rows carrying non-zero byte counts without stored JSONB bodies.
    while (!signal?.aborted && remainingLlmBytes > targetLlmBytes) {
      const candidates = hasActive
        ? await qSql<{
            request_id: string;
            stored_bytes: string | number;
          }>(
            sql,
            `SELECT request_id, ${llmStoredBytesSql} AS stored_bytes
             FROM thermite_llm_requests
             WHERE payload_mode <> 'metadata_only'
               AND NOT (run_id = ANY($1::text[]))
             ORDER BY started_at_ms ASC, request_id ASC
             LIMIT $2`,
            [activeRunIds, llmBatchSize],
          )
        : await qSql<{
            request_id: string;
            stored_bytes: string | number;
          }>(
            sql,
            `SELECT request_id, ${llmStoredBytesSql} AS stored_bytes
             FROM thermite_llm_requests
             WHERE payload_mode <> 'metadata_only'
             ORDER BY started_at_ms ASC, request_id ASC
             LIMIT $1`,
            [llmBatchSize],
          );

      if (candidates.length === 0) break;

      const idsToDelete: string[] = [];
      let batchBytes = 0;
      for (const c of candidates) {
        if (remainingLlmBytes - batchBytes <= targetLlmBytes) break;
        idsToDelete.push(c.request_id);
        batchBytes += num(c.stored_bytes);
      }
      if (idsToDelete.length === 0) break;

      const deleted = await qSql<{
        request_id: string;
        request_bytes: string | number;
        response_bytes: string | number;
      }>(
        sql,
        "DELETE FROM thermite_llm_requests WHERE request_id = ANY($1::text[]) RETURNING request_id, request_bytes, response_bytes",
        [idsToDelete],
      );
      if (deleted.length === 0) break;

      let reclaimed = 0;
      for (const d of deleted) reclaimed += num(d.request_bytes) + num(d.response_bytes);
      evictedLlmRequests += deleted.length;
      evictedLlmBytes += reclaimed;
      remainingLlmBytes = Math.max(0, remainingLlmBytes - reclaimed);
    }
  }

  // 5. Delete expired 1-minute metric rollup samples (> 30d) in bounded LIMIT 5000 CTE batches.
  const expiredMetricSamples = await gcExpiredMetricSamples(sql, {
    nowMs,
    retentionDays: opts.metricRetentionDays,
    batchSize: opts.metricBatchSize,
    signal,
  });

  // 6. Delete expired audit log entries (> 90d default) in bounded LIMIT 5000 CTE batches.
  const expiredAuditRows = await gcExpiredAuditRows(sql, {
    nowMs,
    retentionDays: opts.auditRetentionDays,
    batchSize: opts.auditBatchSize,
    signal,
  });

  if (expiredLlmRequests > 0 || evictedLlmRequests > 0) {
    invalidateRunCostCache(sql);
  }

  return {
    expiredLogStreams,
    expiredLogBytes,
    expiredLlmRequests,
    expiredLlmBytes,
    expiredMetricSamples,
    expiredAuditRows,
    evictedLogStreams,
    evictedLogBytes,
    evictedLlmRequests,
    evictedLlmBytes,
    remainingLogBytes,
    remainingLlmBytes,
  };
}

export function startTelemetryGcTask(opts: TelemetryGcTaskOptions): TelemetryGcTaskHandle {
  const getSettings = opts.getSettings ?? (() => resolveObservabilitySettings());
  const now = opts.now ?? (() => Date.now());
  const baseInterval = Math.max(1_000, Math.floor(opts.intervalMs ?? DEFAULT_GC_INTERVAL_MS));
  const jitterBound = Math.max(0, Math.floor(opts.jitterMs ?? DEFAULT_GC_JITTER_MS));
  const jitter = jitterBound > 0 ? Math.floor(Math.random() * jitterBound) : 0;

  const execute = async (signal?: AbortSignal): Promise<TelemetryGcResult> => {
    const settings = getSettings();
    const res = await runTelemetryGc({
      sql: opts.sql,
      nowMs: now(),
      activeRunningRunIds: opts.getActiveRunningRunIds(),
      maxTotalLogBytes: settings.maxTotalLogBytes,
      maxTotalLlmBytes: settings.maxTotalLlmBytes,
      signal,
    });
    opts.onResult?.(res);
    return res;
  };

  opts.scope.interval(
    "telemetry-gc",
    baseInterval + jitter,
    async (signal) => {
      await execute(signal);
    },
    {
      immediate: opts.immediate ?? false,
      onError: opts.onError,
    },
  );

  return {
    runNow: () => execute(opts.scope.signal),
  };
}
