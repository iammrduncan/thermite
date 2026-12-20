import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_STREAM_MAX_RETRIES = 3;
export const DEFAULT_STREAM_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_STREAM_RETRY_MAX_DELAY_MS = 15_000;
export const DEFAULT_STREAM_RETRY_BACKOFF_FACTOR = 3;
export const DEFAULT_RETRY_JITTER_RATIO = 0.2;

export type BackoffOptions = Readonly<{
  baseDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  random?: () => number;
}>;

export type TransportRetryInfo = Readonly<{
  scope: "fetch" | "stream";
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
}>;

const DEFAULT_MAX_ERR_DETAIL = 280;
const DEFAULT_MAX_FORMAT_LEN = 400;
const MAX_CAUSE_DEPTH = 6;
const MAX_AGGREGATE_ERRORS = 3;

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ESOCKETTIMEDOUT",
  "EPROTO",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "UND_ERR_ABORTED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_HTTP2_STREAM_ERROR",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_SOCKET_CLOSED",
  "HPE_EOF_ERROR",
]);

const NON_RETRYABLE_CODES = new Set([
  "ABORT_ERR",
  "FX_FENCED",
  "FX_JOURNAL_APPEND_FAILED",
  "ERR_INVALID_URL",
]);

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);

const TRANSIENT_MSG_RE = new RegExp(
  [
    "\\b(?:econnreset|etimedout|epipe|econnrefused|econnaborted|ehostunreach|enetunreach|enotfound|eai_again|esockettimedout)\\b",
    "\\b(?:und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|und_err_closed|und_err_destroyed|err_stream_premature_close|err_http2_stream_error|err_http2_goaway_session)\\b",
    "\\b(?:fetch failed|socket hang up|other side closed|terminated|premature close|unexpected eof|closed network connection|connection reset|broken pipe|network error|tls handshake|stream closed|bad gateway|service unavailable|gateway timeout)\\b",
    "\\bhttp\\s*(?:408|429|500|502|503|504)\\b",
  ].join("|"),
  "i",
);

const NON_RETRYABLE_MSG_RE = /\b(?:invalid url|failed to parse url|unauthorized|forbidden)\b/i;

const CONTEXT_CAPACITY_RE = new RegExp(
  [
    "\\bcontextcapacityexceeded\\b",
    "\\bcontext_length_exceeded\\b",
    "\\bmaximum\\s+context\\s+length\\b",
    "\\bcontext\\s+(?:window|length|limit)\\s+(?:exceeded|reached|overflow|full)\\b",
    "\\bexceeds?\\s+(?:the\\s+)?(?:model'?s?\\s+)?(?:maximum\\s+)?context\\s+(?:window|length|limit)\\b",
    "\\b(?:prompt|input)\\s+is\\s+too\\s+long\\b",
    "\\binput\\s+token\\s+count\\b[^\\n]{0,80}\\bexceeds?\\b",
    "\\bexceeds?\\s+the\\s+maximum\\s+(?:number\\s+of\\s+)?(?:input\\s+)?tokens?\\b",
    "\\btoo\\s+many\\s+(?:input\\s+)?tokens\\b",
  ].join("|"),
  "i",
);

const CONTEXT_CAPACITY_EXCLUDE_RE =
  /\b(?:rate[_ ]limit(?:ed|exceeded)?|tokens?\s+per\s+(?:min(?:ute)?|sec(?:ond)?|day)|tpm|rpm|quota\s+exceeded)\b/i;

type ErrorRecord = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  syscall?: unknown;
  cause?: unknown;
  errors?: unknown;
};

function asErrorRecord(v: unknown): ErrorRecord | null {
  return v !== null && typeof v === "object" ? (v as ErrorRecord) : null;
}

function readHttpStatus(rec: ErrorRecord): number | null {
  const raw = typeof rec.status === "number" ? rec.status : rec.statusCode;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw < 600 ? raw : null;
}

function readCode(rec: ErrorRecord): string | null {
  return typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : null;
}

function isHostStreamFailedError(err: unknown): boolean {
  const rec = asErrorRecord(err);
  const msg = typeof err === "string" ? err : typeof rec?.message === "string" ? rec.message : "";
  return /^HostStreamFailed\b/.test(msg.trim());
}

