import type { InputOf, OutputOf } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  DEFAULT_PRICING_SETTINGS,
  type PricingSettings,
  resolveEffectiveModelCostUsd,
} from "@thermite/core/providers";
import {
  buildLogHistogramBuckets,
  type FacetBucket,
  type HistogramBucket,
  type LlmPayloadCaptureMode,
  type LlmRequestSummary,
  LOG_SOURCES,
  type LogEntry,
  type LogHistogramPoint,
  type LogLevel,
  type LogSort,
  type LogSource,
  type LogStream,
  MAX_LOG_CONTENT_PREVIEW_CHARS,
  MAX_LOG_ENTRY_MESSAGE_BYTES,
  type ObservabilitySettings,
  parseExcludeSpec,
  parseLevelFilterValues,
  parseLogQuery,
  resolveObservabilitySettings,
  scrubLogText,
  sliceUtf8HeadTail,
} from "@thermite/core/telemetry";
import { deriveLlmLogLevel, formatLlmSummaryMessage } from "./llm-store.ts";
import {
  isEmptyScope,
  isRowAuthorized,
  pushScopeClause,
  type TelemetryScopeContext,
} from "./scope.ts";

export type { TelemetryScopeContext } from "./scope.ts";

export type ScopedLookupResult<T> =
  | Readonly<{ status: "ok"; data: T }>
  | Readonly<{ status: "not_found" }>
  | Readonly<{ status: "forbidden" }>;

export type TelemetryQueryStoreOptions = Readonly<{
  sql: PluginSql;
  getSettings?: () => ObservabilitySettings;
  getPricingSettings?: () => PricingSettings;
  now?: () => number;
}>;

export type LogsQueryInput = InputOf<"logs.query">;
export type LogsQueryOutput = OutputOf<"logs.query">;
export type LogsFacetsInput = InputOf<"logs.facets">;
export type LogsFacetsOutput = OutputOf<"logs.facets">;
export type LogsContextInput = InputOf<"logs.context">;
export type LogsContextOutput = OutputOf<"logs.context">;
export type AttemptsLogsInput = InputOf<"attempts.logs">;
export type AttemptsLogsOutput = OutputOf<"attempts.logs">;
export type LlmRequestsListInput = InputOf<"llm_requests.list">;
export type LlmRequestsListOutput = OutputOf<"llm_requests.list">;
export type LlmRequestsGetOutput = OutputOf<"llm_requests.get">;

export type TelemetryQueryStore = Readonly<{
  queryLogs(input: LogsQueryInput, scopeCtx: TelemetryScopeContext): Promise<LogsQueryOutput>;
  queryFacets(input: LogsFacetsInput, scopeCtx: TelemetryScopeContext): Promise<LogsFacetsOutput>;
  getLogContext(
    input: LogsContextInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<ScopedLookupResult<LogsContextOutput>>;
  getAttemptLogs(
    input: AttemptsLogsInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<AttemptsLogsOutput>;
  listLlmRequests(
    input: LlmRequestsListInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<LlmRequestsListOutput>;
  getLlmRequest(
    requestId: string,
    scopeCtx: TelemetryScopeContext,
  ): Promise<ScopedLookupResult<LlmRequestsGetOutput>>;
}>;

type Row = Record<string, unknown>;
type SortKey = {
  atMs: number;
  seq: number;
  id: string;
  durationMs?: number | null;
  sort?: LogSort;
};

type NormalizedFilter = {
  impossible: boolean;
  sources: Set<LogSource>;
  streams: Set<string> | null;
  levels: Set<string> | null;
  include: Map<string, Set<string>>;
  exclude: Map<string, Set<string>>;
  terms: string[];
  lowerTerms: string[];
  excludedTerms: string[];
  fromMs?: number;
  toMs?: number;
};

type ChunkRow = {
  id: string | number;
  stream_id: string;
  source: string;
  stream: string;
  level: string;
  run_id: string | null;
  campaign_id: string | null;
  attempt_id: string | null;
  job_id: string | null;
  step_id: string | null;
  machine_id: string | null;
  lane_id: string | null;
  seq_start: string | number;
  seq_end: string | number;
  line_count: string | number;
  byte_count: string | number;
  start_ms: string | number;
  end_ms: string | number;
  body: string;
  meta: unknown;
  outcome: string | null;
  stream_truncated: boolean;
  kept_bytes: string | number;
  dropped_bytes: string | number;
  retained_until_ms: string | number;
};

type LlmRow = {
  request_id: string;
  run_id: string;
  campaign_id: string | null;
  attempt_id: string | null;
  lane_id: string | null;
  role: string;
  session_id: string;
  turn_id: string | null;
  provider_id: string;
  model_id: string;
  api_shape: string;
  purpose: string;
  retry_attempt: string | number;
  http_status: string | number | null;
  started_at_ms: string | number;
  ttft_ms: string | number | null;
  duration_ms: string | number;
  server_completion_ms?: string | number | null;
  tokens_in: string | number;
  tokens_out: string | number;
  total_tokens: string | number;
  cache_read_tokens: string | number;
  cache_write_tokens: string | number;
  reasoning_tokens: string | number;
  cost_usd: string | number | null;
  stop_reason: string | null;
  error_message: string | null;
  payload_mode: string;
  request_bytes: string | number;
  response_bytes: string | number;
  request_truncated: boolean;
  response_truncated: boolean;
  request_body?: unknown;
  response_body?: unknown;
  retained_until_ms?: string | number;
  provider_auth_kind?: string | null;
  provider_kind?: string | null;
};

type EventRow = {
  seq: string | number;
  at: string | number;
  type: string;
  run_id: string | null;
  machine_id: string | null;
  campaign_id: string | null;
  payload: unknown;
};

type AuditRow = {
  id: string | number;
  at_ms: string | number;
  action: string;
  capability: string;
  principal_id: string;
  principal_kind: string;
  grant_id: string | null;
  ok: boolean;
  error_code: string | null;
  scope: unknown;
};

const CHUNK_SOURCES: readonly LogSource[] = [
  "attempt_log",
  "agent_trace",
  "prepare_log",
  "system_log",
];

const CHUNK_SELECT_SQL = `
  SELECT c.id, c.stream_id, c.source, c.stream, c.level, c.run_id, c.campaign_id,
         c.attempt_id, c.job_id, c.step_id, c.machine_id, c.lane_id,
         c.seq_start, c.seq_end, c.line_count, c.byte_count,
         c.start_ms, c.end_ms, c.body, c.meta,
         s.outcome, s.truncated AS stream_truncated,
         s.kept_bytes, s.dropped_bytes, s.retained_until_ms
  FROM thermite_log_chunks c
  JOIN thermite_log_streams s ON s.id = c.stream_id
`;

const LLM_SUMMARY_COLUMNS = `
  request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id, turn_id,
  provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
  started_at_ms, ttft_ms, duration_ms, server_completion_ms,
  tokens_in, tokens_out, total_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
  cost_usd, stop_reason, error_message, payload_mode,
  request_bytes, response_bytes, request_truncated, response_truncated,
  (SELECT p.auth_kind FROM thermite_providers p WHERE p.id = thermite_llm_requests.provider_id) AS provider_auth_kind,
  (SELECT p.kind FROM thermite_providers p WHERE p.id = thermite_llm_requests.provider_id) AS provider_kind
`;

function qSql<T extends Row>(
  sql: PluginSql,
  query: string,
  params: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(query, params);
}

function asRecord(v: unknown): Record<string, unknown> {
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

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

function optStr(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number {
  return Number(v ?? 0);
}

function nullableNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function escapeLike(s: string): string {
  return s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function addIncludeConstraint(
  map: Map<string, Set<string>>,
  key: string,
  values: readonly string[],
): boolean {
  const incoming = new Set(values);
  const prev = map.get(key);
  if (!prev) {
    map.set(key, incoming);
    return incoming.size > 0;
  }
  const intersected = new Set<string>();
  for (const v of prev) {
    if (incoming.has(v)) intersected.add(v);
  }
  map.set(key, intersected);
  return intersected.size > 0;
}

function addExcludeConstraint(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function normalizeFilter(
  input: InputOf<"logs.query"> | InputOf<"logs.facets">,
  scopeCtx: TelemetryScopeContext,
): NormalizedFilter {
  const include = new Map<string, Set<string>>();
  const exclude = new Map<string, Set<string>>();
  let impossible = isEmptyScope(scopeCtx);

  const parsed = parseLogQuery(input.q ?? "");

  // Collect chip inclusions grouped by normalized key (same key in `q` = OR).
  const qInclude = new Map<string, string[]>();
  for (const chip of parsed.include) {
    const list = qInclude.get(chip.key) ?? [];
    list.push(chip.value);
    qInclude.set(chip.key, list);
  }
  for (const [key, vals] of qInclude.entries()) {
    if (!addIncludeConstraint(include, key, vals)) impossible = true;
  }

  for (const chip of parsed.exclude) {
    addExcludeConstraint(exclude, chip.key, chip.value);
  }
  for (const spec of input.exclude ?? []) {
    const p = parseExcludeSpec(spec);
    if (!p) continue;
    if (p.key === "level") {
      const levels = parseLevelFilterValues(p.value);
      if (levels.length > 0) {
        for (const lvl of levels) addExcludeConstraint(exclude, p.key, lvl);
        continue;
      }
    }
    addExcludeConstraint(exclude, p.key, p.value);
  }

  // Merge explicit filter parameters (intersected with `q` chips if both given).
  const explicitArrays: readonly [string, readonly string[] | undefined][] = [
    ["source", input.sources],
    ["stream", input.streams],
    ["level", input.levels],
  ];
  for (const [k, arr] of explicitArrays) {
    if (arr && arr.length > 0 && !addIncludeConstraint(include, k, arr)) {
      impossible = true;
    }
  }

  const explicitScalars: readonly [string, string | undefined][] = [
    ["runId", input.runId],
    ["campaignId", input.campaignId],
    ["attemptId", input.attemptId],
    ["jobId", input.jobId],
    ["stepId", input.stepId],
    ["machineId", input.machineId],
    ["laneId", input.laneId],
    ["modelId", input.modelId],
    ["providerId", input.providerId],
    ["outcome", input.outcome],
  ];
  for (const [k, val] of explicitScalars) {
    if (val && !addIncludeConstraint(include, k, [val])) {
      impossible = true;
    }
  }

  // Resolve effective sources set.
  const sources = new Set<LogSource>(LOG_SOURCES);
  const incSources = include.get("source");
  if (incSources) {
    for (const s of [...sources]) {
      if (!incSources.has(s)) sources.delete(s);
    }
  }
  const excSources = exclude.get("source");
  if (excSources) {
    for (const s of excSources) sources.delete(s as LogSource);
  }
  if (!scopeCtx.unrestricted) {
    sources.delete("system_log");
  }
  if (sources.size === 0) impossible = true;

  // Apply exclusions against positive inclusions to detect empty intersections early.
  for (const [k, incSet] of include.entries()) {
    const excSet = exclude.get(k);
    if (!excSet) continue;
    for (const v of excSet) incSet.delete(v);
    if (incSet.size === 0) impossible = true;
  }

  if (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs) {
    impossible = true;
  }

  const terms = [...parsed.terms];
  const lowerTerms = terms.map((t) => t.toLowerCase());
  const excludedTerms = parsed.excludedTerms.map((t) => t.toLowerCase());

  return {
    impossible,
    sources,
    streams: include.get("stream") ?? null,
    levels: include.get("level") ?? null,
    include,
    exclude,
    terms,
    lowerTerms,
    excludedTerms,
    fromMs: input.fromMs,
    toMs: input.toMs,
  };
}

function matchesDim(
  val: string | null,
  includeSet: Set<string> | undefined,
  excludeSet: Set<string> | undefined,
): boolean {
  if (includeSet && includeSet.size > 0) {
    if (val === null || !includeSet.has(val)) return false;
  }
  if (excludeSet && excludeSet.size > 0 && val !== null && excludeSet.has(val)) {
    return false;
  }
  return true;
}

function matchesText(
  haystack: string,
  lowerTerms: readonly string[],
  excludedTerms: readonly string[],
): boolean {
  if (lowerTerms.length === 0 && excludedTerms.length === 0) return true;
  const lower = haystack.toLowerCase();
  for (const t of lowerTerms) {
    if (!lower.includes(t)) return false;
  }
  for (const ex of excludedTerms) {
    if (lower.includes(ex)) return false;
  }
  return true;
}

function compareDesc(a: SortKey, b: SortKey): number {
  if (b.atMs !== a.atMs) return b.atMs - a.atMs;
  if (b.seq !== a.seq) return b.seq - a.seq;
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
}

function compareOrder(a: SortKey, b: SortKey, order: "desc" | "asc"): number {
  return order === "desc" ? compareDesc(a, b) : -compareDesc(a, b);
}

function compareEntries(a: SortKey, b: SortKey, sort: LogSort, order: "desc" | "asc"): number {
  if (sort === "duration") {
    const aDur =
      typeof a.durationMs === "number" && Number.isFinite(a.durationMs) ? a.durationMs : null;
    const bDur =
      typeof b.durationMs === "number" && Number.isFinite(b.durationMs) ? b.durationMs : null;
    if (aDur !== null && bDur === null) return -1;
    if (aDur === null && bDur !== null) return 1;
    if (aDur !== null && bDur !== null && aDur !== bDur) {
      return order === "asc" ? aDur - bDur : bDur - aDur;
    }
  }
  return compareOrder(a, b, order);
}

function encodeCursor(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function decodeLogCursor(raw: string | undefined, expectedSort: LogSort = "time"): SortKey | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const cursorSort: LogSort = parsed.sort === "duration" ? "duration" : "time";
    if (cursorSort !== expectedSort) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Log pagination cursor sort does not match query.",
      );
    }
    if (
      typeof parsed.atMs === "number" &&
      Number.isSafeInteger(parsed.atMs) &&
      typeof parsed.seq === "number" &&
      Number.isSafeInteger(parsed.seq) &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0
    ) {
      const durationMs =
        parsed.durationMs === undefined || parsed.durationMs === null
          ? null
          : typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs)
            ? parsed.durationMs
            : undefined;
      if (durationMs === undefined) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid log pagination cursor.");
      }
      return {
        atMs: parsed.atMs,
        seq: parsed.seq,
        id: parsed.id,
        sort: cursorSort,
        ...(cursorSort === "duration" ? { durationMs } : {}),
      };
    }
  } catch (err) {
    if (err instanceof ThermiteError) throw err;
    // Fall through to typed validation error.
  }
  throw new ThermiteError("VALIDATION_ERROR", "Invalid log pagination cursor.");
}

function decodeLlmCursor(
  raw: string | undefined,
): { startedAtMs: number; requestId: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed.startedAtMs === "number" &&
      Number.isSafeInteger(parsed.startedAtMs) &&
      typeof parsed.requestId === "string" &&
      parsed.requestId.length > 0
    ) {
      return { startedAtMs: parsed.startedAtMs, requestId: parsed.requestId };
    }
  } catch {
    // Fall through to typed validation error.
  }
  throw new ThermiteError("VALIDATION_ERROR", "Invalid LLM request pagination cursor.");
}

