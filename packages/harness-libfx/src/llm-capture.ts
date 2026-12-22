import { randomUUID } from "node:crypto";
import type { FxFetch } from "libfx";
import {
  extractServerCompletionMs,
  extractUsageObject,
  feedSseLines,
  isControllerClosedError,
  type ScannedSseUsage,
} from "./sse-usage.ts";
import { formatTransportError, sanitizeErrorDetail } from "./transport-errors.ts";

export const SAFE_LLM_HEADER_ALLOWLIST = [
  "x-request-id",
  "anthropic-request-id",
  "retry-after",
] as const;

export const DEFAULT_MAX_LLM_CAPTURE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_LLM_ERROR_BODY_BYTES = 16 * 1024;

export type LlmExchangeRecord = Readonly<{
  requestId: string;
  runId: string;
  campaignId?: string | null;
  attemptId?: string | null;
  laneId?: string | null;
  role: string;
  sessionId: string;
  turnId?: string | null;
  providerId: string;
  modelId: string;
  apiShape: string;
  purpose: string;
  retryAttempt: number;
  httpStatus: number | null;
  startedAtMs: number;
  ttftMs: number | null;
  durationMs: number;
  serverCompletionMs?: number | null;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd?: number | null;
  stopReason: string | null;
  errorMessage: string | null;
  requestBody: Record<string, unknown> | null;
  responseBody: Record<string, unknown> | null;
  safeHeaders?: Readonly<Record<string, string>>;
}>;

export type LlmExchangeCallback = (exchange: LlmExchangeRecord) => void | Promise<void>;

export type LlmCaptureMeta = Readonly<{
  runId: string;
  campaignId?: string | null;
  attemptId?: string | null;
  laneId?: string | null;
  role: string;
  sessionId: string;
  turnId?: string | null;
  providerId: string;
  modelId: string;
  apiShape: string;
  purpose?: string;
  defaultCostUsd?: number | null;
  resolveCostUsd?: (usage: ScannedSseUsage | null) => number | null;
}>;

export type LlmCaptureFetchOptions = Readonly<{
  onExchange: LlmExchangeCallback;
  meta: LlmCaptureMeta | (() => LlmCaptureMeta);
  now?: () => number;
  maxCaptureBytes?: number;
  maxErrorBodyBytes?: number;
}>;

type Obj = Record<string, unknown>;
type CapturedToolCall = { id: string; name: string; arguments: string };

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const SENSITIVE_PARAM_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "proxy_authorization",
  "api_key",
  "apikey",
  "x-api-key",
  "x_api_key",
  "api-key",
  "x-goog-api-key",
  "x-auth-token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "cookie",
  "set-cookie",
  "secret",
  "password",
  "token",
]);

const enc = new TextEncoder();
const dec = new TextDecoder();

const asObj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");

const nonNegInt = (v: number | null | undefined): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

function mergeUsage(c: ScannedSseUsage | null, n: ScannedSseUsage): ScannedSseUsage {
  if (!c) return n;
  const serverCompletionMs = n.serverCompletionMs ?? c.serverCompletionMs ?? null;
  return {
    tokensIn: n.tokensIn ?? c.tokensIn,
    tokensOut: n.tokensOut ?? c.tokensOut,
    cachedIn: n.cachedIn ?? c.cachedIn,
    cacheWriteIn: n.cacheWriteIn ?? c.cacheWriteIn,
    reasoning: n.reasoning ?? c.reasoning,
    costUsd: n.costUsd ?? c.costUsd,
    ...(serverCompletionMs !== null ? { serverCompletionMs } : {}),
  };
}

function sliceUtf8Bytes(bytes: Uint8Array, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (bytes.byteLength <= maxBytes) return dec.decode(bytes);
  let end = maxBytes;
  const minIdx = Math.max(0, end - 4);
  let i = end - 1;
  while (i > minIdx && ((bytes[i] ?? 0) & 0xc0) === 0x80) i -= 1;
  const lead = bytes[i] ?? 0;
  const seqLen =
    lead < 0x80
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  if (end - i < seqLen) end = i;
  return dec.decode(bytes.subarray(0, end));
}

