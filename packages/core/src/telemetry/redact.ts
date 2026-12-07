import {
  DEFAULT_LLM_PAYLOAD_BYTES,
  DEFAULT_LLM_PAYLOAD_CAPTURE_MODE,
  isSafeLlmHeader,
  type LlmPayloadCaptureMode,
  LOG_HEAD_BUDGET_RATIO,
  MAX_FULL_LLM_PAYLOAD_BYTES,
  utf8ByteLength,
} from "./types.ts";

export const REDACTED_MARKER = "[REDACTED]" as const;

const PEM_PRIVATE_KEY_RE =
  /-----\s*BEGIN\s+[A-Z0-9 _-]*PRIVATE\s+KEY\s*-----(?:[\s\S]*?-----\s*END\s+[A-Z0-9 _-]*PRIVATE\s+KEY\s*-----|(?:\r?\n[A-Za-z0-9+/=]{16,})+)?/gi;

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@:?#]+):([^\s/@?#]+)@/gi;

const BEARER_TOKEN_RE = /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi;
const THERMITE_TOKEN_RE = /\bthm_[A-Za-z0-9._-]{6,}\b/g;
const HF_TOKEN_RE = /\bhf_[A-Za-z0-9]{8,}\b/g;
const PREFIXED_API_KEY_RE = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{10,}\b/g;
const GITHUB_CLASSIC_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}\b/g;
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const NATS_NKEY_SEED_RE = /\bS[A-Z2-7]{55}\b/g;

const JSON_AUTH_HEADER_RE =
  /"(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-auth-token|cookie|set-cookie)"(\s*:\s*)"(?!\[REDACTED\]|Bearer\s+\[REDACTED\])[^"]*"/gi;

const LINE_AUTH_HEADER_RE =
  /(^|[\r\n])([ \t]*(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-auth-token|cookie|set-cookie)\s*:\s*)(?!\[REDACTED\]|Bearer\s+\[REDACTED\])[^\r\n]+/gi;

const INLINE_AUTH_HEADER_RE =
  /\b((?:x-api-key|x-goog-api-key|x-auth-token|proxy-authorization)\s*[:=]\s*)(?!\[REDACTED\])["']?[^\s"',;}]+["']?/gi;

const DATA_IMAGE_BASE64_RE = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i;

const HEADER_CONTAINER_KEYS = new Set(["headers", "requestheaders", "responseheaders"]);

const MAX_SCRUB_DEPTH = 32;
const MIN_TRUNCATE_BYTES = 256;

/**
 * Pure Sans-I/O log redactor. Scrubs bearer tokens, Thermite/HF/OpenAI/Stripe/GitHub/Google/AWS
 * keys, JWTs, PEM private keys, NATS NKey seeds, URL userinfo credentials, and auth/cookie headers.
 */
export function scrubLogText(text: string): string {
  if (!text) return text;
  return text
    .replace(PEM_PRIVATE_KEY_RE, REDACTED_MARKER)
    .replace(URL_USERINFO_RE, `$1${REDACTED_MARKER}@`)
    .replace(BEARER_TOKEN_RE, `Bearer ${REDACTED_MARKER}`)
    .replace(THERMITE_TOKEN_RE, REDACTED_MARKER)
    .replace(HF_TOKEN_RE, REDACTED_MARKER)
    .replace(PREFIXED_API_KEY_RE, REDACTED_MARKER)
    .replace(GITHUB_CLASSIC_TOKEN_RE, REDACTED_MARKER)
    .replace(GITHUB_PAT_RE, REDACTED_MARKER)
    .replace(GOOGLE_API_KEY_RE, REDACTED_MARKER)
    .replace(AWS_ACCESS_KEY_RE, REDACTED_MARKER)
    .replace(JWT_RE, REDACTED_MARKER)
    .replace(NATS_NKEY_SEED_RE, REDACTED_MARKER)
    .replace(JSON_AUTH_HEADER_RE, `"$1"$2"${REDACTED_MARKER}"`)
    .replace(LINE_AUTH_HEADER_RE, `$1$2${REDACTED_MARKER}`)
    .replace(INLINE_AUTH_HEADER_RE, `$1${REDACTED_MARKER}`);
}

