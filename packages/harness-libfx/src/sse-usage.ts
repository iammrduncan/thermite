import type { FxFetch } from "libfx";

type N = number | null;
type Obj = Record<string, unknown>;
type U1 = { tokensIn: N; tokensOut: N; cachedIn: N };
export type ScannedSseUsage = Readonly<
  U1 & { cacheWriteIn: N; reasoning: N; costUsd: N; serverCompletionMs?: N }
>;
type OnUsage = (u: ScannedSseUsage) => void;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const num = (v: unknown): N => (typeof v === "number" && Number.isFinite(v) ? v : null);
const pick = (...vs: unknown[]): N => vs.find((v): v is number => num(v) !== null) ?? null;
const nonNeg = (v: unknown): N =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
const pickCost = (...vs: unknown[]): N => {
  for (const v of vs) {
    const n = nonNeg(v);
    if (n !== null) return n;
  }
  return null;
};
export function feedSseLines(onJson: (parsed: Obj) => void) {
  const dec = new TextDecoder();
  let buf = "";
  const parse = (line: string) => {
    const raw = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!raw || raw === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // Skip malformed/non-JSON SSE data frames.
    }
    const p = obj(parsed);
    if (p) onJson(p);
  };
  return {
    push(chunk: Uint8Array) {
      const lines = (buf + dec.decode(chunk, { stream: true })).split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const l of lines) parse(l);
    },
    flush: () => parse(buf + dec.decode()),
  };
}

export function isControllerClosedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (rec.code === "ERR_INVALID_STATE") return true;
  return (
    typeof rec.message === "string" &&
    /controller is already closed|invalid state|cannot enqueue|cannot close/i.test(rec.message)
  );
}

export function extractUsageObject(u: Obj): ScannedSseUsage {
  const [pd, cd] = [obj(u.prompt_tokens_details), obj(u.completion_tokens_details)];
  const [id, od] = [obj(u.input_tokens_details), obj(u.output_tokens_details)];
  const [hit, miss] = [num(u.prompt_cache_hit_tokens), num(u.prompt_cache_miss_tokens)];
  const [aR, aW] = [num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens)];
  const [inp, ds] = [
    pick(u.input_tokens, u.inputTokens),
    hit !== null && miss !== null ? hit + miss : null,
  ];
  const cachedIn = pick(
    pd?.cached_tokens,
    id?.cached_tokens,
    hit,
    aR,
    u.cache_read_tokens,
    u.cacheReadTokens,
    u.cachedInputTokens,
  );
  const w1 = pick(pd?.cache_write_tokens, pd?.cache_creation_tokens, id?.cache_write_tokens);
  const w2 = pick(
    id?.cache_creation_tokens,
    aW,
    u.cache_write_tokens,
    u.cache_creation_tokens,
    u.cacheWriteTokens,
  );
  const tokensIn = num(u.prompt_tokens) ?? (inp !== null ? inp + (aR ?? 0) + (aW ?? 0) : ds);
  const tokensOut = pick(u.completion_tokens, u.output_tokens, u.outputTokens);
  const reasoning = pick(
    cd?.reasoning_tokens,
    od?.reasoning_tokens,
    u.reasoning_tokens,
    u.reasoningTokens,
  );
  const costUsd = pickCost(u.cost, u.total_cost, u.cost_usd);
  const c = { cachedIn: cachedIn ?? num(u.cached_tokens), cacheWriteIn: w1 ?? w2, reasoning };
  return { tokensIn, tokensOut, ...c, costUsd };
}