function extractSafeHeaders(headers: Headers): Readonly<Record<string, string>> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  for (const key of SAFE_LLM_HEADER_ALLOWLIST) {
    const val = headers.get(key);
    if (val?.trim()) {
      out[key] = val.trim().slice(0, 256);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function isAbortLike(err: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === "AbortError" || rec.code === "ABORT_ERR";
}

function pickJsonErrorMessage(v: unknown): string | undefined {
  const o = asObj(v);
  if (!o) return undefined;
  const err = o.error;
  if (typeof err === "string" && err.trim()) return err;
  const eo = asObj(err);
  if (eo) {
    if (typeof eo.message === "string" && eo.message.trim()) return eo.message;
    if (typeof eo.detail === "string" && eo.detail.trim()) return eo.detail;
    if (typeof eo.type === "string" && eo.type.trim()) return eo.type;
  }
  if (typeof o.detail === "string" && o.detail.trim()) return o.detail;
  const d = asObj(o.detail);
  if (d && typeof d.message === "string" && d.message.trim()) return d.message;
  if (typeof o.message === "string" && o.message.trim()) return o.message;
  return undefined;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body || maxBytes <= 0) return "";
  const reader = res.body.getReader();
  const streamDec = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + streamDec.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        const take = value.subarray(0, Math.max(0, value.byteLength - (size - maxBytes)));
        return text + streamDec.decode(take);
      }
      text += streamDec.decode(value, { stream: true });
    }
  } catch {
    return text;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const o = asObj(item);
    if (!o) continue;
    if (
      (o.type === "text" || o.type === "input_text" || o.type === "output_text") &&
      asStr(o.text)
    ) {
      parts.push(asStr(o.text));
    }
  }
  return parts.join("\n");
}

function boundJsonValue(value: unknown, budget: { rem: number; truncated: boolean }): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    const bytes = enc.encode(value);
    if (bytes.byteLength <= budget.rem) {
      budget.rem -= bytes.byteLength;
      return value;
    }
    budget.truncated = true;
    const take = Math.max(0, budget.rem);
    budget.rem = 0;
    return take > 0 ? `${sliceUtf8Bytes(bytes, take)}…` : "";
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (budget.rem <= 0) {
        budget.truncated = true;
        break;
      }
      out.push(boundJsonValue(item, budget));
    }
    return out;
  }
  const o = asObj(value);
  if (!o) return String(value);
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE_PARAM_KEYS.has(k.toLowerCase())) continue;
    if (budget.rem <= 0) {
      budget.truncated = true;
      break;
    }
    out[k] = boundJsonValue(v, budget);
  }
  return out;
}

