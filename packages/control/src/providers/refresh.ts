import {
  decodeJwtExpMs,
  deriveProviderAuthStatus,
  needsProactiveProviderRefresh,
  type ProviderAuthMeta,
  type ProviderAuthStatus,
  parseProviderAuthMeta,
} from "@thermite/core";
import { isThermiteError } from "@thermite/core/errors";
import { chatgptSignIn, grokSignIn } from "@thermite/harness-libfx";
import { type ProviderModelCache, sanitizeProviderWarning } from "./cache.ts";
import { exchangeServiceAccountToken, OAUTH_PRESETS, refreshOAuthToken } from "./oauth.ts";
import type { ProviderCredentials, ProviderRecord, ProviderStore } from "./store.ts";

type S = string;
type R<T> = Readonly<T>;
type P<T> = Promise<T>;
type FxFetch = (input: S | URL, init: RequestInit) => P<Response>;

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);
const TERMINAL_OAUTH_ERR_RE =
  /\b(?:invalid_grant|invalid_token|expired_token|token_expired|refresh_token_reused|unauthorized_client|access_denied|invalid_api_key|authentication_error|permission_error|unauthorized|invalid\s+api\s+key|expired\s+token)\b/i;
const TERMINAL_REFRESH_CODES = new Set([
  "LIBFX_CHATGPT_REFRESH_FAILED",
  "LIBFX_GROK_REFRESH_FAILED",
  "LIBFX_GROK_ACCOUNT_CHANGED",
  "LIBFX_GROK_ACCOUNT_UNAVAILABLE",
]);

export type ProviderAuthSummary = R<{
  authStatus: ProviderAuthStatus;
  tokenExpiresAt?: S;
  canRefresh: boolean;
  authError?: S;
  authCheckedAt?: S;
}>;

export type ResolveFreshCredentialsOptions = R<{
  forceRefresh?: boolean;
  failedAccessToken?: S;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}>;

export type ResolveFreshCredentialsResult = R<{
  creds: ProviderCredentials;
  refreshed: boolean;
}>;

export type ProviderAuthCoordinatorOptions = R<{
  providerStore: ProviderStore;
  modelCache?: ProviderModelCache;
  fetch?: typeof fetch;
  now?: () => number;
  env?: R<Record<S, S | undefined>>;
}>;

export type ProviderAuthCoordinator = R<{
  withRefreshLock<T>(providerId: S, fn: () => P<T>): P<T>;
  canRefresh(
    provider: Pick<ProviderRecord, "kind" | "authKind">,
    creds: ProviderCredentials,
  ): boolean;
  summarizeAuth(provider: ProviderRecord): P<ProviderAuthSummary>;
  resolveFreshCredentials(
    provider: ProviderRecord,
    opts?: ResolveFreshCredentialsOptions,
  ): P<ResolveFreshCredentialsResult>;
  recordSuccess(providerId: S): P<void>;
  recordFailure(providerId: S, err: unknown, creds?: ProviderCredentials): P<void>;
}>;

export function effectiveCredentialsExpiryMs(creds: ProviderCredentials): number | undefined {
  if (
    typeof creds.expiresAt === "number" &&
    Number.isFinite(creds.expiresAt) &&
    creds.expiresAt > 0
  ) {
    return creds.expiresAt;
  }
  return decodeJwtExpMs(creds.accessToken);
}

export function canProviderRefresh(
  provider: Pick<ProviderRecord, "kind" | "authKind">,
  creds: ProviderCredentials,
  env?: R<Record<S, S | undefined>>,
): boolean {
  if (provider.authKind === "chatgpt_plan" || provider.authKind === "grok_plan") {
    return Boolean(creds.refreshToken?.trim());
  }
  if (provider.authKind === "service_account") {
    return Boolean(creds.serviceAccount?.trim());
  }
  if (provider.kind === "huggingface") {
    const clientId = (
      env?.THERMITE_HF_OAUTH_CLIENT_ID ?? process.env.THERMITE_HF_OAUTH_CLIENT_ID
    )?.trim();
    return Boolean(creds.refreshToken?.trim() && clientId);
  }
  return false;
}

function readErrorMeta(err: unknown): {
  status?: number;
  code?: S;
  oauthError?: S;
  message: S;
} {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (isThermiteError(err)) {
    const d =
      err.details && typeof err.details === "object"
        ? (err.details as Record<S, unknown>)
        : undefined;
    const status =
      typeof d?.status === "number" && Number.isInteger(d.status) ? d.status : undefined;
    const oauthError = typeof d?.oauthError === "string" ? d.oauthError : undefined;
    return { status, code: err.code, oauthError, message };
  }
  if (err && typeof err === "object") {
    const r = err as Record<S, unknown>;
    const rawStatus = typeof r.status === "number" ? r.status : r.statusCode;
    const status =
      typeof rawStatus === "number" && Number.isInteger(rawStatus) ? rawStatus : undefined;
    const code = typeof r.code === "string" ? r.code : undefined;
    const oauthError = typeof r.oauthError === "string" ? r.oauthError : undefined;
    return { status, code, oauthError, message };
  }
  return { message };
}