function mapLlmSummary(r: LlmRow, modelSubscriptionCostWithApiPricing = true): LlmRequestSummary {
  const tokensIn = num(r.tokens_in);
  const tokensOut = num(r.tokens_out);
  const cacheReadTokens = num(r.cache_read_tokens);
  const cacheWriteTokens = num(r.cache_write_tokens);
  const totalTokens = r.total_tokens !== undefined ? num(r.total_tokens) : tokensIn + tokensOut;
  const payloadMode: LlmPayloadCaptureMode =
    r.payload_mode === "metadata_only" || r.payload_mode === "full" ? r.payload_mode : "truncated";
  const costUsd = resolveEffectiveModelCostUsd({
    reportedCostUsd: nullableNum(r.cost_usd),
    modelId: r.model_id,
    authKind: r.provider_auth_kind ?? null,
    apiShape: r.api_shape,
    providerKind: r.provider_kind ?? null,
    tokensIn,
    tokensOut,
    cacheReadTokens,
    cacheWriteTokens,
    modelSubscriptionCostWithApiPricing,
  });
  return {
    requestId: r.request_id,
    runId: r.run_id,
    campaignId: r.campaign_id ?? null,
    attemptId: r.attempt_id ?? null,
    laneId: r.lane_id ?? null,
    role: r.role,
    sessionId: r.session_id,
    turnId: r.turn_id ?? null,
    providerId: r.provider_id,
    modelId: r.model_id,
    apiShape: r.api_shape,
    purpose: r.purpose,
    retryAttempt: num(r.retry_attempt),
    httpStatus: nullableNum(r.http_status),
    startedAtMs: num(r.started_at_ms),
    ttftMs: nullableNum(r.ttft_ms),
    durationMs: num(r.duration_ms),
    serverCompletionMs: nullableNum(r.server_completion_ms),
    tokensIn,
    tokensOut,
    totalTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: num(r.reasoning_tokens),
    costUsd,
    stopReason: r.stop_reason ?? null,
    errorMessage: r.error_message ?? null,
    payloadMode,
    requestBytes: num(r.request_bytes),
    responseBytes: num(r.response_bytes),
    requestTruncated: Boolean(r.request_truncated),
    responseTruncated: Boolean(r.response_truncated),
  };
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

function llmRowToLogEntry(
  r: LlmRow,
  previewOpts?: Readonly<{
    includeContentPreview?: boolean;
    allowPreview?: boolean;
    modelSubscriptionCostWithApiPricing?: boolean;
  }>,
): LogEntry {
  const s = mapLlmSummary(r, previewOpts?.modelSubscriptionCostWithApiPricing ?? true);
  const level = deriveLlmLogLevel(s.httpStatus, s.errorMessage);
  const outcome = s.stopReason ?? (s.httpStatus !== null ? String(s.httpStatus) : "error");
  const message = formatLlmSummaryMessage({
    role: s.role,
    modelId: s.modelId,
    providerId: s.providerId,
    httpStatus: s.httpStatus,
    retryAttempt: s.retryAttempt,
    tokensIn: s.tokensIn,
    tokensOut: s.tokensOut,
    durationMs: s.durationMs,
    ttftMs: s.ttftMs,
    serverCompletionMs: s.serverCompletionMs ?? null,
    costUsd: s.costUsd,
    stopReason: s.stopReason,
    errorMessage: s.errorMessage,
  });
  const contentPreview =
    previewOpts?.includeContentPreview === true
      ? previewOpts.allowPreview && s.payloadMode !== "metadata_only"
        ? extractLlmContentPreview(r.request_body, r.response_body)
        : null
      : undefined;

  return {
    id: `llm:${s.requestId}`,
    atMs: s.startedAtMs,
    seq: s.retryAttempt,
    source: "llm_request",
    stream: "llm",
    level,
    runId: s.runId,
    campaignId: s.campaignId,
    attemptId: s.attemptId,
    jobId: null,
    stepId: null,
    machineId: null,
    laneId: s.laneId,
    modelId: s.modelId,
    providerId: s.providerId,
    requestId: s.requestId,
    outcome,
    message,
    durationMs: s.durationMs,
    ...(contentPreview !== undefined ? { contentPreview } : {}),
    ...(s.requestTruncated || s.responseTruncated ? { truncated: true } : {}),
    meta: {
      role: s.role,
      sessionId: s.sessionId,
      turnId: s.turnId,
      apiShape: s.apiShape,
      purpose: s.purpose,
      retryAttempt: s.retryAttempt,
      httpStatus: s.httpStatus,
      ttftMs: s.ttftMs,
      durationMs: s.durationMs,
      tokensIn: s.tokensIn,
      tokensOut: s.tokensOut,
      totalTokens: s.totalTokens,
      cacheReadTokens: s.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens,
      reasoningTokens: s.reasoningTokens,
      costUsd: s.costUsd,
      stopReason: s.stopReason,
      errorMessage: s.errorMessage,
      payloadMode: s.payloadMode,
      requestBytes: s.requestBytes,
      responseBytes: s.responseBytes,
      requestTruncated: s.requestTruncated,
      responseTruncated: s.responseTruncated,
    },
  };
}

function deriveEventLevel(type: string, payload: Record<string, unknown>): LogLevel {
  const outcome = optStr(payload.outcome) ?? optStr(asRecord(payload.verdict).outcome) ?? "";
  if (
    type.includes("failed") ||
    type.includes("error") ||
    type.includes("crash") ||
    outcome === "crash_infra" ||
    outcome === "invalid" ||
    payload.passed === false
  ) {
    return "error";
  }
  if (
    type.includes("paused") ||
    type.includes("need") ||
    type.includes("degraded") ||
    type.includes("warn") ||
    outcome === "timeout"
  ) {
    return "warn";
  }
  return "info";
}

function eventRowToLogEntry(r: EventRow): LogEntry {
  const payload = asRecord(r.payload);
  const verdict = asRecord(payload.verdict);
  const level = deriveEventLevel(r.type, payload);
  const outcome = optStr(payload.outcome) ?? optStr(verdict.outcome);
  const detailParts: string[] = [r.type];
  if (optStr(payload.summary)) detailParts.push(String(payload.summary));
  if (optStr(payload.reason)) detailParts.push(`reason=${String(payload.reason)}`);
  if (outcome) detailParts.push(`outcome=${outcome}`);
  if (optStr(payload.error)) detailParts.push(`error=${String(payload.error)}`);
  if (optStr(payload.attemptId)) detailParts.push(`attempt=${String(payload.attemptId)}`);
  if (optStr(payload.jobId)) detailParts.push(`job=${String(payload.jobId)}`);

  return {
    id: `ev:${num(r.seq)}`,
    atMs: num(r.at),
    seq: num(r.seq),
    source: "domain_event",
    stream: "event",
    level,
    runId: r.run_id ?? null,
    campaignId: r.campaign_id ?? optStr(payload.campaignId),
    attemptId: optStr(payload.attemptId),
    jobId: optStr(payload.jobId),
    stepId: optStr(payload.stepId),
    machineId: r.machine_id ?? optStr(payload.machineId),
    laneId: optStr(payload.laneId),
    modelId: optStr(payload.modelId),
    providerId: optStr(payload.providerId),
    requestId: null,
    outcome,
    message: sliceUtf8HeadTail(scrubLogText(detailParts.join(" · ")), MAX_LOG_ENTRY_MESSAGE_BYTES),
    meta: { type: r.type, payload },
  };
}

function auditRowToLogEntry(r: AuditRow): LogEntry {
  const level: LogLevel = r.ok ? "info" : r.error_code === "INTERNAL" ? "error" : "warn";
  const outcome = r.ok ? "ok" : (r.error_code ?? "denied");
  const msg = `${r.action} (${r.capability}) by ${r.principal_kind}:${r.principal_id} -> ${outcome}`;
  return {
    id: `aud:${num(r.id)}`,
    atMs: num(r.at_ms),
    seq: num(r.id),
    source: "system_log",
    stream: "audit",
    level,
    runId: null,
    campaignId: null,
    attemptId: null,
    jobId: null,
    stepId: null,
    machineId: null,
    laneId: null,
    modelId: null,
    providerId: null,
    requestId: null,
    outcome,
    message: sliceUtf8HeadTail(scrubLogText(msg), MAX_LOG_ENTRY_MESSAGE_BYTES),
    meta: {
      action: r.action,
      capability: r.capability,
      principalId: r.principal_id,
      principalKind: r.principal_kind,
      grantId: r.grant_id ?? null,
      ok: Boolean(r.ok),
      errorCode: r.error_code ?? null,
      scope: asNullableRecord(r.scope),
    },
  };
}

function explodeChunkLines(chunk: ChunkRow): LogEntry[] {
  const rawLines = chunk.body.split("\n");
  const startMs = num(chunk.start_ms);
  const endMs = num(chunk.end_ms);
  const seqStart = num(chunk.seq_start);
  const metaObj = asRecord(chunk.meta);
  const hasMeta = Object.keys(metaObj).length > 0;
  const chunkId = num(chunk.id);
  const out: LogEntry[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    const atMs =
      rawLines.length <= 1
        ? startMs
        : Math.round(startMs + ((endMs - startMs) * i) / (rawLines.length - 1));
    out.push({
      id: `chunk:${chunkId}:${i}`,
      atMs,
      seq: seqStart + i,
      source: chunk.source as LogSource,
      stream: chunk.stream as LogStream,
      level: chunk.level as LogLevel,
      runId: chunk.run_id ?? null,
      campaignId: chunk.campaign_id ?? null,
      attemptId: chunk.attempt_id ?? null,
      jobId: chunk.job_id ?? null,
      stepId: chunk.step_id ?? null,
      machineId: chunk.machine_id ?? null,
      laneId: chunk.lane_id ?? null,
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: chunk.outcome ?? null,
      message: sliceUtf8HeadTail(line, MAX_LOG_ENTRY_MESSAGE_BYTES),
      ...(chunk.stream_truncated ? { truncated: true } : {}),
      ...(hasMeta ? { meta: metaObj } : {}),
    });
  }
  return out;
}

function pushDimSql(
  where: string[],
  params: unknown[],
  col: string,
  includeSet: Set<string> | undefined,
  excludeSet: Set<string> | undefined,
): void {
  if (includeSet && includeSet.size > 0) {
    const vals = [...includeSet];
    if (vals.length === 1) {
      const p = params.push(vals[0]);
      where.push(`${col} = $${p}::text`);
    } else {
      const p = params.push(vals);
      where.push(`${col} = ANY($${p}::text[])`);
    }
  }
  if (excludeSet && excludeSet.size > 0) {
    const vals = [...excludeSet];
    const p = params.push(vals);
    where.push(`(${col} IS NULL OR NOT (${col} = ANY($${p}::text[])))`);
  }
}

function buildChunkWhere(
  filter: NormalizedFilter,
  scopeCtx: TelemetryScopeContext,
  opts: {
    cursor?: SortKey | null;
    order?: "desc" | "asc";
    textMode: "none" | "fts" | "ilike";
    excludeChunkIds?: readonly number[];
  },
): { whereSql: string; params: unknown[]; active: boolean } {
  const activeChunkSources = CHUNK_SOURCES.filter((s) => filter.sources.has(s));
  if (activeChunkSources.length === 0) return { whereSql: "", params: [], active: false };
  // Chunks never carry modelId, providerId, requestId, status, or role.
  for (const llmOnlyKey of ["modelId", "providerId", "requestId", "status", "role"]) {
    const inc = filter.include.get(llmOnlyKey);
    if (inc && inc.size > 0) return { whereSql: "", params: [], active: false };
  }

  const where: string[] = [];
  const params: unknown[] = [];

  if (!pushScopeClause(where, params, scopeCtx, "c.run_id", "c.campaign_id", true)) {
    return { whereSql: "", params: [], active: false };
  }

  const pSrc = params.push(activeChunkSources);
  where.push(`c.source = ANY($${pSrc}::text[])`);

  pushDimSql(where, params, "c.stream", filter.streams ?? undefined, filter.exclude.get("stream"));
  pushDimSql(where, params, "c.level", filter.levels ?? undefined, filter.exclude.get("level"));
  pushDimSql(where, params, "c.run_id", filter.include.get("runId"), filter.exclude.get("runId"));
  pushDimSql(
    where,
    params,
    "c.campaign_id",
    filter.include.get("campaignId"),
    filter.exclude.get("campaignId"),
  );
  pushDimSql(
    where,
    params,
    "c.attempt_id",
    filter.include.get("attemptId"),
    filter.exclude.get("attemptId"),
  );
  pushDimSql(where, params, "c.job_id", filter.include.get("jobId"), filter.exclude.get("jobId"));
  pushDimSql(
    where,
    params,
    "c.step_id",
    filter.include.get("stepId"),
    filter.exclude.get("stepId"),
  );
  pushDimSql(
    where,
    params,
    "c.machine_id",
    filter.include.get("machineId"),
    filter.exclude.get("machineId"),
  );
  pushDimSql(
    where,
    params,
    "c.lane_id",
    filter.include.get("laneId"),
    filter.exclude.get("laneId"),
  );
  pushDimSql(
    where,
    params,
    "s.outcome",
    filter.include.get("outcome"),
    filter.exclude.get("outcome"),
  );

  if (filter.fromMs !== undefined) {
    const p = params.push(filter.fromMs);
    where.push(`c.end_ms >= $${p}::bigint`);
  }
  if (filter.toMs !== undefined) {
    const p = params.push(filter.toMs);
    where.push(`c.start_ms <= $${p}::bigint`);
  }
  if (opts.cursor) {
    const p = params.push(opts.cursor.atMs);
    if (opts.order === "asc") {
      where.push(`c.end_ms >= $${p}::bigint`);
    } else {
      where.push(`c.start_ms <= $${p}::bigint`);
    }
  }
  if (opts.excludeChunkIds && opts.excludeChunkIds.length > 0) {
    const p = params.push([...opts.excludeChunkIds]);
    where.push(`NOT (c.id = ANY($${p}::bigint[]))`);
  }
  if (opts.textMode === "fts" && filter.terms.length > 0) {
    const p = params.push(filter.terms.join(" "));
    where.push(`c.tsv @@ plainto_tsquery('simple', $${p})`);
  } else if (opts.textMode === "ilike" && filter.terms.length > 0) {
    for (const t of filter.terms) {
      const p = params.push(`%${escapeLike(t)}%`);
      where.push(`c.body ILIKE $${p} ESCAPE '\\'`);
    }
  }

  return { whereSql: where.join(" AND "), params, active: true };
}

function matchesFilterPostSql(
  entry: LogEntry,
  filter: NormalizedFilter,
  extra?: { role?: string; status?: string },
): boolean {
  if (filter.fromMs !== undefined && entry.atMs < filter.fromMs) return false;
  if (filter.toMs !== undefined && entry.atMs > filter.toMs) return false;
  if (!matchesDim(entry.stream, filter.streams ?? undefined, filter.exclude.get("stream"))) {
    return false;
  }
  if (!matchesDim(entry.level, filter.levels ?? undefined, filter.exclude.get("level"))) {
    return false;
  }
  if (!matchesDim(entry.runId, filter.include.get("runId"), filter.exclude.get("runId"))) {
    return false;
  }
  if (
    !matchesDim(
      entry.campaignId,
      filter.include.get("campaignId"),
      filter.exclude.get("campaignId"),
    )
  ) {
    return false;
  }
  if (
    !matchesDim(entry.attemptId, filter.include.get("attemptId"), filter.exclude.get("attemptId"))
  ) {
    return false;
  }
  if (!matchesDim(entry.jobId, filter.include.get("jobId"), filter.exclude.get("jobId"))) {
    return false;
  }
  if (!matchesDim(entry.stepId, filter.include.get("stepId"), filter.exclude.get("stepId"))) {
    return false;
  }
  if (
    !matchesDim(entry.machineId, filter.include.get("machineId"), filter.exclude.get("machineId"))
  ) {
    return false;
  }
  if (!matchesDim(entry.laneId, filter.include.get("laneId"), filter.exclude.get("laneId"))) {
    return false;
  }
  if (!matchesDim(entry.modelId, filter.include.get("modelId"), filter.exclude.get("modelId"))) {
    return false;
  }
  if (
    !matchesDim(
      entry.providerId,
      filter.include.get("providerId"),
      filter.exclude.get("providerId"),
    )
  ) {
    return false;
  }
  if (
    !matchesDim(entry.requestId, filter.include.get("requestId"), filter.exclude.get("requestId"))
  ) {
    return false;
  }
  if (!matchesDim(entry.outcome, filter.include.get("outcome"), filter.exclude.get("outcome"))) {
    return false;
  }
  if (!matchesDim(extra?.role ?? null, filter.include.get("role"), filter.exclude.get("role"))) {
    return false;
  }
  if (
    !matchesDim(extra?.status ?? null, filter.include.get("status"), filter.exclude.get("status"))
  ) {
    return false;
  }
  return matchesText(entry.message, filter.lowerTerms, filter.excludedTerms);
}

function buildHistogramFromPoints(
  points: readonly LogHistogramPoint[],
  fromMs: number | undefined,
  toMs: number | undefined,
  buckets: number,
  nowMs: number,
): HistogramBucket[] {
  let minAt = Number.POSITIVE_INFINITY;
  let maxAt = Number.NEGATIVE_INFINITY;
  for (const pt of points) {
    if (pt.atMs < minAt) minAt = pt.atMs;
    if (pt.atMs > maxAt) maxAt = pt.atMs;
  }
  const hasPts = Number.isFinite(minAt) && Number.isFinite(maxAt);
  const effTo = toMs ?? (hasPts ? maxAt : nowMs);
  const effFrom = fromMs ?? (hasPts ? minAt : Math.max(0, effTo - 3_600_000));
  return buildLogHistogramBuckets(points, { fromMs: effFrom, toMs: effTo, buckets });
}

function incMap(map: Map<string, number>, key: string | null | undefined, weight: number): void {
  if (!key || weight <= 0) return;
  map.set(key, (map.get(key) ?? 0) + weight);
}

function topFacetBuckets(map: Map<string, number>, topN: number): FacetBucket[] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, topN)
    .map(([value, count]) => ({ value, count }));
}

