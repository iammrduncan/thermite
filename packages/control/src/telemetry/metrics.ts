import { ThermiteError } from "@thermite/core/errors";
import type { DeviceTelemetry } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";

export const METRIC_BUCKET_MS = 60_000;
export const DEFAULT_MAX_PENDING_METRICS = 2_048;
export const DEFAULT_METRIC_FLUSH_MS = 2_000;
export const DEFAULT_METRIC_FLUSH_THRESHOLD = 256;
const DEFAULT_DEGRADED_THROTTLE_MS = 30_000;

export type MetricSampleInput = Readonly<{
  atMs: number;
  metric: string;
  scopeKey: string;
  value: number;
  runId?: string | null;
  campaignId?: string | null;
  machineId?: string | null;
  sampleCount?: number;
}>;

export type MetricHeartbeatInput = Readonly<{
  machineId: string;
  atMs: number;
  devices: readonly DeviceTelemetry[];
  activeJobsCount?: number;
}>;

export type MetricLlmExchangeInput = Readonly<{
  runId: string;
  campaignId?: string | null;
  startedAtMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd?: number | null;
  durationMs: number;
}>;

export type MetricAttemptInput = Readonly<{
  runId: string;
  campaignId?: string | null;
  atMs: number;
}>;

export type MetricRollupWriterOptions = Readonly<{
  sql: PluginSql;
  now?: () => number;
  maxPending?: number;
  flushMs?: number;
  flushThreshold?: number;
  degradedThrottleMs?: number;
  onDegraded?: (message: string) => void;
}>;

export type MetricRollupWriterStats = Readonly<{
  pendingBuckets: number;
  droppedCount: number;
  writtenCount: number;
}>;

export type MetricRollupWriter = Readonly<{
  record(sample: MetricSampleInput): void;
  recordMachineHeartbeat(input: MetricHeartbeatInput): void;
  recordLlmExchange(input: MetricLlmExchangeInput): void;
  recordAttempt(input: MetricAttemptInput): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): MetricRollupWriterStats;
}>;

type BufferedBucket = {
  bucketMs: number;
  metric: string;
  scopeKey: string;
  runId: string | null;
  campaignId: string | null;
  machineId: string | null;
  sampleCount: number;
  valSum: number;
  valMin: number;
  valMax: number;
};

const UPSERT_METRIC_SQL = `
INSERT INTO thermite_metric_samples (
  bucket_ms, metric, scope_key, run_id, campaign_id, machine_id,
  sample_count, val_sum, val_min, val_max
) VALUES (
  $1::bigint, $2, $3, $4, $5, $6,
  $7::int, $8::double precision, $9::double precision, $10::double precision
)
ON CONFLICT (bucket_ms, metric, scope_key) DO UPDATE SET
  run_id = COALESCE(thermite_metric_samples.run_id, EXCLUDED.run_id),
  campaign_id = COALESCE(thermite_metric_samples.campaign_id, EXCLUDED.campaign_id),
  machine_id = COALESCE(thermite_metric_samples.machine_id, EXCLUDED.machine_id),
  sample_count = thermite_metric_samples.sample_count + EXCLUDED.sample_count,
  val_sum = thermite_metric_samples.val_sum + EXCLUDED.val_sum,
  val_min = LEAST(thermite_metric_samples.val_min, EXCLUDED.val_min),
  val_max = GREATEST(thermite_metric_samples.val_max, EXCLUDED.val_max)
`;

export function floorMetricBucketMs(atMs: number): number {
  const safe = Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : 0;
  return Math.floor(safe / METRIC_BUCKET_MS) * METRIC_BUCKET_MS;
}

/**
 * Bounded fire-and-forget 1-minute rollup writer for `thermite_metric_samples`.
 * Never awaits PostgreSQL inside `ControlRecord.dispatch` or heartbeat handlers; coalesces
 * samples per `(bucket_ms, metric, scope_key)` in memory and upserts atomically in the background.
 */
