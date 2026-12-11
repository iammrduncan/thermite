import { z } from "zod";

export const LogSourceSchema = z.enum([
  "attempt_log",
  "llm_request",
  "agent_trace",
  "prepare_log",
  "domain_event",
  "system_log",
]);
export type LogSource = z.output<typeof LogSourceSchema>;
export const LOG_SOURCES: readonly LogSource[] = LogSourceSchema.options;

export const LogStreamSchema = z.enum([
  "stdout",
  "stderr",
  "llm",
  "trace",
  "event",
  "audit",
  "system",
]);
export type LogStream = z.output<typeof LogStreamSchema>;
export const LOG_STREAMS: readonly LogStream[] = LogStreamSchema.options;

export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.output<typeof LogLevelSchema>;
export const LOG_LEVELS: readonly LogLevel[] = LogLevelSchema.options;

export const LlmPayloadCaptureModeSchema = z.enum(["metadata_only", "truncated", "full"]);
export type LlmPayloadCaptureMode = z.output<typeof LlmPayloadCaptureModeSchema>;
export const LLM_PAYLOAD_CAPTURE_MODES: readonly LlmPayloadCaptureMode[] =
  LlmPayloadCaptureModeSchema.options;

export const DEFAULT_LOG_RETENTION_DAYS = 14;
export const MIN_LOG_RETENTION_DAYS = 1;
export const MAX_LOG_RETENTION_DAYS = 365;

export const DEFAULT_MAX_JOB_LOG_BYTES = 2_097_152; // 2 MiB
export const MIN_MAX_JOB_LOG_BYTES = 262_144; // 256 KiB
export const MAX_MAX_JOB_LOG_BYTES = 33_554_432; // 32 MiB

export const DEFAULT_MAX_TOTAL_LOG_BYTES = 2_147_483_648; // 2 GiB
export const MIN_MAX_TOTAL_LOG_BYTES = 134_217_728; // 128 MiB
export const MAX_MAX_TOTAL_LOG_BYTES = 107_374_182_400; // 100 GiB

export const DEFAULT_MAX_TOTAL_LLM_BYTES = 1_073_741_824; // 1 GiB
export const MIN_MAX_TOTAL_LLM_BYTES = 67_108_864; // 64 MiB
export const MAX_MAX_TOTAL_LLM_BYTES = 21_474_836_480; // 20 GiB

export const DEFAULT_LLM_PAYLOAD_CAPTURE_MODE: LlmPayloadCaptureMode = "truncated";
export const DEFAULT_LLM_PAYLOAD_BYTES = 65_536; // 64 KiB
export const MIN_LLM_PAYLOAD_BYTES = 16_384; // 16 KiB
export const MAX_TRUNCATED_LLM_PAYLOAD_BYTES = 262_144; // 256 KiB
export const MAX_FULL_LLM_PAYLOAD_BYTES = 1_048_576; // 1 MiB

export const LOG_HEAD_BUDGET_RATIO = 0.75; // 1.5 MiB at default 2 MiB cap
export const LOG_TAIL_BUDGET_RATIO = 0.25; // 512 KiB at default 2 MiB cap

export const DEFAULT_LOG_CHUNK_MAX_BYTES = 32_768; // 32 KiB
export const DEFAULT_LOG_CHUNK_MAX_LINES = 250;
export const DEFAULT_LOG_CHUNK_FLUSH_MS = 1_000;
export const MAX_LOG_ENTRY_MESSAGE_BYTES = 8_192; // 8 KiB
export const MAX_LOG_CONTENT_PREVIEW_CHARS = 240;
export const DEFAULT_AGENT_TRACE_TURN_MAX_BYTES = 262_144; // 256 KiB

export const LogSortSchema = z.enum(["time", "duration"]);
export type LogSort = z.output<typeof LogSortSchema>;
export const LOG_SORTS: readonly LogSort[] = LogSortSchema.options;

export const SAFE_LLM_HEADERS = ["x-request-id", "anthropic-request-id", "retry-after"] as const;
export type SafeLlmHeader = (typeof SAFE_LLM_HEADERS)[number];
const SAFE_LLM_HEADER_SET = new Set<string>(SAFE_LLM_HEADERS);

export const ObservabilitySettingsSchema = z
  .object({
    logRetentionDays: z
      .number()
      .int()
      .min(MIN_LOG_RETENTION_DAYS)
      .max(MAX_LOG_RETENTION_DAYS)
      .default(DEFAULT_LOG_RETENTION_DAYS),
    maxJobLogBytes: z
      .number()
      .int()
      .min(MIN_MAX_JOB_LOG_BYTES)
      .max(MAX_MAX_JOB_LOG_BYTES)
      .default(DEFAULT_MAX_JOB_LOG_BYTES),
    maxTotalLogBytes: z
      .number()
      .int()
      .min(MIN_MAX_TOTAL_LOG_BYTES)
      .max(MAX_MAX_TOTAL_LOG_BYTES)
      .default(DEFAULT_MAX_TOTAL_LOG_BYTES),
    maxTotalLlmBytes: z
      .number()
      .int()
      .min(MIN_MAX_TOTAL_LLM_BYTES)
      .max(MAX_MAX_TOTAL_LLM_BYTES)
      .default(DEFAULT_MAX_TOTAL_LLM_BYTES),
    captureLlmPayloads: LlmPayloadCaptureModeSchema.default(DEFAULT_LLM_PAYLOAD_CAPTURE_MODE),
    maxLlmPayloadBytes: z
      .number()
      .int()
      .min(MIN_LLM_PAYLOAD_BYTES)
      .max(MAX_TRUNCATED_LLM_PAYLOAD_BYTES)
      .default(DEFAULT_LLM_PAYLOAD_BYTES),
  })
  .strict();