/**
 * Distinguishes terminal authentication / refresh-token failures (`400 invalid_grant`, `401`, `403`,
 * `LIBFX_*_REFRESH_FAILED` with 4xx status) from transient upstream or network blips (`429`, `5xx`, timeouts).
 */
export function isTerminalAuthFailure(err: unknown): boolean {
  const { status, code, oauthError, message } = readErrorMeta(err);
  if (status !== undefined && TRANSIENT_STATUSES.has(status)) return false;
  if (status === 401 || status === 403) return true;
  if (code === "LIBFX_GROK_ACCOUNT_CHANGED") return true;
  if (code && TERMINAL_REFRESH_CODES.has(code)) {
    return status === undefined || (status >= 400 && status < 500);
  }
  if (oauthError && TERMINAL_OAUTH_ERR_RE.test(oauthError)) return true;
  if (isThermiteError(err) && err.code === "UNAUTHORIZED") return true;
  if (status === 400 && TERMINAL_OAUTH_ERR_RE.test(message)) return true;
  return TERMINAL_OAUTH_ERR_RE.test(message);
}

export function isHttpUnauthorizedError(err: unknown): boolean {
  const { status, code } = readErrorMeta(err);
  if (status === 401) return true;
  return isThermiteError(err) && code === "UNAUTHORIZED" && status === undefined;
}

