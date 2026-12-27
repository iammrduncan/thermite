import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessTool, TurnLimits } from "@thermite/core/plugin";
import type { FxFetch } from "libfx";
import { isControllerClosedError } from "./sse-usage.ts";
import {
  computeBackoffMs,
  DEFAULT_RETRY_JITTER_RATIO,
  formatTransportError,
  isTransientTransportError,
  sanitizeErrorDetail,
  sleepWithAbort,
  type TransportRetryInfo,
} from "./transport-errors.ts";

export const LIBFX_PIN = "0.0.18" as const;
export const HOST_TOOL_CAP_BYTES = 60 * 1024;
export const LIBFX_INSTRUCTIONS_HARD_LIMIT_BYTES = 64 * 1024;
export const RECOMMENDED_INSTRUCTIONS_CAP_BYTES = 60 * 1024;
export const DEFAULT_STALL_MS = 120_000 as const;
export const TOOL_OUTPUT_BUFFER_SCHEME = "buffer://tool-output/" as const;
export const DEFAULT_TOOL_OUTPUT_BUFFER_MAX_ENTRIES = 32;
export const DEFAULT_TOOL_OUTPUT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_TOOL_OUTPUT_READ_LIMIT = 200;
export type GuardStopReason =
  "turns_limit" | "token_limit" | "wall_limit" | "context_full" | "error";
export type ProviderWaitInfo = Readonly<{ untilIso: string; reason: string }>;
export type ToolOutputBufferMeta = Readonly<{
  bufferId: string;
  callId: string;
  totalBytes: number;
  storedBytes: number;
  totalLines: number;
  truncatedInBuffer: boolean;
  createdAt: number;
}>;
export type ToolOutputReadOptions = Readonly<{
  offset?: number;
  limit?: number;
  maxBytes?: number;
}>;
export type ToolOutputReadResult = Readonly<{
  bufferId: string;
  content: string;
  offset: number;
  limit: number;
  linesReturned: number;
  totalLines: number;
  totalBytes: number;
  truncated: boolean;
  hasMore: boolean;
  nextOffset: number | null;
}>;
export type ToolOutputBufferStoreOptions = Readonly<{
  maxEntries?: number;
  maxTotalBytes?: number;
}>;
export type ToolOutputBufferStore = Readonly<{
  put(callId: string, text: string): ToolOutputBufferMeta;
  get(bufferId: string): Readonly<{ meta: ToolOutputBufferMeta; text: string }> | undefined;
  read(bufferId: string, opts?: ToolOutputReadOptions): ToolOutputReadResult | null;
  list(): readonly ToolOutputBufferMeta[];
  clear(): void;
  readonly size: number;
  readonly totalBytes: number;
}>;
export type CapToolOutputOptions = Readonly<{
  callId: string;
  bufferStore?: ToolOutputBufferStore;
  scratchDir?: string;
  maxBytes?: number;
}>;
type R1 = {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  random?: () => number;
};
type R2 = {
  onProviderWait?: (w: ProviderWaitInfo) => void;
  onRefused?: (s: number, detail?: string) => void;
  onRetry?: (info: TransportRetryInfo) => void;
  onTransportError?: (err: unknown) => void;
  onFatalTransportError?: (err: unknown, detail: string) => void;
  onTransportExhausted?: (err: unknown, attempts: number, detail: string) => void;
};
type OnEx = (s: number, n: number) => void;
export type RetryFetchOptions = Readonly<R1 & R2 & { onExhausted?: OnEx }>;
type OnStall = (ms: number) => void;
type S = string;
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MAX_ERR_BODY_BYTES = 16 * 1024;
const KEEP_ALIVE = /^(?::|event:\s*ping\s*$|data:\s*\{\s*"type"\s*:\s*"ping"\s*\}\s*$)/;
const enc = new TextEncoder();
const decFatal = new TextDecoder("utf-8", { fatal: true });
const trimSlash = (u: S) => (u.endsWith("/") ? u.slice(0, -1) : u);
const abortErr = (msg: S) => new DOMException(msg, "AbortError");

