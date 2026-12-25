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

const obsRetentionDays = z
  .number()
  .int()
  .min(MIN_LOG_RETENTION_DAYS)
  .max(MAX_LOG_RETENTION_DAYS)
  .describe("Days to retain logs and telemetry (1–365).");
const obsMaxJobLogBytes = z
  .number()
  .int()
  .min(MIN_MAX_JOB_LOG_BYTES)
  .max(MAX_MAX_JOB_LOG_BYTES)
  .describe("Max UTF-8 bytes per runner job log stream.");
const obsMaxTotalLogBytes = z
  .number()
  .int()
  .min(MIN_MAX_TOTAL_LOG_BYTES)
  .max(MAX_MAX_TOTAL_LOG_BYTES)
  .describe("Workspace storage ceiling in bytes for logs.");
const obsMaxTotalLlmBytes = z
  .number()
  .int()
  .min(MIN_MAX_TOTAL_LLM_BYTES)
  .max(MAX_MAX_TOTAL_LLM_BYTES)
  .describe("Workspace storage ceiling in bytes for LLM payloads.");
const obsCapturePayloads = LlmPayloadCaptureModeSchema.describe(
  "LLM payload capture mode (metadata_only, truncated, full).",
);
const obsMaxLlmPayloadBytes = z
  .number()
  .int()
  .min(MIN_LLM_PAYLOAD_BYTES)
  .max(MAX_TRUNCATED_LLM_PAYLOAD_BYTES)
  .describe("Max captured bytes per LLM payload in truncated mode.");

export const ObservabilitySettingsSchema = z
  .object({
    logRetentionDays: obsRetentionDays.default(DEFAULT_LOG_RETENTION_DAYS),
    maxJobLogBytes: obsMaxJobLogBytes.default(DEFAULT_MAX_JOB_LOG_BYTES),
    maxTotalLogBytes: obsMaxTotalLogBytes.default(DEFAULT_MAX_TOTAL_LOG_BYTES),
    maxTotalLlmBytes: obsMaxTotalLlmBytes.default(DEFAULT_MAX_TOTAL_LLM_BYTES),
    captureLlmPayloads: obsCapturePayloads.default(DEFAULT_LLM_PAYLOAD_CAPTURE_MODE),
    maxLlmPayloadBytes: obsMaxLlmPayloadBytes.default(DEFAULT_LLM_PAYLOAD_BYTES),
  })
  .strict()
  .describe("Workspace log retention and LLM payload capture settings.");
export type ObservabilitySettings = z.output<typeof ObservabilitySettingsSchema>;

export const ObservabilitySettingsPatchSchema = z
  .object({
    logRetentionDays: obsRetentionDays.optional(),
    maxJobLogBytes: obsMaxJobLogBytes.optional(),
    maxTotalLogBytes: obsMaxTotalLogBytes.optional(),
    maxTotalLlmBytes: obsMaxTotalLlmBytes.optional(),
    captureLlmPayloads: obsCapturePayloads.optional(),
    maxLlmPayloadBytes: obsMaxLlmPayloadBytes.optional(),
  })
  .strict()
  .describe("Partial update to workspace observability settings.");
export type ObservabilitySettingsPatch = z.output<typeof ObservabilitySettingsPatchSchema>;

export const LOG_EXCLUDE_SPEC_RE = /^[a-zA-Z0-9_.-]{1,32}:.{1,200}$/;

const optId128 = z.string().min(1).max(128).optional();
export const LogsFilterBase = z.object({
  sources: z.array(LogSourceSchema).max(6).optional().describe("Telemetry sources to include."),
  streams: z.array(LogStreamSchema).max(7).optional().describe("Output streams to include."),
  levels: z.array(LogLevelSchema).max(4).optional().describe("Severity levels to include."),
  runId: optId128.describe("Filter to a single run ID."),
  campaignId: optId128.describe("Filter to a single campaign ID."),
  attemptId: optId128.describe("Filter to a single attempt ID."),
  jobId: z.string().min(1).max(200).optional().describe("Filter to a single runner job ID."),
  stepId: optId128.describe("Filter to a build, check, or goal step ID."),
  machineId: optId128.describe("Filter to a compute machine ID."),
  laneId: optId128.describe("Filter to a worker lane ID."),
  modelId: optId128.describe("Filter to a model identifier."),
  providerId: optId128.describe("Filter to a model provider ID."),
  outcome: z.string().min(1).max(64).optional().describe("Filter by job or verdict outcome."),
  exclude: z
    .array(z.string().regex(LOG_EXCLUDE_SPEC_RE))
    .max(20)
    .optional()
    .describe("Up to 20 field:value exclusion filters."),
  q: z.string().max(500).optional().describe("Explorer full-text or structured search query."),
  fromMs: z.number().int().nonnegative().optional().describe("Inclusive start epoch ms."),
  toMs: z.number().int().nonnegative().optional().describe("Inclusive end epoch ms."),
});
export type LogsFilter = z.output<typeof LogsFilterBase>;

