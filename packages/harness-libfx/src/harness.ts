import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { THERMITE_VERSION } from "@thermite/core";
import { runLiveSubject } from "@thermite/core/bus";
import type * as P from "@thermite/core/plugin";
import {
  formatOpenCodeGoUserAgent,
  formatOpenCodeSessionId,
  isOpenCodeGoProvider,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_SESSION_HEADER,
  resolveEffectiveModelCostUsd,
} from "@thermite/core/providers";
import * as Fx from "libfx";
import { createAnthropicMessagesFetch } from "./anthropic-shim.ts";
import * as G from "./guards.ts";
import {
  createLlmCaptureFetch,
  type LlmExchangeCallback,
  type LlmExchangeRecord,
} from "./llm-capture.ts";
import {
  createSseUsageFetch,
  isControllerClosedError,
  type ScannedSseUsage,
  stabilizeOpenCodeGoSseStream,
} from "./sse-usage.ts";
import * as T from "./transport-errors.ts";

type LiveFn = (subject: string, event: P.AttributedHarnessEvent) => void | Promise<void>;
type O1 = {
  fetch?: Fx.FxFetch;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  streamMaxRetries?: number;
  streamRetryBaseDelayMs?: number;
  streamRetryMaxDelayMs?: number;
  streamRetryBackoffFactor?: number;
  retryJitterRatio?: number;
  retryRandom?: () => number;
  onRetry?: (info: T.TransportRetryInfo) => void;
};
export type FxEngineRuntimeOptions = Fx.FxEngineOptions & {
  home?: string;
  workspaceRoot?: string;
};
type O2 = {
  onLiveEvent?: LiveFn;
  onLlmExchange?: LlmExchangeCallback;
  runId?: string;
  campaignId?: string;
  scratchDir?: string;
  toolOutputStore?: G.ToolOutputBufferStore;
  toolOutputMaxEntries?: number;
  toolOutputMaxBytes?: number;
  exposeReadToolOutput?: boolean;
  defaultStallMs?: number;
  maxInstructionsBytes?: number;
  getModelSubscriptionCostWithApiPricing?: () => boolean;
  createEngine?: (opts: FxEngineRuntimeOptions) => Promise<Fx.FxEngine>;
};
export type LibfxHarnessOptions = Readonly<O1 & O2 & { checkpointAfterBytes?: number }>;

export function resolveLibfxRuntimePaths(
  spec: Pick<P.HarnessSessionSpec, "workspaceDir">,
  opts: Pick<LibfxHarnessOptions, "scratchDir">,
): { home: string; workspaceRoot: string } {
  const scratch = opts.scratchDir?.trim();
  const home = scratch ? path.resolve(scratch) : path.join(os.tmpdir(), "thermite-libfx-home");
  const rawWs = spec.workspaceDir?.trim();
  return { home, workspaceRoot: rawWs ? path.resolve(rawWs) : home };
}

export function safeSid(...parts: readonly (string | number)[]): string {
  const joined = parts
    .map((p) => String(p).trim())
    .filter((p) => p.length > 0)
    .join("-");
  const cleaned = joined.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "session").slice(0, 128);
}

export function laneSessionId(
  runId: string,
  laneId: string,
  epoch: number | string,
  generation?: number | string,
): string {
  const parts: Array<string | number> = [runId, laneId, `e${epoch}`];
  if (generation !== undefined && String(generation).trim() !== "") {
    parts.push(`g${generation}`);
  }
  return safeSid(...parts);
}
type Emit = (ev: P.HarnessEvent) => void;
type Stop = Extract<P.HarnessEvent, { type: "turn_end" }>["stopReason"];
type Purpose = P.ModelCallTelemetry["purpose"];
type Creds = Fx.FxProviderCredentials;
type S1 = { turn: Fx.FxEngineTurn | null; guard: G.TurnGuardState | null; emit: Emit | null };
type NativeModelUsage = NonNullable<
  Extract<Fx.FxHookEvent, { type: "model.end" }>["data"]["usage"]
>;
type S2 = {
  scanned: ScannedSseUsage | null;
  counted: boolean;
  lastTransportError: unknown;
  modelCallEntered: boolean;
  onModelStepSuccess: (() => void) | null;
  currentPurpose: Purpose;
  turnId: string | null;
  pendingExchange: LlmExchangeRecord | null;
  lastNativeUsage: NativeModelUsage | null;
};
type SessionState = S1 & S2;
const CONTINUE_AFTER_STREAM_ERROR_PROMPT =
  "The previous response stream was interrupted by a transient transport error. " +
  "Continue from where you left off using the tool results already in context without repeating completed tool calls.";