export function isSensitiveJsonKey(key: string): boolean {
  const norm = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replaceAll("-", "_");
  if (
    norm === "token" ||
    norm === "secret" ||
    norm === "password" ||
    norm === "passwd" ||
    norm === "passphrase" ||
    norm === "authorization" ||
    norm === "proxy_authorization" ||
    norm === "cookie" ||
    norm === "set_cookie" ||
    norm === "bearer" ||
    norm === "credential" ||
    norm === "credentials"
  ) {
    return true;
  }
  return /(?:^|_)(?:api_key|access_key|secret_key|private_key|signing_key|auth_key|key_hash|access_token|refresh_token|id_token|auth_token|bearer_token|api_token|session_token|oauth_token|csrf_token|github_token|hf_token|client_secret|secret|password|passwd|passphrase|authorization|cookie|credential|credentials)$/.test(
    norm,
  );
}

function decodedBase64Bytes(rawBase64: string): number {
  const compact = rawBase64.replace(/\s+/g, "");
  if (!compact) return 0;
  const pad = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - pad);
}

function formatImageOmitted(decodedBytes: number): string {
  return `[image omitted: ${decodedBytes} bytes]`;
}

function scrubStringValue(value: string): string {
  const img = DATA_IMAGE_BASE64_RE.exec(value);
  if (img?.[1] !== undefined) {
    return formatImageOmitted(decodedBase64Bytes(img[1]));
  }
  return scrubLogText(value);
}

function scrubHeadersContainer(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const kept: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
        const lower = pair[0].trim().toLowerCase();
        if (isSafeLlmHeader(lower)) kept[lower] = scrubLogText(pair[1]);
      }
    }
    return Object.keys(kept).length > 0 ? kept : undefined;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lower = k.trim().toLowerCase();
    if (!isSafeLlmHeader(lower)) continue;
    if (typeof v === "string") kept[lower] = scrubLogText(v);
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function isImageSourceObject(obj: Record<string, unknown>, parentKey?: string): boolean {
  if (typeof obj.data !== "string") return false;
  const mediaType =
    typeof obj.media_type === "string"
      ? obj.media_type
      : typeof obj.mime_type === "string"
        ? obj.mime_type
        : typeof obj.mimeType === "string"
          ? obj.mimeType
          : "";
  if (mediaType.toLowerCase().startsWith("image/")) return true;
  if (parentKey === "source" && obj.type === "base64") return true;
  return false;
}

function scrubNode(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  parentKey?: string,
  insideImageBlock?: boolean,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubStringValue(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return scrubLogText(String(value));
  if (depth >= MAX_SCRUB_DEPTH) return "[max depth exceeded]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubNode(item, seen, depth + 1));
    }

    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const isAnthropicImageBlock = src.type === "image";
    const omitImageData =
      isImageSourceObject(src, parentKey) ||
      (insideImageBlock === true && parentKey === "source" && typeof src.data === "string");

    for (const [key, val] of Object.entries(src)) {
      if (val === undefined) continue;
      const lowerKey = key.toLowerCase();

      if (HEADER_CONTAINER_KEYS.has(lowerKey) && val !== null && typeof val === "object") {
        const safeHeaders = scrubHeadersContainer(val);
        if (safeHeaders) out[key] = safeHeaders;
        continue;
      }

      if (isSensitiveJsonKey(key)) {
        out[key] = REDACTED_MARKER;
        continue;
      }

      if (omitImageData && key === "data" && typeof val === "string") {
        out[key] = formatImageOmitted(decodedBase64Bytes(val));
        continue;
      }

      out[key] = scrubNode(
        val,
        seen,
        depth + 1,
        lowerKey,
        isAnthropicImageBlock || lowerKey === "image",
      );
    }

    return out;
  } finally {
    seen.delete(value);
  }
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const cp = text.codePointAt(i) ?? 0;
    const chLen = cp > 0xffff ? 2 : 1;
    const chBytes = codePointUtf8Bytes(cp);
    if (used + chBytes > maxBytes) break;
    used += chBytes;
    i += chLen;
  }
  return text.slice(0, i);
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let i = text.length;
  while (i > 0) {
    const unit = text.charCodeAt(i - 1);
    let chLen = 1;
    let cp = unit;
    if (unit >= 0xdc00 && unit <= 0xdfff && i >= 2) {
      const high = text.charCodeAt(i - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        chLen = 2;
        cp = ((high - 0xd800) << 10) + (unit - 0xdc00) + 0x10000;
      }
    }
    const chBytes = codePointUtf8Bytes(cp);
    if (used + chBytes > maxBytes) break;
    used += chBytes;
    i -= chLen;
  }
  return text.slice(i);
}