export function createMetricRollupWriter(opts: MetricRollupWriterOptions): MetricRollupWriter {
  const { sql } = opts;
  const now = opts.now ?? (() => Date.now());
  const maxPending = Math.max(16, Math.floor(opts.maxPending ?? DEFAULT_MAX_PENDING_METRICS));
  const flushMs = Math.max(50, Math.floor(opts.flushMs ?? DEFAULT_METRIC_FLUSH_MS));
  const flushThreshold = Math.max(
    1,
    Math.min(maxPending, Math.floor(opts.flushThreshold ?? DEFAULT_METRIC_FLUSH_THRESHOLD)),
  );
  const degradedThrottleMs = Math.max(
    0,
    Math.floor(opts.degradedThrottleMs ?? DEFAULT_DEGRADED_THROTTLE_MS),
  );

  const pending = new Map<string, BufferedBucket>();
  let flushTimer: NodeJS.Timeout | null = null;
  let drainPromise: Promise<void> | null = null;
  let droppedCount = 0;
  let writtenCount = 0;
  let lastDegradedAtMs = Number.NEGATIVE_INFINITY;
  let closed = false;

  const emitDegraded = (message: string): void => {
    if (!opts.onDegraded) return;
    const t = now();
    if (degradedThrottleMs > 0 && t - lastDegradedAtMs < degradedThrottleMs) return;
    lastDegradedAtMs = t;
    try {
      opts.onDegraded(message);
    } catch {
      // Never allow degraded-warning callbacks to disrupt telemetry recording.
    }
  };

  const clearTimer = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const persistBatch = async (batch: readonly BufferedBucket[]): Promise<void> => {
    if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
    for (const row of batch) {
      await sql.unsafe(UPSERT_METRIC_SQL, [
        row.bucketMs,
        row.metric,
        row.scopeKey,
        row.runId,
        row.campaignId,
        row.machineId,
        row.sampleCount,
        row.valSum,
        row.valMin,
        row.valMax,
      ]);
      writtenCount += 1;
    }
  };

  const scheduleDrain = (): Promise<void> => {
    clearTimer();
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (pending.size > 0) {
        const batch = [...pending.values()];
        pending.clear();
        try {
          await persistBatch(batch);
        } catch (err) {
          emitDegraded(
            `control.metrics_rollup_degraded: flush failed for ${batch.length} buckets: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    })().finally(() => {
      drainPromise = null;
      if (pending.size > 0 && !closed) {
        armTimer();
      }
    });
    return drainPromise;
  };

  const armTimer = (): void => {
    if (flushTimer || closed || pending.size === 0) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void scheduleDrain();
    }, flushMs);
    flushTimer.unref?.();
  };

  const record = (sample: MetricSampleInput): void => {
    if (closed) return;
    if (!sample.metric || !sample.scopeKey) return;
    if (!Number.isFinite(sample.value)) return;
    const count =
      sample.sampleCount !== undefined && Number.isFinite(sample.sampleCount)
        ? Math.max(1, Math.floor(sample.sampleCount))
        : 1;
    const bucketMs = floorMetricBucketMs(sample.atMs);
    const key = `${bucketMs}\0${sample.metric}\0${sample.scopeKey}`;
    const existing = pending.get(key);
    if (existing) {
      existing.sampleCount += count;
      existing.valSum += sample.value;
      if (sample.value < existing.valMin) existing.valMin = sample.value;
      if (sample.value > existing.valMax) existing.valMax = sample.value;
      if (!existing.runId && sample.runId) existing.runId = sample.runId;
      if (!existing.campaignId && sample.campaignId) existing.campaignId = sample.campaignId;
      if (!existing.machineId && sample.machineId) existing.machineId = sample.machineId;
    } else {
      if (pending.size >= maxPending) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey !== undefined) {
          pending.delete(oldestKey);
          droppedCount += 1;
          emitDegraded(
            `control.metrics_rollup_degraded: pending bucket cap (${maxPending}) reached (dropped ${droppedCount})`,
          );
        }
      }
      pending.set(key, {
        bucketMs,
        metric: sample.metric,
        scopeKey: sample.scopeKey,
        runId: sample.runId ?? null,
        campaignId: sample.campaignId ?? null,
        machineId: sample.machineId ?? null,
        sampleCount: count,
        valSum: sample.value,
        valMin: sample.value,
        valMax: sample.value,
      });
    }

    if (pending.size >= flushThreshold) {
      void scheduleDrain();
    } else {
      armTimer();
    }
  };

  const recordMachineHeartbeat = (input: MetricHeartbeatInput): void => {
    if (!input.machineId) return;
    if (typeof input.activeJobsCount === "number" && Number.isFinite(input.activeJobsCount)) {
      record({
        atMs: input.atMs,
        metric: "active_jobs",
        scopeKey: input.machineId,
        machineId: input.machineId,
        value: Math.max(0, input.activeJobsCount),
      });
    }
    for (const dev of input.devices) {
      if (!dev.id) continue;
      const scopeKey = `${input.machineId}:${dev.id}`;
      if (typeof dev.utilizationPct === "number" && Number.isFinite(dev.utilizationPct)) {
        record({
          atMs: input.atMs,
          metric: "gpu_util_pct",
          scopeKey,
          machineId: input.machineId,
          value: dev.utilizationPct,
        });
      }
      if (typeof dev.memoryUsedBytes === "number" && Number.isFinite(dev.memoryUsedBytes)) {
        record({
          atMs: input.atMs,
          metric: "gpu_mem_bytes",
          scopeKey,
          machineId: input.machineId,
          value: Math.max(0, dev.memoryUsedBytes),
        });
      }
      if (typeof dev.temperatureC === "number" && Number.isFinite(dev.temperatureC)) {
        record({
          atMs: input.atMs,
          metric: "gpu_temp_c",
          scopeKey,
          machineId: input.machineId,
          value: dev.temperatureC,
        });
      }
    }
  };

  const recordLlmExchange = (input: MetricLlmExchangeInput): void => {
    if (!input.runId) return;
    const base = {
      atMs: input.startedAtMs,
      scopeKey: input.runId,
      runId: input.runId,
      campaignId: input.campaignId ?? null,
    };
    if (Number.isFinite(input.tokensIn) && input.tokensIn >= 0) {
      record({ ...base, metric: "tokens_in", value: input.tokensIn });
    }
    if (Number.isFinite(input.tokensOut) && input.tokensOut >= 0) {
      record({ ...base, metric: "tokens_out", value: input.tokensOut });
    }
    if (Number.isFinite(input.durationMs) && input.durationMs >= 0) {
      record({ ...base, metric: "llm_duration_ms", value: input.durationMs });
    }
    if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd >= 0) {
      record({ ...base, metric: "cost_usd", value: input.costUsd });
    }
  };

  const recordAttempt = (input: MetricAttemptInput): void => {
    if (!input.runId) return;
    record({
      atMs: input.atMs,
      metric: "attempts_count",
      scopeKey: input.runId,
      runId: input.runId,
      campaignId: input.campaignId ?? null,
      value: 1,
    });
  };

  const flush = async (): Promise<void> => {
    clearTimer();
    while (drainPromise || pending.size > 0) {
      await scheduleDrain();
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearTimer();
    await flush();
  };

  const stats = (): MetricRollupWriterStats => ({
    pendingBuckets: pending.size,
    droppedCount,
    writtenCount,
  });

  return {
    record,
    recordMachineHeartbeat,
    recordLlmExchange,
    recordAttempt,
    flush,
    close,
    stats,
  };
}