const C1 = { tools: "host_fn", steering: "live", durableResume: true } as const;
const C2 = { interactiveTerminal: false, compactionControl: "native_only" } as const;
const CAPS: P.HarnessCapabilities = { ...C1, ...C2, supportsResearch: true };
const AUTHS = "api_key gateway chatgpt_plan grok_plan local_http service_account";
const AUTH = new Set(AUTHS.split(" "));
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const CANONICAL_GW_URL = "https://ai-gateway.vercel.sh/v4/ai/language-model";
const RESERVED = new Set(["gateway", "codex", "grok"]);
const EF = ["low", "medium", "high", "xhigh", "max"].map(
  (e) => [e, { reasoning_effort: e }] as const,
);
const EFFORTS: Record<string, Record<string, unknown>> = Object.fromEntries(EF);
const SM1 = { end_turn: "end_turn", refused: "error" } as const;
const SM2 = { max_output_tokens: "context_full", max_model_turns: "turns_limit" } as const;
const STOP_MAP: Partial<Record<Fx.FxStopReason, Stop>> = { ...SM1, ...SM2 };
const clip = (s: string) => (s.length <= 512 ? s : `${s.slice(0, 512)}…`);
const purposeOf = (p: string): Purpose => (p === "agent" || p === "compaction" ? p : "auxiliary");
const isLanHttp = (u: string) => /^http:\/\//i.test(u) && !LOOPBACK.has(new URL(u).hostname);
function resolveGatewayChatUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const u = URL.parse(raw);
  if (!u || u.username || u.password || u.hash) return undefined;
  if (u.href === CANONICAL_GW_URL) return u.href;
  return u.protocol === "http:" && LOOPBACK.has(u.hostname) && u.port ? raw : undefined;
}
const safeName = (id: string) => {
  const c = id.replace(/[^A-Za-z0-9_-]/g, "_");
  const ok = /^[A-Za-z]/.test(c) && !RESERVED.has(c.toLowerCase());
  return (ok ? c : `p_${c || "custom"}`).slice(0, 64);
};
const isFenced = (err: unknown): boolean => {
  if (err instanceof Fx.FxFencedError) return true;
  const r = err && typeof err === "object" ? (err as { code?: unknown; cause?: unknown }) : null;
  return r?.code === "FX_FENCED" || (r?.cause !== undefined && isFenced(r.cause));
};
function emitTurnEvent(ev: Fx.FxTurnEvent, emit: Emit) {
  if (ev.type === "text_delta" || ev.type === "reasoning_delta") return emit(ev);
  if (ev.type === "tool_start") {
    const raw = ev.input !== undefined ? clip(JSON.stringify(ev.input)) : undefined;
    const p = ev.inputTruncated ? ev.inputPreview : raw;
    const extra = p !== undefined ? { inputPreview: p } : {};
    emit({ type: "tool_start", callId: ev.id, name: ev.name, ...extra });
  } else if (ev.type === "tool_end") {
    const extra = ev.content !== undefined ? { outputPreview: clip(ev.content) } : {};
    emit({ type: "tool_end", callId: ev.id, name: ev.name, isError: ev.isError, ...extra });
  }
}
type Spec = P.HarnessSessionSpec;
function buildRouteFetch(spec: Spec, opts: LibfxHarnessOptions, pName: string, st: SessionState) {
  const { apiShape, authKind, baseUrl: rawUrl, headers: hdrs, kind } = spec.provider;
  let route: Fx.FxFetch = opts.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const isAnth = apiShape === "anthropic_messages";
  const isGw = apiShape === "gateway" || authKind === "gateway";
  const isPlan = authKind === "chatgpt_plan" || authKind === "grok_plan";
  const isOpenCodeGo = !isGw && !isPlan && isOpenCodeGoProvider({ kind });
  const stabilizeOpenCodeGoSse = isOpenCodeGo && apiShape === "openai_chat";
  const defUrl = isAnth
    ? "https://api.anthropic.com/v1"
    : isOpenCodeGo
      ? OPENCODE_GO_DEFAULT_BASE_URL
      : "https://api.openai.com/v1";
  const target = rawUrl ?? defUrl;
  if (hdrs || isOpenCodeGo) {
    const prev = route;
    const openCodeSession = isOpenCodeGo ? formatOpenCodeSessionId(spec.sessionId) : undefined;
    const openCodeUserAgent = isOpenCodeGo
      ? formatOpenCodeGoUserAgent(THERMITE_VERSION)
      : undefined;
    route = async (i, init) => {
      const h = new Headers(init.headers);
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) if (!h.has(k)) h.set(k, v);
      }
      if (openCodeSession && !h.has(OPENCODE_GO_SESSION_HEADER)) {
        h.set(OPENCODE_GO_SESSION_HEADER, openCodeSession);
      }
      if (openCodeUserAgent && !h.has("user-agent")) {
        h.set("user-agent", openCodeUserAgent);
      }
      const res = await prev(i, { ...init, headers: h });
      return stabilizeOpenCodeGoSse ? stabilizeOpenCodeGoSseStream(res) : res;
    };
  }
  const onError = (m: string) => st.guard?.trigger("error", m);
  const { effort, maxOutputTokens: defaultMaxTokens } = spec.model;
  if (isAnth) route = createAnthropicMessagesFetch(route, { effort, defaultMaxTokens, onError });
  const prefix = `http://127.0.0.1/thermite-route/${pName}`;
  const useLan = !isGw && !isPlan && isLanHttp(target);
  if (useLan) route = G.createLoopbackRouteFetch(target, prefix, route);
  return { route, baseUrl: useLan ? prefix : target, isGw };
}