function normalizeRequestBody(rawBody: RequestInit["body"], maxCaptureBytes: number): Obj | null {
  if (rawBody === null || rawBody === undefined) return null;
  let bytes: Uint8Array;
  if (typeof rawBody === "string") {
    bytes = enc.encode(rawBody);
  } else if (rawBody instanceof Uint8Array) {
    bytes = rawBody;
  } else if (rawBody instanceof ArrayBuffer) {
    bytes = new Uint8Array(rawBody);
  } else if (ArrayBuffer.isView(rawBody)) {
    bytes = new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength === 0) return null;

  const maxParseBytes = Math.max(maxCaptureBytes * 2, 64 * 1024);
  if (bytes.byteLength > maxParseBytes) {
    return {
      raw: sliceUtf8Bytes(bytes, maxCaptureBytes),
      truncated: true,
      originalBytes: bytes.byteLength,
    };
  }

  const rawText = dec.decode(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const truncated = bytes.byteLength > maxCaptureBytes;
    return {
      raw: truncated ? sliceUtf8Bytes(bytes, maxCaptureBytes) : rawText,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const obj = asObj(parsed);
  if (!obj) {
    const truncated = bytes.byteLength > maxCaptureBytes;
    return {
      raw: truncated ? sliceUtf8Bytes(bytes, maxCaptureBytes) : rawText,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const systemParts: string[] = [];
  if (typeof obj.system === "string" && obj.system) {
    systemParts.push(obj.system);
  } else if (Array.isArray(obj.system)) {
    const joined = extractTextFromContent(obj.system);
    if (joined) systemParts.push(joined);
  }
  if (typeof obj.instructions === "string" && obj.instructions) {
    systemParts.push(obj.instructions);
  }

  let messages: unknown[] | undefined;
  const msgSource = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.prompt)
      ? obj.prompt
      : undefined;
  if (msgSource) {
    const rest: unknown[] = [];
    for (const item of msgSource) {
      const m = asObj(item);
      if (m && (m.role === "system" || m.role === "developer")) {
        const text = extractTextFromContent(m.content);
        if (text) systemParts.push(text);
      } else {
        rest.push(item);
      }
    }
    messages = rest;
  } else if (Array.isArray(obj.input)) {
    messages = obj.input;
  } else if (typeof obj.input === "string") {
    messages = [{ role: "user", content: obj.input }];
  } else if (typeof obj.prompt === "string") {
    messages = [{ role: "user", content: obj.prompt }];
  }

  const tools = Array.isArray(obj.tools) && obj.tools.length > 0 ? obj.tools : undefined;
  const params: Obj = {};
  for (const [k, v] of Object.entries(obj)) {
    if (
      k === "system" ||
      k === "instructions" ||
      k === "messages" ||
      k === "input" ||
      k === "prompt" ||
      k === "tools" ||
      SENSITIVE_PARAM_KEYS.has(k.toLowerCase())
    ) {
      continue;
    }
    params[k] = v;
  }

  const structured: Obj = {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    ...(messages !== undefined ? { messages } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(Object.keys(params).length > 0 ? { params } : {}),
  };

  if (bytes.byteLength <= maxCaptureBytes) return structured;
  const budget = { rem: maxCaptureBytes, truncated: false };
  const bounded = boundJsonValue(structured, budget) as Obj;
  return budget.truncated ? { ...bounded, captureTruncated: true } : bounded;
}

function createSseReassembler(startedAtMs: number, now: () => number, maxCaptureBytes: number) {
  let text = "";
  let reasoning = "";
  let usedBytes = 0;
  let captureTruncated = false;
  let ttftMs: number | null = null;
  let stopReason: string | null = null;
  let streamError: string | null = null;
  let usage: ScannedSseUsage | null = null;
  const toolCalls = new Map<string, CapturedToolCall>();

  const markFirstToken = () => {
    if (ttftMs === null) {
      ttftMs = Math.max(0, Math.round(now() - startedAtMs));
    }
  };

  const takeBounded = (delta: string): string => {
    if (!delta) return "";
    const rem = maxCaptureBytes - usedBytes;
    if (rem <= 0) {
      captureTruncated = true;
      return "";
    }
    const b = enc.encode(delta);
    if (b.byteLength <= rem) {
      usedBytes += b.byteLength;
      return delta;
    }
    captureTruncated = true;
    usedBytes = maxCaptureBytes;
    return sliceUtf8Bytes(b, rem);
  };

  const appendText = (delta: string) => {
    if (!delta) return;
    markFirstToken();
    text += takeBounded(delta);
  };

  const appendReasoning = (delta: string) => {
    if (!delta) return;
    markFirstToken();
    reasoning += takeBounded(delta);
  };

  const upsertToolCall = (
    key: string,
    patch: { id?: string; name?: string; argsDelta?: string },
  ) => {
    const existing = toolCalls.get(key) ?? { id: "", name: "", arguments: "" };
    if (patch.id) existing.id = patch.id;
    if (patch.name) existing.name = patch.name;
    if (patch.argsDelta) {
      existing.arguments += takeBounded(patch.argsDelta);
    }
    toolCalls.set(key, existing);
    if (patch.id || patch.name || patch.argsDelta) markFirstToken();
  };

  const recordUsage = (u: Obj | null, serverCompletionMs?: number | null) => {
    if (!u && (serverCompletionMs === undefined || serverCompletionMs === null)) return;
    const base: ScannedSseUsage = u
      ? extractUsageObject(u)
      : {
          tokensIn: null,
          tokensOut: null,
          cachedIn: null,
          cacheWriteIn: null,
          reasoning: null,
          costUsd: null,
        };
    usage = mergeUsage(
      usage,
      serverCompletionMs !== undefined && serverCompletionMs !== null
        ? { ...base, serverCompletionMs }
        : base,
    );
  };

  const sse = feedSseLines((p) => {
    const serverCompletionMs = extractServerCompletionMs(p);
    recordUsage(asObj(p.usage), serverCompletionMs);
    recordUsage(asObj(asObj(p.message)?.usage));
    recordUsage(asObj(asObj(p.response)?.usage));

    // 1. OpenAI Chat Completions & Anthropic-shim-translated SSE
    if (Array.isArray(p.choices)) {
      const choice = asObj(p.choices[0]);
      if (choice) {
        const delta = asObj(choice.delta);
        if (delta) {
          const content = asStr(delta.content);
          if (content) appendText(content);
          const reason = asStr(delta.reasoning_content) || asStr(delta.reasoning);
          if (reason) appendReasoning(reason);
          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls) {
              const tc = asObj(rawTc);
              if (!tc) continue;
              const fn = asObj(tc.function);
              const idx = typeof tc.index === "number" ? tc.index : toolCalls.size;
              upsertToolCall(`idx:${idx}`, {
                id: asStr(tc.id) || undefined,
                name: asStr(fn?.name) || undefined,
                argsDelta: typeof fn?.arguments === "string" ? fn.arguments : undefined,
              });
            }
          }
        }
        const fr = asStr(choice.finish_reason);
        if (fr) stopReason = fr;
      }
      return;
    }

    const evType = asStr(p.type);
    if (!evType) {
      const errMsg = pickJsonErrorMessage(p);
      if (errMsg) streamError = sanitizeErrorDetail(errMsg) ?? errMsg;
      return;
    }

    // 2. OpenAI Responses API SSE (openai_responses / chatgpt_plan / grok_plan)
    if (evType === "response.output_text.delta") {
      appendText(asStr(p.delta));
    } else if (
      evType === "response.reasoning_summary_text.delta" ||
      evType === "response.reasoning_text.delta" ||
      evType === "response.reasoning.delta"
    ) {
      appendReasoning(asStr(p.delta));
    } else if (evType === "response.output_item.added") {
      const item = asObj(p.item);
      if (item?.type === "function_call") {
        const key =
          typeof p.output_index === "number"
            ? `out:${p.output_index}`
            : `id:${asStr(item.id) || asStr(item.call_id) || String(toolCalls.size)}`;
        upsertToolCall(key, {
          id: asStr(item.call_id) || asStr(item.id) || undefined,
          name: asStr(item.name) || undefined,
          argsDelta: asStr(item.arguments) || undefined,
        });
      }
    } else if (evType === "response.function_call_arguments.delta") {
      const key =
        typeof p.output_index === "number"
          ? `out:${p.output_index}`
          : `id:${asStr(p.item_id) || "0"}`;
      upsertToolCall(key, { argsDelta: asStr(p.delta) });
    } else if (evType === "response.function_call_arguments.done") {
      const key =
        typeof p.output_index === "number"
          ? `out:${p.output_index}`
          : `id:${asStr(p.item_id) || "0"}`;
      const existing = toolCalls.get(key);
      if (!existing?.arguments && typeof p.arguments === "string") {
        upsertToolCall(key, { name: asStr(p.name) || undefined, argsDelta: p.arguments });
      }
    } else if (
      evType === "response.completed" ||
      evType === "response.incomplete" ||
      evType === "response.failed"
    ) {
      const resp = asObj(p.response);
      const status = asStr(resp?.status);
      if (evType === "response.failed" || status === "failed") {
        stopReason = "error";
        const errMsg = pickJsonErrorMessage(resp ?? p);
        if (errMsg) streamError = sanitizeErrorDetail(errMsg) ?? errMsg;
      } else if (evType === "response.incomplete" || status === "incomplete") {
        const reason = asStr(asObj(resp?.incomplete_details)?.reason);
        stopReason = reason || "length";
      } else {
        stopReason = toolCalls.size > 0 ? "tool_calls" : "stop";
      }
      if (!text && Array.isArray(resp?.output)) {
        for (const rawItem of resp.output) {
          const item = asObj(rawItem);
          if (!item) continue;
          if (item.type === "message") {
            const msgText = extractTextFromContent(item.content);
            if (msgText) appendText(msgText);
          } else if (item.type === "function_call" && toolCalls.size === 0) {
            upsertToolCall(
              `id:${asStr(item.call_id) || asStr(item.id) || String(toolCalls.size)}`,
              {
                id: asStr(item.call_id) || asStr(item.id) || undefined,
                name: asStr(item.name) || undefined,
                argsDelta: asStr(item.arguments) || undefined,
              },
            );
          }
        }
      }
    }
    // 3. Raw Anthropic Messages SSE
    else if (evType === "content_block_start") {
      const block = asObj(p.content_block);
      const idx = typeof p.index === "number" ? p.index : toolCalls.size;
      if (block?.type === "tool_use") {
        upsertToolCall(`anth:${idx}`, {
          id: asStr(block.id) || `tool_${idx}`,
          name: asStr(block.name) || undefined,
        });
      } else if (block?.type === "text" && asStr(block.text)) {
        appendText(asStr(block.text));
      } else if (block?.type === "thinking" && asStr(block.thinking)) {
        appendReasoning(asStr(block.thinking));
      }
    } else if (evType === "content_block_delta") {
      const delta = asObj(p.delta);
      const idx = typeof p.index === "number" ? p.index : 0;
      if (delta?.type === "text_delta") {
        appendText(asStr(delta.text));
      } else if (delta?.type === "thinking_delta") {
        appendReasoning(asStr(delta.thinking));
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        upsertToolCall(`anth:${idx}`, { argsDelta: delta.partial_json });
      }
    } else if (evType === "message_delta") {
      const sr = asStr(asObj(p.delta)?.stop_reason);
      if (sr) {
        stopReason = sr === "tool_use" ? "tool_calls" : sr === "max_tokens" ? "length" : sr;
      }
    }
    // 4. Vercel AI Gateway SSE
    else if (evType === "text-delta") {
      appendText(asStr(p.delta) || asStr(p.textDelta));
    } else if (evType === "reasoning-delta") {
      appendReasoning(asStr(p.delta) || asStr(p.textDelta));
    } else if (evType === "tool-call") {
      const id = asStr(p.toolCallId) || asStr(p.id) || `tool_${toolCalls.size}`;
      const argsVal = p.input ?? p.args;
      const argsStr =
        typeof argsVal === "string"
          ? argsVal
          : argsVal !== undefined
            ? JSON.stringify(argsVal)
            : "";
      upsertToolCall(`gw:${id}`, {
        id,
        name: asStr(p.toolName) || asStr(p.name) || undefined,
        argsDelta: argsStr || undefined,
      });
    } else if (evType === "finish") {
      const fr = asStr(p.finishReason);
      if (fr) stopReason = fr;
    } else if (evType === "error") {
      const errMsg = pickJsonErrorMessage(p) ?? asStr(p.message);
      streamError =
        sanitizeErrorDetail(errMsg || "Provider stream error") ?? "Provider stream error";
      stopReason = "error";
    }
  });

  return {
    push: (chunk: Uint8Array) => sse.push(chunk),
    flush: () => sse.flush(),
    snapshot() {
      const calls = [...toolCalls.values()];
      const body: Obj = {
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
        ...(streamError ? { error: streamError } : {}),
        ...(captureTruncated ? { captureTruncated: true } : {}),
      };
      return {
        ttftMs,
        usage,
        stopReason,
        streamError,
        responseBody: Object.keys(body).length > 0 ? body : null,
      };
    },
  };
}

function parseNonSseResponse(
  rawText: string,
  durationMs: number,
  captureTruncated: boolean,
): {
  ttftMs: number | null;
  usage: ScannedSseUsage | null;
  stopReason: string | null;
  errorMessage: string | null;
  responseBody: Obj | null;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ttftMs: null, usage: null, stopReason: null, errorMessage: null, responseBody: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ttftMs: null,
      usage: null,
      stopReason: null,
      errorMessage: null,
      responseBody: { raw: trimmed, ...(captureTruncated ? { captureTruncated: true } : {}) },
    };
  }
  const p = asObj(parsed);
  if (!p) {
    return {
      ttftMs: null,
      usage: null,
      stopReason: null,
      errorMessage: null,
      responseBody: { raw: trimmed, ...(captureTruncated ? { captureTruncated: true } : {}) },
    };
  }

  let text = "";
  let reasoning = "";
  const toolCalls: CapturedToolCall[] = [];
  let stopReason: string | null = null;
  let errorMessage: string | null = null;
  const usageObj = asObj(p.usage) ?? asObj(asObj(p.response)?.usage);
  const serverCompletionMs = extractServerCompletionMs(p);
  const usageBase = usageObj
    ? extractUsageObject(usageObj)
    : serverCompletionMs !== null
      ? {
          tokensIn: null,
          tokensOut: null,
          cachedIn: null,
          cacheWriteIn: null,
          reasoning: null,
          costUsd: null,
        }
      : null;
  const usage =
    usageBase && serverCompletionMs !== null ? { ...usageBase, serverCompletionMs } : usageBase;

  if (Array.isArray(p.choices)) {
    const choice = asObj(p.choices[0]);
    const msg = asObj(choice?.message);
    text = extractTextFromContent(msg?.content);
    reasoning = asStr(msg?.reasoning_content) || asStr(msg?.reasoning);
    if (Array.isArray(msg?.tool_calls)) {
      for (const rawTc of msg.tool_calls) {
        const tc = asObj(rawTc);
        const fn = asObj(tc?.function);
        if (!tc || !fn) continue;
        toolCalls.push({
          id: asStr(tc.id),
          name: asStr(fn.name),
          arguments: asStr(fn.arguments),
        });
      }
    }
    stopReason = asStr(choice?.finish_reason) || null;
  } else if (Array.isArray(p.output)) {
    for (const rawItem of p.output) {
      const item = asObj(rawItem);
      if (!item) continue;
      if (item.type === "message") {
        const t = extractTextFromContent(item.content);
        if (t) text = text ? `${text}\n${t}` : t;
      } else if (item.type === "reasoning") {
        const r = extractTextFromContent(item.summary ?? item.content);
        if (r) reasoning = reasoning ? `${reasoning}\n${r}` : r;
      } else if (item.type === "function_call") {
        toolCalls.push({
          id: asStr(item.call_id) || asStr(item.id),
          name: asStr(item.name),
          arguments: asStr(item.arguments),
        });
      }
    }
    const status = asStr(p.status);
    stopReason =
      status === "completed" ? (toolCalls.length > 0 ? "tool_calls" : "stop") : status || null;
  } else if (Array.isArray(p.content)) {
    for (const rawBlock of p.content) {
      const b = asObj(rawBlock);
      if (!b) continue;
      if (b.type === "text" && asStr(b.text)) {
        text += asStr(b.text);
      } else if (b.type === "thinking" && asStr(b.thinking)) {
        reasoning += asStr(b.thinking);
      } else if (b.type === "tool_use") {
        toolCalls.push({
          id: asStr(b.id),
          name: asStr(b.name),
          arguments: b.input !== undefined ? JSON.stringify(b.input) : "{}",
        });
      }
    }
    const sr = asStr(p.stop_reason);
    stopReason = sr === "tool_use" ? "tool_calls" : sr === "max_tokens" ? "length" : sr || null;
  }

  const errMsg = pickJsonErrorMessage(p);
  if (errMsg) {
    errorMessage = sanitizeErrorDetail(errMsg) ?? errMsg;
  }

  const hasContent = Boolean(text || reasoning || toolCalls.length > 0);
  const body: Obj = {
    ...(text ? { text } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(captureTruncated ? { captureTruncated: true } : {}),
  };

  return {
    ttftMs: hasContent ? durationMs : null,
    usage,
    stopReason,
    errorMessage,
    responseBody: Object.keys(body).length > 0 ? body : { raw: p },
  };
}

function safeEmit(cb: LlmExchangeCallback, record: LlmExchangeRecord): void {
  try {
    const res = cb(record);
    if (res && typeof (res as PromiseLike<void>).then === "function") {
      void Promise.resolve(res).catch(() => {
        // Capture callbacks must never crash or reject back into the LLM stream.
      });
    }
  } catch {
    // Capture callbacks must never throw back into the LLM stream.
  }
}

function buildRecord(
  meta: LlmCaptureMeta,
  fields: {
    requestId: string;
    retryAttempt: number;
    httpStatus: number | null;
    startedAtMs: number;
    ttftMs: number | null;
    durationMs: number;
    usage: ScannedSseUsage | null;
    stopReason: string | null;
    errorMessage: string | null;
    requestBody: Obj | null;
    responseBody: Obj | null;
    safeHeaders?: Readonly<Record<string, string>>;
  },
): LlmExchangeRecord {
  const costUsd = meta.resolveCostUsd
    ? meta.resolveCostUsd(fields.usage)
    : (fields.usage?.costUsd ?? meta.defaultCostUsd ?? null);
  const rawServerMs = fields.usage?.serverCompletionMs;
  const serverCompletionMs =
    typeof rawServerMs === "number" && Number.isFinite(rawServerMs) && rawServerMs > 0
      ? rawServerMs
      : null;
  return {
    requestId: fields.requestId,
    runId: meta.runId,
    ...(meta.campaignId !== undefined ? { campaignId: meta.campaignId } : {}),
    ...(meta.attemptId !== undefined ? { attemptId: meta.attemptId } : {}),
    ...(meta.laneId !== undefined ? { laneId: meta.laneId } : {}),
    role: meta.role,
    sessionId: meta.sessionId,
    ...(meta.turnId !== undefined ? { turnId: meta.turnId } : {}),
    providerId: meta.providerId,
    modelId: meta.modelId,
    apiShape: meta.apiShape,
    purpose: meta.purpose ?? "agent",
    retryAttempt: fields.retryAttempt,
    httpStatus: fields.httpStatus,
    startedAtMs: fields.startedAtMs,
    ttftMs: fields.ttftMs,
    durationMs: fields.durationMs,
    ...(serverCompletionMs !== null ? { serverCompletionMs } : {}),
    tokensIn: nonNegInt(fields.usage?.tokensIn),
    tokensOut: nonNegInt(fields.usage?.tokensOut),
    cacheReadTokens: nonNegInt(fields.usage?.cachedIn),
    cacheWriteTokens: nonNegInt(fields.usage?.cacheWriteIn),
    reasoningTokens: nonNegInt(fields.usage?.reasoning),
    costUsd,
    stopReason: fields.stopReason,
    errorMessage: fields.errorMessage,
    requestBody: fields.requestBody,
    responseBody: fields.responseBody,
    ...(fields.safeHeaders ? { safeHeaders: fields.safeHeaders } : {}),
  };
}

export function createLlmCaptureFetch(inner: FxFetch, opts: LlmCaptureFetchOptions): FxFetch {
  const now = opts.now ?? Date.now;
  const maxCaptureBytes = Math.max(
    256,
    Math.floor(opts.maxCaptureBytes ?? DEFAULT_MAX_LLM_CAPTURE_BYTES),
  );
  const maxErrorBodyBytes = Math.max(
    256,
    Math.floor(opts.maxErrorBodyBytes ?? DEFAULT_MAX_LLM_ERROR_BODY_BYTES),
  );
  let nextRetryAttempt = 0;

  return async (input, init) => {
    const meta = typeof opts.meta === "function" ? opts.meta() : opts.meta;
    const requestId = `llm_${randomUUID()}`;
    const retryAttempt = nextRetryAttempt;
    const startedAtMs = Math.round(now());
    let requestBody: Obj | null = null;
    try {
      requestBody = normalizeRequestBody(init.body, maxCaptureBytes);
    } catch {
      requestBody = null;
    }

    let res: Response;
    try {
      res = await inner(input, init);
    } catch (err) {
      nextRetryAttempt = isAbortLike(err, init.signal) ? 0 : retryAttempt + 1;
      const durationMs = Math.max(0, Math.round(now() - startedAtMs));
      const errorMessage = formatTransportError(err);
      const stopReason = isAbortLike(err, init.signal) ? "aborted" : "error";
      safeEmit(
        opts.onExchange,
        buildRecord(meta, {
          requestId,
          retryAttempt,
          httpStatus: null,
          startedAtMs,
          ttftMs: null,
          durationMs,
          usage: null,
          stopReason,
          errorMessage,
          requestBody,
          responseBody: { error: errorMessage },
        }),
      );
      throw err;
    }

    nextRetryAttempt = RETRYABLE_HTTP_STATUSES.has(res.status) ? retryAttempt + 1 : 0;
    const safeHeaders = extractSafeHeaders(res.headers);

    if (!res.ok) {
      let rawErr = "";
      try {
        rawErr = (await readBoundedText(res.clone(), maxErrorBodyBytes)).trim();
      } catch {
        rawErr = "";
      }
      let extracted: string | undefined;
      if (rawErr.startsWith("{") || rawErr.startsWith("[")) {
        try {
          extracted = pickJsonErrorMessage(JSON.parse(rawErr));
        } catch {
          extracted = undefined;
        }
      }
      const errorMessage =
        sanitizeErrorDetail(extracted ?? rawErr) ?? `Provider HTTP ${res.status}`;
      const scrubbedSnippet = rawErr
        ? (sanitizeErrorDetail(rawErr, maxErrorBodyBytes) ?? errorMessage)
        : errorMessage;
      const durationMs = Math.max(0, Math.round(now() - startedAtMs));
      safeEmit(
        opts.onExchange,
        buildRecord(meta, {
          requestId,
          retryAttempt,
          httpStatus: res.status,
          startedAtMs,
          ttftMs: null,
          durationMs,
          usage: null,
          stopReason: "error",
          errorMessage,
          requestBody,
          responseBody: { error: scrubbedSnippet },
          safeHeaders,
        }),
      );
      return res;
    }

    if (!res.body) {
      const durationMs = Math.max(0, Math.round(now() - startedAtMs));
      safeEmit(
        opts.onExchange,
        buildRecord(meta, {
          requestId,
          retryAttempt,
          httpStatus: res.status,
          startedAtMs,
          ttftMs: null,
          durationMs,
          usage: null,
          stopReason: null,
          errorMessage: null,
          requestBody,
          responseBody: null,
          safeHeaders,
        }),
      );
      return res;
    }

    const ct = res.headers.get("content-type") ?? "";
    const isSse = /text\/event-stream/i.test(ct);

    if (isSse) {
      const acc = createSseReassembler(startedAtMs, now, maxCaptureBytes);
      let emitted = false;
      const finalize = (streamErr: unknown) => {
        if (emitted) return;
        emitted = true;
        try {
          acc.flush();
        } catch {
          // Ignore capture parser errors on finalize.
        }
        const snap = acc.snapshot();
        const durationMs = Math.max(snap.ttftMs ?? 0, Math.round(now() - startedAtMs));
        const errMsg = streamErr != null ? formatTransportError(streamErr) : snap.streamError;
        const stopReason =
          streamErr != null
            ? isAbortLike(streamErr, init.signal)
              ? "aborted"
              : "error"
            : snap.stopReason;
        const responseBody =
          errMsg && !snap.responseBody?.error
            ? { ...(snap.responseBody ?? {}), error: errMsg }
            : snap.responseBody;
        safeEmit(
          opts.onExchange,
          buildRecord(meta, {
            requestId,
            retryAttempt,
            httpStatus: res.status,
            startedAtMs,
            ttftMs: snap.ttftMs,
            durationMs,
            usage: snap.usage,
            stopReason,
            errorMessage: errMsg,
            requestBody,
            responseBody,
            safeHeaders,
          }),
        );
      };

      let cancelled = false;
      const tee = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctrl) {
          try {
            acc.push(chunk);
          } catch {
            // Never disrupt the LLM stream from capture parsing.
          }
          if (cancelled) return;
          try {
            ctrl.enqueue(chunk);
          } catch (err) {
            if (!isControllerClosedError(err)) throw err;
            cancelled = true;
          }
        },
        flush() {
          try {
            acc.flush();
          } catch {
            // Ignore capture parser errors on flush.
          }
          finalize(null);
        },
        cancel(reason) {
          cancelled = true;
          const snap = acc.snapshot();
          const cleanDone =
            reason === undefined &&
            !init.signal?.aborted &&
            snap.stopReason !== null &&
            snap.stopReason !== "error" &&
            snap.streamError === null;
          finalize(
            cleanDone ? null : (reason ?? new DOMException("Stream cancelled", "AbortError")),
          );
        },
      });
      void res.body.pipeTo(tee.writable).catch((err) => {
        finalize(err);
      });
      return new Response(tee.readable, { status: res.status, headers: res.headers });
    }

    // Non-SSE ok response (e.g. application/json): pass-through with bounded capture.
    const rawChunks: Uint8Array[] = [];
    let capturedBytes = 0;
    let captureTruncated = false;
    let emitted = false;
    const finalizeNonSse = (streamErr: unknown) => {
      if (emitted) return;
      emitted = true;
      const durationMs = Math.max(0, Math.round(now() - startedAtMs));
      const total = new Uint8Array(capturedBytes);
      let off = 0;
      for (const c of rawChunks) {
        total.set(c, off);
        off += c.byteLength;
      }
      const rawText = dec.decode(total);
      const parsed = parseNonSseResponse(rawText, durationMs, captureTruncated);
      const errMsg = streamErr != null ? formatTransportError(streamErr) : parsed.errorMessage;
      const stopReason =
        streamErr != null
          ? isAbortLike(streamErr, init.signal)
            ? "aborted"
            : "error"
          : parsed.stopReason;
      const responseBody =
        errMsg && !parsed.responseBody?.error
          ? { ...(parsed.responseBody ?? {}), error: errMsg }
          : parsed.responseBody;
      safeEmit(
        opts.onExchange,
        buildRecord(meta, {
          requestId,
          retryAttempt,
          httpStatus: res.status,
          startedAtMs,
          ttftMs: streamErr != null ? null : parsed.ttftMs,
          durationMs,
          usage: parsed.usage,
          stopReason,
          errorMessage: errMsg,
          requestBody,
          responseBody,
          safeHeaders,
        }),
      );
    };

    let cancelled = false;
    const tee = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        if (!cancelled) {
          try {
            ctrl.enqueue(chunk);
          } catch (err) {
            if (!isControllerClosedError(err)) throw err;
            cancelled = true;
          }
        }
        const rem = maxCaptureBytes - capturedBytes;
        if (rem <= 0) {
          captureTruncated = true;
          return;
        }
        if (chunk.byteLength <= rem) {
          rawChunks.push(chunk.slice());
          capturedBytes += chunk.byteLength;
        } else {
          rawChunks.push(chunk.subarray(0, rem).slice());
          capturedBytes = maxCaptureBytes;
          captureTruncated = true;
        }
      },
      flush() {
        finalizeNonSse(null);
      },
      cancel(reason) {
        cancelled = true;
        finalizeNonSse(reason ?? new DOMException("Stream cancelled", "AbortError"));
      },
    });
    void res.body.pipeTo(tee.writable).catch((err) => {
      finalizeNonSse(err);
    });
    return new Response(tee.readable, { status: res.status, headers: res.headers });
  };
}