function sliceUtf8HeadBytes(bytes: Uint8Array, maxBytes: number): S {
  if (maxBytes <= 0) return "";
  if (bytes.byteLength <= maxBytes) return decFatal.decode(bytes);
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return decFatal.decode(bytes.subarray(0, end));
}

function sliceUtf8TailBytes(bytes: Uint8Array, maxBytes: number): S {
  if (maxBytes <= 0) return "";
  if (bytes.byteLength <= maxBytes) return decFatal.decode(bytes);
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return decFatal.decode(bytes.subarray(start));
}

export type CapInstructionsResult = Readonly<{
  text: string;
  truncated: boolean;
  originalBytes: number;
  cappedBytes: number;
}>;

/**
 * Caps `instructions` to `<= maxBytes` UTF-8 bytes without splitting multi-byte code points,
 * preserving both the head (core instructions / owner rules) and tail (latest steering / notices)
 * so `libfx` never throws `RangeError: instructions exceed the 65536 byte libfx limit`.
 */
export function capInstructions(
  instructions: string,
  maxBytes = LIBFX_INSTRUCTIONS_HARD_LIMIT_BYTES,
): CapInstructionsResult {
  const limit = Math.max(1, Math.min(LIBFX_INSTRUCTIONS_HARD_LIMIT_BYTES, Math.floor(maxBytes)));
  const rawBytes = enc.encode(instructions);
  const originalBytes = rawBytes.byteLength;
  if (originalBytes <= limit) {
    return { text: instructions, truncated: false, originalBytes, cappedBytes: originalBytes };
  }
  const marker = `\n… [instructions capped at ${limit} UTF-8 bytes; original was ${originalBytes} bytes] …\n`;
  const markerBytes = enc.encode(marker).byteLength;
  const avail = Math.max(0, limit - markerBytes);
  let text: string;
  if (avail >= 128) {
    const headBudget = Math.floor(avail * 0.65);
    const tailBudget = Math.max(0, avail - headBudget);
    text = `${sliceUtf8HeadBytes(rawBytes, headBudget)}${marker}${sliceUtf8TailBytes(rawBytes, tailBudget)}`;
  } else {
    text = sliceUtf8HeadBytes(rawBytes, limit);
  }
  const cappedBytes = enc.encode(text).byteLength;
  return { text, truncated: true, originalBytes, cappedBytes };
}

function countLines(text: S): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function normalizeBufferId(raw: S): S {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.startsWith(TOOL_OUTPUT_BUFFER_SCHEME)
    ? trimmed
    : `${TOOL_OUTPUT_BUFFER_SCHEME}${trimmed}`;
}