export function sanitizeErrorDetail(
  raw: string,
  maxLen = DEFAULT_MAX_ERR_DETAIL,
): string | undefined {
  let msg = raw.replace(/\s+/g, " ").trim();
  if (!msg) return undefined;
  msg = msg
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(
      /\b(?:sk-(?:ant-|proj-)?|xai-|gsk_|hf_|ghp_|AIza|thm_[a-z]+_)[A-Za-z0-9._-]{8,}\b/g,
      "[redacted]",
    )
    .replace(/\b(https?:\/\/)([^/\s@:]+:[^/\s@]+)@/gi, "$1[redacted]@")
    .replace(
      /([?&](?:api_?key|key|access_token|refresh_token|token|secret|auth)=)[^&\s#]+/gi,
      "$1[redacted]",
    )
    .replace(
      /\b(access_token|refresh_token|api_key|x-api-key|authorization|token|secret|password)\s*([:=])\s*["']?(?!\[redacted\])[A-Za-z0-9._~+/=-]{12,}["']?/gi,
      "$1$2[redacted]",
    );
  const clipped = msg.length > maxLen ? msg.slice(0, maxLen).trimEnd() : msg;
  return clipped || undefined;
}

function collectErrorChain(root: unknown, visited: Set<unknown>): unknown[] {
  const out: unknown[] = [];
  const walk = (node: unknown, depth: number) => {
    if (node === null || node === undefined || depth > MAX_CAUSE_DEPTH) return;
    if (typeof node === "object") {
      if (visited.has(node)) return;
      visited.add(node);
    }
    out.push(node);
    const rec = asErrorRecord(node);
    if (!rec) return;
    if (rec.cause !== undefined) walk(rec.cause, depth + 1);
    if (Array.isArray(rec.errors)) {
      for (const sub of rec.errors.slice(0, MAX_AGGREGATE_ERRORS)) {
        walk(sub, depth + 1);
      }
    }
  };
  walk(root, 0);
  return out;
}

function describeErrorNode(node: unknown): string | null {
  if (typeof node === "string") {
    const trimmed = node.trim();
    return trimmed || null;
  }
  const rec = asErrorRecord(node);
  if (!rec) {
    const text = String(node).trim();
    return text || null;
  }
  const code = readCode(rec);
  const status = readHttpStatus(rec);
  const syscall = typeof rec.syscall === "string" && rec.syscall.trim() ? rec.syscall.trim() : null;
  const msg = typeof rec.message === "string" ? rec.message.trim() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";

  const tags: string[] = [];
  if (status !== null && !new RegExp(`\\b${status}\\b`).test(msg)) {
    tags.push(`HTTP ${status}`);
  }
  if (code && !msg.toUpperCase().includes(code.toUpperCase())) {
    tags.push(code);
  }
  if (name === "TimeoutError" && !msg.toLowerCase().includes("timeouterror")) {
    tags.push("TimeoutError");
  }
  if (syscall && !msg.toLowerCase().includes(syscall.toLowerCase())) {
    tags.push(syscall);
  }

  const body = msg || (name && name !== "Error" ? name : "");
  if (tags.length && body) return `${tags.join(" ")}: ${body}`;
  if (tags.length) return tags.join(" ");
  return body || null;
}

export function formatTransportError(
  err: unknown,
  capturedCause?: unknown,
  maxLen = DEFAULT_MAX_FORMAT_LEN,
): string {
  const visited = new Set<unknown>();
  const primaryNodes = collectErrorChain(err, visited);
  const causeNodes =
    capturedCause !== undefined && capturedCause !== null
      ? collectErrorChain(capturedCause, visited)
      : [];

  const parts: string[] = [];
  const pushUnique = (segment: string | null) => {
    if (!segment) return;
    const norm = segment.toLowerCase();
    if (parts.some((p) => p.toLowerCase() === norm)) return;
    parts.push(segment);
  };

  for (const node of primaryNodes) pushUnique(describeErrorNode(node));
  for (const node of causeNodes) pushUnique(describeErrorNode(node));

  let combined: string;
  if (parts.length === 0) {
    combined = "Unknown transport error";
  } else if (parts.length === 1) {
    combined = parts[0] ?? "Unknown transport error";
  } else if (parts.length === 2) {
    combined = `${parts[0]}: ${parts[1]}`;
  } else {
    combined = `${parts[0]}: ${parts[1]} (${parts.slice(2).join("; ")})`;
  }

  return sanitizeErrorDetail(combined, maxLen) ?? "Unknown transport error";
}

function matchesContextCapacityText(text: string): boolean {
  return (
    text.length > 0 && CONTEXT_CAPACITY_RE.test(text) && !CONTEXT_CAPACITY_EXCLUDE_RE.test(text)
  );
}

function matchesContextCapacityNode(node: unknown): boolean {
  if (typeof node === "string") return matchesContextCapacityText(node);
  const rec = asErrorRecord(node);
  if (!rec) return false;
  const status = readHttpStatus(rec);
  if (status === 429) return false;
  const parts: string[] = [];
  const code = readCode(rec);
  if (code) parts.push(code);
  if (typeof rec.name === "string" && rec.name.trim()) parts.push(rec.name.trim());
  if (typeof rec.message === "string" && rec.message.trim()) parts.push(rec.message.trim());
  if (parts.length === 0) return false;
  const joined = parts.join(" ");
  if (CONTEXT_CAPACITY_EXCLUDE_RE.test(joined)) return false;
  return CONTEXT_CAPACITY_RE.test(joined);
}

export function isContextCapacityError(err: unknown, capturedCause?: unknown): boolean {
  const visited = new Set<unknown>();
  const primaryNodes = collectErrorChain(err, visited);
  if (primaryNodes.some(matchesContextCapacityNode)) return true;
  if (capturedCause !== undefined && capturedCause !== null) {
    const causeNodes = collectErrorChain(capturedCause, visited);
    if (causeNodes.some(matchesContextCapacityNode)) return true;
  }
  return false;
}

function classifyChain(nodes: readonly unknown[]): "transient" | "non_retryable" | "unknown" {
  let sawTransient = false;
  for (const node of nodes) {
    if (matchesContextCapacityNode(node)) return "non_retryable";
    if (typeof node === "string") {
      if (NON_RETRYABLE_MSG_RE.test(node)) return "non_retryable";
      if (TRANSIENT_MSG_RE.test(node)) sawTransient = true;
      continue;
    }
    const rec = asErrorRecord(node);
    if (!rec) continue;

    const name = typeof rec.name === "string" ? rec.name : "";
    const code = readCode(rec);
    const status = readHttpStatus(rec);
    const msg = typeof rec.message === "string" ? rec.message : "";

    if (name === "AbortError") return "non_retryable";
    if (code && NON_RETRYABLE_CODES.has(code)) return "non_retryable";
    if (status !== null && status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status)) {
      return "non_retryable";
    }
    if (NON_RETRYABLE_MSG_RE.test(msg)) return "non_retryable";

    if (name === "TimeoutError") sawTransient = true;
    if (code && TRANSIENT_CODES.has(code.toUpperCase())) sawTransient = true;
    if (status !== null && TRANSIENT_HTTP_STATUSES.has(status)) sawTransient = true;
    if (TRANSIENT_MSG_RE.test(msg)) sawTransient = true;
  }
  return sawTransient ? "transient" : "unknown";
}

export function isTransientTransportError(err: unknown, capturedCause?: unknown): boolean {
  const hasCaptured = capturedCause !== undefined && capturedCause !== null;

  // When libfx wraps a host-side error as bare HostStreamFailed, classify using the captured cause
  // so non-retryable host errors (bad URL, auth failure, callback throw) still fail fast.
  if (isHostStreamFailedError(err)) {
    if (!hasCaptured) return true;
    const causeNodes = collectErrorChain(capturedCause, new Set<unknown>());
    return classifyChain(causeNodes) === "transient";
  }

  const visited = new Set<unknown>();
  const primaryNodes = collectErrorChain(err, visited);
  const primaryClass = classifyChain(primaryNodes);
  if (primaryClass === "non_retryable") return false;

  if (hasCaptured) {
    const causeNodes = collectErrorChain(capturedCause, visited);
    const causeClass = classifyChain(causeNodes);
    if (causeClass === "non_retryable") return false;
    if (causeClass === "transient") return true;
  }

  return primaryClass === "transient";
}

export function computeBackoffMs(retryIndex: number, opts: BackoffOptions = {}): number {
  const base = Math.max(0, opts.baseDelayMs ?? DEFAULT_STREAM_RETRY_BASE_DELAY_MS);
  const maxD = Math.max(0, opts.maxDelayMs ?? DEFAULT_STREAM_RETRY_MAX_DELAY_MS);
  const factor = Math.max(1, opts.backoffFactor ?? DEFAULT_STREAM_RETRY_BACKOFF_FACTOR);
  const jitter = Math.min(1, Math.max(0, opts.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO));
  const rand = opts.random ?? Math.random;

  const exp = Math.min(base * factor ** Math.max(0, retryIndex), maxD);
  if (exp <= 0) return 0;
  if (jitter <= 0) return Math.round(exp);

  const delta = (rand() * 2 - 1) * exp * jitter;
  return Math.max(0, Math.min(maxD, Math.round(exp + delta)));
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (ms <= 0) return;
  await sleep(ms, undefined, signal ? { signal } : undefined);
}