type HookProv = Readonly<{ providerId: string; modelId: string; effort?: string }>;
const nnUsageInt = (v: number | null | undefined): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
function safeEmitLlmExchange(cb: LlmExchangeCallback | undefined, record: LlmExchangeRecord): void {
  if (!cb) return;
  try {
    const res = cb(record);
    if (res && typeof (res as PromiseLike<void>).then === "function") {
      void Promise.resolve(res).catch(() => {
        // Capture callbacks must never crash or reject back into the LLM turn.
      });
    }
  } catch {
    // Capture callbacks must never throw back into the LLM turn.
  }
}
type CostResolver = (
  usage: Readonly<{
    tokensIn?: number | null;
    tokensOut?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    costUsd?: number | null;
  }> | null,
) => number | null;
function backfillExchangeUsage(
  ex: LlmExchangeRecord,
  scanned: ScannedSseUsage | null,
  native: NativeModelUsage | null | undefined,
  resolveCostUsd?: CostResolver,
): LlmExchangeRecord {
  if (ex.tokensIn > 0 || ex.tokensOut > 0) return ex;
  const tokensIn = nnUsageInt(scanned?.tokensIn ?? native?.inputTokens);
  const tokensOut = nnUsageInt(scanned?.tokensOut ?? native?.outputTokens);
  const cacheReadTokens =
    ex.cacheReadTokens || nnUsageInt(scanned?.cachedIn ?? native?.cacheReadTokens);
  const cacheWriteTokens =
    ex.cacheWriteTokens || nnUsageInt(scanned?.cacheWriteIn ?? native?.cacheWriteTokens);
  const reasoningTokens =
    ex.reasoningTokens || nnUsageInt(scanned?.reasoning ?? native?.reasoningTokens);
  const reportedCostUsd = ex.costUsd ?? scanned?.costUsd ?? null;
  const costUsd = resolveCostUsd
    ? resolveCostUsd({
        tokensIn,
        tokensOut,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd: reportedCostUsd,
      })
    : reportedCostUsd;
  if (
    tokensIn === 0 &&
    tokensOut === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    reasoningTokens === 0 &&
    costUsd === ex.costUsd
  ) {
    return ex;
  }
  return {
    ...ex,
    tokensIn,
    tokensOut,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd,
  };
}
function flushPendingExchange(
  st: SessionState,
  onExchange: LlmExchangeCallback | undefined,
  native?: NativeModelUsage | null,
  resolveCostUsd?: CostResolver,
): void {
  const pending = st.pendingExchange;
  if (!pending) return;
  st.pendingExchange = null;
  const enriched = backfillExchangeUsage(
    pending,
    st.scanned,
    native ?? st.lastNativeUsage,
    resolveCostUsd,
  );
  safeEmitLlmExchange(onExchange, enriched);
}
function createHookHandler(
  st: SessionState,
  countTokens: (n: number) => void,
  prov: HookProv,
  resolveCostUsd: CostResolver,
  onExchange?: LlmExchangeCallback,
) {
  const timings = new Map<number, { t0: number; out: number | null; p: Purpose }>();
  return (ev: Fx.FxHookEvent) => {
    if (ev.type === "model.start") {
      const id = ev.data.modelCallId;
      const p = purposeOf(ev.data.purpose);
      st.currentPurpose = p;
      timings.set(id, { t0: ev.timestamp, out: null, p });
    } else if (ev.type === "model.output_start") {
      const t = timings.get(ev.data.modelCallId);
      if (t && t.out === null) t.out = ev.timestamp;
    } else if (ev.type === "model.end") {
      const t = timings.get(ev.data.modelCallId);
      timings.delete(ev.data.modelCallId);
      if (timings.size === 0) st.currentPurpose = "agent";
      const [s, n] = [st.scanned, ev.data.usage];
      if (st.pendingExchange) {
        flushPendingExchange(st, onExchange, n ?? null, resolveCostUsd);
        st.lastNativeUsage = null;
      } else {
        st.lastNativeUsage = n ?? null;
      }
      const tokensIn = s?.tokensIn ?? n?.inputTokens ?? 0;
      const tokensOut = s?.tokensOut ?? n?.outputTokens ?? 0;
      countTokens(tokensIn + tokensOut);
      if (ev.data.cancelled && !s && !n) return;
      const purpose = t?.p ?? "agent";
      const firstTokenMs = t && t.out !== null ? Math.max(0, Math.round(t.out - t.t0)) : null;
      const callMs = t ? Math.max(0, Math.round(ev.timestamp - t.t0)) : null;
      const cachedIn = s?.cachedIn ?? n?.cacheReadTokens ?? null;
      const cacheWriteIn = s?.cacheWriteIn ?? n?.cacheWriteTokens ?? null;
      const u1 = { at: new Date(ev.timestamp).toISOString(), calls: 1, tokensIn, tokensOut };
      const u2 = { purpose, cachedIn, firstTokenMs };
      const u3 = {
        cacheWriteIn,
        callMs,
        ...(s?.serverCompletionMs != null ? { serverCompletionMs: s.serverCompletionMs } : {}),
      };
      const reasoning = s?.reasoning ?? n?.reasoningTokens ?? null;
      const costUsd = resolveCostUsd({
        tokensIn,
        tokensOut,
        cacheReadTokens: cachedIn,
        cacheWriteTokens: cacheWriteIn,
        costUsd: s?.costUsd ?? null,
      });
      st.emit?.({
        type: "model_usage",
        usage: { ...u1, ...u2, ...u3, reasoning, costUsd, ...prov },
      });
      if (!ev.data.error && !ev.data.cancelled) {
        st.modelCallEntered = false;
        if (purpose === "agent") st.onModelStepSuccess?.();
      }
      if (purpose === "compaction" && !ev.data.error && !ev.data.cancelled) {
        const s0 = ev.data.output ? { summary: ev.data.output } : {};
        const b0 = tokensIn > 0 ? { tokensBefore: tokensIn } : {};
        const a0 = tokensOut > 0 ? { tokensAfter: tokensOut } : {};
        st.emit?.({ type: "compacted", ...s0, ...b0, ...a0 });
      }
    }
  };
}

