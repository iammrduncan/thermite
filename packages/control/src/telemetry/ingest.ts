import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  computeLogHeadTailBudget,
  computeRetainedUntilMs,
  DEFAULT_LOG_CHUNK_FLUSH_MS,
  DEFAULT_LOG_CHUNK_MAX_BYTES,
  DEFAULT_LOG_CHUNK_MAX_LINES,
  type LogByteBudget,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogStream,
  MAX_LOG_ENTRY_MESSAGE_BYTES,
  type ObservabilitySettings,
  parseLeadingStepId,
  resolveObservabilitySettings,
  scrubLogText,
  sliceUtf8HeadTail,
  utf8ByteLength,
} from "@thermite/core/telemetry";

export const DEFAULT_MAX_LOG_PENDING_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_TAIL_SNAPSHOT_INTERVAL_MS = 10_000;
const DEFAULT_DEGRADED_THROTTLE_MS = 30_000;

export type LogIngestChunk = Readonly<{
  streamId: string;
  source: LogSource;
  stream: LogStream;
  level?: LogLevel;
  runId?: string | null;
  campaignId?: string | null;
  attemptId?: string | null;
  jobId?: string | null;
  stepId?: string | null;
  machineId?: string | null;
  laneId?: string | null;
  outcome?: string | null;
  text: string;
  atMs: number;
  meta?: Readonly<Record<string, unknown>>;
  /** Optional per-stream byte ceiling override (e.g. 256 KiB for agent_trace turn). */
  maxBytes?: number;
}>;

export type LogIngestLiveListener = (frame: LogEntry) => void;

export type LogIngestWriterOptions = Readonly<{
  sql: PluginSql;
  getSettings?: () => ObservabilitySettings;
  now?: () => number;
  flushIntervalMs?: number;
  tailSnapshotIntervalMs?: number;
  maxChunkBytes?: number;
  maxChunkLines?: number;
  maxPendingBytes?: number;
  degradedThrottleMs?: number;
  onDegraded?: (message: string) => void;
  onLiveFrame?: LogIngestLiveListener;
}>;

export type LogIngestStats = Readonly<{
  activeStreams: number;
  pendingJobs: number;
  pendingBytes: number;
  droppedQueueChunks: number;
  droppedQueueBytes: number;
  writtenChunks: number;
}>;

export type LogIngestWriter = Readonly<{
  push(chunk: LogIngestChunk): void;
  markStreamOutcome(streamId: string, outcome: string, endedAtMs?: number): Promise<void>;
  flush(streamId?: string): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: LogIngestLiveListener): () => void;
  stats(): LogIngestStats;
}>;

type BufferedLine = {
  seq: number;
  atMs: number;
  stream: LogStream;
  level: LogLevel;
  stepId: string | null;
  text: string;
  bytes: number;
  rawBytes: number;
  metaKey: string;
  meta: Record<string, unknown>;
};

type ChunkBuffer = {
  stream: LogStream;
  level: LogLevel;
  stepId: string | null;
  metaKey: string;
  meta: Record<string, unknown>;
  lines: string[];
  seqStart: number;
  seqEnd: number;
  startMs: number;
  endMs: number;
  byteCount: number;
  firstWallMs: number;
};

type StreamSnapshot = {
  id: string;
  source: LogSource;
  runId: string | null;
  campaignId: string | null;
  attemptId: string | null;
  jobId: string | null;
  machineId: string | null;
  laneId: string | null;
  outcome: string | null;
  lineCount: number;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  truncated: boolean;
  startedAtMs: number;
  endedAtMs: number;
  retainedUntilMs: number;
};

type ChunkPayload = {
  streamId: string;
  source: LogSource;
  stream: LogStream;
  level: LogLevel;
  runId: string | null;
  campaignId: string | null;
  attemptId: string | null;
  jobId: string | null;
  stepId: string | null;
  machineId: string | null;
  laneId: string | null;
  seqStart: number;
  seqEnd: number;
  lineCount: number;
  byteCount: number;
  startMs: number;
  endMs: number;
  body: string;
  meta: Record<string, unknown>;
};

type WriteJob =
  | {
      kind: "head_chunk";
      streamId: string;
      isError: boolean;
      byteCount: number;
      streamRow: StreamSnapshot;
      chunk: ChunkPayload;
    }
  | {
      kind: "tail_replace";
      streamId: string;
      isError: boolean;
      byteCount: number;
      streamRow: StreamSnapshot;
      chunks: ChunkPayload[];
      finalize: boolean;
    }
  | {
      kind: "outcome_update";
      streamId: string;
      isError: boolean;
      byteCount: number;
      outcome: string;
      endedAtMs: number;
      streamRow?: StreamSnapshot;
    };