export function createToolOutputBufferStore(
  opts: ToolOutputBufferStoreOptions = {},
): ToolOutputBufferStore {
  const maxEntries = Math.max(
    1,
    Math.floor(opts.maxEntries ?? DEFAULT_TOOL_OUTPUT_BUFFER_MAX_ENTRIES),
  );
  const maxTotalBytes = Math.max(
    1024,
    Math.floor(opts.maxTotalBytes ?? DEFAULT_TOOL_OUTPUT_BUFFER_MAX_BYTES),
  );
  const entries = new Map<S, { meta: ToolOutputBufferMeta; text: S }>();
  let usedBytes = 0;

  const evictFor = (incomingBytes: number) => {
    while (
      entries.size > 0 &&
      (entries.size >= maxEntries || usedBytes + incomingBytes > maxTotalBytes)
    ) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const old = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (old) usedBytes = Math.max(0, usedBytes - old.meta.storedBytes);
    }
  };

  return {
    put(callId: S, text: S): ToolOutputBufferMeta {
      const safe = callId.replace(/[^A-Za-z0-9._-]/g, "_") || "call";
      const bufferId = `${TOOL_OUTPUT_BUFFER_SCHEME}${safe}`;
      const rawBytes = enc.encode(text);
      const totalBytes = rawBytes.byteLength;
      const totalLines = countLines(text);
      let storedText = text;
      let storedBytes = totalBytes;
      let truncatedInBuffer = false;
      if (totalBytes > maxTotalBytes) {
        const marker = `\n… [buffer capped at ${maxTotalBytes} UTF-8 bytes; original was ${totalBytes} bytes] …\n`;
        const markerBytes = enc.encode(marker).byteLength;
        const avail = Math.max(0, maxTotalBytes - markerBytes);
        const headBudget = Math.floor(avail * 0.6);
        const tailBudget = Math.max(0, avail - headBudget);
        storedText =
          avail >= 64
            ? `${sliceUtf8HeadBytes(rawBytes, headBudget)}${marker}${sliceUtf8TailBytes(rawBytes, tailBudget)}`
            : sliceUtf8HeadBytes(rawBytes, maxTotalBytes);
        storedBytes = enc.encode(storedText).byteLength;
        truncatedInBuffer = true;
      }
      const existing = entries.get(bufferId);
      if (existing) {
        entries.delete(bufferId);
        usedBytes = Math.max(0, usedBytes - existing.meta.storedBytes);
      }
      evictFor(storedBytes);
      const meta: ToolOutputBufferMeta = {
        bufferId,
        callId,
        totalBytes,
        storedBytes,
        totalLines,
        truncatedInBuffer,
        createdAt: Date.now(),
      };
      entries.set(bufferId, { meta, text: storedText });
      usedBytes += storedBytes;
      return meta;
    },
    get(bufferId: S) {
      const key = normalizeBufferId(bufferId);
      if (!key) return undefined;
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    read(bufferId: S, readOpts: ToolOutputReadOptions = {}): ToolOutputReadResult | null {
      const hit = this.get(bufferId);
      if (!hit) return null;
      const offset = Math.max(0, Math.floor(readOpts.offset ?? 0));
      const limit = Math.max(1, Math.floor(readOpts.limit ?? DEFAULT_TOOL_OUTPUT_READ_LIMIT));
      const maxBytes = Math.max(
        64,
        Math.floor(readOpts.maxBytes ?? Math.max(1024, HOST_TOOL_CAP_BYTES - 1024)),
      );
      const lines = hit.text.split("\n");
      const totalLines = hit.meta.totalLines;
      if (offset >= lines.length) {
        return {
          bufferId: hit.meta.bufferId,
          content: "",
          offset,
          limit,
          linesReturned: 0,
          totalLines,
          totalBytes: hit.meta.totalBytes,
          truncated: false,
          hasMore: false,
          nextOffset: null,
        };
      }
      const slice = lines.slice(offset, offset + limit);
      const outLines: S[] = [];
      let bytesUsed = 0;
      let truncated = false;
      for (const line of slice) {
        const lineBytes = enc.encode(line).byteLength;
        const sepBytes = outLines.length > 0 ? 1 : 0;
        if (bytesUsed + sepBytes + lineBytes <= maxBytes) {
          outLines.push(line);
          bytesUsed += sepBytes + lineBytes;
          continue;
        }
        if (outLines.length === 0) {
          outLines.push(sliceUtf8HeadBytes(enc.encode(line), maxBytes));
        }
        truncated = true;
        break;
      }
      const linesReturned = outLines.length;
      const nextIdx = offset + linesReturned;
      const hasMore = nextIdx < lines.length || truncated;
      return {
        bufferId: hit.meta.bufferId,
        content: outLines.join("\n"),
        offset,
        limit,
        linesReturned,
        totalLines,
        totalBytes: hit.meta.totalBytes,
        truncated,
        hasMore,
        nextOffset: nextIdx < lines.length ? nextIdx : null,
      };
    },
    list() {
      return [...entries.values()].map((e) => e.meta);
    },
    clear() {
      entries.clear();
      usedBytes = 0;
    },
    get size() {
      return entries.size;
    },
    get totalBytes() {
      return usedBytes;
    },
  };
}

export function readToolOutputBuffer(
  store: ToolOutputBufferStore,
  bufferId: S,
  offset = 0,
  limit = DEFAULT_TOOL_OUTPUT_READ_LIMIT,
  maxBytes?: number,
): ToolOutputReadResult | null {
  return store.read(bufferId, {
    offset,
    limit,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });
}