export const LogEntrySchema = z.object({
  id: z.string().describe("Stable log entry ID."),
  atMs: z.number().int().describe("Event timestamp in epoch ms."),
  seq: z.number().int().describe("Monotonic stream sequence number."),
  source: LogSourceSchema.describe("Telemetry source."),
  stream: LogStreamSchema.describe("Output stream."),
  level: LogLevelSchema.describe("Severity level."),
  runId: z.string().nullable().describe("Run ID, or null."),
  campaignId: z.string().nullable().describe("Campaign ID, or null."),
  attemptId: z.string().nullable().describe("Attempt ID, or null."),
  jobId: z.string().nullable().describe("Runner job ID, or null."),
  stepId: z.string().nullable().describe("Step ID, or null."),
  machineId: z.string().nullable().describe("Machine ID, or null."),
  laneId: z.string().nullable().describe("Worker lane ID, or null."),
  modelId: z.string().nullable().describe("Model identifier, or null."),
  providerId: z.string().nullable().describe("Provider ID, or null."),
  requestId: z.string().nullable().describe("Captured LLM request ID, or null."),
  outcome: z.string().nullable().describe("Job or verdict outcome, or null."),
  message: z.string().describe("Primary log message text."),
  contentPreview: z
    .string()
    .max(MAX_LOG_CONTENT_PREVIEW_CHARS)
    .nullable()
    .optional()
    .describe("Bounded inline message preview."),
  durationMs: z.number().nonnegative().nullable().optional().describe("Operation duration in ms."),
  truncated: z.boolean().optional().describe("True if truncated by retention byte cap."),
  meta: z.record(z.string(), z.unknown()).optional().describe("Structured log attributes."),
});
export type LogEntry = z.output<typeof LogEntrySchema>;

export const HistogramBucketSchema = z.object({
  startMs: z.number().int().describe("Inclusive bucket start epoch ms."),
  endMs: z.number().int().describe("Exclusive bucket end epoch ms."),
  total: z.number().int().nonnegative().describe("Total entries in bucket."),
  normal: z.number().int().nonnegative().describe("Debug and info entry count."),
  warn: z.number().int().nonnegative().describe("Warn entry count."),
  error: z.number().int().nonnegative().describe("Error entry count."),
});
export type HistogramBucket = z.output<typeof HistogramBucketSchema>;

export const FacetBucketSchema = z.object({
  value: z.string().describe("Facet value."),
  label: z.string().optional().describe("Optional display label."),
  count: z.number().int().nonnegative().describe("Matching entry count."),
});
export type FacetBucket = z.output<typeof FacetBucketSchema>;

export const LlmRequestSummarySchema = z.object({
  requestId: z.string().describe("Unique captured LLM request ID."),
  runId: z.string().describe("Owning run ID."),
  campaignId: z.string().nullable().describe("Campaign ID, or null."),
  attemptId: z.string().nullable().describe("Attempt ID, or null."),
  laneId: z.string().nullable().describe("Worker lane ID, or null."),
  role: z.string().describe("Agent role (worker, teacher, auditor, reviewer)."),
  sessionId: z.string().describe("Agent harness session ID."),
  turnId: z.string().nullable().describe("Agent turn ID, or null."),
  providerId: z.string().describe("Model provider ID."),
  modelId: z.string().describe("Resolved model identifier."),
  apiShape: z.string().describe("Provider wire API protocol."),
  purpose: z.string().describe("Request purpose category."),
  retryAttempt: z.number().int().nonnegative().describe("Zero-based retry counter."),
  httpStatus: z.number().int().nullable().describe("Provider HTTP status code, or null."),
  startedAtMs: z.number().int().describe("Request start epoch ms."),
  ttftMs: z.number().int().nullable().describe("Time to first token in ms, or null."),
  durationMs: z.number().int().nonnegative().describe("Total wall-clock duration in ms."),
  serverCompletionMs: z
    .number()
    .positive()
    .nullable()
    .optional()
    .describe("Provider-reported completion time in ms."),
  tokensIn: z.number().int().nonnegative().describe("Input prompt tokens."),
  tokensOut: z.number().int().nonnegative().describe("Output completion tokens."),
  totalTokens: z.number().int().nonnegative().describe("Combined input and output tokens."),
  cacheReadTokens: z.number().int().nonnegative().describe("Prompt cache read tokens."),
  cacheWriteTokens: z.number().int().nonnegative().describe("Prompt cache write tokens."),
  reasoningTokens: z.number().int().nonnegative().describe("Reported reasoning tokens."),
  costUsd: z.number().nullable().describe("Estimated USD cost, or null."),
  stopReason: z.string().nullable().describe("Provider completion stop reason, or null."),
  errorMessage: z.string().nullable().describe("Scrubbed failure detail, or null."),
  payloadMode: LlmPayloadCaptureModeSchema.describe("Applied payload capture mode."),
  requestBytes: z.number().int().nonnegative().describe("Serialized request bytes."),
  responseBytes: z.number().int().nonnegative().describe("Serialized response bytes."),
  requestTruncated: z.boolean().describe("True if stored request payload was truncated."),
  responseTruncated: z.boolean().describe("True if stored response payload was truncated."),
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
