import { type HistogramBucket, LOG_LEVELS, type LogLevel, type LogStream } from "./types.ts";

export type LogQueryChip = Readonly<{
  key: string;
  rawKey: string;
  value: string;
  negated: boolean;
}>;

export type ParsedLogQuery = Readonly<{
  raw: string;
  chips: readonly LogQueryChip[];
  include: readonly LogQueryChip[];
  exclude: readonly LogQueryChip[];
  terms: readonly string[];
  excludedTerms: readonly string[];
  freeText: string;
}>;

const KEY_ALIASES: Readonly<Record<string, string>> = {
  source: "source",
  stream: "stream",
  level: "level",
  run: "runId",
  runid: "runId",
  run_id: "runId",
  campaign: "campaignId",
  campaignid: "campaignId",
  campaign_id: "campaignId",
  attempt: "attemptId",
  attemptid: "attemptId",
  attempt_id: "attemptId",
  job: "jobId",
  jobid: "jobId",
  job_id: "jobId",
  step: "stepId",
  stepid: "stepId",
  step_id: "stepId",
  machine: "machineId",
  machineid: "machineId",
  machine_id: "machineId",
  lane: "laneId",
  laneid: "laneId",
  lane_id: "laneId",
  model: "modelId",
  modelid: "modelId",
  model_id: "modelId",
  provider: "providerId",
  providerid: "providerId",
  provider_id: "providerId",
  request: "requestId",
  requestid: "requestId",
  request_id: "requestId",
  outcome: "outcome",
  status: "status",
  role: "role",
};

const CHIP_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/;
const ALLOWED_LOG_LEVELS: ReadonlySet<string> = new Set<string>(LOG_LEVELS);

export function normalizeLogFilterKey(rawKey: string): string {
  const lower = rawKey.trim().toLowerCase();
  return KEY_ALIASES[lower] ?? lower;
}

/**
 * Splits a comma-separated `level:` filter value (e.g. `"error,warn"`) into deduplicated
 * allowlisted `LogLevel` values. Invalid tokens are rejected (no arbitrary boolean `OR`).
 */
export function parseLevelFilterValues(rawVal: string): LogLevel[] {
  const out: LogLevel[] = [];
  for (const part of rawVal.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (!normalized) continue;
    if (ALLOWED_LOG_LEVELS.has(normalized) && !out.includes(normalized as LogLevel)) {
      out.push(normalized as LogLevel);
    }
  }
  return out;
}

function unquote(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1).replaceAll(`\\${first}`, first).replaceAll("\\\\", "\\");
    }
  }
  return raw;
}

function readQuotedSegment(input: string, start: number): { value: string; next: number } {
  const quote = input[start];
  let i = start + 1;
  let out = "";
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      out += input[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === quote) {
      i += 1;
      break;
    }
    out += ch ?? "";
    i += 1;
  }
  return { value: out, next: i };
}

/**
 * Pure Sans-I/O query parser for Explorer log search bars.
 * Supports quoted phrases (`"CUDA error"`), `key:value`, `key:"quoted value"`,
 * `-key:value` / `-key:"quoted value"` exclusions, and negative free-text terms (`-heartbeat`),
 * without misparsing URLs (`https://...`), C++ symbols (`std::err`), or timestamps (`12:34:56`).
 */
export function parseLogQuery(q: string): ParsedLogQuery {
  const raw = q.replaceAll("\0", "");
  const chips: LogQueryChip[] = [];
  const include: LogQueryChip[] = [];
  const exclude: LogQueryChip[] = [];
  const terms: string[] = [];
  const excludedTerms: string[] = [];

  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i] ?? "")) i += 1;
    if (i >= n) break;

    // Standalone quoted phrase `"..."` or `'...'` or negated `-"..."` / `-'...'`
    if (
      raw[i] === '"' ||
      raw[i] === "'" ||
      (raw[i] === "-" && (raw[i + 1] === '"' || raw[i + 1] === "'"))
    ) {
      const negated = raw[i] === "-";
      const quoteStart = negated ? i + 1 : i;
      const { value, next } = readQuotedSegment(raw, quoteStart);
      i = next;
      const cleaned = value.trim();
      if (cleaned) {
        if (negated) excludedTerms.push(cleaned);
        else terms.push(cleaned);
      }
      continue;
    }

    // Scan token up to unquoted whitespace; keep `key:"quoted value"` together as one token.
    const start = i;
    let colonIdx = -1;
    while (i < n && !/\s/.test(raw[i] ?? "")) {
      const ch = raw[i];
      if (ch === ":" && colonIdx === -1) {
        colonIdx = i;
        const afterColon = raw[i + 1];
        if (afterColon === '"' || afterColon === "'") {
          const seg = readQuotedSegment(raw, i + 1);
          i = seg.next;
          break;
        }
      }
      i += 1;
    }

    const token = raw.slice(start, i);
    if (!token) continue;

    // Evaluate `[-]<key>:<value>` chip syntax while rejecting `://` URLs and `::` scopes.
    if (colonIdx > start) {
      const relColon = colonIdx - start;
      const negated = token.startsWith("-");
      const rawKeyPart = negated ? token.slice(1, relColon) : token.slice(0, relColon);
      const rawValPart = token.slice(relColon + 1);
      const isUrlOrScope = rawValPart.startsWith("//") || rawValPart.startsWith(":");
      if (!isUrlOrScope && CHIP_KEY_RE.test(rawKeyPart) && rawValPart.length > 0) {
        const val = unquote(rawValPart).trim();
        if (val) {
          const rawKey = rawKeyPart.toLowerCase();
          const key = normalizeLogFilterKey(rawKey);
          if (key === "level") {
            const levels = parseLevelFilterValues(val);
            if (levels.length > 0) {
              for (const lvl of levels) {
                const chip: LogQueryChip = { key, rawKey, value: lvl, negated };
                chips.push(chip);
                if (negated) exclude.push(chip);
                else include.push(chip);
              }
              continue;
            }
          } else {
            const chip: LogQueryChip = { key, rawKey, value: val, negated };
            chips.push(chip);
            if (negated) exclude.push(chip);
            else include.push(chip);
            continue;
          }
        }
      }
    }

    // Negative free-text term (`-heartbeat`), preserving CLI-like `--flag` tokens as positive terms.
    if (token.startsWith("-") && !token.startsWith("--") && token.length > 1) {
      const negVal = token.slice(1).trim();
      if (negVal) {
        excludedTerms.push(negVal);
        continue;
      }
    }

    terms.push(token);
  }

  return {
    raw,
    chips,
    include,
    exclude,
    terms,
    excludedTerms,
    freeText: terms.join(" "),
  };
}