export function createProviderAuthCoordinator(
  opts: ProviderAuthCoordinatorOptions,
): ProviderAuthCoordinator {
  const { providerStore, modelCache } = opts;
  const now = opts.now ?? Date.now;
  const baseFetch: typeof fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const readEnv = (key: S) => (opts.env ? opts.env[key] : process.env[key])?.trim() ?? "";

  const locks = new Map<S, P<unknown>>();

  const withRefreshLock = async <T>(providerId: S, fn: () => P<T>): P<T> => {
    const prev = locks.get(providerId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(providerId, tail);
    try {
      return await run;
    } finally {
      if (locks.get(providerId) === tail) locks.delete(providerId);
    }
  };

  const canRefresh = (
    provider: Pick<ProviderRecord, "kind" | "authKind">,
    creds: ProviderCredentials,
  ) => canProviderRefresh(provider, creds, opts.env);

  const summarizeAuth = async (provider: ProviderRecord): P<ProviderAuthSummary> => {
    let creds: ProviderCredentials = {};
    if (provider.hasSecret) {
      try {
        creds = await providerStore.resolveCredentials(provider.id);
      } catch {
        creds = {};
      }
    }
    const expiresAtMs = effectiveCredentialsExpiryMs(creds);
    const refreshable = canRefresh(provider, creds);
    const recorded = parseProviderAuthMeta(provider.config._auth);
    const authStatus = deriveProviderAuthStatus(
      {
        hasSecret: provider.hasSecret,
        expiresAtMs,
        canRefresh: refreshable,
        recorded,
      },
      now(),
    );
    return {
      authStatus,
      ...(expiresAtMs !== undefined ? { tokenExpiresAt: new Date(expiresAtMs).toISOString() } : {}),
      canRefresh: refreshable,
      ...(recorded?.status === "reauth_required" && recorded.error
        ? { authError: recorded.error }
        : {}),
      ...(recorded?.checkedAt ? { authCheckedAt: recorded.checkedAt } : {}),
    };
  };

  const recordFailure = async (
    providerId: S,
    err: unknown,
    creds?: ProviderCredentials,
  ): P<void> => {
    if (!isTerminalAuthFailure(err)) return;
    const error = sanitizeProviderWarning(err, creds);
    const meta: ProviderAuthMeta = {
      status: "reauth_required",
      checkedAt: new Date(now()).toISOString(),
      error,
    };
    try {
      await providerStore.recordAuthState(providerId, meta);
    } catch {
      // Provider may have been deleted concurrently; ignore.
    }
  };

  const recordSuccess = async (providerId: S): P<void> => {
    const existing = await providerStore.getProvider(providerId).catch(() => null);
    if (!existing) return;
    const prev = parseProviderAuthMeta(existing.config._auth);
    if (prev?.status === "reauth_required") {
      const meta: ProviderAuthMeta = {
        status: "ok",
        checkedAt: new Date(now()).toISOString(),
      };
      await providerStore.recordAuthState(providerId, meta).catch(() => undefined);
    }
  };

  const executeRefresh = async (
    provider: ProviderRecord,
    current: ProviderCredentials,
    doFetch: typeof fetch,
    signal?: AbortSignal,
  ): P<Record<S, S | number>> => {
    const fxFetch: FxFetch = (input, init) => doFetch(input, init);
    if (provider.authKind === "chatgpt_plan") {
      const next = await chatgptSignIn.refreshCredentials(
        {
          accessToken: current.accessToken ?? "",
          ...(current.refreshToken ? { refreshToken: current.refreshToken } : {}),
          ...(current.accountId ? { accountId: current.accountId } : {}),
          ...(current.expiresAt !== undefined ? { expiresAt: current.expiresAt } : {}),
        },
        { fetch: fxFetch, ...(signal ? { signal } : {}) },
      );
      return {
        accessToken: next.accessToken,
        ...(next.refreshToken ? { refreshToken: next.refreshToken } : {}),
        ...(next.accountId ? { accountId: next.accountId } : {}),
        ...(next.expiresAt !== undefined ? { expiresAt: next.expiresAt } : {}),
      };
    }
    if (provider.authKind === "grok_plan") {
      const next = await grokSignIn.refreshCredentials(
        {
          accessToken: current.accessToken ?? "",
          ...(current.refreshToken ? { refreshToken: current.refreshToken } : {}),
          ...(current.accountId ? { accountId: current.accountId } : {}),
          ...(current.expiresAt !== undefined ? { expiresAt: current.expiresAt } : {}),
        },
        { fetch: fxFetch, ...(signal ? { signal } : {}) },
      );
      return {
        accessToken: next.accessToken,
        ...(next.refreshToken ? { refreshToken: next.refreshToken } : {}),
        ...(next.accountId ? { accountId: next.accountId } : {}),
        ...(next.expiresAt !== undefined ? { expiresAt: next.expiresAt } : {}),
      };
    }
    if (provider.authKind === "service_account" && current.serviceAccount) {
      const tok = await exchangeServiceAccountToken(current.serviceAccount, {
        fetch: doFetch,
        now,
        ...(signal ? { signal } : {}),
      });
      return {
        accessToken: tok.accessToken,
        expiresAt: tok.expiresAt,
      };
    }
    if (provider.kind === "huggingface" && current.refreshToken) {
      const clientId = readEnv("THERMITE_HF_OAUTH_CLIENT_ID");
      const clientSecret = readEnv("THERMITE_HF_OAUTH_CLIENT_SECRET") || undefined;
      const tok = await refreshOAuthToken(
        {
          tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          scope: OAUTH_PRESETS.huggingface.scope,
        },
        current.refreshToken,
        { fetch: doFetch, now, ...(signal ? { signal } : {}) },
      );
      return {
        accessToken: tok.accessToken,
        ...(tok.refreshToken ? { refreshToken: tok.refreshToken } : {}),
        ...(tok.expiresAt !== undefined ? { expiresAt: tok.expiresAt } : {}),
      };
    }
    return {};
  };

  const resolveFreshCredentials = async (
    provider: ProviderRecord,
    ropts?: ResolveFreshCredentialsOptions,
  ): P<ResolveFreshCredentialsResult> => {
    const initial = await providerStore.resolveCredentials(provider.id);
    const refreshable = canRefresh(provider, initial);
    const expiresAtMs = effectiveCredentialsExpiryMs(initial);
    const needsSaMint =
      provider.authKind === "service_account" &&
      Boolean(initial.serviceAccount) &&
      (!initial.accessToken ||
        needsProactiveProviderRefresh({ expiresAtMs, canRefresh: true }, now()));
    const shouldRefresh =
      refreshable &&
      (Boolean(ropts?.forceRefresh) ||
        needsSaMint ||
        needsProactiveProviderRefresh({ expiresAtMs, canRefresh: refreshable }, now()));
    if (!shouldRefresh) return { creds: initial, refreshed: false };

    const doFetch = ropts?.fetch ?? baseFetch;
    return withRefreshLock(provider.id, async () => {
      const latest = await providerStore.resolveCredentials(provider.id);
      const latestRefreshable = canRefresh(provider, latest);
      const latestExpMs = effectiveCredentialsExpiryMs(latest);
      const staleToken = ropts?.failedAccessToken ?? initial.accessToken;
      if (
        latest.accessToken &&
        latest.accessToken !== staleToken &&
        !needsProactiveProviderRefresh(
          { expiresAtMs: latestExpMs, canRefresh: latestRefreshable },
          now(),
        )
      ) {
        return { creds: latest, refreshed: true };
      }
      if (!latestRefreshable) return { creds: latest, refreshed: false };
      try {
        const nextCreds = await executeRefresh(provider, latest, doFetch, ropts?.signal);
        if (!Object.keys(nextCreds).length) return { creds: latest, refreshed: false };
        const saved = await providerStore.updateCredentials(provider.id, nextCreds, {
          clearAuthError: true,
          nowMs: now(),
        });
        modelCache?.invalidate(provider.id);
        return { creds: saved, refreshed: true };
      } catch (err) {
        await recordFailure(provider.id, err, latest);
        if (isTerminalAuthFailure(err)) modelCache?.invalidate(provider.id);
        throw err;
      }
    });
  };

  return {
    withRefreshLock,
    canRefresh,
    summarizeAuth,
    resolveFreshCredentials,
    recordSuccess,
    recordFailure,
  };
}