export function sliceUtf8HeadTail(text: string, maxBytes: number): string {
  const total = utf8ByteLength(text);
  if (total <= maxBytes) return text;
  if (maxBytes <= 16) return sliceUtf8Prefix(text, maxBytes);

  const marker = `\n...[truncated ${total - maxBytes} bytes]...\n`;
  const markerBytes = utf8ByteLength(marker);
  if (markerBytes >= maxBytes - 4) {
    const shortMarker = "...[truncated]...";
    const shortBytes = utf8ByteLength(shortMarker);
    if (shortBytes >= maxBytes) return sliceUtf8Prefix(text, maxBytes);
    const rem = maxBytes - shortBytes;
    const head = Math.floor(rem * LOG_HEAD_BUDGET_RATIO);
    return `${sliceUtf8Prefix(text, head)}${shortMarker}${sliceUtf8Suffix(text, rem - head)}`;
  }

  const avail = maxBytes - markerBytes;
  const headBudget = Math.floor(avail * LOG_HEAD_BUDGET_RATIO);
  const tailBudget = avail - headBudget;
  const head = sliceUtf8Prefix(text, headBudget);
  const tail = sliceUtf8Suffix(text, tailBudget);
  const dropped = Math.max(0, total - utf8ByteLength(head) - utf8ByteLength(tail));
  const exactMarker = `\n...[truncated ${dropped} bytes]...\n`;
  if (utf8ByteLength(head) + utf8ByteLength(exactMarker) + utf8ByteLength(tail) <= maxBytes) {
    return `${head}${exactMarker}${tail}`;
  }
  return `${head}${marker}${tail}`;
}

function jsonByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