export function createReadToolOutputTool(store: ToolOutputBufferStore): HarnessTool {
  return {
    name: "read_tool_output",
    description:
      "Read a paginated line slice from a truncated tool output stored in a virtual buffer (`buffer://tool-output/<id>`). Pass `bufferId`, optional 0-based `offset`, and optional line `limit`.",
    inputSchema: {
      type: "object",
      properties: {
        bufferId: {
          type: "string",
          description:
            "Virtual buffer ID returned in the truncation notice (e.g. buffer://tool-output/call_1).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "0-based starting line offset (default 0).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Maximum lines to return (default ${DEFAULT_TOOL_OUTPUT_READ_LIMIT}).`,
        },
      },
      required: ["bufferId"],
    },
    idempotent: true,
    writes: false,
    async execute(input) {
      const rec =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<S, unknown>)
          : {};
      const bufferId = typeof rec.bufferId === "string" ? rec.bufferId.trim() : "";
      if (!bufferId) {
        return "Error: read_tool_output requires a non-empty string bufferId.";
      }
      const offset = typeof rec.offset === "number" && Number.isFinite(rec.offset) ? rec.offset : 0;
      const limit =
        typeof rec.limit === "number" && Number.isFinite(rec.limit)
          ? rec.limit
          : DEFAULT_TOOL_OUTPUT_READ_LIMIT;
      const res = store.read(bufferId, { offset, limit });
      if (!res) {
        const available = store.list().map((m) => m.bufferId);
        const hint = available.length
          ? ` Available buffers: ${available.join(", ")}.`
          : " No truncated tool output buffers are currently stored in this session.";
        return `Error: Tool output buffer "${bufferId}" was not found or has been evicted.${hint}`;
      }
      const endLine = res.linesReturned > 0 ? res.offset + res.linesReturned - 1 : res.offset;
      const tailHint = res.hasMore
        ? res.nextOffset !== null
          ? `; more lines available, nextOffset=${res.nextOffset}`
          : "; line truncated to fit tool output cap"
        : "; EOF";
      const header = `[${res.bufferId} lines ${res.offset}..${endLine} of ${res.totalLines} (${res.totalBytes} bytes)${tailHint}]`;
      return res.content ? `${header}\n${res.content}` : header;
    },
  };
}

async function readBoundedText(res: Response, maxBytes = MAX_ERR_BODY_BYTES): Promise<S> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + dec.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        const take = value.subarray(0, Math.max(0, value.byteLength - (size - maxBytes)));
        return text + dec.decode(take);
      }
      text += dec.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function pickJsonErrorMessage(v: unknown): S | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<S, unknown>;
  const err = o.error;
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const eo = err as Record<S, unknown>;
    const code = typeof eo.code === "string" && eo.code.trim() ? eo.code.trim() : undefined;
    const msg =
      typeof eo.message === "string" && eo.message.trim()
        ? eo.message.trim()
        : typeof eo.detail === "string" && eo.detail.trim()
          ? eo.detail.trim()
          : undefined;
    if (code && msg && !msg.toLowerCase().includes(code.toLowerCase())) {
      return `${code}: ${msg}`;
    }
    if (msg) return msg;
    if (code) return code;
  }
  if (typeof o.detail === "string" && o.detail.trim()) return o.detail;
  if (o.detail && typeof o.detail === "object" && !Array.isArray(o.detail)) {
    const d = o.detail as Record<S, unknown>;
    if (typeof d.message === "string" && d.message.trim()) return d.message;
  }
  if (typeof o.message === "string" && o.message.trim()) return o.message;
  return undefined;
}

export async function extractProviderErrorDetail(res: Response): Promise<S | undefined> {
  try {
    const raw = (await readBoundedText(res.clone())).trim();
    if (!raw) return undefined;
    let extracted: S | undefined;
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try {
        extracted = pickJsonErrorMessage(JSON.parse(raw));
      } catch {
        extracted = undefined;
      }
    }
    return sanitizeErrorDetail(extracted ?? raw);
  } catch {
    return undefined;
  }
}
function linkAbort(outer?: AbortSignal | null, onAbort?: () => void) {
  const ctrl = new AbortController();
  const follow = () => {
    ctrl.abort(outer?.reason);
    onAbort?.();
  };
  if (outer?.aborted) follow();
  else outer?.addEventListener("abort", follow, { once: true });
  return { ctrl, unlink: () => outer?.removeEventListener("abort", follow) };
}
export function createLoopbackRouteFetch(target: S, prefix: S, base?: FxFetch): FxFetch {
  const t = trimSlash(new URL(target).toString());
  const p = trimSlash(new URL(prefix).toString());
  const next: FxFetch = base ?? ((i, init) => globalThis.fetch(i, init));
  return (i, init) => {
    const hit = i === p || i.startsWith(`${p}/`) || i.startsWith(`${p}?`);
    return next(hit ? `${t}${i.slice(p.length)}` : i, init);
  };
}
export function parseRetryAfterMs(header: S | null, nowMs = Date.now()): number | null {
  const t = header?.trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? Math.max(0, ms - nowMs) : null;
}

export async function capToolOutput(value: unknown, opts: CapToolOutputOptions): Promise<unknown> {
  const max = opts.maxBytes ?? HOST_TOOL_CAP_BYTES;
  if (value === undefined) return "";
  const rec = value && typeof value === "object" ? (value as Record<S, unknown>) : null;
  const rich = rec?.type === "libfx.tool-result" && typeof rec.text === "string";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const text = rich ? (rec.text as S) : raw;
  if (text === undefined) return "";
  const bytes = enc.encode(text);
  if (bytes.byteLength <= max) return value;
  const totalBytes = bytes.byteLength;
  const totalLines = countLines(text);
  let suffix = `\n\n[truncated to ${max} UTF-8 bytes; original was ${totalLines} lines, ${totalBytes} bytes]`;
  let divider = `\n\n… [output truncated; original ${totalLines} lines, ${totalBytes} bytes] …\n\n`;
  if (opts.bufferStore) {
    const meta = opts.bufferStore.put(opts.callId, text);
    suffix = `\n\n[truncated to ${max} UTF-8 bytes; full output (${meta.totalLines} lines, ${meta.totalBytes} bytes) stored in ${meta.bufferId}; call read_tool_output(bufferId="${meta.bufferId}", offset, limit) to read]`;
    divider = `\n\n… [middle omitted; full ${meta.totalLines} lines, ${meta.totalBytes} bytes in ${meta.bufferId}] …\n\n`;
  } else if (opts.scratchDir) {
    const safe = opts.callId.replace(/[^A-Za-z0-9._-]/g, "_") || "call";
    const file = join(opts.scratchDir, `tool-${safe}.txt`);
    await mkdir(opts.scratchDir, { recursive: true });
    await writeFile(file, bytes);
    suffix = `\n\n[truncated to ${max} UTF-8 bytes; full ${totalLines} lines, ${totalBytes} bytes written to ${file}]`;
    divider = `\n\n… [middle omitted; full ${totalLines} lines, ${totalBytes} bytes written to ${file}] …\n\n`;
  }
  const suffixBytes = enc.encode(suffix).byteLength;
  const dividerBytes = enc.encode(divider).byteLength;
  const usableBoth = max - suffixBytes - dividerBytes;
  let result: S;
  if (usableBoth >= 64) {
    const headBudget = Math.floor(usableBoth * 0.6);
    const tailBudget = usableBoth - headBudget;
    const head = sliceUtf8HeadBytes(bytes, headBudget);
    const tail = sliceUtf8TailBytes(bytes, tailBudget);
    result = `${head}${divider}${tail}${suffix}`;
  } else {
    const headBudget = Math.max(0, max - suffixBytes);
    const head = sliceUtf8HeadBytes(bytes, headBudget);
    const combined = `${head}${suffix}`;
    const combinedBytes = enc.encode(combined);
    result = combinedBytes.byteLength <= max ? combined : sliceUtf8HeadBytes(combinedBytes, max);
  }
  return rich ? { ...rec, text: result } : result;
}

export function createStallGuardFetch(inner: FxFetch, stallMs: number, onStall: OnStall): FxFetch {
  return async (input, init) => {
    let [stalled, cancelRead] = [false, () => {}];
    const { ctrl, unlink } = linkAbort(init.signal, () => cancelRead());
    const fire = () => {
      if (stalled || ctrl.signal.aborted) return;
      stalled = true;
      onStall(stallMs);
      ctrl.abort(abortErr(`Stream stalled after ${stallMs}ms`));
      cancelRead();
    };
    const hdr = setTimeout(fire, stallMs);
    let res: Response;
    try {
      res = await inner(input, { ...init, signal: ctrl.signal });
    } catch (err) {
      unlink();
      throw err;
    } finally {
      clearTimeout(hdr);
    }
    if (!res.body) {
      unlink();
      return res;
    }
    const isSse = /text\/event-stream/i.test(res.headers.get("content-type") ?? "");
    const reader = res.body.getReader();
    cancelRead = () => void reader.cancel().catch(() => {});
    if (ctrl.signal.aborted) cancelRead();
    async function* watch() {
      const dec = new TextDecoder();
      let pending = "";
      let timer = setTimeout(fire, stallMs);
      try {
        for (;;) {
          if (ctrl.signal.aborted) throw ctrl.signal.reason ?? abortErr("Aborted");
          const { done, value } = await reader.read();
          if (ctrl.signal.aborted) throw ctrl.signal.reason ?? abortErr("Aborted");
          if (done) return;
          const lines = isSse ? (pending + dec.decode(value, { stream: true })).split(/\r?\n/) : [];
          if (isSse) pending = (lines.pop() ?? "").slice(0, 200);
          if (isSse ? lines.some((l) => l && !KEEP_ALIVE.test(l)) : value.byteLength > 0) {
            clearTimeout(timer);
            timer = setTimeout(fire, stallMs);
          }
          yield value;
        }
      } finally {
        clearTimeout(timer);
        unlink();
        void reader.cancel().catch(() => {});
      }
    }
    return new Response(ReadableStream.from(watch()), { status: res.status, headers: res.headers });
  };
}

export function createStreamErrorObserverFetch(
  inner: FxFetch,
  onStreamError: (err: unknown) => void,
): FxFetch {
  return async (input, init) => {
    const res = await inner(input, init);
    if (!res.body) return res;
    const reader = res.body.getReader();
    let closed = false;
    const observed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (closed) return;
        try {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) {
            closed = true;
            try {
              controller.close();
            } catch (err) {
              if (!isControllerClosedError(err)) throw err;
            }
            return;
          }
          try {
            controller.enqueue(value);
          } catch (err) {
            if (!isControllerClosedError(err)) throw err;
            closed = true;
          }
        } catch (err) {
          onStreamError(err);
          if (!closed) {
            closed = true;
            try {
              controller.error(err);
            } catch (e2) {
              if (!isControllerClosedError(e2)) throw e2;
            }
          }
        }
      },
      cancel(reason) {
        closed = true;
        return reader.cancel(reason);
      },
    });
    return new Response(observed, { status: res.status, headers: res.headers });
  };
}

export function createRetryFetch(inner: FxFetch, opts: RetryFetchOptions = {}): FxFetch {
  const maxR = opts.maxRetries ?? 3;
  const [base, maxD] = [opts.baseDelayMs ?? 250, opts.maxDelayMs ?? 30_000];
  const backoffFactor = opts.backoffFactor ?? 2;
  const jitterRatio = opts.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO;
  const backoffCfg = {
    baseDelayMs: base,
    maxDelayMs: maxD,
    backoffFactor,
    jitterRatio,
    random: opts.random,
  };
  return async (input, init) => {
    for (let i = 0; ; i++) {
      let res: Response;
      try {
        res = await inner(input, init);
      } catch (err) {
        if (init.signal?.aborted) throw err;
        opts.onTransportError?.(err);
        const detail = formatTransportError(err);
        if (!isTransientTransportError(err)) {
          opts.onFatalTransportError?.(err, detail);
          throw err;
        }
        if (i >= maxR) {
          opts.onTransportExhausted?.(err, i + 1, detail);
          throw abortErr(`Transport error after ${i + 1} attempts: ${detail}`);
        }
        const waitMs = computeBackoffMs(i, backoffCfg);
        const untilIso = new Date(Date.now() + waitMs).toISOString();
        const reason = `transport_error (${detail}; retry ${i + 1}/${maxR})`;
        opts.onProviderWait?.({ untilIso, reason });
        opts.onRetry?.({
          scope: "fetch",
          attempt: i + 1,
          maxRetries: maxR,
          delayMs: waitMs,
          reason: detail,
        });
        await sleepWithAbort(waitMs, init.signal);
        continue;
      }
      if (res.status >= 400 && !RETRYABLE.has(res.status)) {
        const detail = await extractProviderErrorDetail(res);
        opts.onRefused?.(res.status, detail);
        return res;
      }
      if (!RETRYABLE.has(res.status)) return res;
      void res.body?.cancel().catch(() => {});
      if (i >= maxR) {
        opts.onExhausted?.(res.status, i + 1);
        throw abortErr(`Provider HTTP ${res.status} after ${i + 1} attempts`);
      }
      const ra = parseRetryAfterMs(res.headers.get("retry-after"));
      const waitMs = ra ?? computeBackoffMs(i, backoffCfg);
      const kind = res.status === 429 ? "rate_limited" : "provider_error";
      const untilIso = new Date(Date.now() + waitMs).toISOString();
      const reason = `${kind} (HTTP ${res.status}; retry ${i + 1}/${maxR})`;
      opts.onProviderWait?.({ untilIso, reason });
      opts.onRetry?.({
        scope: "fetch",
        attempt: i + 1,
        maxRetries: maxR,
        delayMs: waitMs,
        reason: `${kind} (HTTP ${res.status})`,
      });
      await sleepWithAbort(waitMs, init.signal);
    }
  };
}

export function createTurnGuardController(limits: TurnLimits = {}, outer?: AbortSignal) {
  const { ctrl, unlink } = linkAbort(outer);
  const t0 = Date.now();
  let [calls, tokens] = [0, 0];
  const st = {
    signal: ctrl.signal,
    triggered: null as { readonly stopReason: GuardStopReason; readonly error?: S } | null,
    refused: null as S | null,
    limits,
    beforeModelCall() {
      let hit: GuardStopReason | null = null;
      if (limits.wallMs !== undefined && Date.now() - t0 >= limits.wallMs) hit = "wall_limit";
      else if (limits.maxTurns !== undefined && calls >= limits.maxTurns) hit = "turns_limit";
      else if (limits.maxTokens !== undefined && tokens >= limits.maxTokens) hit = "token_limit";
      if (hit) {
        st.trigger(hit);
        throw abortErr(hit);
      }
      calls++;
    },
    rollbackFailedModelCall() {
      if (calls > 0) calls--;
    },
    recordTokens: (d: number) => {
      if (Number.isFinite(d) && d > 0) tokens += d;
    },
    markRefused: (s: number, detail?: S) => {
      const clean = detail?.trim();
      st.refused = clean ? `Provider HTTP ${s}: ${clean}` : `Provider refused request (HTTP ${s})`;
    },
    trigger(stopReason: GuardStopReason, error?: S) {
      if (!st.triggered)
        st.triggered = error !== undefined ? { stopReason, error } : { stopReason };
      if (!ctrl.signal.aborted) ctrl.abort(abortErr(error ?? stopReason));
    },
    cancel() {
      if (!ctrl.signal.aborted) ctrl.abort(abortErr("Cancelled"));
    },
    dispose() {
      if (wallTimer) clearTimeout(wallTimer);
      unlink();
    },
  };
  const ms = limits.wallMs;
  const wallTimer = ms ? setTimeout(() => st.trigger("wall_limit"), ms) : null;
  return st;
}

export type TurnGuardState = ReturnType<typeof createTurnGuardController>;
