import { randomUUID } from "node:crypto";
import { runLiveSubject } from "@thermite/core/bus";
import type * as P from "@thermite/core/plugin";
import * as Fx from "libfx";
import { createAnthropicMessagesFetch } from "./anthropic-shim.ts";
import * as G from "./guards.ts";
import { createSseUsageFetch, type ScannedSseUsage } from "./sse-usage.ts";

type LiveFn = (subject: string, event: P.HarnessEvent) => void | Promise<void>;
type O1 = { fetch?: Fx.FxFetch; maxRetries?: number; retryBaseDelayMs?: number };
type O2 = { onLiveEvent?: LiveFn; runId?: string; scratchDir?: string };
export type LibfxHarnessOptions = Readonly<O1 & O2 & { checkpointAfterBytes?: number }>;
type Emit = (ev: P.HarnessEvent) => void;
type Stop = Extract<P.HarnessEvent, { type: "turn_end" }>["stopReason"];
type Purpose = P.ModelCallTelemetry["purpose"];
type Creds = Fx.FxProviderCredentials;
type S1 = { turn: Fx.FxEngineTurn | null; guard: G.TurnGuardState | null; emit: Emit | null };
type SessionState = S1 & { scanned: ScannedSseUsage | null; counted: boolean };
const C1 = { tools: "host_fn", steering: "live", durableResume: true } as const;
const C2 = { interactiveTerminal: false, compactionControl: "native_only" } as const;
const CAPS: P.HarnessCapabilities = { ...C1, ...C2, supportsResearch: true };
const AUTHS = "api_key gateway chatgpt_plan grok_plan local_http service_account";
const AUTH = new Set(AUTHS.split(" "));
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const CANONICAL_GW_URL = "https://ai-gateway.vercel.sh/v4/ai/language-model";
const RESERVED = new Set(["gateway", "codex", "grok"]);
const EF = ["low", "medium", "high", "xhigh"].map((e) => [e, { reasoning_effort: e }] as const);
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
  const { apiShape, authKind, baseUrl: rawUrl, headers: hdrs } = spec.provider;
  let route: Fx.FxFetch = opts.fetch ?? ((i, init) => globalThis.fetch(i, init));
  if (hdrs) {
    const prev = route;
    route = (i, init) => {
      const h = new Headers(init.headers);
      for (const [k, v] of Object.entries(hdrs)) if (!h.has(k)) h.set(k, v);
      return prev(i, { ...init, headers: h });
    };
  }
  const isAnth = apiShape === "anthropic_messages";
  const onError = (m: string) => st.guard?.trigger("error", m);
  const { effort, maxOutputTokens: defaultMaxTokens } = spec.model;
  if (isAnth) route = createAnthropicMessagesFetch(route, { effort, defaultMaxTokens, onError });
  const isGw = apiShape === "gateway" || authKind === "gateway";
  const isPlan = authKind === "chatgpt_plan" || authKind === "grok_plan";
  const defUrl = isAnth ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1";
  const target = rawUrl ?? defUrl;
  const prefix = `http://127.0.0.1/thermite-route/${pName}`;
  const useLan = !isGw && !isPlan && isLanHttp(target);
  if (useLan) route = G.createLoopbackRouteFetch(target, prefix, route);
  return { route, baseUrl: useLan ? prefix : target, isGw };
}