type StreamState = {
  id: string;
  source: LogSource;
  runId: string | null;
  campaignId: string | null;
  attemptId: string | null;
  jobId: string | null;
  machineId: string | null;
  laneId: string | null;
  outcome: string | null;
  budget: LogByteBudget;
  seq: number;
  lastHeadSeq: number;
  totalBytes: number;
  headKeptBytes: number;
  tailPersistedBytes: number;
  droppedBytes: number;
  droppedLines: number;
  overflowed: boolean;
  truncated: boolean;
  startedAtMs: number;
  endedAtMs: number;
  headChunk: ChunkBuffer | null;
  tailRing: BufferedLine[];
  tailRingHead: number;
  tailRingBytes: number;
  tailDirty: boolean;
  lastTailFlushWallMs: number;
};

const UPSERT_STREAM_SQL = `
INSERT INTO thermite_log_streams (
  id, source, run_id, campaign_id, attempt_id, job_id, machine_id, lane_id, outcome,
  line_count, total_bytes, kept_bytes, dropped_bytes, truncated,
  started_at_ms, ended_at_ms, retained_until_ms
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
ON CONFLICT (id) DO UPDATE SET
  run_id = COALESCE(thermite_log_streams.run_id, EXCLUDED.run_id),
  campaign_id = COALESCE(thermite_log_streams.campaign_id, EXCLUDED.campaign_id),
  attempt_id = COALESCE(thermite_log_streams.attempt_id, EXCLUDED.attempt_id),
  job_id = COALESCE(thermite_log_streams.job_id, EXCLUDED.job_id),
  machine_id = COALESCE(thermite_log_streams.machine_id, EXCLUDED.machine_id),
  lane_id = COALESCE(thermite_log_streams.lane_id, EXCLUDED.lane_id),
  outcome = COALESCE(EXCLUDED.outcome, thermite_log_streams.outcome),
  line_count = GREATEST(thermite_log_streams.line_count, EXCLUDED.line_count),
  total_bytes = GREATEST(thermite_log_streams.total_bytes, EXCLUDED.total_bytes),
  kept_bytes = EXCLUDED.kept_bytes,
  dropped_bytes = GREATEST(thermite_log_streams.dropped_bytes, EXCLUDED.dropped_bytes),
  truncated = thermite_log_streams.truncated OR EXCLUDED.truncated,
  started_at_ms = LEAST(thermite_log_streams.started_at_ms, EXCLUDED.started_at_ms),
  ended_at_ms = GREATEST(thermite_log_streams.ended_at_ms, EXCLUDED.ended_at_ms),
  retained_until_ms = GREATEST(thermite_log_streams.retained_until_ms, EXCLUDED.retained_until_ms)
`;

const INSERT_CHUNK_SQL = `
INSERT INTO thermite_log_chunks (
  stream_id, source, stream, level, run_id, campaign_id, attempt_id, job_id,
  step_id, machine_id, lane_id, seq_start, seq_end, line_count, byte_count,
  start_ms, end_ms, body, meta
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::text::jsonb)
RETURNING id
`;

function qSql<T extends Record<string, unknown>>(
  sql: PluginSql,
  query: string,
  params: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(query, params);
}

function withTx<T>(sql: PluginSql, fn: (tx: PluginSql) => Promise<T>): Promise<T> {
  return sql.begin ? sql.begin(fn) : fn(sql);
}