async function openLibfxSession(spec: P.HarnessSessionSpec, opts: LibfxHarnessOptions) {
  if (!AUTH.has(spec.provider.authKind))
    throw new Error(`Unsupported authKind "${spec.provider.authKind}"`);
  const pub = opts.onLiveEvent;
  const subj = pub ? runLiveSubject(opts.runId ?? spec.sessionId, "harness") : null;
  const st: SessionState = {
    turn: null,
    guard: null,
    emit: null,
    scanned: null,
    counted: false,
    lastTransportError: null,
    modelCallEntered: false,
    onModelStepSuccess: null,
    currentPurpose: "agent",
    turnId: null,
    pendingExchange: null,
    lastNativeUsage: null,
  };
  let sessionId = spec.sessionId;
  const defaultCostUsd = spec.provider.authKind === "local_http" ? 0 : null;
  const resolveCallCostUsd: CostResolver = (usage) =>
    resolveEffectiveModelCostUsd({
      reportedCostUsd: usage?.costUsd ?? null,
      modelId: spec.model.id,
      authKind: spec.provider.authKind,
      apiShape: spec.provider.apiShape,
      tokensIn: usage?.tokensIn ?? 0,
      tokensOut: usage?.tokensOut ?? 0,
      cacheReadTokens: usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
      modelSubscriptionCostWithApiPricing: opts.getModelSubscriptionCostWithApiPricing?.() ?? true,
    });
  const queued: { id: string; text: string }[] = [];
  const countTokens = (n: number) => {
    if (st.counted || n <= 0) return;
    st.counted = true;
    st.guard?.recordTokens(n);
  };
  const pName = safeName(spec.provider.id);
  const { route, baseUrl, isGw } = buildRouteFetch(spec, opts, pName, st);
  const guardedFetch: Fx.FxFetch = async (input, init) => {
    flushPendingExchange(st, opts.onLlmExchange, undefined, resolveCallCostUsd);
    if (st.scanned) countTokens((st.scanned.tokensIn ?? 0) + (st.scanned.tokensOut ?? 0));
    const g = st.guard;
    g?.beforeModelCall();
    st.modelCallEntered = true;
    [st.scanned, st.counted, st.lastTransportError, st.lastNativeUsage] = [null, false, null, null];
    if (g) g.refused = null;
    let tr = route;
    const ms =
      g?.limits.stallMs !== undefined
        ? g.limits.stallMs
        : (opts.defaultStallMs ?? G.DEFAULT_STALL_MS);
    const onStall = (m: number) => g?.trigger("error", `Stream stalled after ${m}ms`);
    if (ms > 0) tr = G.createStallGuardFetch(tr, ms, onStall);
    if (opts.onLlmExchange) {
      const targetOnExchange = opts.onLlmExchange;
      tr = createLlmCaptureFetch(tr, {
        onExchange: (exchange) => {
          const isOkMissingUsage =
            exchange.httpStatus !== null &&
            exchange.httpStatus >= 200 &&
            exchange.httpStatus < 300 &&
            !exchange.errorMessage &&
            exchange.tokensIn === 0 &&
            exchange.tokensOut === 0;
          if (!isOkMissingUsage) {
            safeEmitLlmExchange(targetOnExchange, exchange);
            return;
          }
          if (
            st.lastNativeUsage ||
            (st.scanned && ((st.scanned.tokensIn ?? 0) > 0 || (st.scanned.tokensOut ?? 0) > 0))
          ) {
            const enriched = backfillExchangeUsage(
              exchange,
              st.scanned,
              st.lastNativeUsage,
              resolveCallCostUsd,
            );
            st.lastNativeUsage = null;
            safeEmitLlmExchange(targetOnExchange, enriched);
            return;
          }
          flushPendingExchange(st, targetOnExchange, undefined, resolveCallCostUsd);
          st.pendingExchange = exchange;
        },
        meta: () => ({
          runId: opts.runId ?? sessionId,
          ...(opts.campaignId !== undefined ? { campaignId: opts.campaignId } : {}),
          ...(spec.attemptId !== undefined ? { attemptId: spec.attemptId } : {}),
          ...(spec.laneId !== undefined ? { laneId: spec.laneId } : {}),
          role: spec.role,
          sessionId,
          ...(st.turnId !== null ? { turnId: st.turnId } : {}),
          providerId: spec.provider.id,
          modelId: spec.model.id,
          apiShape: spec.provider.apiShape,
          purpose: st.currentPurpose,
          defaultCostUsd,
          resolveCostUsd: (u) =>
            resolveCallCostUsd(
              u
                ? {
                    tokensIn: u.tokensIn,
                    tokensOut: u.tokensOut,
                    cacheReadTokens: u.cachedIn,
                    cacheWriteTokens: u.cacheWriteIn,
                    costUsd: u.costUsd,
                  }
                : null,
            ),
        }),
      });
    }
    const onProviderWait = (w: G.ProviderWaitInfo) => st.emit?.({ type: "provider_wait", ...w });
    const onRefused = (s: number, detail?: string) => g?.markRefused(s, detail);
    const onExhausted = (s: number, n: number) =>
      g?.trigger("error", `Provider HTTP ${s} after ${n} attempts`);
    const onTransportError = (err: unknown) => {
      st.lastTransportError = err;
    };
    const onFatalTransportError = (err: unknown, detail: string) =>
      g?.trigger(T.isContextCapacityError(err) ? "context_full" : "error", detail);
    const onTransportExhausted = (_err: unknown, n: number, detail: string) =>
      g?.trigger("error", `Transport error after ${n} attempts: ${detail}`);
    tr = G.createRetryFetch(tr, {
      maxRetries: opts.maxRetries,
      baseDelayMs: opts.retryBaseDelayMs,
      maxDelayMs: opts.retryMaxDelayMs,
      jitterRatio: opts.retryJitterRatio,
      random: opts.retryRandom,
      onProviderWait,
      onRefused,
      onExhausted,
      onRetry: opts.onRetry,
      onTransportError,
      onFatalTransportError,
      onTransportExhausted,
    });
    tr = createSseUsageFetch(tr, (u) => Object.assign(st, { scanned: u }));
    tr = G.createStreamErrorObserverFetch(tr, onTransportError);
    const res = await tr(input, init);
    st.lastTransportError = null;
    return res;
  };
  const ownsBufferStore = !opts.toolOutputStore;
  const bufferStore =
    opts.toolOutputStore ??
    G.createToolOutputBufferStore({
      ...(opts.toolOutputMaxEntries !== undefined ? { maxEntries: opts.toolOutputMaxEntries } : {}),
      ...(opts.toolOutputMaxBytes !== undefined ? { maxTotalBytes: opts.toolOutputMaxBytes } : {}),
    });
  const specTools: readonly P.HarnessTool[] =
    opts.exposeReadToolOutput !== false &&
    spec.tools.length > 0 &&
    !spec.tools.some((t) => t.name === "read_tool_output")
      ? [...spec.tools, G.createReadToolOutputTool(bufferStore)]
      : spec.tools;
  const tools: Fx.FxHostTool[] = specTools.map((t) => {
    const base = { name: t.name, description: t.description, inputSchema: t.inputSchema };
    const w = t.writes !== undefined ? { writes: t.writes } : {};
    const execute = async (input: unknown, ctx: Fx.FxToolContext) => {
      const out = await t.execute(input, { signal: ctx.signal, callId: ctx.executionId });
      return G.capToolOutput(out, { callId: ctx.executionId, bufferStore });
    };
    return { ...base, idempotent: t.idempotent, ...w, execute };
  });
  const c0 = await spec.credentials();
  const key = c0.apiKey ?? c0.accessToken;
  const { id, effort: ef, contextWindow: cw, maxOutputTokens: mo, temperature, topP } = spec.model;
  const activeEf = ef && ef !== "off" && ef !== "default";
  const model: Fx.FxModelOptions = activeEf ? { id, effort: ef } : { id };
  const cpB = opts.checkpointAfterBytes;
  const cp = cpB !== undefined ? { checkpointAfterBytes: cpB } : {};
  const p = spec.persistence;
  const store: Fx.FxEngineStorage = p ? { persistence: p, ...cp } : {};
  const cappedInstructions = G.capInstructions(
    spec.instructions,
    opts.maxInstructionsBytes ?? G.LIBFX_INSTRUCTIONS_HARD_LIMIT_BYTES,
  );
  const s1 = { ...store, sessionId: spec.sessionId, instructions: cappedInstructions.text, tools };
  const prov: HookProv = {
    providerId: spec.provider.id,
    modelId: id,
    ...(ef ? { effort: ef } : {}),
  };
  const hooks = {
    onEvent: createHookHandler(st, countTokens, prov, resolveCallCostUsd, opts.onLlmExchange),
  };
  const shared = { ...s1, fetch: guardedFetch, hooks, model };
  const subCreds = async (): Promise<Creds> => {
    const c = await spec.credentials();
    const o: Creds = { accessToken: c.accessToken ?? c.apiKey ?? "" };
    if (c.refreshToken) o.refreshToken = c.refreshToken;
    if (c.accountId) o.accountId = c.accountId;
    if (c.expiresAt !== undefined) o.expiresAt = c.expiresAt;
    return o;
  };
  const onC = spec.onCredentials;
  const onCreds = onC ? { onCredentials: async (n: Creds) => onC({ ...n }) } : {};
  const rLock = spec.refreshLock;
  const refreshLockOpt = rLock
    ? {
        refreshLock: async (
          _info: { provider: string; sessionId?: string },
          refresh: () => Promise<void>,
        ) => rLock(refresh),
      }
    : {};
  const sub = { credentials: subCreds, ...onCreds, ...refreshLockOpt };
  const extraEf = activeEf ? { [ef]: { reasoning_effort: ef } } : {};
  const requestDefaults: Record<string, unknown> = {};
  if (
    typeof temperature === "number" &&
    Number.isFinite(temperature) &&
    temperature >= 0 &&
    temperature <= 2
  ) {
    requestDefaults.temperature = temperature;
  }
  if (typeof topP === "number" && Number.isFinite(topP) && topP > 0 && topP <= 1) {
    requestDefaults.top_p = topP;
  }
  const meta: Fx.FxCustomProviderModel = {
    reasoningEfforts: { ...EFFORTS, ...extraEf },
    ...(Object.keys(requestDefaults).length > 0 ? { request: requestDefaults } : {}),
  };
  if (cw && cw > 0) meta.contextWindow = cw;
  if (mo && mo > 0 && (!cw || mo < cw)) meta.maxOutputTokens = mo;
  const keyOf = (c: typeof c0) => c.apiKey ?? c.accessToken ?? key ?? "";
  const apiCreds = () => spec.credentials().then((c) => ({ apiKey: keyOf(c) }));
  const keyCreds = key ? { credentials: apiCreds } : {};
  const resolvedGwUrl = resolveGatewayChatUrl(spec.provider.baseUrl);
  const gwUrl = resolvedGwUrl ? { gatewayChatUrl: resolvedGwUrl } : {};
  const runtimePaths = resolveLibfxRuntimePaths(spec, opts);
  const customProv = { name: pName, baseUrl, models: { [id]: meta } };
  const engineOpts: FxEngineRuntimeOptions = isGw
    ? { ...shared, ...runtimePaths, provider: "gateway", apiKey: key ?? "", ...gwUrl }
    : spec.provider.authKind === "chatgpt_plan"
      ? { ...shared, ...runtimePaths, provider: "codex", ...sub }
      : spec.provider.authKind === "grok_plan"
        ? { ...shared, ...runtimePaths, provider: "grok", ...sub }
        : { ...shared, ...runtimePaths, provider: customProv, ...keyCreds };
  const streamMaxRetries = Math.max(
    0,
    opts.streamMaxRetries ?? opts.maxRetries ?? T.DEFAULT_STREAM_MAX_RETRIES,
  );
  const streamBackoffCfg: T.BackoffOptions = {
    baseDelayMs:
      opts.streamRetryBaseDelayMs ?? opts.retryBaseDelayMs ?? T.DEFAULT_STREAM_RETRY_BASE_DELAY_MS,
    maxDelayMs:
      opts.streamRetryMaxDelayMs ?? opts.retryMaxDelayMs ?? T.DEFAULT_STREAM_RETRY_MAX_DELAY_MS,
    backoffFactor: opts.streamRetryBackoffFactor ?? T.DEFAULT_STREAM_RETRY_BACKOFF_FACTOR,
    jitterRatio: opts.retryJitterRatio ?? T.DEFAULT_RETRY_JITTER_RATIO,
    random: opts.retryRandom,
  };
  const createEngine = opts.createEngine ?? ((o: FxEngineRuntimeOptions) => Fx.createFxEngine(o));
  const engine = await createEngine(engineOpts);
  sessionId = engine.sessionId;
  const liveAttr: P.HarnessLiveAttribution = {
    sessionId: engine.sessionId,
    role: spec.role,
    ...(spec.laneId !== undefined ? { laneId: spec.laneId } : {}),
    ...(spec.attemptId !== undefined ? { attemptId: spec.attemptId } : {}),
  };
  return {
    sessionId: engine.sessionId,
    runTurn(input, turnOpts) {
      let open = true;
      return new ReadableStream<P.HarnessEvent>({
        start(chCtrl) {
          let liveTail = Promise.resolve();
          const emit: Emit = (ev) => {
            if (open) {
              try {
                chCtrl.enqueue(ev);
              } catch (err) {
                if (isControllerClosedError(err)) open = false;
                else throw err;
              }
            }
            if (pub && subj) {
              const attributed: P.AttributedHarnessEvent = { ...ev, ...liveAttr };
              liveTail = liveTail.then(() => pub(subj, attributed)).catch(() => {});
            }
          };
          const g = G.createTurnGuardController(turnOpts?.limits, turnOpts?.signal);
          const getTriggered = () => g.triggered;
          [st.guard, st.emit, st.lastTransportError, st.modelCallEntered] = [g, emit, null, false];
          st.turnId = turnOpts?.turnId ?? null;
          const pre = queued.splice(0).map((s) => s.text);
          const initialPrompt = pre.length ? [...pre, input].join("\n\n") : input;
          const pendingRetrySteers: string[] = [];
          let hasProgress = false;
          let consecutiveStreamRetries = 0;
          let firstAttempt = true;
          let pendingFollowUpPrompt: string | null = null;
          st.onModelStepSuccess = () => {
            hasProgress = true;
            consecutiveStreamRetries = 0;
            pendingRetrySteers.length = 0;
          };
          void (async () => {
            try {
              for (;;) {
                try {
                  let t: Fx.FxEngineTurn | null = null;
                  let resumedOpenTurn = false;
                  if (firstAttempt && turnOpts?.resume) {
                    t = engine.resume({ signal: g.signal });
                    if (t) {
                      hasProgress = true;
                      resumedOpenTurn = true;
                      if (initialPrompt.trim().length > 0) {
                        pendingFollowUpPrompt = initialPrompt;
                      }
                    } else if (!input) {
                      emit({ type: "turn_end", stopReason: "end_turn" });
                      return;
                    }
                  }
                  if (!t) {
                    let prompt: string;
                    if (pendingFollowUpPrompt !== null) {
                      prompt = pendingFollowUpPrompt;
                      pendingFollowUpPrompt = null;
                    } else if (firstAttempt) {
                      prompt = initialPrompt;
                    } else {
                      pendingRetrySteers.push(...queued.splice(0).map((s) => s.text));
                      const basePrompt = hasProgress
                        ? CONTINUE_AFTER_STREAM_ERROR_PROMPT
                        : initialPrompt;
                      prompt = pendingRetrySteers.length
                        ? [...pendingRetrySteers, basePrompt].join("\n\n")
                        : basePrompt;
                    }
                    t = engine.prompt(prompt, { turnId: turnOpts?.turnId, signal: g.signal });
                  }
                  firstAttempt = false;
                  st.turn = t;
                  for await (const ev of t) {
                    if (ev.type === "tool_end") hasProgress = true;
                    emitTurnEvent(ev, emit);
                  }
                  const r = (await t.result).stopReason;
                  const err = g.refused ?? (r === "refused" ? "Provider refused request" : null);
                  const stop: Stop = err
                    ? T.isContextCapacityError(err)
                      ? "context_full"
                      : "error"
                    : (STOP_MAP[r] ?? "cancelled");
                  if (
                    resumedOpenTurn &&
                    pendingFollowUpPrompt !== null &&
                    !g.triggered &&
                    !err &&
                    stop === "end_turn" &&
                    !g.signal.aborted &&
                    open
                  ) {
                    hasProgress = false;
                    consecutiveStreamRetries = 0;
                    continue;
                  }
                  const fb = err ? { stopReason: stop, error: err } : { stopReason: stop };
                  emit({ type: "turn_end", ...(g.triggered ?? fb) });
                  return;
                } catch (err) {
                  st.turn = null;
                  if (isFenced(err)) {
                    if (open) {
                      open = false;
                      try {
                        chCtrl.error(err);
                      } catch (e2) {
                        if (!isControllerClosedError(e2)) throw e2;
                      }
                    }
                    return;
                  }
                  const triggeredBefore = getTriggered();
                  if (triggeredBefore) {
                    emit({ type: "turn_end", ...triggeredBefore });
                    return;
                  }
                  if (g.refused) {
                    const stop: Stop = T.isContextCapacityError(g.refused, err)
                      ? "context_full"
                      : "error";
                    emit({ type: "turn_end", stopReason: stop, error: g.refused });
                    return;
                  }
                  if (g.signal.aborted || !open) {
                    emit({ type: "turn_end", stopReason: "cancelled" });
                    return;
                  }
                  const capturedCause = st.lastTransportError;
                  st.lastTransportError = null;
                  const diagnostic = T.formatTransportError(err, capturedCause);
                  if (T.isContextCapacityError(err, capturedCause)) {
                    emit({ type: "turn_end", stopReason: "context_full", error: diagnostic });
                    return;
                  }
                  const retryable = T.isTransientTransportError(err, capturedCause);
                  if (!retryable || consecutiveStreamRetries >= streamMaxRetries) {
                    const error =
                      retryable && consecutiveStreamRetries > 0
                        ? `${diagnostic} (after ${consecutiveStreamRetries + 1} attempts)`
                        : diagnostic;
                    emit({ type: "turn_end", stopReason: "error", error });
                    return;
                  }
                  consecutiveStreamRetries++;
                  if (st.modelCallEntered) {
                    st.modelCallEntered = false;
                    g.rollbackFailedModelCall();
                  }
                  const delayMs = T.computeBackoffMs(
                    consecutiveStreamRetries - 1,
                    streamBackoffCfg,
                  );
                  const untilIso = new Date(Date.now() + delayMs).toISOString();
                  const reason = `stream_retry (${diagnostic}; attempt ${consecutiveStreamRetries}/${streamMaxRetries})`;
                  emit({ type: "provider_wait", untilIso, reason });
                  opts.onRetry?.({
                    scope: "stream",
                    attempt: consecutiveStreamRetries,
                    maxRetries: streamMaxRetries,
                    delayMs,
                    reason: diagnostic,
                  });
                  try {
                    await T.sleepWithAbort(delayMs, g.signal);
                  } catch {
                    emit({ type: "turn_end", ...(getTriggered() ?? { stopReason: "cancelled" }) });
                    return;
                  }
                  const triggeredAfter = getTriggered();
                  if (triggeredAfter) {
                    emit({ type: "turn_end", ...triggeredAfter });
                    return;
                  }
                  if (g.signal.aborted || !open) {
                    emit({ type: "turn_end", stopReason: "cancelled" });
                    return;
                  }
                }
              }
            } finally {
              flushPendingExchange(st, opts.onLlmExchange, undefined, resolveCallCostUsd);
              st.turn = st.guard = st.emit = st.onModelStepSuccess = st.lastTransportError = null;
              st.lastNativeUsage = null;
              st.modelCallEntered = false;
              st.turnId = null;
              st.currentPurpose = "agent";
              g.dispose();
              await liveTail;
              if (open) {
                open = false;
                try {
                  chCtrl.close();
                } catch {
                  // Stream controller may already be closed or cancelled during teardown.
                }
              }
            }
          })();
        },
        cancel() {
          open = false;
          st.turn?.cancel();
          st.guard?.cancel();
        },
      });
    },
    async steer(text: string, id?: string) {
      if (st.turn) return { id: (await st.turn.steer(text, id)).id, mode: "live" as const };
      const steerId = id ?? `steer_${randomUUID()}`;
      queued.push({ id: steerId, text });
      return { id: steerId, mode: "queued" as const };
    },
    async cancel(reason?: "abort" | "handoff") {
      if (reason === "handoff" && spec.persistence) st.turn?.cancel({ reason: "handoff" });
      else st.turn?.cancel();
      if (!st.turn || reason !== "handoff") st.guard?.cancel();
    },
    close: async () => {
      try {
        flushPendingExchange(st, opts.onLlmExchange, undefined, resolveCallCostUsd);
        await engine.close();
      } finally {
        if (ownsBufferStore) bufferStore.clear();
      }
    },
  } satisfies P.HarnessSession;
}

export function createLibfxHarnessPlugin(opts: LibfxHarnessOptions = {}): P.HarnessPlugin {
  const meta = { id: "libfx", name: "libfx", version: G.LIBFX_PIN, capabilities: CAPS };
  const openSession = (s: P.HarnessSessionSpec) => openLibfxSession(s, opts);
  return { ...meta, supportsAuth: (k) => AUTH.has(k), openSession };
}