export function createTelemetryQueryStore(opts: TelemetryQueryStoreOptions): TelemetryQueryStore {
  const { sql } = opts;
  const getSettings = opts.getSettings ?? (() => resolveObservabilitySettings());
  const getPricingSettings = opts.getPricingSettings ?? (() => DEFAULT_PRICING_SETTINGS);
  const isSubCostModeled = (): boolean => getPricingSettings().modelSubscriptionCostWithApiPricing;
  const now = opts.now ?? (() => Date.now());

  async function fetchChunkRows(
    filter: NormalizedFilter,
    scopeCtx: TelemetryScopeContext,
    qOpts: {
      order: "desc" | "asc";
      chunkLimit: number;
      cursor: SortKey | null;
    },
  ): Promise<ChunkRow[]> {
    const orderSql =
      qOpts.order === "asc"
        ? "c.start_ms ASC, c.seq_start ASC, c.id ASC"
        : "c.start_ms DESC, c.seq_end DESC, c.id DESC";

    const hasTerms = filter.terms.length > 0;
    const primary = buildChunkWhere(filter, scopeCtx, {
      cursor: qOpts.cursor,
      order: qOpts.order,
      textMode: hasTerms ? "fts" : "none",
    });
    if (!primary.active) return [];

    const pLim = primary.params.push(qOpts.chunkLimit);
    const primaryRows = await qSql<ChunkRow>(
      sql,
      `${CHUNK_SELECT_SQL} WHERE ${primary.whereSql} ORDER BY ${orderSql} LIMIT $${pLim}`,
      primary.params,
    );

    // Scoped / zero-hit fallback substring match so partial identifiers (`cudaErr`, `exit=134`)
    // not matched by `to_tsvector('simple')` whole lexemes still resolve cleanly.
    const isNarrowed =
      !scopeCtx.unrestricted ||
      filter.include.has("runId") ||
      filter.include.has("campaignId") ||
      filter.include.has("attemptId") ||
      filter.include.has("jobId") ||
      filter.include.has("stepId") ||
      filter.fromMs !== undefined ||
      filter.toMs !== undefined;

    if (
      hasTerms &&
      (primaryRows.length === 0 || (isNarrowed && primaryRows.length < qOpts.chunkLimit))
    ) {
      const seenIds = primaryRows.map((r) => num(r.id));
      const fallback = buildChunkWhere(filter, scopeCtx, {
        cursor: qOpts.cursor,
        order: qOpts.order,
        textMode: "ilike",
        excludeChunkIds: seenIds,
      });
      if (fallback.active) {
        const rem = Math.max(1, qOpts.chunkLimit - primaryRows.length);
        const pFallbackLim = fallback.params.push(rem);
        const fbRows = await qSql<ChunkRow>(
          sql,
          `${CHUNK_SELECT_SQL} WHERE ${fallback.whereSql} ORDER BY ${orderSql} LIMIT $${pFallbackLim}`,
          fallback.params,
        );
        return [...primaryRows, ...fbRows];
      }
    }

    return primaryRows;
  }

  async function fetchLlmEntries(
    filter: NormalizedFilter,
    scopeCtx: TelemetryScopeContext,
    qOpts: {
      order: "desc" | "asc";
      sort?: LogSort;
      limit: number;
      cursor: SortKey | null;
      includeContentPreview?: boolean;
      allowPreview?: boolean;
    },
  ): Promise<LogEntry[]> {
    if (!filter.sources.has("llm_request")) return [];
    if (!matchesDim("llm", filter.streams ?? undefined, filter.exclude.get("stream"))) return [];
    const sort: LogSort = qOpts.sort ?? "time";
    // When sorting by duration (NULLS LAST) and cursor already reached the null-duration tail,
    // all LLM rows (which have non-null duration_ms) have already been emitted.
    if (sort === "duration" && qOpts.cursor && qOpts.cursor.durationMs === null) return [];
    for (const chunkOnlyKey of ["jobId", "stepId", "machineId"]) {
      const inc = filter.include.get(chunkOnlyKey);
      if (inc && inc.size > 0) return [];
    }

    const where: string[] = [];
    const params: unknown[] = [];
    if (!pushScopeClause(where, params, scopeCtx, "run_id", "campaign_id", false)) return [];

    // Push derived LogLevel filters down to SQL so multi-value `level:error,warn` stays accurate
    // even when thousands of `info` LLM rows sit ahead of errors.
    const llmLevelSql: Readonly<Record<string, string>> = {
      error:
        "(http_status IS NULL OR http_status >= 500 OR (http_status <> 429 AND error_message IS NOT NULL))",
      warn: "(http_status = 429 OR (http_status >= 400 AND http_status < 500 AND error_message IS NULL))",
      info: "(http_status IS NOT NULL AND http_status < 400 AND error_message IS NULL)",
      debug: "(FALSE)",
    };
    if (filter.levels && filter.levels.size > 0) {
      const parts: string[] = [];
      for (const lvl of filter.levels) {
        const expr = llmLevelSql[lvl];
        if (expr) parts.push(expr);
      }
      if (parts.length === 0) return [];
      where.push(`(${parts.join(" OR ")})`);
    }
    const excLevels = filter.exclude.get("level");
    if (excLevels && excLevels.size > 0) {
      for (const lvl of excLevels) {
        const expr = llmLevelSql[lvl];
        if (expr && expr !== "(FALSE)") where.push(`NOT ${expr}`);
      }
    }

    pushDimSql(where, params, "run_id", filter.include.get("runId"), filter.exclude.get("runId"));
    pushDimSql(
      where,
      params,
      "campaign_id",
      filter.include.get("campaignId"),
      filter.exclude.get("campaignId"),
    );
    pushDimSql(
      where,
      params,
      "attempt_id",
      filter.include.get("attemptId"),
      filter.exclude.get("attemptId"),
    );
    pushDimSql(
      where,
      params,
      "lane_id",
      filter.include.get("laneId"),
      filter.exclude.get("laneId"),
    );
    pushDimSql(
      where,
      params,
      "model_id",
      filter.include.get("modelId"),
      filter.exclude.get("modelId"),
    );
    pushDimSql(
      where,
      params,
      "provider_id",
      filter.include.get("providerId"),
      filter.exclude.get("providerId"),
    );
    pushDimSql(
      where,
      params,
      "request_id",
      filter.include.get("requestId"),
      filter.exclude.get("requestId"),
    );
    pushDimSql(where, params, "role", filter.include.get("role"), filter.exclude.get("role"));

    if (filter.fromMs !== undefined) {
      const p = params.push(filter.fromMs);
      where.push(`started_at_ms >= $${p}::bigint`);
    }
    if (filter.toMs !== undefined) {
      const p = params.push(filter.toMs);
      where.push(`started_at_ms <= $${p}::bigint`);
    }
    if (qOpts.cursor) {
      if (sort === "duration" && typeof qOpts.cursor.durationMs === "number") {
        const pDur = params.push(qOpts.cursor.durationMs);
        where.push(
          qOpts.order === "asc" ? `duration_ms >= $${pDur}::int` : `duration_ms <= $${pDur}::int`,
        );
      } else if (
        sort === "time" &&
        filter.sources.size === 1 &&
        qOpts.cursor.id.startsWith("llm:")
      ) {
        const curReqId = qOpts.cursor.id.slice(4);
        const pAt = params.push(qOpts.cursor.atMs);
        const pSeq = params.push(qOpts.cursor.seq);
        const pId = params.push(curReqId);
        if (qOpts.order === "asc") {
          where.push(
            `(started_at_ms > $${pAt}::bigint OR (started_at_ms = $${pAt}::bigint AND (retry_attempt > $${pSeq}::int OR (retry_attempt = $${pSeq}::int AND request_id > $${pId}))))`,
          );
        } else {
          where.push(
            `(started_at_ms < $${pAt}::bigint OR (started_at_ms = $${pAt}::bigint AND (retry_attempt < $${pSeq}::int OR (retry_attempt = $${pSeq}::int AND request_id < $${pId}))))`,
          );
        }
      } else {
        const p = params.push(qOpts.cursor.atMs);
        where.push(
          qOpts.order === "asc"
            ? `started_at_ms >= $${p}::bigint`
            : `started_at_ms <= $${p}::bigint`,
        );
      }
    }
    for (const t of filter.terms) {
      const p = params.push(`%${escapeLike(t)}%`);
      where.push(
        `CONCAT_WS(' ', role, model_id, provider_id, COALESCE('HTTP ' || http_status::text, 'ERR'), request_id, session_id, stop_reason, error_message) ILIKE $${p} ESCAPE '\\'`,
      );
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql =
      sort === "duration"
        ? qOpts.order === "asc"
          ? "duration_ms ASC NULLS LAST, started_at_ms ASC, request_id ASC"
          : "duration_ms DESC NULLS LAST, started_at_ms DESC, request_id DESC"
        : qOpts.order === "asc"
          ? "started_at_ms ASC, request_id ASC"
          : "started_at_ms DESC, request_id DESC";
    const fetchCap = Math.min(50_000, Math.max(qOpts.limit * 4, 250));
    const pLim = params.push(fetchCap);
    const selectCols =
      qOpts.includeContentPreview === true && qOpts.allowPreview === true
        ? `${LLM_SUMMARY_COLUMNS}, request_body, response_body`
        : LLM_SUMMARY_COLUMNS;

    const rows = await qSql<LlmRow>(
      sql,
      `SELECT ${selectCols} FROM thermite_llm_requests ${whereSql} ORDER BY ${orderSql} LIMIT $${pLim}`,
      params,
    );

    const modelSubscriptionCostWithApiPricing = isSubCostModeled();
    const previewOpts = {
      ...(qOpts.includeContentPreview === true
        ? { includeContentPreview: true, allowPreview: qOpts.allowPreview === true }
        : {}),
      modelSubscriptionCostWithApiPricing,
    };
    const out: LogEntry[] = [];
    for (const r of rows) {
      const entry = llmRowToLogEntry(r, previewOpts);
      const statusStr = r.http_status !== null ? String(r.http_status) : "error";
      const llmSearchText = `${entry.message} ${r.request_id} ${r.session_id}`;
      if (!matchesText(llmSearchText, filter.lowerTerms, filter.excludedTerms)) continue;
      if (
        !matchesFilterPostSql({ ...entry, message: llmSearchText }, filter, {
          role: r.role,
          status: statusStr,
        })
      ) {
        continue;
      }
      if (qOpts.cursor && compareEntries(qOpts.cursor, entry, sort, qOpts.order) >= 0) continue;
      out.push(entry);
    }
    return out;
  }

  async function fetchEventEntries(
    filter: NormalizedFilter,
    scopeCtx: TelemetryScopeContext,
    qOpts: { order: "desc" | "asc"; limit: number; cursor: SortKey | null },
  ): Promise<LogEntry[]> {
    if (!filter.sources.has("domain_event")) return [];
    if (!matchesDim("event", filter.streams ?? undefined, filter.exclude.get("stream"))) {
      return [];
    }
    for (const llmOnlyKey of ["requestId", "role", "status"]) {
      const inc = filter.include.get(llmOnlyKey);
      if (inc && inc.size > 0) return [];
    }

    const where: string[] = [];
    const params: unknown[] = [];
    const campExpr = "COALESCE(r.data->>'campaignId', e.payload->>'campaignId')";
    if (!pushScopeClause(where, params, scopeCtx, "e.run_id", campExpr, true)) return [];

    pushDimSql(where, params, "e.run_id", filter.include.get("runId"), filter.exclude.get("runId"));
    pushDimSql(
      where,
      params,
      campExpr,
      filter.include.get("campaignId"),
      filter.exclude.get("campaignId"),
    );
    pushDimSql(
      where,
      params,
      "e.machine_id",
      filter.include.get("machineId"),
      filter.exclude.get("machineId"),
    );

    if (filter.fromMs !== undefined) {
      const p = params.push(filter.fromMs);
      where.push(`e.at >= $${p}::bigint`);
    }
    if (filter.toMs !== undefined) {
      const p = params.push(filter.toMs);
      where.push(`e.at <= $${p}::bigint`);
    }
    if (qOpts.cursor) {
      const p = params.push(qOpts.cursor.atMs);
      where.push(qOpts.order === "asc" ? `e.at >= $${p}::bigint` : `e.at <= $${p}::bigint`);
    }
    for (const t of filter.terms) {
      const p = params.push(`%${escapeLike(t)}%`);
      where.push(`(e.type ILIKE $${p} ESCAPE '\\' OR e.payload::text ILIKE $${p} ESCAPE '\\')`);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = qOpts.order === "asc" ? "e.at ASC, e.seq ASC" : "e.at DESC, e.seq DESC";
    const fetchCap = Math.min(2_000, Math.max(qOpts.limit * 4, 250));
    const pLim = params.push(fetchCap);

    const rows = await qSql<EventRow>(
      sql,
      `SELECT e.seq, e.at, e.type, e.run_id, e.machine_id, ${campExpr} AS campaign_id, e.payload
       FROM thermite_events e
       LEFT JOIN thermite_projections r ON r.table_name = 'runs' AND r.id = e.run_id
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT $${pLim}`,
      params,
    );

    const out: LogEntry[] = [];
    for (const r of rows) {
      const entry = eventRowToLogEntry(r);
      const searchHaystack = `${entry.message} ${JSON.stringify(asRecord(r.payload))}`;
      if (!matchesText(searchHaystack, filter.lowerTerms, [])) continue;
      if (!matchesText(entry.message, [], filter.excludedTerms)) continue;
      if (
        !matchesFilterPostSql(
          { ...entry, message: searchHaystack },
          { ...filter, excludedTerms: [] },
        )
      ) {
        continue;
      }
      if (qOpts.cursor && compareOrder(qOpts.cursor, entry, qOpts.order) >= 0) continue;
      out.push(entry);
    }
    return out;
  }

  async function fetchAuditEntries(
    filter: NormalizedFilter,
    scopeCtx: TelemetryScopeContext,
    qOpts: { order: "desc" | "asc"; limit: number; cursor: SortKey | null },
  ): Promise<LogEntry[]> {
    // Strictly gated on unscoped allowAudit === true.
    if (!scopeCtx.unrestricted || !scopeCtx.allowAudit) return [];
    if (!filter.sources.has("system_log")) return [];
    if (!matchesDim("audit", filter.streams ?? undefined, filter.exclude.get("stream"))) {
      return [];
    }
    // Audit rows carry null for all run/attempt/job/step/machine/model/provider fields.
    for (const nonAuditKey of [
      "runId",
      "campaignId",
      "attemptId",
      "jobId",
      "stepId",
      "machineId",
      "laneId",
      "modelId",
      "providerId",
      "requestId",
      "role",
      "status",
    ]) {
      const inc = filter.include.get(nonAuditKey);
      if (inc && inc.size > 0) return [];
    }

    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.fromMs !== undefined) {
      const p = params.push(new Date(filter.fromMs).toISOString());
      where.push(`at >= $${p}::timestamptz`);
    }
    if (filter.toMs !== undefined) {
      const p = params.push(new Date(filter.toMs).toISOString());
      where.push(`at <= $${p}::timestamptz`);
    }
    if (qOpts.cursor) {
      const p = params.push(new Date(qOpts.cursor.atMs).toISOString());
      where.push(qOpts.order === "asc" ? `at >= $${p}::timestamptz` : `at <= $${p}::timestamptz`);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = qOpts.order === "asc" ? "at ASC, id ASC" : "at DESC, id DESC";
    const fetchCap = Math.min(2_000, Math.max(qOpts.limit * 4, 250));
    const pLim = params.push(fetchCap);

    const rows = await qSql<AuditRow>(
      sql,
      `SELECT id, (FLOOR(EXTRACT(EPOCH FROM at) * 1000))::BIGINT AS at_ms,
              action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope
       FROM thermite_audit
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT $${pLim}`,
      params,
    );

    const out: LogEntry[] = [];
    for (const r of rows) {
      const entry = auditRowToLogEntry(r);
      if (!matchesFilterPostSql(entry, filter)) continue;
      if (qOpts.cursor && compareOrder(qOpts.cursor, entry, qOpts.order) >= 0) continue;
      out.push(entry);
    }
    return out;
  }

  async function queryLogs(
    input: LogsQueryInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<LogsQueryOutput> {
    const settings = getSettings();
    const order = input.order ?? "desc";
    const sort: LogSort = input.sort ?? "time";
    const includeContentPreview = input.includeContentPreview === true;
    const allowPreview =
      includeContentPreview &&
      settings.captureLlmPayloads !== "metadata_only" &&
      scopeCtx.viaWebPairing !== true;
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
    const buckets = Math.max(6, Math.min(60, Math.floor(input.buckets ?? 24)));
    const cursor = decodeLogCursor(input.cursor, sort);
    const filter = normalizeFilter(input, scopeCtx);

    if (filter.impossible) {
      return {
        entries: [],
        nextCursor: null,
        totalMatched: 0,
        ...(input.includeHistogram
          ? { histogram: buildHistogramFromPoints([], filter.fromMs, filter.toMs, buckets, now()) }
          : {}),
        retentionDays: settings.logRetentionDays,
        maxJobLogBytes: settings.maxJobLogBytes,
        backend: "pg",
      };
    }

    const chunkLimit =
      filter.terms.length > 0 || filter.excludedTerms.length > 0
        ? Math.max((limit + 1) * 4, 500)
        : Math.max(limit + 1, 200);

    // Non-duration sources (chunks, events, audit) sort after LLM rows (`NULLS LAST`) when
    // `sort === "duration"`; apply their time cursor only once pagination enters the null-duration tail.
    const nonDurationCursor =
      sort === "duration" && cursor && cursor.durationMs !== null ? null : cursor;

    const [chunkRows, llmEntries, eventEntries, auditEntries] = await Promise.all([
      fetchChunkRows(filter, scopeCtx, { order, chunkLimit, cursor: nonDurationCursor }),
      fetchLlmEntries(filter, scopeCtx, {
        order,
        sort,
        limit: limit + 1,
        cursor,
        includeContentPreview,
        allowPreview,
      }),
      fetchEventEntries(filter, scopeCtx, { order, limit: limit + 1, cursor: nonDurationCursor }),
      fetchAuditEntries(filter, scopeCtx, { order, limit: limit + 1, cursor: nonDurationCursor }),
    ]);

    const truncatedMap = new Map<
      string,
      {
        streamId: string;
        jobId: string | null;
        keptBytes: number;
        droppedBytes: number;
        retainedUntilMs: number;
      }
    >();

    const chunkEntries: LogEntry[] = [];
    for (const chunk of chunkRows) {
      if (chunk.stream_truncated && !truncatedMap.has(chunk.stream_id)) {
        truncatedMap.set(chunk.stream_id, {
          streamId: chunk.stream_id,
          jobId: chunk.job_id ?? null,
          keptBytes: num(chunk.kept_bytes),
          droppedBytes: num(chunk.dropped_bytes),
          retainedUntilMs: num(chunk.retained_until_ms),
        });
      }
      const exploded = explodeChunkLines(chunk);
      for (const entry of exploded) {
        if (filter.fromMs !== undefined && entry.atMs < filter.fromMs) continue;
        if (filter.toMs !== undefined && entry.atMs > filter.toMs) continue;
        if (!matchesText(entry.message, filter.lowerTerms, filter.excludedTerms)) continue;
        if (nonDurationCursor && compareOrder(nonDurationCursor, entry, order) >= 0) continue;
        chunkEntries.push(entry);
      }
    }

    const combined = [...chunkEntries, ...llmEntries, ...eventEntries, ...auditEntries];
    combined.sort((a, b) => compareEntries(a, b, sort, order));

    const hasMore = combined.length > limit;
    const page = hasMore ? combined.slice(0, limit) : combined;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            ...(sort === "duration"
              ? { sort: "duration", durationMs: last.durationMs ?? null }
              : {}),
            atMs: last.atMs,
            seq: last.seq,
            id: last.id,
          })
        : null;

    const histogram = input.includeHistogram
      ? buildHistogramFromPoints(
          combined.map((e) => ({ atMs: e.atMs, level: e.level, stream: e.stream, count: 1 })),
          filter.fromMs,
          filter.toMs,
          buckets,
          now(),
        )
      : undefined;

    const truncatedStreams = [...truncatedMap.values()];

    return {
      entries: page,
      nextCursor,
      totalMatched: combined.length,
      ...(truncatedStreams.length > 0 ? { truncatedStreams } : {}),
      ...(histogram !== undefined ? { histogram } : {}),
      retentionDays: settings.logRetentionDays,
      maxJobLogBytes: settings.maxJobLogBytes,
      backend: "pg",
    };
  }

  async function queryFacets(
    input: LogsFacetsInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<LogsFacetsOutput> {
    const buckets = Math.max(6, Math.min(60, Math.floor(input.buckets ?? 24)));
    const topN = Math.max(1, Math.min(50, Math.floor(input.topN ?? 12)));
    const filter = normalizeFilter(input, scopeCtx);

    const emptyOut = (): LogsFacetsOutput => ({
      totalMatched: 0,
      facets: {
        source: [],
        stream: [],
        level: [],
        runId: [],
        attemptId: [],
        modelId: [],
        providerId: [],
        stepId: [],
        machineId: [],
        outcome: [],
      },
      histogram: buildHistogramFromPoints([], filter.fromMs, filter.toMs, buckets, now()),
    });

    if (filter.impossible) return emptyOut();

    const maps = {
      source: new Map<string, number>(),
      stream: new Map<string, number>(),
      level: new Map<string, number>(),
      runId: new Map<string, number>(),
      attemptId: new Map<string, number>(),
      modelId: new Map<string, number>(),
      providerId: new Map<string, number>(),
      stepId: new Map<string, number>(),
      machineId: new Map<string, number>(),
      outcome: new Map<string, number>(),
    };
    const histPoints: LogHistogramPoint[] = [];
    let totalMatched = 0;

    const recordEntry = (e: LogEntry, weight = 1) => {
      totalMatched += weight;
      incMap(maps.source, e.source, weight);
      incMap(maps.stream, e.stream, weight);
      incMap(maps.level, e.level, weight);
      incMap(maps.runId, e.runId, weight);
      incMap(maps.attemptId, e.attemptId, weight);
      incMap(maps.modelId, e.modelId, weight);
      incMap(maps.providerId, e.providerId, weight);
      incMap(maps.stepId, e.stepId, weight);
      incMap(maps.machineId, e.machineId, weight);
      incMap(maps.outcome, e.outcome, weight);
      histPoints.push({ atMs: e.atMs, level: e.level, stream: e.stream, count: weight });
    };

    const hasTextFilter = filter.terms.length > 0 || filter.excludedTerms.length > 0;

    // 1. Chunk-backed sources: fast metadata-only scan when no text filter; line-filtered when text filter active.
    const chunkTask = (async () => {
      if (!hasTextFilter) {
        const cw = buildChunkWhere(filter, scopeCtx, { textMode: "none" });
        if (!cw.active) return;
        const rows = await qSql<{
          source: string;
          stream: string;
          level: string;
          run_id: string | null;
          attempt_id: string | null;
          step_id: string | null;
          machine_id: string | null;
          outcome: string | null;
          start_ms: string | number;
          end_ms: string | number;
          line_count: string | number;
        }>(
          sql,
          `SELECT c.source, c.stream, c.level, c.run_id, c.attempt_id, c.step_id, c.machine_id,
                  s.outcome, c.start_ms, c.end_ms, c.line_count
           FROM thermite_log_chunks c
           JOIN thermite_log_streams s ON s.id = c.stream_id
           WHERE ${cw.whereSql}`,
          cw.params,
        );
        for (const r of rows) {
          const weight = Math.max(1, num(r.line_count));
          const midMs = Math.round((num(r.start_ms) + num(r.end_ms)) / 2);
          const atMs = Math.min(filter.toMs ?? midMs, Math.max(filter.fromMs ?? midMs, midMs));
          totalMatched += weight;
          incMap(maps.source, r.source, weight);
          incMap(maps.stream, r.stream, weight);
          incMap(maps.level, r.level, weight);
          incMap(maps.runId, r.run_id, weight);
          incMap(maps.attemptId, r.attempt_id, weight);
          incMap(maps.stepId, r.step_id, weight);
          incMap(maps.machineId, r.machine_id, weight);
          incMap(maps.outcome, r.outcome, weight);
          histPoints.push({
            atMs,
            level: r.level as LogLevel,
            stream: r.stream as LogStream,
            count: weight,
          });
        }
      } else {
        const chunkRows = await fetchChunkRows(filter, scopeCtx, {
          order: "desc",
          chunkLimit: 2_000,
          cursor: null,
        });
        for (const chunk of chunkRows) {
          for (const entry of explodeChunkLines(chunk)) {
            if (filter.fromMs !== undefined && entry.atMs < filter.fromMs) continue;
            if (filter.toMs !== undefined && entry.atMs > filter.toMs) continue;
            if (!matchesText(entry.message, filter.lowerTerms, filter.excludedTerms)) continue;
            recordEntry(entry, 1);
          }
        }
      }
    })();

    const [_, llmEntries, eventEntries, auditEntries] = await Promise.all([
      chunkTask,
      fetchLlmEntries(filter, scopeCtx, { order: "desc", limit: 12_500, cursor: null }),
      fetchEventEntries(filter, scopeCtx, { order: "desc", limit: 2_500, cursor: null }),
      fetchAuditEntries(filter, scopeCtx, { order: "desc", limit: 2_500, cursor: null }),
    ]);

    for (const e of llmEntries) recordEntry(e, 1);
    for (const e of eventEntries) recordEntry(e, 1);
    for (const e of auditEntries) recordEntry(e, 1);

    return {
      totalMatched,
      facets: {
        source: topFacetBuckets(maps.source, topN),
        stream: topFacetBuckets(maps.stream, topN),
        level: topFacetBuckets(maps.level, topN),
        runId: topFacetBuckets(maps.runId, topN),
        attemptId: topFacetBuckets(maps.attemptId, topN),
        modelId: topFacetBuckets(maps.modelId, topN),
        providerId: topFacetBuckets(maps.providerId, topN),
        stepId: topFacetBuckets(maps.stepId, topN),
        machineId: topFacetBuckets(maps.machineId, topN),
        outcome: topFacetBuckets(maps.outcome, topN),
      },
      histogram: buildHistogramFromPoints(histPoints, filter.fromMs, filter.toMs, buckets, now()),
    };
  }

  async function getLogContext(
    input: LogsContextInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<ScopedLookupResult<LogsContextOutput>> {
    const before = Math.max(0, Math.min(200, Math.floor(input.before ?? 20)));
    const after = Math.max(0, Math.min(200, Math.floor(input.after ?? 20)));
    const entryId = input.entryId;

    // 1. Chunk line target: "chunk:<chunkId>:<lineOffset>"
    const chunkMatch = /^chunk:(\d+):(\d+)$/.exec(entryId);
    if (chunkMatch?.[1] && chunkMatch[2]) {
      const targetChunkId = Number(chunkMatch[1]);
      const lineOffset = Number(chunkMatch[2]);
      const rows = await qSql<ChunkRow>(sql, `${CHUNK_SELECT_SQL} WHERE c.id = $1::bigint`, [
        targetChunkId,
      ]);
      const targetChunk = rows[0];
      if (!targetChunk) return { status: "not_found" };
      if (
        !isRowAuthorized(scopeCtx, {
          runId: targetChunk.run_id,
          campaignId: targetChunk.campaign_id,
          source: targetChunk.source,
        })
      ) {
        return { status: "forbidden" };
      }

      const targetExploded = explodeChunkLines(targetChunk);
      if (lineOffset < 0 || lineOffset >= targetExploded.length) {
        return { status: "not_found" };
      }
      const targetMeta = asRecord(targetChunk.meta);
      const isTargetMarker = targetMeta.synthetic === "truncation_marker";
      const minSeq = Math.max(
        1,
        (isTargetMarker ? num(targetChunk.seq_start) : num(targetChunk.seq_start) + lineOffset) -
          before,
      );
      const maxSeq =
        (isTargetMarker ? num(targetChunk.seq_end) : num(targetChunk.seq_start) + lineOffset) +
        after;

      const nearbyChunks = await qSql<ChunkRow>(
        sql,
        `${CHUNK_SELECT_SQL}
         WHERE c.stream_id = $1
           AND c.seq_end >= $2::bigint
           AND c.seq_start <= $3::bigint
         ORDER BY c.seq_start ASC, c.id ASC`,
        [targetChunk.stream_id, minSeq, maxSeq],
      );

      const lines: (LogEntry & { isTarget: boolean })[] = [];
      for (const ch of nearbyChunks) {
        const chMeta = asRecord(ch.meta);
        const isMarker = chMeta.synthetic === "truncation_marker";
        const exploded = explodeChunkLines(ch);
        for (let i = 0; i < exploded.length; i += 1) {
          const item = exploded[i];
          if (!item) continue;
          const inWindow = isMarker || (item.seq >= minSeq && item.seq <= maxSeq);
          if (!inWindow) continue;
          lines.push({
            ...item,
            isTarget: num(ch.id) === targetChunkId && i === lineOffset,
          });
        }
      }

      return {
        status: "ok",
        data: {
          targetId: entryId,
          streamId: targetChunk.stream_id,
          truncated: Boolean(targetChunk.stream_truncated),
          droppedBytes: num(targetChunk.dropped_bytes),
          retainedUntilMs: num(targetChunk.retained_until_ms),
          lines,
        },
      };
    }

    // 2. Domain event target: "ev:<seq>"
    const evMatch = /^ev:(\d+)$/.exec(entryId);
    if (evMatch?.[1]) {
      const targetSeq = Number(evMatch[1]);
      const campExpr = "COALESCE(r.data->>'campaignId', e.payload->>'campaignId')";
      const rows = await qSql<EventRow>(
        sql,
        `SELECT e.seq, e.at, e.type, e.run_id, e.machine_id, ${campExpr} AS campaign_id, e.payload
         FROM thermite_events e
         LEFT JOIN thermite_projections r ON r.table_name = 'runs' AND r.id = e.run_id
         WHERE e.seq = $1::bigint`,
        [targetSeq],
      );
      const target = rows[0];
      if (!target) return { status: "not_found" };
      if (
        !isRowAuthorized(scopeCtx, {
          runId: target.run_id,
          campaignId: target.campaign_id,
          source: "domain_event",
        })
      ) {
        return { status: "forbidden" };
      }

      const fetchNeighbors = async (dir: "before" | "after", lim: number): Promise<EventRow[]> => {
        if (lim <= 0) return [];
        const where: string[] = [];
        const params: unknown[] = [];
        if (target.run_id) {
          const p = params.push(target.run_id);
          where.push(`e.run_id = $${p}`);
        } else if (!pushScopeClause(where, params, scopeCtx, "e.run_id", campExpr, true)) {
          return [];
        }
        const pSeq = params.push(targetSeq);
        where.push(dir === "before" ? `e.seq < $${pSeq}::bigint` : `e.seq > $${pSeq}::bigint`);
        const pLim = params.push(lim);
        const ord = dir === "before" ? "e.seq DESC" : "e.seq ASC";
        const res = await qSql<EventRow>(
          sql,
          `SELECT e.seq, e.at, e.type, e.run_id, e.machine_id, ${campExpr} AS campaign_id, e.payload
           FROM thermite_events e
           LEFT JOIN thermite_projections r ON r.table_name = 'runs' AND r.id = e.run_id
           WHERE ${where.join(" AND ")}
           ORDER BY ${ord}
           LIMIT $${pLim}`,
          params,
        );
        return dir === "before" ? res.reverse() : res;
      };

      const [prevRows, nextRows] = await Promise.all([
        fetchNeighbors("before", before),
        fetchNeighbors("after", after),
      ]);
      const lines: (LogEntry & { isTarget: boolean })[] = [
        ...prevRows.map((r) => ({ ...eventRowToLogEntry(r), isTarget: false })),
        { ...eventRowToLogEntry(target), isTarget: true },
        ...nextRows.map((r) => ({ ...eventRowToLogEntry(r), isTarget: false })),
      ];

      return {
        status: "ok",
        data: {
          targetId: entryId,
          streamId: target.run_id ? `events:${target.run_id}` : "events:global",
          truncated: false,
          droppedBytes: 0,
          retainedUntilMs: null,
          lines,
        },
      };
    }

    // 3. LLM request target: "llm:<requestId>"
    const llmMatch = /^llm:(.+)$/.exec(entryId);
    if (llmMatch?.[1]) {
      const requestId = llmMatch[1];
      const rows = await qSql<LlmRow>(
        sql,
        `SELECT ${LLM_SUMMARY_COLUMNS}, retained_until_ms FROM thermite_llm_requests WHERE request_id = $1`,
        [requestId],
      );
      const target = rows[0];
      if (!target) return { status: "not_found" };
      if (
        !isRowAuthorized(scopeCtx, {
          runId: target.run_id,
          campaignId: target.campaign_id,
          source: "llm_request",
        })
      ) {
        return { status: "forbidden" };
      }

      const targetAt = num(target.started_at_ms);
      const [prevRows, nextRows] = await Promise.all([
        before > 0
          ? qSql<LlmRow>(
              sql,
              `SELECT ${LLM_SUMMARY_COLUMNS} FROM thermite_llm_requests
               WHERE run_id = $1
                 AND (started_at_ms < $2::bigint OR (started_at_ms = $2::bigint AND request_id < $3))
               ORDER BY started_at_ms DESC, request_id DESC
               LIMIT $4`,
              [target.run_id, targetAt, target.request_id, before],
            ).then((r) => r.reverse())
          : Promise.resolve<LlmRow[]>([]),
        after > 0
          ? qSql<LlmRow>(
              sql,
              `SELECT ${LLM_SUMMARY_COLUMNS} FROM thermite_llm_requests
               WHERE run_id = $1
                 AND (started_at_ms > $2::bigint OR (started_at_ms = $2::bigint AND request_id > $3))
               ORDER BY started_at_ms ASC, request_id ASC
               LIMIT $4`,
              [target.run_id, targetAt, target.request_id, after],
            )
          : Promise.resolve<LlmRow[]>([]),
      ]);

      const pricingOpt = { modelSubscriptionCostWithApiPricing: isSubCostModeled() };
      const lines: (LogEntry & { isTarget: boolean })[] = [
        ...prevRows.map((r) => ({ ...llmRowToLogEntry(r, pricingOpt), isTarget: false })),
        { ...llmRowToLogEntry(target, pricingOpt), isTarget: true },
        ...nextRows.map((r) => ({ ...llmRowToLogEntry(r, pricingOpt), isTarget: false })),
      ];

      return {
        status: "ok",
        data: {
          targetId: entryId,
          streamId: `llm:${target.run_id}`,
          truncated: Boolean(target.request_truncated || target.response_truncated),
          droppedBytes: 0,
          retainedUntilMs:
            target.retained_until_ms !== undefined ? num(target.retained_until_ms) : null,
          lines,
        },
      };
    }

    // 4. Audit target: "aud:<id>" (strictly unscoped allowAudit only)
    const audMatch = /^aud:(\d+)$/.exec(entryId);
    if (audMatch?.[1]) {
      if (!scopeCtx.unrestricted || !scopeCtx.allowAudit) {
        return { status: "forbidden" };
      }
      const targetId = Number(audMatch[1]);
      const rows = await qSql<AuditRow>(
        sql,
        `SELECT id, (FLOOR(EXTRACT(EPOCH FROM at) * 1000))::BIGINT AS at_ms,
                action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope
         FROM thermite_audit WHERE id = $1::bigint`,
        [targetId],
      );
      const target = rows[0];
      if (!target) return { status: "not_found" };

      const [prevRows, nextRows] = await Promise.all([
        before > 0
          ? qSql<AuditRow>(
              sql,
              `SELECT id, (FLOOR(EXTRACT(EPOCH FROM at) * 1000))::BIGINT AS at_ms,
                      action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope
               FROM thermite_audit WHERE id < $1::bigint ORDER BY id DESC LIMIT $2`,
              [targetId, before],
            ).then((r) => r.reverse())
          : Promise.resolve<AuditRow[]>([]),
        after > 0
          ? qSql<AuditRow>(
              sql,
              `SELECT id, (FLOOR(EXTRACT(EPOCH FROM at) * 1000))::BIGINT AS at_ms,
                      action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope
               FROM thermite_audit WHERE id > $1::bigint ORDER BY id ASC LIMIT $2`,
              [targetId, after],
            )
          : Promise.resolve<AuditRow[]>([]),
      ]);

      return {
        status: "ok",
        data: {
          targetId: entryId,
          streamId: "audit:global",
          truncated: false,
          droppedBytes: 0,
          retainedUntilMs: null,
          lines: [
            ...prevRows.map((r) => ({ ...auditRowToLogEntry(r), isTarget: false })),
            { ...auditRowToLogEntry(target), isTarget: true },
            ...nextRows.map((r) => ({ ...auditRowToLogEntry(r), isTarget: false })),
          ],
        },
      };
    }

    return { status: "not_found" };
  }

  async function getAttemptLogs(
    input: AttemptsLogsInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<AttemptsLogsOutput> {
    const settings = getSettings();
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 200)));
    const tailLines =
      input.tailLines !== undefined
        ? Math.max(1, Math.min(1000, Math.floor(input.tailLines)))
        : undefined;
    const cursor = decodeLogCursor(input.cursor);

    const allowedSources: LogSource[] = input.includeAgentTrace
      ? ["attempt_log", "prepare_log", "agent_trace"]
      : ["attempt_log", "prepare_log"];

    if (isEmptyScope(scopeCtx)) {
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        streams: [],
        entries: [],
        nextCursor: null,
        retentionDays: settings.logRetentionDays,
        maxJobLogBytes: settings.maxJobLogBytes,
      };
    }

    // 1. Streams metadata for this attempt.
    const sWhere: string[] = [];
    const sParams: unknown[] = [];
    pushScopeClause(sWhere, sParams, scopeCtx, "run_id", "campaign_id", true);
    sWhere.push(`run_id = $${sParams.push(input.runId)}`);
    sWhere.push(`attempt_id = $${sParams.push(input.attemptId)}`);
    sWhere.push(`source = ANY($${sParams.push(allowedSources)}::text[])`);
    if (input.jobId) sWhere.push(`job_id = $${sParams.push(input.jobId)}`);

    const streamRows = await qSql<{
      id: string;
      job_id: string | null;
      source: string;
      machine_id: string | null;
      outcome: string | null;
      line_count: string | number;
      total_bytes: string | number;
      kept_bytes: string | number;
      dropped_bytes: string | number;
      truncated: boolean;
      retained_until_ms: string | number;
    }>(
      sql,
      `SELECT id, job_id, source, machine_id, outcome, line_count, total_bytes,
              kept_bytes, dropped_bytes, truncated, retained_until_ms
       FROM thermite_log_streams
       WHERE ${sWhere.join(" AND ")}
       ORDER BY started_at_ms ASC, id ASC`,
      sParams,
    );

    const streams = streamRows.map((s) => ({
      streamId: s.id,
      jobId: s.job_id ?? null,
      source: s.source as LogSource,
      machineId: s.machine_id ?? null,
      outcome: s.outcome ?? null,
      lineCount: num(s.line_count),
      totalBytes: num(s.total_bytes),
      keptBytes: num(s.kept_bytes),
      droppedBytes: num(s.dropped_bytes),
      truncated: Boolean(s.truncated),
      retainedUntilMs: num(s.retained_until_ms),
    }));

    // 2. Chunk entries for this attempt.
    const cWhere: string[] = [];
    const cParams: unknown[] = [];
    pushScopeClause(cWhere, cParams, scopeCtx, "c.run_id", "c.campaign_id", true);
    cWhere.push(`c.run_id = $${cParams.push(input.runId)}`);
    cWhere.push(`c.attempt_id = $${cParams.push(input.attemptId)}`);
    cWhere.push(`c.source = ANY($${cParams.push(allowedSources)}::text[])`);
    if (input.jobId) cWhere.push(`c.job_id = $${cParams.push(input.jobId)}`);
    if (input.stepId) cWhere.push(`c.step_id = $${cParams.push(input.stepId)}`);
    if (input.stream) cWhere.push(`c.stream = $${cParams.push(input.stream)}`);

    if (tailLines !== undefined && !cursor) {
      const pLim = cParams.push(Math.max(tailLines, 200));
      const descChunks = await qSql<ChunkRow>(
        sql,
        `${CHUNK_SELECT_SQL}
         WHERE ${cWhere.join(" AND ")}
         ORDER BY c.start_ms DESC, c.seq_end DESC, c.id DESC
         LIMIT $${pLim}`,
        cParams,
      );

      const collected: LogEntry[] = [];
      for (const ch of descChunks) {
        const exploded = explodeChunkLines(ch);
        for (let i = exploded.length - 1; i >= 0; i -= 1) {
          const ln = exploded[i];
          if (ln) collected.push(ln);
        }
        if (collected.length >= tailLines) break;
      }
      collected.sort((a, b) => compareOrder(a, b, "asc"));
      const entries =
        collected.length > tailLines ? collected.slice(collected.length - tailLines) : collected;

      return {
        runId: input.runId,
        attemptId: input.attemptId,
        streams,
        entries,
        nextCursor: null,
        retentionDays: settings.logRetentionDays,
        maxJobLogBytes: settings.maxJobLogBytes,
      };
    }

    if (cursor) {
      const p = cParams.push(cursor.atMs);
      cWhere.push(`c.end_ms >= $${p}::bigint`);
    }
    const pLim = cParams.push(Math.max(limit + 1, 200));
    const ascChunks = await qSql<ChunkRow>(
      sql,
      `${CHUNK_SELECT_SQL}
       WHERE ${cWhere.join(" AND ")}
       ORDER BY c.start_ms ASC, c.seq_start ASC, c.id ASC
       LIMIT $${pLim}`,
      cParams,
    );

    const all: LogEntry[] = [];
    for (const ch of ascChunks) {
      for (const ln of explodeChunkLines(ch)) {
        if (cursor && compareOrder(cursor, ln, "asc") >= 0) continue;
        all.push(ln);
      }
    }
    all.sort((a, b) => compareOrder(a, b, "asc"));

    const hasMore = all.length > limit;
    const entries = hasMore ? all.slice(0, limit) : all;
    const last = entries[entries.length - 1];
    const nextCursor =
      hasMore && last ? encodeCursor({ atMs: last.atMs, seq: last.seq, id: last.id }) : null;

    return {
      runId: input.runId,
      attemptId: input.attemptId,
      streams,
      entries,
      nextCursor,
      retentionDays: settings.logRetentionDays,
      maxJobLogBytes: settings.maxJobLogBytes,
    };
  }

  async function listLlmRequests(
    input: LlmRequestsListInput,
    scopeCtx: TelemetryScopeContext,
  ): Promise<LlmRequestsListOutput> {
    const settings = getSettings();
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const cursor = decodeLlmCursor(input.cursor);

    if (isEmptyScope(scopeCtx)) {
      return {
        requests: [],
        nextCursor: null,
        captureLlmPayloads: settings.captureLlmPayloads,
        maxLlmPayloadBytes: settings.maxLlmPayloadBytes,
      };
    }

    const where: string[] = [];
    const params: unknown[] = [];
    pushScopeClause(where, params, scopeCtx, "run_id", "campaign_id", false);

    if (input.runId) where.push(`run_id = $${params.push(input.runId)}`);
    if (input.campaignId) where.push(`campaign_id = $${params.push(input.campaignId)}`);
    if (input.attemptId) where.push(`attempt_id = $${params.push(input.attemptId)}`);
    if (input.laneId) where.push(`lane_id = $${params.push(input.laneId)}`);
    if (input.role) where.push(`role = $${params.push(input.role)}`);
    if (input.providerId) where.push(`provider_id = $${params.push(input.providerId)}`);
    if (input.modelId) where.push(`model_id = $${params.push(input.modelId)}`);
    if (input.httpStatus !== undefined) {
      where.push(`http_status = $${params.push(input.httpStatus)}::int`);
    }
    if (input.errorsOnly) {
      where.push(`(http_status IS NULL OR http_status >= 400 OR error_message IS NOT NULL)`);
    }
    if (input.fromMs !== undefined) {
      where.push(`started_at_ms >= $${params.push(input.fromMs)}::bigint`);
    }
    if (input.toMs !== undefined) {
      where.push(`started_at_ms <= $${params.push(input.toMs)}::bigint`);
    }
    if (cursor) {
      const pAt = params.push(cursor.startedAtMs);
      const pId = params.push(cursor.requestId);
      where.push(
        `(started_at_ms < $${pAt}::bigint OR (started_at_ms = $${pAt}::bigint AND request_id < $${pId}))`,
      );
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const pLim = params.push(limit + 1);

    // Strictly metadata-only columns (NEVER select request_body or response_body).
    const rows = await qSql<LlmRow>(
      sql,
      `SELECT ${LLM_SUMMARY_COLUMNS}
       FROM thermite_llm_requests
       ${whereSql}
       ORDER BY started_at_ms DESC, request_id DESC
       LIMIT $${pLim}`,
      params,
    );

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const modelSubCost = isSubCostModeled();
    const requests = slice.map((r) => mapLlmSummary(r, modelSubCost));
    const last = requests[requests.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({ startedAtMs: last.startedAtMs, requestId: last.requestId })
        : null;

    return {
      requests,
      nextCursor,
      captureLlmPayloads: settings.captureLlmPayloads,
      maxLlmPayloadBytes: settings.maxLlmPayloadBytes,
    };
  }

  async function getLlmRequest(
    requestId: string,
    scopeCtx: TelemetryScopeContext,
  ): Promise<ScopedLookupResult<LlmRequestsGetOutput>> {
    const rows = await qSql<LlmRow>(
      sql,
      `SELECT ${LLM_SUMMARY_COLUMNS}, request_body, response_body, retained_until_ms
       FROM thermite_llm_requests
       WHERE request_id = $1`,
      [requestId],
    );
    const row = rows[0];
    if (!row) return { status: "not_found" };

    if (
      !isRowAuthorized(scopeCtx, {
        runId: row.run_id,
        campaignId: row.campaign_id,
        source: "llm_request",
      })
    ) {
      return { status: "forbidden" };
    }

    const summary = mapLlmSummary(row, isSubCostModeled());
    return {
      status: "ok",
      data: {
        ...summary,
        requestBody: asNullableRecord(row.request_body),
        responseBody: asNullableRecord(row.response_body),
        retainedUntilMs: num(row.retained_until_ms),
      },
    };
  }

  return {
    queryLogs,
    queryFacets,
    getLogContext,
    getAttemptLogs,
    listLlmRequests,
    getLlmRequest,
  };
}