export type ObservabilitySettings = z.output<typeof ObservabilitySettingsSchema>;

export const ObservabilitySettingsPatchSchema = z
  .object({
    logRetentionDays: z
      .number()
      .int()
      .min(MIN_LOG_RETENTION_DAYS)
      .max(MAX_LOG_RETENTION_DAYS)
      .optional(),
    maxJobLogBytes: z
      .number()
      .int()
      .min(MIN_MAX_JOB_LOG_BYTES)
      .max(MAX_MAX_JOB_LOG_BYTES)
      .optional(),
    maxTotalLogBytes: z
      .number()
      .int()
      .min(MIN_MAX_TOTAL_LOG_BYTES)
      .max(MAX_MAX_TOTAL_LOG_BYTES)
      .optional(),
    maxTotalLlmBytes: z
      .number()
      .int()
      .min(MIN_MAX_TOTAL_LLM_BYTES)
      .max(MAX_MAX_TOTAL_LLM_BYTES)
      .optional(),
    captureLlmPayloads: LlmPayloadCaptureModeSchema.optional(),
    maxLlmPayloadBytes: z
      .number()
      .int()
      .min(MIN_LLM_PAYLOAD_BYTES)
      .max(MAX_TRUNCATED_LLM_PAYLOAD_BYTES)
      .optional(),
  })
  .strict();
export type ObservabilitySettingsPatch = z.output<typeof ObservabilitySettingsPatchSchema>;

export const LOG_EXCLUDE_SPEC_RE = /^[a-zA-Z0-9_.-]{1,32}:.{1,200}$/;

export const LogsFilterBase = z.object({
  sources: z.array(LogSourceSchema).max(6).optional(),
  streams: z.array(LogStreamSchema).max(7).optional(),
  levels: z.array(LogLevelSchema).max(4).optional(),
  runId: z.string().min(1).max(128).optional(),
  campaignId: z.string().min(1).max(128).optional(),
  attemptId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(200).optional(),
  stepId: z.string().min(1).max(128).optional(),
  machineId: z.string().min(1).max(128).optional(),
  laneId: z.string().min(1).max(128).optional(),
  modelId: z.string().min(1).max(128).optional(),
  providerId: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(64).optional(),
  exclude: z.array(z.string().regex(LOG_EXCLUDE_SPEC_RE)).max(20).optional(),
  q: z.string().max(500).optional(),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
});
export type LogsFilter = z.output<typeof LogsFilterBase>;