type HookProv = Readonly<{ providerId: string; modelId: string; effort?: string }>;
function createHookHandler(
  st: SessionState,
  countTokens: (n: number) => void,
  prov: HookProv,
  defaultCostUsd: number | null,
) {
  const timings = new Map<number, { t0: number; out: number | null; p: Purpose }>();
  return (ev: Fx.FxHookEvent) => {
    if (ev.type === "model.start") {
      const id = ev.data.modelCallId;
      timings.set(id, { t0: ev.timestamp, out: null, p: purposeOf(ev.data.purpose) });
    } else if (ev.type === "model.output_start") {
      const t = timings.get(ev.data.modelCallId);
      if (t && t.out === null) t.out = ev.timestamp;
    } else if (ev.type === "model.end") {
      const t = timings.get(ev.data.modelCallId);
      timings.delete(ev.data.modelCallId);
      const [s, n] = [st.scanned, ev.data.usage];
      const tokensIn = s?.tokensIn ?? n?.inputTokens ?? 0;
      const tokensOut = s?.tokensOut ?? n?.outputTokens ?? 0;
      countTokens(tokensIn + tokensOut);
      if (ev.data.cancelled && !s && !n) return;
      const purpose = t?.p ?? "agent";
      const firstTokenMs = t && t.out !== null ? Math.max(0, Math.round(t.out - t.t0)) : null;
      const callMs = t ? Math.max(0, Math.round(ev.timestamp - t.t0)) : null;
      const u1 = { at: new Date(ev.timestamp).toISOString(), calls: 1, tokensIn, tokensOut };
      const u2 = { purpose, cachedIn: s?.cachedIn ?? n?.cacheReadTokens ?? null, firstTokenMs };
      const u3 = { cacheWriteIn: s?.cacheWriteIn ?? n?.cacheWriteTokens ?? null, callMs };
      const reasoning = s?.reasoning ?? n?.reasoningTokens ?? null;
      const costUsd = s?.costUsd ?? defaultCostUsd;
      st.emit?.({
        type: "model_usage",
        usage: { ...u1, ...u2, ...u3, reasoning, costUsd, ...prov },
      });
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
  const st: SessionState = { turn: null, guard: null, emit: null, scanned: null, counted: false };
  const queued: { id: string; text: string }[] = [];
  const countTokens = (n: number) => {
    if (st.counted || n <= 0) return;
    st.counted = true;
    st.guard?.recordTokens(n);
  };
  const pName = safeName(spec.provider.id);
  const { route, baseUrl, isGw } = buildRouteFetch(spec, opts, pName, st);
  const guardedFetch: Fx.FxFetch = async (input, init) => {
    if (st.scanned) countTokens((st.scanned.tokensIn ?? 0) + (st.scanned.tokensOut ?? 0));
    const g = st.guard;
    g?.beforeModelCall();
    [st.scanned, st.counted] = [null, false];
    if (g) g.refused = null;
    let tr = route;
    const ms = g?.limits.stallMs;
    const onStall = (m: number) => g?.trigger("error", `Stream stalled after ${m}ms`);
    if (ms && ms > 0) tr = G.createStallGuardFetch(tr, ms, onStall);
    const r1 = { maxRetries: opts.maxRetries, baseDelayMs: opts.retryBaseDelayMs };
    const onProviderWait = (w: G.ProviderWaitInfo) => st.emit?.({ type: "provider_wait", ...w });
    const onRefused = (s: number, detail?: string) => g?.markRefused(s, detail);
    const onExhausted = (s: number, n: number) =>
      g?.trigger("error", `Provider HTTP ${s} after ${n} attempts`);
    tr = G.createRetryFetch(tr, { ...r1, onProviderWait, onRefused, onExhausted });
    return createSseUsageFetch(tr, (u) => Object.assign(st, { scanned: u }))(input, init);
  };
  const tools: Fx.FxHostTool[] = spec.tools.map((t) => {
    const base = { name: t.name, description: t.description, inputSchema: t.inputSchema };
    const w = t.writes !== undefined ? { writes: t.writes } : {};
    const execute = async (input: unknown, ctx: Fx.FxToolContext) => {
      const out = await t.execute(input, { signal: ctx.signal, callId: ctx.executionId });
      return G.capToolOutput(out, { callId: ctx.executionId, scratchDir: opts.scratchDir });
    };
    return { ...base, idempotent: t.idempotent, ...w, execute };
  });
  const c0 = await spec.credentials();
  const key = c0.apiKey ?? c0.accessToken;
  const { id, effort: ef, contextWindow: cw, maxOutputTokens: mo } = spec.model;
  const activeEf = ef && ef !== "off" && ef !== "default";
  const model: Fx.FxModelOptions = activeEf ? { id, effort: ef } : { id };
  const cpB = opts.checkpointAfterBytes;
  const cp = cpB !== undefined ? { checkpointAfterBytes: cpB } : {};
  const p = spec.persistence;
  const store: Fx.FxEngineStorage = p ? { persistence: p, ...cp } : {};
  const s1 = { ...store, sessionId: spec.sessionId, instructions: spec.instructions, tools };
  const prov: HookProv = {
    providerId: spec.provider.id,
    modelId: id,
    ...(ef ? { effort: ef } : {}),
  };
  const defaultCostUsd = spec.provider.authKind === "local_http" ? 0 : null;
  const hooks = { onEvent: createHookHandler(st, countTokens, prov, defaultCostUsd) };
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
  const sub = { credentials: subCreds, ...onCreds };
  const extraEf = activeEf ? { [ef]: { reasoning_effort: ef } } : {};
  const meta: Fx.FxCustomProviderModel = { reasoningEfforts: { ...EFFORTS, ...extraEf } };
  if (cw && cw > 0) meta.contextWindow = cw;
  if (mo && mo > 0 && (!cw || mo < cw)) meta.maxOutputTokens = mo;
  const keyOf = (c: typeof c0) => c.apiKey ?? c.accessToken ?? key ?? "";
  const apiCreds = () => spec.credentials().then((c) => ({ apiKey: keyOf(c) }));
  const keyCreds = key ? { credentials: apiCreds } : {};
  const resolvedGwUrl = resolveGatewayChatUrl(spec.provider.baseUrl);
  const gwUrl = resolvedGwUrl ? { gatewayChatUrl: resolvedGwUrl } : {};
  const customProv = { name: pName, baseUrl, models: { [id]: meta } };
  const engineOpts: Fx.FxEngineOptions = isGw
    ? { ...shared, provider: "gateway", apiKey: key ?? "", ...gwUrl }
    : spec.provider.authKind === "chatgpt_plan"
      ? { ...shared, provider: "codex", ...sub }
      : spec.provider.authKind === "grok_plan"
        ? { ...shared, provider: "grok", ...sub }
        : { ...shared, provider: customProv, ...keyCreds };
  const engine = await Fx.createFxEngine(engineOpts);
  return {
    sessionId: engine.sessionId,
    runTurn(input, turnOpts) {
      let open = true;
      return new ReadableStream<P.HarnessEvent>({
        start(chCtrl) {
          let liveTail = Promise.resolve();
          const emit: Emit = (ev) => {
            if (open) chCtrl.enqueue(ev);
            if (pub && subj) liveTail = liveTail.then(() => pub(subj, ev)).catch(() => {});
          };
          const g = G.createTurnGuardController(turnOpts?.limits, turnOpts?.signal);
          [st.guard, st.emit] = [g, emit];
          void (async () => {
            try {
              let t = turnOpts?.resume ? engine.resume({ signal: g.signal }) : null;
              if (turnOpts?.resume && !t && !input)
                return emit({ type: "turn_end", stopReason: "end_turn" });
              if (!t) {
                const pre = queued.splice(0).map((s) => s.text);
                const prompt = pre.length ? [...pre, input].join("\n\n") : input;
                t = engine.prompt(prompt, { turnId: turnOpts?.turnId, signal: g.signal });
              }
              st.turn = t;
              for await (const ev of t) emitTurnEvent(ev, emit);
              const r = (await t.result).stopReason;
              const err = g.refused ?? (r === "refused" ? "Provider refused request" : null);
              const stop: Stop = err ? "error" : (STOP_MAP[r] ?? "cancelled");
              const fb = err ? { stopReason: stop, error: err } : { stopReason: stop };
              emit({ type: "turn_end", ...(g.triggered ?? fb) });
            } catch (err) {
              if (isFenced(err)) {
                if (open) chCtrl.error(err);
                open = false;
                return;
              }
              const error = g.refused ?? (err instanceof Error ? err.message : String(err));
              emit({ type: "turn_end", ...(g.triggered ?? { stopReason: "error", error }) });
            } finally {
              st.turn = st.guard = st.emit = null;
              g.dispose();
              await liveTail;
              if (open) chCtrl.close();
              open = false;
            }
          })();
        },
        cancel() {
          open = false;
          st.turn?.cancel();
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
    },
    close: () => engine.close(),
  } satisfies P.HarnessSession;
}

export function createLibfxHarnessPlugin(opts: LibfxHarnessOptions = {}): P.HarnessPlugin {
  const meta = { id: "libfx", name: "libfx", version: G.LIBFX_PIN, capabilities: CAPS };
  const openSession = (s: P.HarnessSessionSpec) => openLibfxSession(s, opts);
  return { ...meta, supportsAuth: (k) => AUTH.has(k), openSession };
}