export type ParsedExcludeSpec = Readonly<{
  key: string;
  rawKey: string;
  value: string;
}>;

/**
 * Parses a `LogsFilterBase.exclude` entry encoded as `"key:value"` (e.g. `"stream:stdout"`).
 */
export function parseExcludeSpec(spec: string): ParsedExcludeSpec | null {
  const idx = spec.indexOf(":");
  if (idx <= 0 || idx === spec.length - 1) return null;
  const rawKeyPart = spec.slice(0, idx).trim();
  const value = spec.slice(idx + 1).trim();
  if (!CHIP_KEY_RE.test(rawKeyPart) || !value) return null;
  const rawKey = rawKeyPart.toLowerCase();
  return { key: normalizeLogFilterKey(rawKey), rawKey, value };
}

export type LogHistogramPoint = Readonly<{
  atMs: number;
  level?: LogLevel;
  stream?: LogStream;
  count?: number;
}>;

export type BuildLogHistogramOptions = Readonly<{
  fromMs: number;
  toMs: number;
  buckets?: number;
}>;

const DEFAULT_HISTOGRAM_BUCKETS = 24;
const MIN_HISTOGRAM_BUCKETS = 1;
const MAX_HISTOGRAM_BUCKETS = 240;

/**
 * Pure Sans-I/O histogram bucketer producing contiguous integer `[startMs, endMs]` buckets
 * with exact `total = normal + warn + error` counts.
 */
export function buildLogHistogramBuckets(
  points: readonly LogHistogramPoint[],
  opts: BuildLogHistogramOptions,
): HistogramBucket[] {
  const bucketCount =
    opts.buckets !== undefined && Number.isFinite(opts.buckets)
      ? Math.max(MIN_HISTOGRAM_BUCKETS, Math.min(MAX_HISTOGRAM_BUCKETS, Math.floor(opts.buckets)))
      : DEFAULT_HISTOGRAM_BUCKETS;
  const fromMs = Number.isFinite(opts.fromMs) ? Math.floor(opts.fromMs) : 0;
  const rawToMs = Number.isFinite(opts.toMs) ? Math.floor(opts.toMs) : fromMs;
  const toMs = rawToMs > fromMs ? rawToMs : fromMs + bucketCount;
  const span = toMs - fromMs;

  const out: {
    startMs: number;
    endMs: number;
    total: number;
    normal: number;
    warn: number;
    error: number;
  }[] = [];

  for (let i = 0; i < bucketCount; i += 1) {
    const startMs = fromMs + Math.floor((span * i) / bucketCount);
    const endMs =
      i === bucketCount - 1 ? toMs : fromMs + Math.floor((span * (i + 1)) / bucketCount);
    out.push({ startMs, endMs, total: 0, normal: 0, warn: 0, error: 0 });
  }

  for (const pt of points) {
    if (!Number.isFinite(pt.atMs) || pt.atMs < fromMs || pt.atMs > toMs) continue;
    const weight = pt.count !== undefined && Number.isFinite(pt.count) ? Math.floor(pt.count) : 1;
    if (weight <= 0) continue;

    const idx =
      pt.atMs >= toMs
        ? bucketCount - 1
        : Math.min(
            bucketCount - 1,
            Math.max(0, Math.floor(((pt.atMs - fromMs) * bucketCount) / span)),
          );
    const bucket = out[idx];
    if (!bucket) continue;

    bucket.total += weight;
    if (pt.level === "error" || pt.stream === "stderr") {
      bucket.error += weight;
    } else if (pt.level === "warn") {
      bucket.warn += weight;
    } else {
      bucket.normal += weight;
    }
  }

  return out;
}