function splitScrubbedLines(rawText: string): string[] {
  const clean = rawText.replaceAll("\0", "");
  if (!clean) return [];
  const scrubbed = scrubLogText(clean);
  const parts = scrubbed.split(/\r?\n/);
  if (parts.length > 1 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

function formatTruncationMarker(droppedLines: number, droppedBytes: number): string {
  return `[log truncated: ${droppedLines} lines (${droppedBytes} bytes) omitted between head and tail]`;
}

function serializeMetaKey(meta: Record<string, unknown>): string {
  const keys = Object.keys(meta);
  if (keys.length === 0) return "";
  keys.sort();
  const ordered: Record<string, unknown> = {};
  for (const k of keys) ordered[k] = meta[k];
  return JSON.stringify(ordered);
}

function streamParams(s: StreamSnapshot): readonly unknown[] {
  return [
    s.id,
    s.source,
    s.runId,
    s.campaignId,
    s.attemptId,
    s.jobId,
    s.machineId,
    s.laneId,
    s.outcome,
    s.lineCount,
    s.totalBytes,
    s.keptBytes,
    s.droppedBytes,
    s.truncated,
    s.startedAtMs,
    s.endedAtMs,
    s.retainedUntilMs,
  ];
}

function chunkParams(c: ChunkPayload): readonly unknown[] {
  return [
    c.streamId,
    c.source,
    c.stream,
    c.level,
    c.runId,
    c.campaignId,
    c.attemptId,
    c.jobId,
    c.stepId,
    c.machineId,
    c.laneId,
    c.seqStart,
    c.seqEnd,
    c.lineCount,
    c.byteCount,
    c.startMs,
    c.endMs,
    c.body,
    JSON.stringify(c.meta),
  ];
}

export function createLogIngestWriter(opts: LogIngestWriterOptions): LogIngestWriter {
  const { sql } = opts;
  const now = opts.now ?? (() => Date.now());
  const getSettings = opts.getSettings ?? (() => resolveObservabilitySettings());
  const flushIntervalMs = Math.max(
    25,
    Math.floor(opts.flushIntervalMs ?? DEFAULT_LOG_CHUNK_FLUSH_MS),
  );
  const tailSnapshotIntervalMs = Math.max(
    100,
    Math.floor(opts.tailSnapshotIntervalMs ?? DEFAULT_TAIL_SNAPSHOT_INTERVAL_MS),
  );
  const maxChunkBytes = Math.max(
    512,
    Math.floor(opts.maxChunkBytes ?? DEFAULT_LOG_CHUNK_MAX_BYTES),
  );
  const maxChunkLines = Math.max(1, Math.floor(opts.maxChunkLines ?? DEFAULT_LOG_CHUNK_MAX_LINES));
  const maxPendingBytes = Math.max(
    4_096,
    Math.floor(opts.maxPendingBytes ?? DEFAULT_MAX_LOG_PENDING_BYTES),
  );
  const degradedThrottleMs = Math.max(
    0,
    Math.floor(opts.degradedThrottleMs ?? DEFAULT_DEGRADED_THROTTLE_MS),
  );

  const streams = new Map<string, StreamState>();
  const tailChunkIdsByStream = new Map<string, number[]>();
  const listeners = new Set<LogIngestLiveListener>();
  if (opts.onLiveFrame) listeners.add(opts.onLiveFrame);

  const writeQueue: WriteJob[] = [];
  let pendingBytes = 0;
  let droppedQueueChunks = 0;
  let droppedQueueBytes = 0;
  let writtenChunks = 0;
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
      // Never allow degraded-warning callbacks to crash ingest.
    }
  };

  const emitLive = (frame: LogEntry): void => {
    if (listeners.size === 0) return;
    for (const fn of listeners) {
      try {
        fn(frame);
      } catch {
        // Isolate subscriber exceptions so live SSE fan-out never disrupts log persistence.
      }
    }
  };

  const snapshotStream = (
    st: StreamState,
    keptBytesOverride?: number,
    droppedBytesOverride?: number,
    truncatedOverride?: boolean,
  ): StreamSnapshot => {
    const settings = getSettings();
    const keptBytes = keptBytesOverride ?? st.headKeptBytes + st.tailPersistedBytes;
    const droppedBytes = droppedBytesOverride ?? st.droppedBytes;
    const truncated = truncatedOverride ?? st.truncated;
    return {
      id: st.id,
      source: st.source,
      runId: st.runId,
      campaignId: st.campaignId,
      attemptId: st.attemptId,
      jobId: st.jobId,
      machineId: st.machineId,
      laneId: st.laneId,
      outcome: st.outcome,
      lineCount: st.seq,
      totalBytes: st.totalBytes,
      keptBytes,
      droppedBytes,
      truncated,
      startedAtMs: st.startedAtMs,
      endedAtMs: st.endedAtMs,
      retainedUntilMs: computeRetainedUntilMs(st.endedAtMs, settings.logRetentionDays),
    };
  };

  const scheduleDrain = (): Promise<void> => {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (writeQueue.length > 0) {
        const job = writeQueue.shift();
        if (!job) break;
        pendingBytes = Math.max(0, pendingBytes - job.byteCount);
        try {
          await executeWriteJob(job);
        } catch (err) {
          emitDegraded(
            `control.log_ingest_degraded: write failed for ${job.streamId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    })().finally(() => {
      drainPromise = null;
      if (writeQueue.length > 0) {
        void scheduleDrain();
      }
    });
    return drainPromise;
  };

  async function executeWriteJob(job: WriteJob): Promise<void> {
    if (job.kind === "head_chunk") {
      await withTx(sql, async (tx) => {
        await qSql(tx, UPSERT_STREAM_SQL, streamParams(job.streamRow));
        await qSql(tx, INSERT_CHUNK_SQL, chunkParams(job.chunk));
      });
      writtenChunks += 1;
      return;
    }

    if (job.kind === "tail_replace") {
      const prevIds = tailChunkIdsByStream.get(job.streamId) ?? [];
      const insertedIds: number[] = [];
      await withTx(sql, async (tx) => {
        await qSql(tx, UPSERT_STREAM_SQL, streamParams(job.streamRow));
        if (prevIds.length > 0) {
          await qSql(
            tx,
            "DELETE FROM thermite_log_chunks WHERE stream_id = $1 AND id = ANY($2::bigint[])",
            [job.streamId, prevIds],
          );
        }
        for (const chunk of job.chunks) {
          const rows = await qSql<{ id: string | number }>(
            tx,
            INSERT_CHUNK_SQL,
            chunkParams(chunk),
          );
          const id = rows[0]?.id;
          if (id !== undefined) insertedIds.push(Number(id));
        }
      });
      writtenChunks += insertedIds.length;
      if (job.finalize) {
        tailChunkIdsByStream.delete(job.streamId);
      } else {
        tailChunkIdsByStream.set(job.streamId, insertedIds);
      }
      return;
    }

    // outcome_update
    if (job.streamRow) {
      await qSql(sql, UPSERT_STREAM_SQL, streamParams(job.streamRow));
    } else {
      const settings = getSettings();
      const retainedUntilMs = computeRetainedUntilMs(job.endedAtMs, settings.logRetentionDays);
      await qSql(
        sql,
        `UPDATE thermite_log_streams
         SET outcome = $2,
             ended_at_ms = GREATEST(ended_at_ms, $3::bigint),
             retained_until_ms = GREATEST(retained_until_ms, $4::bigint)
         WHERE id = $1`,
        [job.streamId, job.outcome, job.endedAtMs, retainedUntilMs],
      );
    }
  }

  const enqueueJob = (job: WriteJob): void => {
    if (job.byteCount > 0 && pendingBytes + job.byteCount > maxPendingBytes) {
      // Evict oldest non-error head chunks first to protect Control RAM & preserve errors.
      while (pendingBytes + job.byteCount > maxPendingBytes) {
        const dropIdx = writeQueue.findIndex((q) => !q.isError && q.kind === "head_chunk");
        if (dropIdx >= 0) {
          const [dropped] = writeQueue.splice(dropIdx, 1);
          if (dropped) {
            pendingBytes = Math.max(0, pendingBytes - dropped.byteCount);
            droppedQueueChunks += 1;
            droppedQueueBytes += dropped.byteCount;
            const st = streams.get(dropped.streamId);
            if (st) {
              st.headKeptBytes = Math.max(0, st.headKeptBytes - dropped.byteCount);
              st.droppedBytes += dropped.byteCount;
              st.truncated = true;
            }
          }
          continue;
        }
        break;
      }

      if (pendingBytes + job.byteCount > maxPendingBytes) {
        if (!job.isError && job.kind === "head_chunk") {
          droppedQueueChunks += 1;
          droppedQueueBytes += job.byteCount;
          const st = streams.get(job.streamId);
          if (st) {
            st.headKeptBytes = Math.max(0, st.headKeptBytes - job.byteCount);
            st.droppedBytes += job.byteCount;
            st.truncated = true;
          }
          emitDegraded(
            `control.log_ingest_degraded: pending log queue exceeded ${maxPendingBytes} bytes; dropped non-error chunk (${job.byteCount} bytes)`,
          );
          return;
        }
        // Incoming error or finalize job: evict oldest non-finalize queued item to stay bounded.
        while (pendingBytes + job.byteCount > maxPendingBytes && writeQueue.length > 0) {
          const idx = writeQueue.findIndex((q) => q.kind === "head_chunk");
          const evictIdx = Math.max(idx, 0);
          const [dropped] = writeQueue.splice(evictIdx, 1);
          if (dropped) {
            pendingBytes = Math.max(0, pendingBytes - dropped.byteCount);
            droppedQueueChunks += 1;
            droppedQueueBytes += dropped.byteCount;
            if (dropped.kind === "head_chunk") {
              const st = streams.get(dropped.streamId);
              if (st) {
                st.headKeptBytes = Math.max(0, st.headKeptBytes - dropped.byteCount);
                st.droppedBytes += dropped.byteCount;
                st.truncated = true;
              }
            }
          }
        }
      }

      emitDegraded(
        `control.log_ingest_degraded: pending log queue exceeded ${maxPendingBytes} bytes; evicted oldest non-error lines`,
      );
    }

    writeQueue.push(job);
    pendingBytes += job.byteCount;
    void scheduleDrain();
  };

  const flushHeadBuffer = (st: StreamState): void => {
    const buf = st.headChunk;
    if (!buf || buf.lines.length === 0) return;
    st.headChunk = null;

    const body = buf.lines.join("\n");
    const byteCount = utf8ByteLength(body);
    st.headKeptBytes += byteCount;
    st.lastHeadSeq = Math.max(st.lastHeadSeq, buf.seqEnd);

    const chunkPayload: ChunkPayload = {
      streamId: st.id,
      source: st.source,
      stream: buf.stream,
      level: buf.level,
      runId: st.runId,
      campaignId: st.campaignId,
      attemptId: st.attemptId,
      jobId: st.jobId,
      stepId: buf.stepId,
      machineId: st.machineId,
      laneId: st.laneId,
      seqStart: buf.seqStart,
      seqEnd: buf.seqEnd,
      lineCount: buf.lines.length,
      byteCount,
      startMs: buf.startMs,
      endMs: buf.endMs,
      body,
      meta: buf.meta,
    };

    const isError = buf.level === "error" || buf.stream === "stderr";
    enqueueJob({
      kind: "head_chunk",
      streamId: st.id,
      isError,
      byteCount,
      streamRow: snapshotStream(st),
      chunk: chunkPayload,
    });
  };

  const compactTailRingIfNeeded = (st: StreamState): void => {
    if (st.tailRingHead > 1024 && st.tailRingHead * 2 >= st.tailRing.length) {
      st.tailRing = st.tailRing.slice(st.tailRingHead);
      st.tailRingHead = 0;
    }
  };

  const popOldestTailLine = (st: StreamState): BufferedLine | undefined => {
    if (st.tailRingHead >= st.tailRing.length) return undefined;
    const evicted = st.tailRing[st.tailRingHead];
    st.tailRingHead += 1;
    if (evicted) {
      st.tailRingBytes = Math.max(0, st.tailRingBytes - (evicted.bytes + 1));
      st.droppedBytes += evicted.rawBytes;
      st.droppedLines += 1;
      st.truncated = true;
    }
    compactTailRingIfNeeded(st);
    return evicted;
  };

  const groupLinesIntoChunks = (
    st: StreamState,
    lines: readonly BufferedLine[],
  ): { chunks: ChunkPayload[]; totalBytes: number } => {
    const chunks: ChunkPayload[] = [];
    let totalBytes = 0;
    let cur: ChunkBuffer | null = null;

    const pushCur = () => {
      if (!cur || cur.lines.length === 0) return;
      const body = cur.lines.join("\n");
      const byteCount = utf8ByteLength(body);
      totalBytes += byteCount;
      chunks.push({
        streamId: st.id,
        source: st.source,
        stream: cur.stream,
        level: cur.level,
        runId: st.runId,
        campaignId: st.campaignId,
        attemptId: st.attemptId,
        jobId: st.jobId,
        stepId: cur.stepId,
        machineId: st.machineId,
        laneId: st.laneId,
        seqStart: cur.seqStart,
        seqEnd: cur.seqEnd,
        lineCount: cur.lines.length,
        byteCount,
        startMs: cur.startMs,
        endMs: cur.endMs,
        body,
        meta: cur.meta,
      });
      cur = null;
    };

    for (const ln of lines) {
      const sep = cur && cur.lines.length > 0 ? 1 : 0;
      const mustSplit =
        cur !== null &&
        (cur.stream !== ln.stream ||
          cur.stepId !== ln.stepId ||
          cur.level !== ln.level ||
          cur.metaKey !== ln.metaKey ||
          cur.lines.length >= maxChunkLines ||
          cur.byteCount + sep + ln.bytes > maxChunkBytes);
      if (mustSplit) pushCur();
      if (!cur) {
        cur = {
          stream: ln.stream,
          level: ln.level,
          stepId: ln.stepId,
          metaKey: ln.metaKey,
          meta: ln.meta,
          lines: [ln.text],
          seqStart: ln.seq,
          seqEnd: ln.seq,
          startMs: ln.atMs,
          endMs: ln.atMs,
          byteCount: ln.bytes,
          firstWallMs: now(),
        };
      } else {
        cur.lines.push(ln.text);
        cur.seqEnd = ln.seq;
        cur.endMs = Math.max(cur.endMs, ln.atMs);
        cur.byteCount += 1 + ln.bytes;
      }
    }
    pushCur();
    return { chunks, totalBytes };
  };

  const flushTailRing = (st: StreamState, finalize: boolean): void => {
    const activeCount = st.tailRing.length - st.tailRingHead;
    if (activeCount <= 0 && st.droppedLines === 0) return;

    // Enforce exact kept_bytes <= budget.maxBytes (head + optional marker + tail chunks).
    while (true) {
      const slice = st.tailRing.slice(st.tailRingHead);
      const { chunks: tailChunks, totalBytes: tailBytes } = groupLinesIntoChunks(st, slice);
      const needsMarker = st.droppedLines > 0 || st.droppedBytes > 0;
      const markerText = needsMarker
        ? formatTruncationMarker(st.droppedLines, st.droppedBytes)
        : "";
      const markerBytes = needsMarker ? utf8ByteLength(markerText) : 0;

      if (st.headKeptBytes + markerBytes + tailBytes <= st.budget.maxBytes || slice.length === 0) {
        const finalChunks: ChunkPayload[] = [];
        let emittedBytes = 0;

        if (needsMarker && st.headKeptBytes + markerBytes <= st.budget.maxBytes) {
          const firstTail = slice[0];
          const markerSeqStart = st.lastHeadSeq + 1;
          const markerSeqEnd = firstTail
            ? Math.max(markerSeqStart, firstTail.seq - 1)
            : Math.max(markerSeqStart, st.seq);
          const markerAtMs = firstTail ? firstTail.atMs : st.endedAtMs;
          finalChunks.push({
            streamId: st.id,
            source: st.source,
            stream: "system",
            level: "warn",
            runId: st.runId,
            campaignId: st.campaignId,
            attemptId: st.attemptId,
            jobId: st.jobId,
            stepId: null,
            machineId: st.machineId,
            laneId: st.laneId,
            seqStart: markerSeqStart,
            seqEnd: markerSeqEnd,
            lineCount: 1,
            byteCount: markerBytes,
            startMs: markerAtMs,
            endMs: markerAtMs,
            body: markerText,
            meta: {
              synthetic: "truncation_marker",
              droppedBytes: st.droppedBytes,
              droppedLines: st.droppedLines,
            },
          });
          emittedBytes += markerBytes;
        }

        for (const tc of tailChunks) {
          finalChunks.push(tc);
          emittedBytes += tc.byteCount;
        }

        st.tailPersistedBytes = emittedBytes;
        if (needsMarker) st.truncated = true;
        st.tailDirty = false;
        st.lastTailFlushWallMs = now();

        const hasError = finalChunks.some((c) => c.level === "error" || c.stream === "stderr");
        enqueueJob({
          kind: "tail_replace",
          streamId: st.id,
          isError: hasError || finalize,
          byteCount: emittedBytes,
          streamRow: snapshotStream(
            st,
            st.headKeptBytes + emittedBytes,
            st.droppedBytes,
            st.truncated,
          ),
          chunks: finalChunks,
          finalize,
        });
        return;
      }

      // Trim oldest tail line to guarantee kept_bytes <= budget.maxBytes.
      popOldestTailLine(st);
    }
  };

  const getOrCreateStream = (chunk: LogIngestChunk): StreamState => {
    const existing = streams.get(chunk.streamId);
    if (existing) {
      if (chunk.runId !== undefined && !existing.runId) existing.runId = chunk.runId ?? null;
      if (chunk.campaignId !== undefined && !existing.campaignId) {
        existing.campaignId = chunk.campaignId ?? null;
      }
      if (chunk.attemptId !== undefined && !existing.attemptId) {
        existing.attemptId = chunk.attemptId ?? null;
      }
      if (chunk.jobId !== undefined && !existing.jobId) existing.jobId = chunk.jobId ?? null;
      if (chunk.machineId !== undefined && !existing.machineId) {
        existing.machineId = chunk.machineId ?? null;
      }
      if (chunk.laneId !== undefined && !existing.laneId) existing.laneId = chunk.laneId ?? null;
      if (chunk.outcome !== undefined && chunk.outcome !== null) existing.outcome = chunk.outcome;
      return existing;
    }

    const settings = getSettings();
    const budget = computeLogHeadTailBudget(chunk.maxBytes ?? settings.maxJobLogBytes);
    const created: StreamState = {
      id: chunk.streamId,
      source: chunk.source,
      runId: chunk.runId ?? null,
      campaignId: chunk.campaignId ?? null,
      attemptId: chunk.attemptId ?? null,
      jobId: chunk.jobId ?? null,
      machineId: chunk.machineId ?? null,
      laneId: chunk.laneId ?? null,
      outcome: chunk.outcome ?? null,
      budget,
      seq: 0,
      lastHeadSeq: 0,
      totalBytes: 0,
      headKeptBytes: 0,
      tailPersistedBytes: 0,
      droppedBytes: 0,
      droppedLines: 0,
      overflowed: false,
      truncated: false,
      startedAtMs: chunk.atMs,
      endedAtMs: chunk.atMs,
      headChunk: null,
      tailRing: [],
      tailRingHead: 0,
      tailRingBytes: 0,
      tailDirty: false,
      lastTailFlushWallMs: now(),
    };
    streams.set(chunk.streamId, created);
    return created;
  };

  const push = (chunk: LogIngestChunk): void => {
    if (closed || !chunk.streamId || !chunk.text) return;
    const lines = splitScrubbedLines(chunk.text);
    if (lines.length === 0) return;

    const st = getOrCreateStream(chunk);
    const wallMs = now();
    const baseMeta: Record<string, unknown> = chunk.meta ? { ...chunk.meta } : {};
    const metaKey = serializeMetaKey(baseMeta);

    for (const rawLine of lines) {
      const rawBytes = utf8ByteLength(rawLine) + 1;
      const bounded = sliceUtf8HeadTail(rawLine, MAX_LOG_ENTRY_MESSAGE_BYTES);
      const lineBytes = utf8ByteLength(bounded);
      const stepId = chunk.stepId ?? parseLeadingStepId(bounded) ?? null;
      const level: LogLevel = chunk.level ?? (chunk.stream === "stderr" ? "error" : "info");

      st.seq += 1;
      st.totalBytes += rawBytes;
      if (chunk.atMs < st.startedAtMs) st.startedAtMs = chunk.atMs;
      if (chunk.atMs > st.endedAtMs) st.endedAtMs = chunk.atMs;

      if (!st.overflowed) {
        const cur = st.headChunk;
        const canAppendToCur =
          cur !== null &&
          cur.stream === chunk.stream &&
          cur.stepId === stepId &&
          cur.level === level &&
          cur.metaKey === metaKey &&
          cur.lines.length < maxChunkLines &&
          cur.byteCount + 1 + lineBytes <= maxChunkBytes;
        const projectedHeadBytes =
          st.headKeptBytes + (cur ? cur.byteCount : 0) + (canAppendToCur ? 1 : 0) + lineBytes;

        if (projectedHeadBytes <= st.budget.headBytes) {
          if (cur && !canAppendToCur) {
            flushHeadBuffer(st);
          }
          if (!st.headChunk) {
            st.headChunk = {
              stream: chunk.stream,
              level,
              stepId,
              metaKey,
              meta: baseMeta,
              lines: [bounded],
              seqStart: st.seq,
              seqEnd: st.seq,
              startMs: chunk.atMs,
              endMs: chunk.atMs,
              byteCount: lineBytes,
              firstWallMs: wallMs,
            };
          } else {
            st.headChunk.lines.push(bounded);
            st.headChunk.seqEnd = st.seq;
            st.headChunk.endMs = Math.max(st.headChunk.endMs, chunk.atMs);
            st.headChunk.byteCount += 1 + lineBytes;
          }
          if (
            st.headChunk.lines.length >= maxChunkLines ||
            st.headChunk.byteCount >= maxChunkBytes
          ) {
            flushHeadBuffer(st);
          }
        } else {
          // Head budget full -> flush remaining head chunk immediately and switch to rolling tail ring.
          flushHeadBuffer(st);
          st.overflowed = true;
          st.tailRing.push({
            seq: st.seq,
            atMs: chunk.atMs,
            stream: chunk.stream,
            level,
            stepId,
            text: bounded,
            bytes: lineBytes,
            rawBytes,
            metaKey,
            meta: baseMeta,
          });
          st.tailRingBytes += lineBytes + 1;
          st.tailDirty = true;
          while (st.tailRingBytes > st.budget.tailBytes && st.tailRingHead < st.tailRing.length) {
            popOldestTailLine(st);
          }
        }
      } else {
        st.tailRing.push({
          seq: st.seq,
          atMs: chunk.atMs,
          stream: chunk.stream,
          level,
          stepId,
          text: bounded,
          bytes: lineBytes,
          rawBytes,
          metaKey,
          meta: baseMeta,
        });
        st.tailRingBytes += lineBytes + 1;
        st.tailDirty = true;
        while (st.tailRingBytes > st.budget.tailBytes && st.tailRingHead < st.tailRing.length) {
          popOldestTailLine(st);
        }
      }

      emitLive({
        id: `live:${st.id}:${st.seq}`,
        atMs: chunk.atMs,
        seq: st.seq,
        source: st.source,
        stream: chunk.stream,
        level,
        runId: st.runId,
        campaignId: st.campaignId,
        attemptId: st.attemptId,
        jobId: st.jobId,
        stepId,
        machineId: st.machineId,
        laneId: st.laneId,
        modelId: null,
        providerId: null,
        requestId: null,
        outcome: st.outcome,
        message: bounded,
        ...(st.truncated ? { truncated: true } : {}),
        ...(Object.keys(baseMeta).length > 0 ? { meta: { ...baseMeta } } : {}),
      });
    }
  };

  const flushStream = (st: StreamState, finalize: boolean): void => {
    flushHeadBuffer(st);
    if (st.overflowed && (st.tailDirty || finalize)) {
      flushTailRing(st, finalize);
    }
  };

  const flush = async (streamId?: string): Promise<void> => {
    if (streamId !== undefined) {
      const st = streams.get(streamId);
      if (st) flushStream(st, false);
    } else {
      for (const st of streams.values()) {
        flushStream(st, false);
      }
    }
    while (drainPromise || writeQueue.length > 0) {
      await scheduleDrain();
    }
  };

  const markStreamOutcome = async (
    streamId: string,
    outcome: string,
    endedAtMs?: number,
  ): Promise<void> => {
    const endTs = endedAtMs ?? now();
    const st = streams.get(streamId);
    if (st) {
      st.outcome = outcome;
      st.endedAtMs = Math.max(st.endedAtMs, endTs);
      const hadPendingHead = st.headChunk !== null && st.headChunk.lines.length > 0;
      const hadTail =
        st.overflowed && (st.tailRing.length - st.tailRingHead > 0 || st.droppedLines > 0);
      flushStream(st, true);
      if (!hadPendingHead && !hadTail) {
        enqueueJob({
          kind: "outcome_update",
          streamId,
          isError: true,
          byteCount: 0,
          outcome,
          endedAtMs: st.endedAtMs,
          streamRow: snapshotStream(st),
        });
      }
      streams.delete(streamId);
    } else {
      enqueueJob({
        kind: "outcome_update",
        streamId,
        isError: true,
        byteCount: 0,
        outcome,
        endedAtMs: endTs,
      });
    }
    while (drainPromise || writeQueue.length > 0) {
      await scheduleDrain();
    }
  };

  const timer = setInterval(() => {
    const wallMs = now();
    for (const st of streams.values()) {
      if (st.headChunk && wallMs - st.headChunk.firstWallMs >= flushIntervalMs) {
        flushHeadBuffer(st);
      }
      if (
        st.overflowed &&
        st.tailDirty &&
        wallMs - st.lastTailFlushWallMs >= tailSnapshotIntervalMs
      ) {
        flushTailRing(st, false);
      }
    }
  }, flushIntervalMs);
  timer.unref?.();

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const st of streams.values()) {
      flushStream(st, true);
    }
    streams.clear();
    while (drainPromise || writeQueue.length > 0) {
      await scheduleDrain();
    }
  };

  const subscribe = (listener: LogIngestLiveListener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const stats = (): LogIngestStats => ({
    activeStreams: streams.size,
    pendingJobs: writeQueue.length,
    pendingBytes,
    droppedQueueChunks,
    droppedQueueBytes,
    writtenChunks,
  });

  return { push, markStreamOutcome, flush, close, subscribe, stats };
}
