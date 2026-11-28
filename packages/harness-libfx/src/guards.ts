import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TurnLimits } from "@thermite/core/plugin";
import type { FxFetch } from "libfx";

export const LIBFX_PIN = "0.0.18" as const;
export const HOST_TOOL_CAP_BYTES = 60 * 1024;
export type GuardStopReason = "turns_limit" | "token_limit" | "wall_limit" | "error";
export type ProviderWaitInfo = Readonly<{ untilIso: string; reason: string }>;
type R1 = { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
type R2 = { onProviderWait?: (w: ProviderWaitInfo) => void; onRefused?: (s: number) => void };
type OnEx = (s: number, n: number) => void;
export type RetryFetchOptions = Readonly<R1 & R2 & { onExhausted?: OnEx }>;
type CapOpts = { callId: string; scratchDir?: string; maxBytes?: number };
type OnStall = (ms: number) => void;
type S = string;
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const REFUSED = new Set([401, 402, 403]);
const KEEP_ALIVE = /^(?::|event:\s*ping\s*$|data:\s*\{\s*"type"\s*:\s*"ping"\s*\}\s*$)/;
const enc = new TextEncoder();
const trimSlash = (u: S) => (u.endsWith("/") ? u.slice(0, -1) : u);
const abortErr = (msg: S) => new DOMException(msg, "AbortError");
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

export async function capToolOutput(value: unknown, opts: CapOpts): Promise<unknown> {
  const max = opts.maxBytes ?? HOST_TOOL_CAP_BYTES;
  if (value === undefined) return "";
  const rec = value && typeof value === "object" ? (value as Record<S, unknown>) : null;
  const rich = rec?.type === "libfx.tool-result" && typeof rec.text === "string";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const text = rich ? (rec.text as S) : raw;
  if (text === undefined) return "";
  const bytes = enc.encode(text);
  if (bytes.byteLength <= max) return value;
  let suffix = `\n\n[truncated to ${max} UTF-8 bytes; original was ${bytes.byteLength} bytes]`;
  if (opts.scratchDir) {
    const safe = opts.callId.replace(/[^A-Za-z0-9._-]/g, "_") || "call";
    const file = join(opts.scratchDir, `tool-${safe}.txt`);
    await mkdir(opts.scratchDir, { recursive: true });
    await writeFile(file, bytes);
    suffix = `\n\n[truncated to ${max} UTF-8 bytes; full ${bytes.byteLength} bytes written to ${file}]`;
  }
  let end = Math.max(0, max - enc.encode(suffix).byteLength);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  const head = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
  return rich ? { ...rec, text: `${head}${suffix}` } : `${head}${suffix}`;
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

export function createRetryFetch(inner: FxFetch, opts: RetryFetchOptions = {}): FxFetch {
  const maxR = opts.maxRetries ?? 3;
  const [base, maxD] = [opts.baseDelayMs ?? 250, opts.maxDelayMs ?? 30_000];
  return async (input, init) => {
    for (let i = 0; ; i++) {
      const res = await inner(input, init);
      if (REFUSED.has(res.status)) {
        opts.onRefused?.(res.status);
        return res;
      }
      if (!RETRYABLE.has(res.status)) return res;
      void res.body?.cancel().catch(() => {});
      if (i >= maxR) {
        opts.onExhausted?.(res.status, i + 1);
        throw abortErr(`Provider HTTP ${res.status} after ${i + 1} attempts`);
      }
      const ra = parseRetryAfterMs(res.headers.get("retry-after"));
      const waitMs = ra ?? Math.min(base * 2 ** i, maxD);
      const kind = res.status === 429 ? "rate_limited" : "provider_error";
      const untilIso = new Date(Date.now() + waitMs).toISOString();
      opts.onProviderWait?.({ untilIso, reason: `${kind} (HTTP ${res.status})` });
      if (waitMs > 0) await sleep(waitMs, undefined, { signal: init.signal ?? undefined });
      else if (init.signal?.aborted) throw abortErr("Aborted");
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
    recordTokens: (d: number) => {
      if (Number.isFinite(d) && d > 0) tokens += d;
    },
    markRefused: (s: number) => {
      st.refused = `Provider refused request (HTTP ${s})`;
    },
    trigger(stopReason: GuardStopReason, error?: S) {
      if (!st.triggered)
        st.triggered = error !== undefined ? { stopReason, error } : { stopReason };
      if (!ctrl.signal.aborted) ctrl.abort(abortErr(error ?? stopReason));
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