function posNum(v: unknown): N {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Extracts provider-reported server-side generation duration in milliseconds when present:
 * - `time_info.completion_time` (seconds, returned by OpenAI-compatible fast inference APIs)
 * - `x_groq.usage.completion_time` (seconds)
 * - `timings.predicted_ms` (milliseconds, returned by llama.cpp servers)
 */
export function extractServerCompletionMs(frame: Obj): number | null {
  const timeInfo = obj(frame.time_info);
  const compSec = posNum(timeInfo?.completion_time);
  if (compSec !== null) return compSec * 1000;
  const xGroqUsage = obj(obj(frame.x_groq)?.usage);
  const groqSec = posNum(xGroqUsage?.completion_time);
  if (groqSec !== null) return groqSec * 1000;
  const timings = obj(frame.timings);
  const predictedMs = posNum(timings?.predicted_ms);
  if (predictedMs !== null) return predictedMs;
  return null;
}

function mergeUsage(c: ScannedSseUsage | null, n: ScannedSseUsage): ScannedSseUsage {
  if (!c) return n;
  const a = { tokensIn: n.tokensIn ?? c.tokensIn, tokensOut: n.tokensOut ?? c.tokensOut };
  const b = { cachedIn: n.cachedIn ?? c.cachedIn, cacheWriteIn: n.cacheWriteIn ?? c.cacheWriteIn };
  const serverCompletionMs = n.serverCompletionMs ?? c.serverCompletionMs ?? null;
  return {
    ...a,
    ...b,
    reasoning: n.reasoning ?? c.reasoning,
    costUsd: n.costUsd ?? c.costUsd,
    ...(serverCompletionMs !== null ? { serverCompletionMs } : {}),
  };
}

export function createSseUsageFetch(inner: FxFetch, onUsage: OnUsage): FxFetch {
  return async (input, init) => {
    const res = await inner(input, init);
    const ct = res.headers.get("content-type") ?? "";
    if (!res.ok || !res.body || !/text\/event-stream/i.test(ct)) return res;
    let cur: ScannedSseUsage | null = null;
    const sse = feedSseLines((p) => {
      const u = obj(p.usage) ?? obj(obj(p.message)?.usage) ?? obj(obj(p.response)?.usage);
      const serverCompletionMs = extractServerCompletionMs(p);
      if (!u && serverCompletionMs === null) return;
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
      cur = mergeUsage(cur, serverCompletionMs !== null ? { ...base, serverCompletionMs } : base);
      onUsage(cur);
    });
    let cancelled = false;
    const tee = new TransformStream<Uint8Array, Uint8Array>({
      transform: (c, ctrl) => {
        try {
          sse.push(c);
        } catch {
          // Never disrupt the LLM stream from SSE usage scanning.
        }
        if (cancelled) return;
        try {
          ctrl.enqueue(c);
        } catch (err) {
          if (!isControllerClosedError(err)) throw err;
          cancelled = true;
        }
      },
      flush: () => {
        try {
          sse.flush();
        } catch {
          // Ignore trailing SSE usage parse errors on flush.
        }
        if (cur) onUsage(cur);
      },
      cancel: () => {
        cancelled = true;
      },
    });
    return new Response(res.body.pipeThrough(tee), { status: res.status, headers: res.headers });
  };
}

/**
 * Stabilizes the `id` field across SSE `data: {...}` JSON chunks of a single OpenCode Go response.
 * OpenCode Go can emit an initial proxy chunk ID followed by an upstream model-host chunk ID,
 * which causes `libfx` to terminate the turn with `ConflictingIdentity`. Locking every subsequent
 * JSON chunk's `id` to the first chunk's `id` keeps streaming turns intact without altering other
 * fields or non-SSE responses.
 */
export function stabilizeOpenCodeGoSseStream(res: Response): Response {
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok || !res.body || !/text\/event-stream/i.test(ct)) return res;
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = "";
  let firstId: string | undefined;
  let cancelled = false;

  const rewriteLine = (line: string): string => {
    const hasCr = line.endsWith("\r");
    const clean = hasCr ? line.slice(0, -1) : line;
    if (!clean.startsWith("data:")) return line;
    const payload = clean.slice(5).trimStart();
    if (!payload.startsWith("{")) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return line;
    }
    const rec = obj(parsed);
    if (!rec || typeof rec.id !== "string" || rec.id.length === 0) return line;
    if (firstId === undefined) {
      firstId = rec.id;
      return line;
    }
    if (rec.id === firstId) return line;
    return `data: ${JSON.stringify({ ...rec, id: firstId })}${hasCr ? "\r" : ""}`;
  };

  const enqueueSafe = (ctrl: TransformStreamDefaultController<Uint8Array>, text: string): void => {
    if (cancelled || !text) return;
    try {
      ctrl.enqueue(enc.encode(text));
    } catch (err) {
      if (!isControllerClosedError(err)) throw err;
      cancelled = true;
    }
  };

  const xform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      if (cancelled) return;
      const lines = (buf + dec.decode(chunk, { stream: true })).split("\n");
      buf = lines.pop() ?? "";
      if (lines.length > 0) {
        enqueueSafe(ctrl, `${lines.map(rewriteLine).join("\n")}\n`);
      }
    },
    flush(ctrl) {
      if (cancelled) {
        buf = "";
        return;
      }
      const tail = buf + dec.decode();
      buf = "";
      if (tail) enqueueSafe(ctrl, rewriteLine(tail));
    },
    cancel() {
      cancelled = true;
      buf = "";
    },
  });

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(res.body.pipeThrough(xform), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
