import { isThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";

export type ModelBlockReason = "provider_auth" | "model_not_found" | "bad_request";

export type ModelTurnErrorMatch = Readonly<{
  reason: ModelBlockReason;
  tag: "provider_auth" | "model";
}>;

export type TrialErrorClassification =
  | Readonly<{ kind: "hard"; reason: ModelBlockReason; tag: "provider_auth" | "model" }>
  | Readonly<{ kind: "transient"; reason: "transient_stream" }>
  | Readonly<{ kind: "wip_noop"; reason: "no_changes" | "wip_incomplete" }>
  | Readonly<{ kind: "other"; reason: "unknown" }>;

export type TransientRetryConfig = Readonly<{
  /** Consecutive transient stream/transport errors before failover (or pause if `pauseOnExhausted: true`). Default: 4. */
  maxTransientErrors?: number;
  /** Consecutive non-transient, non-hard errors before exponential backoff (or pause if `pauseOnExhausted: true`). Default: 3. */
  maxTrialErrors?: number;
  /** Opt-in: pause the run when retry budgets exhaust instead of continuing capped exponential backoff. Default: false (auto-recover). */
  pauseOnExhausted?: boolean;
  /** Initial exponential backoff delay in ms after the first transient error. Default: 10_000 (10s). */
  baseDelayMs?: number;
  /** Backoff multiplier per consecutive transient retry. Default: 3 (10s -> 30s -> 90s). */
  backoffFactor?: number;
  /** Upper bound on backoff delay in ms. Default: 90_000 (90s). */
  maxDelayMs?: number;
  /** Symmetric jitter fraction in [0, 1]. Default: 0.2 (±20%, clamped to [0, maxDelayMs]). */
  jitterFraction?: number;
  /** Optional deterministic RNG in [0, 1) for tests. Default: Math.random. */
  random?: () => number;
  /** Optional abort-aware sleep override for tests. Returns true if wait completed, false if aborted. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}>;

export const DEFAULT_TRANSIENT_RETRY_CONFIG = {
  maxTransientErrors: 4,
  maxTrialErrors: 3,
  pauseOnExhausted: false,
  baseDelayMs: 10_000,
  backoffFactor: 3,
  maxDelayMs: 90_000,
  jitterFraction: 0.2,
} as const;

export type TrialRecoveryDecision =
  | Readonly<{ action: "block"; reason: ModelBlockReason; tag: "provider_auth" | "model" }>
  | Readonly<{
      action: "backoff";
      delayMs: number;
      streak: number;
      maxErrors: number;
      usingFallback: boolean;
    }>
  | Readonly<{
      action: "failover";
      fallbackSpec: M.ModelSpec;
      fromModel: string;
      streak: number;
      maxErrors: number;
    }>
  | Readonly<{
      action: "pause";
      reason: "transient_model_error" | "trial_err";
      tag: "trial_err";
      summary: string;
      streak: number;
      maxErrors: number;
      usedFallback: boolean;
    }>
  | Readonly<{ action: "retry_now"; streak: number; maxErrors: number }>;

const AUTH_ERR_CODES = new Set([
  "LIBFX_CHATGPT_REFRESH_FAILED",
  "LIBFX_GROK_REFRESH_FAILED",
  "LIBFX_GROK_ACCOUNT_CHANGED",
  "LIBFX_GROK_ACCOUNT_UNAVAILABLE",
]);

const AUTH_ERR_RE =
  /\b(?:HTTP|status)\s*[:=]?\s*(?:401|403)\b|\b(?:invalid_api_key|authentication_error|permission_error|unauthorized|invalid\s+api\s+key|expired\s+token|token_expired|invalid_grant|refresh_token_reused|token\s+refresh\s+failed|LIBFX_CHATGPT_REFRESH_FAILED|LIBFX_GROK_REFRESH_FAILED|LIBFX_GROK_ACCOUNT_CHANGED|LIBFX_GROK_ACCOUNT_UNAVAILABLE)\b/i;

const MODEL_ERR_RE =
  /\b(?:model_not_found|invalid_model|unknown_model|unsupported_model|not_found_error|LIBFX_MODEL_UNSUPPORTED_EFFORT)\b|\b(?:HTTP|status)\s*[:=]?\s*404\b|\b(?:HTTP|status)\s*[:=]?\s*400\b[^\n]*\b(?:model|effort|reasoning|thinking)\b|\bmodel\b[^.\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|unavailable|not\s+supported|unsupported|invalid|unknown|deprecated)\b|\b(?:unsupported|invalid)\b[^.\n]{0,60}\b(?:model|effort|reasoning)\b/i;

const BAD_REQUEST_ERR_RE =
  /\b(?:HTTP|status)\s*[:=]?\s*(?:400|422)\b|\b(?:invalid_request_error|bad_request|bad\s+request|unprocessable\s+entity|malformed\s+request)\b/i;

const TRANSIENT_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);

const TRANSIENT_ERR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "ESOCKETTIMEDOUT",
  "EPROTO",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_HTTP2_STREAM_CANCEL",
  "ERR_HTTP2_STREAM_ERROR",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_SOCKET_CLOSED",
  "HPE_EOF_ERROR",
]);

const NON_TRANSIENT_ERR_RE = /\b(?:ERR_INVALID_URL|invalid\s+url|failed\s+to\s+parse\s+url)\b/i;

const NO_CHANGES_ERR_RE = /\bno\s+changes\s+to\s+commit\b/i;
const WIP_NO_SUBMIT_ERR_RE =
  /\b(?:wip_no_submit|wip_checkpoint_only|non[-_\s]submitting\s+wip|wip_incomplete)\b/i;

const TRANSIENT_ERR_RE =
  /\b(?:HostStreamFailed|Stream\s+stalled|TimeoutError|Transport\s+error\s+after\s+\d+\s+attempts|aborted\s+due\s+to\s+timeout|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ESOCKETTIMEDOUT|EPROTO|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_ABORTED|UND_ERR_CLOSED|UND_ERR_DESTROYED|ERR_STREAM_PREMATURE_CLOSE|ERR_HTTP2_STREAM_CANCEL|ERR_HTTP2_STREAM_ERROR|ERR_HTTP2_GOAWAY_SESSION|ERR_HTTP2_SESSION_ERROR|ERR_SOCKET_CLOSED|HPE_EOF_ERROR|fetch\s+failed|socket\s+hang\s+up|premature\s+close|other\s+side\s+closed|closed\s+network\s+connection|connection\s+(?:reset|refused|closed|terminated|dropped|timed\s*out)|broken\s+pipe|network\s+error|tls\s+handshake|unexpected\s+eof|headers\s+timeout|body\s+timeout|stream\s+(?:closed|reset|error|aborted|terminated|dropped)|bad\s+gateway|service\s+unavailable|gateway\s+timeout|rate[_ ]limit(?:ed)?|too\s+many\s+requests|overloaded_error|server_error)\b|\b(?:HTTP|status)\s*[:=]?\s*(?:408|429|500|502|503|504|520|522|524)\b|(?:^|:\s*)terminated\s*$/i;

const TRANSIENT_STATUS_RE =
  /\b(?:HTTP|status)\s*[:=]?\s*(?:408|429|500|502|503|504|520|522|524)\b/i;

const TURN_PREFIX_RE = /^(?:Model|Advisor)\s+turn\s+failed:\s*/i;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function collectErrorSignals(err: unknown) {
  const texts: string[] = [];
  const bodyTexts: string[] = [];
  const codes = new Set<string>();
  const statuses = new Set<number>();
  let isUnauthorized = false;
  let wipNoopReason: "no_changes" | "wip_incomplete" | undefined;
  const seen = new Set<unknown>();
  const pushText = (raw: string) => {
    texts.push(raw);
    const stripped = raw.replace(TURN_PREFIX_RE, "").trim();
    if (stripped) bodyTexts.push(stripped);
  };
  const walk = (cur: unknown, depth: number) => {
    if (cur === undefined || cur === null || depth >= 6) return;
    if (typeof cur === "object") {
      if (seen.has(cur)) return;
      seen.add(cur);
    }
    const isThermite = isThermiteError(cur);
    if (isThermite && cur.code === "UNAUTHORIZED") isUnauthorized = true;
    if (isThermite && cur.code === "RATE_LIMITED") statuses.add(429);
    if (isThermite && cur.details && typeof cur.details === "object") {
      const det = cur.details as Record<string, unknown>;
      if (det.reasonCode === "NO_CHANGES") {
        wipNoopReason ??= "no_changes";
      } else if (
        det.nonSubmittingWip === true ||
        det.wipCheckpointed === true ||
        det.reasonCode === "WIP_NO_SUBMIT" ||
        det.reasonCode === "WIP_CHECKPOINT_ONLY"
      ) {
        wipNoopReason ??= "wip_incomplete";
      }
    }
    if (cur instanceof Error) {
      if (cur.message) pushText(cur.message);
      if (cur.name && cur.name !== "Error" && !isThermite) pushText(cur.name);
    } else if (typeof cur === "string") {
      pushText(cur);
    } else if (typeof cur !== "object") {
      pushText(String(cur));
    }
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (rec.nonSubmittingWip === true || rec.wipCheckpointed === true) {
        wipNoopReason ??= "wip_incomplete";
      }
      if (rec.reasonCode === "NO_CHANGES") {
        wipNoopReason ??= "no_changes";
      }
      if (!isThermite) {
        if (typeof rec.code === "string" && rec.code.trim()) {
          const up = rec.code.trim().toUpperCase();
          codes.add(up);
          pushText(up);
        }
        for (const k of ["status", "statusCode"] as const) {
          const v = rec[k];
          if (typeof v === "number" && Number.isInteger(v)) statuses.add(v);
        }
      }
      if (rec.cause !== undefined) walk(rec.cause, depth + 1);
      if (Array.isArray(rec.errors)) {
        for (const sub of rec.errors.slice(0, 3)) walk(sub, depth + 1);
      }
    }
  };
  walk(err, 0);
  return {
    text: texts.join(" | "),
    bodyText: bodyTexts.join(" | "),
    codes,
    statuses,
    isUnauthorized,
    wipNoopReason,
  };
}

export function isNonSubmittingWipError(err: unknown): boolean {
  const { text, codes, wipNoopReason } = collectErrorSignals(err);
  if (wipNoopReason !== undefined) return true;
  if (codes.has("NO_CHANGES") || codes.has("WIP_NO_SUBMIT") || codes.has("WIP_CHECKPOINT_ONLY")) {
    return true;
  }
  return NO_CHANGES_ERR_RE.test(text) || WIP_NO_SUBMIT_ERR_RE.test(text);
}

export function classifyTrialError(err: unknown): TrialErrorClassification {
  const { text, bodyText, codes, statuses, isUnauthorized, wipNoopReason } =
    collectErrorSignals(err);
  let hasTransientStatus = false;
  for (const s of statuses) {
    if (TRANSIENT_STATUS_CODES.has(s)) {
      hasTransientStatus = true;
      break;
    }
  }
  const hasAuthRefreshCode = [...codes].some((c) => AUTH_ERR_CODES.has(c));
  if (
    !hasTransientStatus &&
    (isUnauthorized ||
      statuses.has(401) ||
      statuses.has(403) ||
      hasAuthRefreshCode ||
      AUTH_ERR_RE.test(text))
  ) {
    return { kind: "hard", reason: "provider_auth", tag: "provider_auth" };
  }
  if (hasTransientStatus) {
    return { kind: "transient", reason: "transient_stream" };
  }
  if (TRANSIENT_STATUS_RE.test(text)) {
    return { kind: "transient", reason: "transient_stream" };
  }
  if (statuses.has(404) || MODEL_ERR_RE.test(bodyText)) {
    return { kind: "hard", reason: "model_not_found", tag: "model" };
  }
  if (statuses.has(400) || statuses.has(422) || BAD_REQUEST_ERR_RE.test(bodyText)) {
    return { kind: "hard", reason: "bad_request", tag: "model" };
  }
  if (codes.has("ERR_INVALID_URL") || NON_TRANSIENT_ERR_RE.test(text)) {
    return { kind: "other", reason: "unknown" };
  }
  for (const c of codes) {
    if (TRANSIENT_ERR_CODES.has(c)) {
      return { kind: "transient", reason: "transient_stream" };
    }
  }
  if (TRANSIENT_ERR_RE.test(text)) {
    return { kind: "transient", reason: "transient_stream" };
  }
  if (wipNoopReason === "no_changes" || codes.has("NO_CHANGES") || NO_CHANGES_ERR_RE.test(text)) {
    return { kind: "wip_noop", reason: "no_changes" };
  }
  if (
    wipNoopReason === "wip_incomplete" ||
    codes.has("WIP_NO_SUBMIT") ||
    codes.has("WIP_CHECKPOINT_ONLY") ||
    WIP_NO_SUBMIT_ERR_RE.test(text)
  ) {
    return { kind: "wip_noop", reason: "wip_incomplete" };
  }
  return { kind: "other", reason: "unknown" };
}

export function classifyModelTurnError(err: unknown): ModelTurnErrorMatch | null {
  const c = classifyTrialError(err);
  return c.kind === "hard" ? { reason: c.reason, tag: c.tag } : null;
}

export function computeBackoffDelayMs(retryIndex: number, cfg?: TransientRetryConfig): number {
  const base = Math.max(0, cfg?.baseDelayMs ?? DEFAULT_TRANSIENT_RETRY_CONFIG.baseDelayMs);
  const factor = Math.max(1, cfg?.backoffFactor ?? DEFAULT_TRANSIENT_RETRY_CONFIG.backoffFactor);
  const maxDelay = Math.max(base, cfg?.maxDelayMs ?? DEFAULT_TRANSIENT_RETRY_CONFIG.maxDelayMs);
  const jitter = Math.min(
    1,
    Math.max(0, cfg?.jitterFraction ?? DEFAULT_TRANSIENT_RETRY_CONFIG.jitterFraction),
  );
  const raw = Math.min(base * factor ** Math.max(0, Math.trunc(retryIndex)), maxDelay);
  if (raw <= 0 || jitter === 0) return Math.round(raw);
  const r = Math.min(1, Math.max(0, (cfg?.random ?? Math.random)()));
  const mult = 1 - jitter + r * 2 * jitter;
  return Math.min(Math.round(maxDelay), Math.max(0, Math.round(raw * mult)));
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function switchedProvider(b: M.ModelSpec, o: M.ModelSpec): boolean {
  const [p0, p1, k0, k1] = [b.providerId, o.providerId, b.providerKind, o.providerKind];
  if ((p1 && p0 && p1 !== p0) || (k1 && k0 && k1 !== k0)) return true;
  return Boolean((p1 && !p0 && (!k1 || k1 !== k0)) || (k1 && !k0 && (!p1 || p1 !== p0)));
}

function mergeModelSpec(base?: M.ModelSpec, over?: M.ModelSpec): M.ModelSpec {
  if (!over) return base ? { ...base } : {};
  if (!base) return { ...over };
  return switchedProvider(base, over)
    ? { ...(base.effort ? { effort: base.effort } : {}), ...over }
    : { ...base, ...over };
}

const specKey = (s: M.ModelSpec | null | undefined) =>
  s
    ? [s.providerId ?? "", s.providerKind ?? "", s.modelId ?? "", s.effort ?? ""].join("\u001f")
    : "";

export function formatModelSpecLabel(
  spec: M.ModelSpec | M.AttemptModelProvenance | undefined,
): string {
  if (!spec) return "configured model";
  const prov =
    ("providerName" in spec && spec.providerName) || spec.providerKind || spec.providerId || "";
  const id = spec.modelId || "";
  if (prov && id) return `${prov}/${id}`;
  return id || prov || "configured model";
}

export function resolveWorkerFallbackSpec(
  config: M.RunConfig,
  laneId?: string,
): M.ModelSpec | null {
  const rawFb = config.models?.fallback;
  if (!rawFb || (!rawFb.modelId && !rawFb.providerId && !rawFb.providerKind)) return null;
  const merged = mergeModelSpec(config.models?.default, rawFb);
  const primary = M.resolveRunModelSpec(config, "worker", laneId);
  return specKey(primary) === specKey(merged) ? null : merged;
}

export function createTrialRecoveryTracker(cfg?: TransientRetryConfig) {
  const maxTransient = Math.max(
    1,
    Math.trunc(cfg?.maxTransientErrors ?? DEFAULT_TRANSIENT_RETRY_CONFIG.maxTransientErrors),
  );
  const maxTrial = Math.max(
    1,
    Math.trunc(cfg?.maxTrialErrors ?? DEFAULT_TRANSIENT_RETRY_CONFIG.maxTrialErrors),
  );
  const pauseOnExhausted = cfg?.pauseOnExhausted === true;

  let transientStreak = 0;
  let otherStreak = 0;
  let usingFallback = false;
  let failedOverFrom: string | undefined;
  let lastPrimaryKey: string | undefined;
  let lastFallbackKey: string | undefined;

  const syncConfig = (config: M.RunConfig, laneId?: string) => {
    const primaryKey = specKey(M.resolveRunModelSpec(config, "worker", laneId));
    const fallbackSpec = resolveWorkerFallbackSpec(config, laneId);
    const fallbackKey = specKey(fallbackSpec);
    if (lastPrimaryKey !== undefined && lastPrimaryKey !== primaryKey) {
      usingFallback = false;
      failedOverFrom = undefined;
      transientStreak = 0;
      otherStreak = 0;
    } else if (usingFallback && !fallbackSpec) {
      usingFallback = false;
      failedOverFrom = undefined;
      transientStreak = 0;
    } else if (usingFallback && lastFallbackKey !== undefined && lastFallbackKey !== fallbackKey) {
      transientStreak = 0;
    }
    lastPrimaryKey = primaryKey;
    lastFallbackKey = fallbackKey;
  };

  const activeSpecOverride = (config: M.RunConfig, laneId?: string): M.ModelSpec | undefined => {
    syncConfig(config, laneId);
    if (!usingFallback) return undefined;
    return resolveWorkerFallbackSpec(config, laneId) ?? undefined;
  };

  const recordSuccess = () => {
    transientStreak = 0;
    otherStreak = 0;
  };

  /**
   * Non-submitting WIP turn completions (checkpointed WIP or zero-diff turns in Goal/Hill-Climb)
   * reset stream error streaks and never increment `otherStreak` toward `maxTrialErrors` pause.
   */
  const recordWipTurn = () => {
    transientStreak = 0;
  };

  const recordSwitch = () => {
    transientStreak = 0;
    otherStreak = 0;
    usingFallback = false;
    failedOverFrom = undefined;
    lastPrimaryKey = undefined;
    lastFallbackKey = undefined;
  };

  const onError = (params: {
    err: unknown;
    config: M.RunConfig;
    laneId?: string;
    provenance?: M.AttemptModelProvenance;
  }): TrialRecoveryDecision => {
    const { err, config, laneId, provenance } = params;
    syncConfig(config, laneId);
    const cls = classifyTrialError(err);
    if (cls.kind === "hard") {
      return { action: "block", reason: cls.reason, tag: cls.tag };
    }
    const message = errMsg(err);
    if (cls.kind === "transient") {
      transientStreak += 1;
      if (transientStreak < maxTransient) {
        const delayMs = computeBackoffDelayMs(transientStreak - 1, cfg);
        return {
          action: "backoff",
          delayMs,
          streak: transientStreak,
          maxErrors: maxTransient,
          usingFallback,
        };
      }
      const fallbackSpec = !usingFallback ? resolveWorkerFallbackSpec(config, laneId) : null;
      if (fallbackSpec) {
        const fromModel = formatModelSpecLabel(
          provenance ?? M.resolveRunModelSpec(config, "worker", laneId),
        );
        const exhaustedStreak = transientStreak;
        usingFallback = true;
        failedOverFrom = fromModel;
        transientStreak = 0;
        return {
          action: "failover",
          fallbackSpec,
          fromModel,
          streak: exhaustedStreak,
          maxErrors: maxTransient,
        };
      }
      if (!pauseOnExhausted) {
        const delayMs = computeBackoffDelayMs(transientStreak - 1, cfg);
        const streakForReturn = transientStreak;
        if (usingFallback) {
          // Both primary and fallback hit transient errors -> rotate back to primary with capped backoff so whichever recovers first resumes automatically.
          usingFallback = false;
          failedOverFrom = undefined;
          transientStreak = 0;
        }
        return {
          action: "backoff",
          delayMs,
          streak: streakForReturn,
          maxErrors: maxTransient,
          usingFallback,
        };
      }
      const activeLabel = formatModelSpecLabel(
        provenance ??
          (usingFallback
            ? (resolveWorkerFallbackSpec(config, laneId) ?? undefined)
            : M.resolveRunModelSpec(config, "worker", laneId)),
      );
      const summary = usingFallback
        ? `Trial loop paused after transient model/stream errors persisted across primary (${failedOverFrom ?? "primary"}) and fallback (${activeLabel}, ${transientStreak}/${maxTransient} failures): ${message}. Check model endpoints or switch models, then resume.`
        : `Trial loop paused after ${transientStreak} consecutive transient model/stream errors on ${activeLabel}: ${message}. Check model server or proxy connectivity, or configure a fallback model, then resume.`;
      return {
        action: "pause",
        reason: "transient_model_error",
        tag: "trial_err",
        summary,
        streak: transientStreak,
        maxErrors: maxTransient,
        usedFallback: usingFallback,
      };
    }
    if (cls.kind === "wip_noop" && (config.mode === "goal" || config.mode === "hill_climb")) {
      transientStreak = 0;
      return { action: "retry_now", streak: otherStreak, maxErrors: maxTrial };
    }
    otherStreak += 1;
    if (otherStreak >= maxTrial) {
      if (!pauseOnExhausted) {
        const delayMs = computeBackoffDelayMs(otherStreak - maxTrial, cfg);
        return {
          action: "backoff",
          delayMs,
          streak: otherStreak,
          maxErrors: maxTrial,
          usingFallback,
        };
      }
      return {
        action: "pause",
        reason: "trial_err",
        tag: "trial_err",
        summary: `Trial loop paused after ${otherStreak} errors: ${message}`,
        streak: otherStreak,
        maxErrors: maxTrial,
        usedFallback: usingFallback,
      };
    }
    return { action: "retry_now", streak: otherStreak, maxErrors: maxTrial };
  };

  return {
    syncConfig,
    activeSpecOverride,
    recordSuccess,
    recordWipTurn,
    recordSwitch,
    onError,
    isUsingFallback: () => usingFallback,
    getState: () => ({ transientStreak, otherStreak, usingFallback, failedOverFrom }),
  };
}