function trimStringsDeep(value: unknown, maxStrBytes: number, depth = 0): unknown {
  if (typeof value === "string") {
    return utf8ByteLength(value) > maxStrBytes ? sliceUtf8HeadTail(value, maxStrBytes) : value;
  }
  if (!value || typeof value !== "object" || depth >= MAX_SCRUB_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((item) => trimStringsDeep(item, maxStrBytes, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = trimStringsDeep(v, maxStrBytes, depth + 1);
  }
  return out;
}

function sliceMessagesHeadTail(
  messages: readonly unknown[],
  budgetBytes: number,
): readonly unknown[] {
  if (messages.length <= 2) {
    const perMsg = Math.max(128, Math.floor(budgetBytes / Math.max(1, messages.length)) - 64);
    return messages.map((m) => trimStringsDeep(m, perMsg));
  }

  const capEach = Math.max(256, Math.floor(budgetBytes * 0.45));
  const headItems: unknown[] = [trimStringsDeep(messages[0], capEach)];
  let used = jsonByteLength(headItems[0]) + 64; // reserve room for omission marker + array overhead
  const tailItems: unknown[] = [];

  // Always prefer newest messages in the tail after keeping the opening message.
  let tailIdx = messages.length - 1;
  while (tailIdx > 0) {
    const candidate = trimStringsDeep(messages[tailIdx], capEach);
    const sz = jsonByteLength(candidate) + 2;
    if (tailItems.length > 0 && used + sz > budgetBytes) break;
    tailItems.unshift(candidate);
    used += sz;
    tailIdx -= 1;
  }

  // Fill any remaining room from the head forward so early context is kept too.
  let headIdx = 1;
  while (headIdx <= tailIdx) {
    const candidate = trimStringsDeep(messages[headIdx], capEach);
    const sz = jsonByteLength(candidate) + 2;
    if (used + sz > budgetBytes) break;
    headItems.push(candidate);
    used += sz;
    headIdx += 1;
  }

  const omitted = tailIdx - headIdx + 1;
  if (omitted <= 0) {
    return [...headItems, ...tailItems];
  }
  return [
    ...headItems,
    { role: "system", content: `[... ${omitted} messages omitted ...]` },
    ...tailItems,
  ];
}

function compactToolsList(tools: readonly unknown[]): readonly unknown[] {
  return tools.slice(0, 32).map((t) => {
    if (!t || typeof t !== "object" || Array.isArray(t)) return t;
    const rec = t as Record<string, unknown>;
    const fn =
      rec.function && typeof rec.function === "object" && !Array.isArray(rec.function)
        ? (rec.function as Record<string, unknown>)
        : undefined;
    const name =
      typeof rec.name === "string" ? rec.name : typeof fn?.name === "string" ? fn.name : undefined;
    return {
      ...(typeof rec.type === "string" ? { type: rec.type } : {}),
      ...(name ? { name } : {}),
    };
  });
}

function truncatePayloadObject(
  input: Record<string, unknown>,
  limitBytes: number,
  preBytes: number,
): Record<string, unknown> {
  let out: Record<string, unknown> = { ...input };

  // 1. Compact verbose tool schemas before sacrificing message history.
  if (Array.isArray(out.tools) && jsonByteLength(out) > limitBytes) {
    const compacted = compactToolsList(out.tools);
    const extra = out.tools.length > compacted.length ? out.tools.length - compacted.length : 0;
    out.tools = extra > 0 ? [...compacted, { omitted: extra }] : compacted;
  }

  // 2. Apply head + tail slicing on `messages` array to keep opening prompt + newest turns.
  if (Array.isArray(out.messages) && jsonByteLength(out) > limitBytes) {
    const { messages: _omit, ...rest } = out;
    const restBytes = jsonByteLength(rest);
    const msgBudget = Math.max(512, limitBytes - Math.min(restBytes, Math.floor(limitBytes * 0.4)));
    out.messages = sliceMessagesHeadTail(out.messages, msgBudget);
  }

  // 3. Iteratively shrink large string values using UTF-8 head+tail slicing until within limitBytes.
  let strCap = Math.max(128, Math.floor(limitBytes * 0.5));
  for (let pass = 0; pass < 12 && jsonByteLength(out) > limitBytes; pass += 1) {
    out = trimStringsDeep(out, strCap) as Record<string, unknown>;
    strCap = Math.max(64, Math.floor(strCap * 0.5));
  }

  if (jsonByteLength(out) <= limitBytes) return out;

  // 4. Hard ceiling fallback for adversarial/wide objects with thousands of tiny keys.
  const serialized = JSON.stringify(out);
  let previewBudget = Math.max(32, limitBytes - 96);
  for (let pass = 0; pass < 8; pass += 1) {
    const fallback: Record<string, unknown> = {
      _truncated: true,
      _originalBytes: preBytes,
      preview: sliceUtf8HeadTail(serialized, previewBudget),
    };
    if (jsonByteLength(fallback) <= limitBytes) return fallback;
    previewBudget = Math.max(16, Math.floor(previewBudget * 0.6));
  }

  return { _truncated: true, _originalBytes: preBytes };
}

export type ScrubLlmPayloadOptions = Readonly<{
  maxBytes?: number;
  mode?: LlmPayloadCaptureMode;
}>;

export type ScrubLlmPayloadResult = Readonly<{
  body: Record<string, unknown> | null;
  bytes: number;
  truncated: boolean;
}>;

/**
 * Pure Sans-I/O LLM request/response scrubber and head+tail payload slicer:
 * - Strips non-allowlisted headers (never storing authorization, x-api-key, cookie, etc.)
 * - Redacts sensitive JSON keys and secrets inside string leaves via `scrubLogText`
 * - Replaces base64 `image_url` and `image.source.data` blobs with `"[image omitted: <N> bytes]"`
 * - Enforces capture mode: `"metadata_only"` -> `null`, `"truncated"` -> `64 KiB` default,
 *   `"full"` -> `1 MiB` hard ceiling.
 */
export function scrubLlmPayload(
  value: unknown,
  opts?: ScrubLlmPayloadOptions,
): ScrubLlmPayloadResult {
  if (value === null || value === undefined) {
    return { body: null, bytes: 0, truncated: false };
  }

  const mode = opts?.mode ?? DEFAULT_LLM_PAYLOAD_CAPTURE_MODE;
  const scrubbed = scrubNode(value, new WeakSet<object>(), 0);
  const normalized: Record<string, unknown> =
    scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)
      ? (scrubbed as Record<string, unknown>)
      : { value: scrubbed };

  const preBytes = jsonByteLength(normalized);
  if (mode === "metadata_only") {
    return { body: null, bytes: preBytes, truncated: false };
  }

  const rawLimit =
    mode === "full"
      ? Math.min(opts?.maxBytes ?? MAX_FULL_LLM_PAYLOAD_BYTES, MAX_FULL_LLM_PAYLOAD_BYTES)
      : Math.min(opts?.maxBytes ?? DEFAULT_LLM_PAYLOAD_BYTES, MAX_FULL_LLM_PAYLOAD_BYTES);
  const limitBytes = Number.isFinite(rawLimit)
    ? Math.max(MIN_TRUNCATE_BYTES, Math.floor(rawLimit))
    : mode === "full"
      ? MAX_FULL_LLM_PAYLOAD_BYTES
      : DEFAULT_LLM_PAYLOAD_BYTES;

  if (preBytes <= limitBytes) {
    return { body: normalized, bytes: preBytes, truncated: false };
  }

  const sliced = truncatePayloadObject(normalized, limitBytes, preBytes);
  return { body: sliced, bytes: preBytes, truncated: true };
}