export const LogEntrySchema = z.object({
  id: z.string(),
  atMs: z.number().int(),
  seq: z.number().int(),
  source: LogSourceSchema,
  stream: LogStreamSchema,
  level: LogLevelSchema,
  runId: z.string().nullable(),
  campaignId: z.string().nullable(),
  attemptId: z.string().nullable(),
  jobId: z.string().nullable(),
  stepId: z.string().nullable(),
  machineId: z.string().nullable(),
  laneId: z.string().nullable(),
  modelId: z.string().nullable(),
  providerId: z.string().nullable(),
  requestId: z.string().nullable(),
  outcome: z.string().nullable(),
  message: z.string(),
  contentPreview: z.string().max(MAX_LOG_CONTENT_PREVIEW_CHARS).nullable().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  truncated: z.boolean().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type LogEntry = z.output<typeof LogEntrySchema>;

export const HistogramBucketSchema = z.object({
  startMs: z.number().int(),
  endMs: z.number().int(),
  total: z.number().int().nonnegative(),
  normal: z.number().int().nonnegative(),
  warn: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
});
export type HistogramBucket = z.output<typeof HistogramBucketSchema>;

export const FacetBucketSchema = z.object({
  value: z.string(),
  label: z.string().optional(),
  count: z.number().int().nonnegative(),
});
export type FacetBucket = z.output<typeof FacetBucketSchema>;

export const LlmRequestSummarySchema = z.object({
  requestId: z.string(),
  runId: z.string(),
  campaignId: z.string().nullable(),
  attemptId: z.string().nullable(),
  laneId: z.string().nullable(),
  role: z.string(),
  sessionId: z.string(),
  turnId: z.string().nullable(),
  providerId: z.string(),
  modelId: z.string(),
  apiShape: z.string(),
  purpose: z.string(),
  retryAttempt: z.number().int().nonnegative(),
  httpStatus: z.number().int().nullable(),
  startedAtMs: z.number().int(),
  ttftMs: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  serverCompletionMs: z.number().positive().nullable().optional(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  costUsd: z.number().nullable(),
  stopReason: z.string().nullable(),
  errorMessage: z.string().nullable(),
  payloadMode: LlmPayloadCaptureModeSchema,
  requestBytes: z.number().int().nonnegative(),
  responseBytes: z.number().int().nonnegative(),
  requestTruncated: z.boolean(),
  responseTruncated: z.boolean(),
});
export type LlmRequestSummary = z.output<typeof LlmRequestSummarySchema>;

export type LogByteBudget = Readonly<{
  maxBytes: number;
  headBytes: number;
  tailBytes: number;
}>;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function clampJobLogMaxBytes(bytes?: number): number {
  if (bytes === undefined || !Number.isFinite(bytes)) return DEFAULT_MAX_JOB_LOG_BYTES;
  return Math.max(MIN_MAX_JOB_LOG_BYTES, Math.min(MAX_MAX_JOB_LOG_BYTES, Math.floor(bytes)));
}

/**
 * Computes exact head (75%) + rolling tail (25%) byte budgets for a job log stream.
 * At the default 2 MiB cap, headBytes = 1.5 MiB (1,572,864) and tailBytes = 512 KiB (524,288).
 */
export function computeLogHeadTailBudget(maxBytes?: number): LogByteBudget {
  const safeMax =
    maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes >= 1
      ? Math.floor(maxBytes)
      : DEFAULT_MAX_JOB_LOG_BYTES;
  const headBytes = Math.floor(safeMax * LOG_HEAD_BUDGET_RATIO);
  const tailBytes = safeMax - headBytes;
  return { maxBytes: safeMax, headBytes, tailBytes };
}

const MS_PER_DAY = 86_400_000;

export function computeRetainedUntilMs(nowMs: number, retentionDays?: number): number {
  const days =
    retentionDays !== undefined && Number.isFinite(retentionDays)
      ? Math.max(
          MIN_LOG_RETENTION_DAYS,
          Math.min(MAX_LOG_RETENTION_DAYS, Math.floor(retentionDays)),
        )
      : DEFAULT_LOG_RETENTION_DAYS;
  const baseMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : 0;
  return baseMs + days * MS_PER_DAY;
}

export function resolveObservabilitySettings(raw?: unknown): ObservabilitySettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ObservabilitySettingsSchema.parse({});
  }
  const parsed = ObservabilitySettingsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const rec = raw as Record<string, unknown>;
  const defaults = ObservabilitySettingsSchema.parse({});
  const patch = ObservabilitySettingsPatchSchema.safeParse({
    ...(typeof rec.logRetentionDays === "number" ? { logRetentionDays: rec.logRetentionDays } : {}),
    ...(typeof rec.maxJobLogBytes === "number" ? { maxJobLogBytes: rec.maxJobLogBytes } : {}),
    ...(typeof rec.maxTotalLogBytes === "number" ? { maxTotalLogBytes: rec.maxTotalLogBytes } : {}),
    ...(typeof rec.maxTotalLlmBytes === "number" ? { maxTotalLlmBytes: rec.maxTotalLlmBytes } : {}),
    ...(typeof rec.captureLlmPayloads === "string"
      ? { captureLlmPayloads: rec.captureLlmPayloads }
      : {}),
    ...(typeof rec.maxLlmPayloadBytes === "number"
      ? { maxLlmPayloadBytes: rec.maxLlmPayloadBytes }
      : {}),
  });
  return patch.success ? { ...defaults, ...patch.data } : defaults;
}

export function isSafeLlmHeader(name: string): name is SafeLlmHeader {
  return SAFE_LLM_HEADER_SET.has(name.toLowerCase());
}

export type HeaderLikeInput =
  | { readonly forEach: (cb: (value: string, key: string) => void) => void }
  | Readonly<Record<string, string | undefined>>
  | readonly (readonly [string, string])[]
  | null
  | undefined;

export function pickSafeLlmHeaders(headers: HeaderLikeInput): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const accept = (rawKey: string, rawVal: unknown) => {
    if (typeof rawVal !== "string") return;
    const key = rawKey.trim().toLowerCase();
    if (!SAFE_LLM_HEADER_SET.has(key)) return;
    const trimmed = rawVal.trim();
    if (trimmed) out[key] = trimmed;
  };
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && typeof entry[0] === "string") {
        accept(entry[0], entry[1]);
      }
    }
    return out;
  }
  if (typeof (headers as { forEach?: unknown }).forEach === "function") {
    (headers as { forEach: (cb: (value: string, key: string) => void) => void }).forEach(
      (value, key) => {
        accept(key, value);
      },
    );
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string | undefined>)) {
    accept(key, value);
  }
  return out;
}

const LEADING_STEP_ID_RE = /^\s*\[step:([A-Za-z0-9._:-]{1,128})\](?=\s|$)/;

/**
 * Extracts a structured `stepId` from a legacy `[step:<id>] ` log line prefix.
 */
export function parseLeadingStepId(text: string): string | undefined {
  if (!text) return undefined;
  const m = LEADING_STEP_ID_RE.exec(text);
  return m?.[1];
}
