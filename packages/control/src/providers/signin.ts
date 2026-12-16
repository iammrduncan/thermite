import { randomBytes, timingSafeEqual } from "node:crypto";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { chatgptSignIn, grokSignIn } from "@thermite/harness-libfx";
import {
  buildPkceAuthorizeUrl,
  createPkceChallenge,
  type DeviceCodeState,
  exchangeOpenRouterKey,
  exchangePkceCode,
  OAUTH_PRESETS,
  type PkceChallenge,
  startDeviceCodeFlow,
} from "./oauth.ts";
import type { ProviderRecord, ProviderStore } from "./store.ts";

export type SignInWay = "device" | "redirect" | "paste";

export type PublicSignInState = Readonly<{
  id: string;
  kind: string;
  way: SignInWay;
  expiresAt: number;
  url?: string;
  verificationUrl?: string;
  userCode?: string;
  intervalMs?: number;
  supportsPasteFallback?: boolean;
  supportsDeviceFallback?: boolean;
}>;

export type StartProviderSignInInput = Readonly<{
  kind: string;
  providerId?: string;
  way?: SignInWay;
  name?: string;
  callbackOrigin?: string;
}>;

export type ProviderSignInPollResult = Readonly<{
  status: "pending" | "done" | "error";
  signIn?: PublicSignInState;
  provider?: ProviderRecord;
  error?: string;
}>;

export type ProviderSignInFinishResult = Readonly<{
  status: "done";
  provider: ProviderRecord;
}>;

export type ProviderSignInCallbackResult = Readonly<{
  ok: boolean;
  error?: string;
}>;

export type ProviderSignInManagerOptions = Readonly<{
  providerStore: ProviderStore;
  fetch?: typeof fetch;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  withRefreshLock?: <T>(providerId: string, fn: () => Promise<T>) => Promise<T>;
  onProviderUpdated?: (providerId: string) => void;
}>;

export type ProviderSignInManager = Readonly<{
  start(input: StartProviderSignInInput): Promise<PublicSignInState>;
  poll(id: string): Promise<ProviderSignInPollResult>;
  finish(id: string, code: string): Promise<ProviderSignInFinishResult>;
  cancel(id: string): boolean;
  handleCallback(params: URLSearchParams): Promise<ProviderSignInCallbackResult>;
}>;

const MAX_SESSIONS = 64;
const DEFAULT_VERCEL_CLIENT_ID = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const VERCEL_API_KEYS_URL = "https://api.vercel.com/v1/api-keys";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const PASTE_TTL_MS = 15 * 60_000;
const TERMINAL_RETENTION_MS = 5 * 60_000;
const SLOW_DOWN_INCREMENT_MS = 5_000;
const PASTE_CALLBACK_URI = "http://127.0.0.1/callback";

type SessionSecret =
  | { readonly type: "chatgpt-device"; readonly device: chatgptSignIn.ChatgptDeviceSignIn }
  | { readonly type: "chatgpt-paste"; readonly signIn: chatgptSignIn.ChatgptSignIn }
  | { readonly type: "grok-device"; readonly device: grokSignIn.GrokDeviceSignIn }
  | { readonly type: "grok-paste"; readonly signIn: grokSignIn.GrokSignIn }
  | {
      readonly type: "vercel-device";
      readonly device: DeviceCodeState;
      readonly clientId: string;
    }
  | { readonly type: "openrouter-pkce"; readonly pkce: PkceChallenge }
  | {
      readonly type: "huggingface-pkce";
      readonly pkce: PkceChallenge;
      readonly clientId: string;
      readonly clientSecret?: string;
      readonly redirectUri: string;
    };

type SignInSession = {
  readonly id: string;
  readonly kind: string;
  readonly providerId?: string;
  readonly way: SignInWay;
  readonly name?: string;
  readonly expiresAt: number;
  url?: string;
  verificationUrl?: string;
  userCode?: string;
  intervalMs?: number;
  supportsPasteFallback?: boolean;
  supportsDeviceFallback?: boolean;
  status: "pending" | "done" | "error";
  provider?: ProviderRecord;
  error?: string;
  retentionUntil?: number;
  secret?: SessionSecret;
  callbackConsumed?: boolean;
  inFlightPoll?: Promise<ProviderSignInPollResult>;
  finishing?: boolean;
};

type Rec = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v : "");

function safeEqual(a: string, b: string): boolean {
  const [ba, bb] = [Buffer.from(a, "utf8"), Buffer.from(b, "utf8")];
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function parseJsonObj(text: string): Rec {
  try {
    const v: unknown = text.trim() ? JSON.parse(text) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
  } catch {
    return { error_description: text.slice(0, 200) };
  }
}

function parseCallbackOrigin(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const u = URL.parse(trimmed);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return null;
  if (u.username || u.password) return null;
  return u.origin;
}

function extractPastedCode(rawInput: string): { code: string; state?: string } {
  const trimmed = rawInput.trim().replace(/^[`'"<\s]+|[`'">\s]+$/g, "");
  if (!trimmed) throw new ThermiteError("VALIDATION_ERROR", "Authorization code is required.");
  let params: URLSearchParams | null = null;
  const parsedUrl = URL.parse(trimmed);
  if (parsedUrl && (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:")) {
    params = parsedUrl.searchParams;
  } else if (trimmed.startsWith("?") || /(?:^|[?&])(?:code|error)=/.test(trimmed)) {
    const q = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
    params = new URLSearchParams(q);
  }
  if (params) {
    const oauthErr = params.get("error")?.trim();
    if (oauthErr) {
      const desc = params.get("error_description")?.trim() || oauthErr;
      throw new ThermiteError("UNAUTHORIZED", `Provider sign-in failed: ${desc}`);
    }
    const code = params.get("code")?.trim() ?? "";
    if (!code) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Pasted callback URL does not contain an authorization code.",
      );
    }
    const state = params.get("state")?.trim() || undefined;
    return state ? { code, state } : { code };
  }
  return { code: trimmed };
}

function mapLibfxError(err: unknown): ThermiteError {
  if (isThermiteError(err)) return err;
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (code.endsWith("_INVALID_ADDRESS") || code.endsWith("_STATE_MISMATCH")) {
    return new ThermiteError("VALIDATION_ERROR", msg);
  }
  if (code.startsWith("LIBFX_")) {
    return new ThermiteError("UNAUTHORIZED", msg);
  }
  return new ThermiteError("INTERNAL", msg);
}

function toPublicState(s: SignInSession): PublicSignInState {
  return {
    id: s.id,
    kind: s.kind,
    way: s.way,
    expiresAt: s.expiresAt,
    ...(s.url !== undefined ? { url: s.url } : {}),
    ...(s.verificationUrl !== undefined ? { verificationUrl: s.verificationUrl } : {}),
    ...(s.userCode !== undefined ? { userCode: s.userCode } : {}),
    ...(s.intervalMs !== undefined ? { intervalMs: s.intervalMs } : {}),
    ...(s.supportsPasteFallback !== undefined
      ? { supportsPasteFallback: s.supportsPasteFallback }
      : {}),
    ...(s.supportsDeviceFallback !== undefined
      ? { supportsDeviceFallback: s.supportsDeviceFallback }
      : {}),
  };
}

async function tryProvisionVercelGatewayKey(
  accessToken: string,
  doFetch: typeof fetch,
): Promise<string | null> {
  try {
    const res = await doFetch(VERCEL_API_KEYS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ purpose: "ai-gateway", name: "Thermite" }),
    });
    if (!res.ok) return null;
    const data = parseJsonObj(await res.text());
    const direct = str(data.apiKeyString).trim();
    if (direct) return direct;
    const nested =
      data.apiKey && typeof data.apiKey === "object" && !Array.isArray(data.apiKey)
        ? str((data.apiKey as Rec).apiKeyString).trim()
        : "";
    return nested || null;
  } catch {
    return null;
  }
}

export function createProviderSignInManager(
  opts: ProviderSignInManagerOptions,
): ProviderSignInManager {
  const { providerStore } = opts;
  const rawFetch = opts.fetch;
  const doFetch: typeof fetch = rawFetch ?? globalThis.fetch;
  const fxFetch = rawFetch
    ? (input: string, init: RequestInit) => rawFetch(input, init)
    : undefined;
  const now = opts.now ?? Date.now;
  const readEnv = (key: string) => (opts.env ?? process.env)[key]?.trim() ?? "";

  const sessions = new Map<string, SignInSession>();
  const stateToId = new Map<string, string>();

  const clearSecret = (s: SignInSession): void => {
    if (s.secret?.type === "huggingface-pkce") {
      stateToId.delete(s.secret.pkce.state);
    }
    s.secret = undefined;
  };

  const sweep = (): void => {
    const t = now();
    for (const [id, s] of sessions) {
      const deadline = s.status === "pending" ? s.expiresAt : (s.retentionUntil ?? s.expiresAt);
      if (t >= deadline) {
        clearSecret(s);
        sessions.delete(id);
      }
    }
  };

  const ensureCapacity = (): void => {
    sweep();
    if (sessions.size < MAX_SESSIONS) return;
    for (const [id, s] of sessions) {
      if (s.status !== "pending") {
        clearSecret(s);
        sessions.delete(id);
        if (sessions.size < MAX_SESSIONS) return;
      }
    }
    throw new ThermiteError(
      "RATE_LIMITED",
      "Too many active provider sign-in sessions. Try again shortly.",
    );
  };

  const markDone = (s: SignInSession, provider: ProviderRecord): void => {
    clearSecret(s);
    s.callbackConsumed = true;
    s.status = "done";
    s.provider = provider;
    s.error = undefined;
    s.retentionUntil = now() + TERMINAL_RETENTION_MS;
  };

  const markError = (s: SignInSession, error: string): void => {
    clearSecret(s);
    s.callbackConsumed = true;
    s.status = "error";
    s.provider = undefined;
    s.error = error;
    s.retentionUntil = now() + TERMINAL_RETENTION_MS;
  };

  const persistCredentials = async (
    s: SignInSession,
    kind: string,
    creds: Record<string, string | number>,
  ): Promise<ProviderRecord> => {
    if (s.providerId) {
      const targetId = s.providerId;
      const run = async (): Promise<ProviderRecord> => {
        await providerStore.updateCredentials(targetId, creds, {
          replace: true,
          clearAuthError: true,
          nowMs: now(),
        });
        const updated = await providerStore.getProvider(targetId);
        if (!updated) {
          throw new ThermiteError("NOT_FOUND", `Provider "${targetId}" no longer exists.`);
        }
        opts.onProviderUpdated?.(updated.id);
        return updated;
      };
      return opts.withRefreshLock ? opts.withRefreshLock(targetId, run) : run();
    }
    const created = await providerStore.connectProvider({
      kind,
      ...(s.name ? { name: s.name } : {}),
      ...creds,
    });
    opts.onProviderUpdated?.(created.id);
    return created;
  };

  const saveSubscription = (
    s: SignInSession,
    kind: "openai-chatgpt" | "grok",
    creds: { accessToken: string; refreshToken?: string; accountId?: string; expiresAt?: number },
  ) =>
    persistCredentials(s, kind, {
      accessToken: creds.accessToken,
      ...(creds.refreshToken ? { refreshToken: creds.refreshToken } : {}),
      ...(creds.accountId ? { accountId: creds.accountId } : {}),
      ...(creds.expiresAt !== undefined ? { expiresAt: creds.expiresAt } : {}),
    });

  const start = async (input: StartProviderSignInInput): Promise<PublicSignInState> => {
    ensureCapacity();
    const kind = input.kind.trim();
    const name = input.name?.trim() || undefined;
    const rawProviderId = input.providerId?.trim() || undefined;
    let providerId: string | undefined;
    if (rawProviderId) {
      const existing = await providerStore.getProvider(rawProviderId);
      if (!existing) {
        throw new ThermiteError("NOT_FOUND", `Provider "${rawProviderId}" not found.`);
      }
      if (existing.kind !== kind) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Provider "${rawProviderId}" has kind "${existing.kind}", not "${kind}".`,
        );
      }
      providerId = existing.id;
    }
    const id = randomBytes(24).toString("base64url");
    const target = providerId ? { providerId } : {};

    if (kind === "openai-chatgpt") {
      const way = input.way ?? "device";
      if (way === "device") {
        let device: chatgptSignIn.ChatgptDeviceSignIn;
        try {
          device = await chatgptSignIn.startDeviceSignIn({ fetch: fxFetch });
        } catch (err) {
          throw mapLibfxError(err);
        }
        const session: SignInSession = {
          id,
          kind,
          ...target,
          way: "device",
          ...(name ? { name } : {}),
          expiresAt: device.expiresAt,
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          supportsPasteFallback: true,
          status: "pending",
          secret: { type: "chatgpt-device", device },
        };
        sessions.set(id, session);
        return toPublicState(session);
      }
      if (way === "paste") {
        const signIn = await chatgptSignIn.startSignIn();
        const session: SignInSession = {
          id,
          kind,
          ...target,
          way: "paste",
          ...(name ? { name } : {}),
          expiresAt: now() + PASTE_TTL_MS,
          url: signIn.url,
          supportsDeviceFallback: true,
          status: "pending",
          secret: { type: "chatgpt-paste", signIn },
        };
        sessions.set(id, session);
        return toPublicState(session);
      }
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Provider "openai-chatgpt" only supports "device" or "paste" sign-in.',
      );
    }

    if (kind === "grok") {
      const way = input.way ?? "device";
      if (way === "device") {
        let device: grokSignIn.GrokDeviceSignIn;
        try {
          device = await grokSignIn.startDeviceSignIn({ fetch: fxFetch });
        } catch (err) {
          throw mapLibfxError(err);
        }
        const session: SignInSession = {
          id,
          kind,
          ...target,
          way: "device",
          ...(name ? { name } : {}),
          expiresAt: device.expiresAt,
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          supportsPasteFallback: true,
          status: "pending",
          secret: { type: "grok-device", device },
        };
        sessions.set(id, session);
        return toPublicState(session);
      }
      if (way === "paste") {
        const signIn = await grokSignIn.startSignIn();
        const session: SignInSession = {
          id,
          kind,
          ...target,
          way: "paste",
          ...(name ? { name } : {}),
          expiresAt: now() + PASTE_TTL_MS,
          url: signIn.url,
          supportsDeviceFallback: true,
          status: "pending",
          secret: { type: "grok-paste", signIn },
        };
        sessions.set(id, session);
        return toPublicState(session);
      }
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Provider "grok" only supports "device" or "paste" sign-in.',
      );
    }

    if (kind === "vercel") {
      const way = input.way ?? "device";
      if (way !== "device") {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          'Provider "vercel" only supports "device" sign-in.',
        );
      }
      const clientId = readEnv("THERMITE_VERCEL_CLIENT_ID") || DEFAULT_VERCEL_CLIENT_ID;
      const st = await startDeviceCodeFlow(
        {
          deviceCodeUrl: OAUTH_PRESETS.vercel.deviceCodeUrl,
          tokenUrl: OAUTH_PRESETS.vercel.tokenUrl,
          clientId,
          scope: OAUTH_PRESETS.vercel.scope,
        },
        { fetch: doFetch, now },
      );
      const session: SignInSession = {
        id,
        kind,
        ...target,
        way: "device",
        ...(name ? { name } : {}),
        expiresAt: st.expiresAt,
        verificationUrl: st.verificationUriComplete ?? st.verificationUri,
        userCode: st.userCode,
        intervalMs: st.intervalSec * 1000,
        status: "pending",
        secret: { type: "vercel-device", device: st, clientId },
      };
      sessions.set(id, session);
      return toPublicState(session);
    }

    if (kind === "openrouter") {
      const origin = parseCallbackOrigin(input.callbackOrigin);
      const way: SignInWay = input.way ?? (origin ? "redirect" : "paste");
      if (way === "device") {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          'Provider "openrouter" only supports "redirect" or "paste" sign-in.',
        );
      }
      if (way === "redirect" && !origin) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Redirect sign-in requires a valid http:// or https:// callbackOrigin.",
        );
      }
      const pkce = createPkceChallenge();
      const callbackUrl =
        way === "redirect"
          ? `${origin}/v1/providers/signin/callback?session=${encodeURIComponent(id)}`
          : PASTE_CALLBACK_URI;
      const url = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${pkce.challenge}&code_challenge_method=S256`;
      const session: SignInSession = {
        id,
        kind,
        ...target,
        way,
        ...(name ? { name } : {}),
        expiresAt: now() + PASTE_TTL_MS,
        url,
        supportsPasteFallback: way === "redirect",
        status: "pending",
        secret: { type: "openrouter-pkce", pkce },
      };
      sessions.set(id, session);
      return toPublicState(session);
    }

    if (kind === "huggingface") {
      const clientId = readEnv("THERMITE_HF_OAUTH_CLIENT_ID");
      if (!clientId) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Hugging Face OAuth sign-in is not configured on this server. Use a Hugging Face access token instead.",
        );
      }
      const clientSecret = readEnv("THERMITE_HF_OAUTH_CLIENT_SECRET") || undefined;
      const origin = parseCallbackOrigin(input.callbackOrigin);
      const way: SignInWay = input.way ?? (origin ? "redirect" : "paste");
      if (way === "device") {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          'Provider "huggingface" only supports "redirect" or "paste" sign-in.',
        );
      }
      if (way === "redirect" && !origin) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Redirect sign-in requires a valid http:// or https:// callbackOrigin.",
        );
      }
      const pkce = createPkceChallenge();
      const redirectUri =
        way === "redirect" ? `${origin}/v1/providers/signin/callback` : PASTE_CALLBACK_URI;
      const url = buildPkceAuthorizeUrl(
        {
          authorizeUrl: OAUTH_PRESETS.huggingface.authorizeUrl,
          tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
          clientId,
          redirectUri,
          scope: OAUTH_PRESETS.huggingface.scope,
        },
        pkce,
      );
      const session: SignInSession = {
        id,
        kind,
        ...target,
        way,
        ...(name ? { name } : {}),
        expiresAt: now() + PASTE_TTL_MS,
        url,
        supportsPasteFallback: way === "redirect",
        status: "pending",
        secret: {
          type: "huggingface-pkce",
          pkce,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          redirectUri,
        },
      };
      sessions.set(id, session);
      stateToId.set(pkce.state, id);
      return toPublicState(session);
    }

    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Provider "${kind}" does not support browser or device sign-in.`,
    );
  };

  const pollVercelOnce = async (
    s: SignInSession,
    secret: Extract<SessionSecret, { type: "vercel-device" }>,
  ): Promise<ProviderSignInPollResult> => {
    const form = new URLSearchParams({
      grant_type: DEVICE_GRANT,
      device_code: secret.device.deviceCode,
      client_id: secret.clientId,
    });
    const res = await doFetch(OAUTH_PRESETS.vercel.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const data = parseJsonObj(await res.text());
    const accessToken = str(data.access_token).trim();
    if (res.ok && accessToken) {
      if (!sessions.has(s.id)) return { status: "error", error: "Sign-in session was cancelled." };
      const refreshToken = str(data.refresh_token).trim() || undefined;
      const expSec = Number(data.expires_in);
      const expiresAt = Number.isFinite(expSec) && expSec > 0 ? now() + expSec * 1000 : undefined;
      const apiKey = await tryProvisionVercelGatewayKey(accessToken, doFetch);
      if (!sessions.has(s.id)) return { status: "error", error: "Sign-in session was cancelled." };
      const provider = await persistCredentials(
        s,
        "vercel",
        apiKey
          ? { apiKey }
          : {
              accessToken,
              ...(refreshToken ? { refreshToken } : {}),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            },
      );
      markDone(s, provider);
      return { status: "done", provider };
    }
    const oauthErr = str(data.error);
    if (oauthErr === "authorization_pending") {
      return { status: "pending", signIn: toPublicState(s) };
    }
    if (oauthErr === "slow_down") {
      s.intervalMs = (s.intervalMs ?? 5_000) + SLOW_DOWN_INCREMENT_MS;
      return { status: "pending", signIn: toPublicState(s) };
    }
    if (oauthErr === "access_denied") {
      markError(s, "Authorization denied by user.");
      return { status: "error", error: s.error };
    }
    if (oauthErr === "expired_token") {
      markError(s, "Device code expired.");
      return { status: "error", error: s.error };
    }
    const errMsg =
      str(data.error_description) || oauthErr || `Device token poll failed (HTTP ${res.status}).`;
    markError(s, errMsg);
    return { status: "error", error: s.error };
  };

  const pollOnce = async (s: SignInSession): Promise<ProviderSignInPollResult> => {
    const secret = s.secret;
    if (!secret) {
      return s.status === "done"
        ? { status: "done", provider: s.provider }
        : { status: "error", error: s.error ?? "Sign-in session is no longer active." };
    }
    try {
      if (secret.type === "chatgpt-device") {
        const creds = await chatgptSignIn.pollDeviceSignIn(secret.device, { fetch: fxFetch });
        if (!creds) return { status: "pending", signIn: toPublicState(s) };
        if (!sessions.has(s.id))
          return { status: "error", error: "Sign-in session was cancelled." };
        const provider = await saveSubscription(s, "openai-chatgpt", creds);
        markDone(s, provider);
        return { status: "done", provider };
      }
      if (secret.type === "grok-device") {
        const creds = await grokSignIn.pollDeviceSignIn(secret.device, { fetch: fxFetch });
        if (!creds) return { status: "pending", signIn: toPublicState(s) };
        if (!sessions.has(s.id))
          return { status: "error", error: "Sign-in session was cancelled." };
        const provider = await saveSubscription(s, "grok", creds);
        markDone(s, provider);
        return { status: "done", provider };
      }
      if (secret.type === "vercel-device") {
        return await pollVercelOnce(s, secret);
      }
      return { status: "pending", signIn: toPublicState(s) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      markError(s, msg);
      return { status: "error", error: msg };
    }
  };

  const poll = async (id: string): Promise<ProviderSignInPollResult> => {
    sweep();
    const s = sessions.get(id);
    if (!s) throw new ThermiteError("NOT_FOUND", "Sign-in session not found or expired.");
    if (s.status === "done") return { status: "done", provider: s.provider };
    if (s.status === "error") return { status: "error", error: s.error };
    if (s.inFlightPoll) return await s.inFlightPoll;
    const p = pollOnce(s).finally(() => {
      s.inFlightPoll = undefined;
    });
    s.inFlightPoll = p;
    return await p;
  };

  const finish = async (id: string, code: string): Promise<ProviderSignInFinishResult> => {
    sweep();
    const s = sessions.get(id);
    if (!s) throw new ThermiteError("NOT_FOUND", "Sign-in session not found or expired.");
    if (s.status === "done") {
      throw new ThermiteError("CONFLICT", "Sign-in session is already complete.");
    }
    if (s.status === "error") {
      throw new ThermiteError("VALIDATION_ERROR", s.error ?? "Sign-in session failed.");
    }
    if (s.finishing || s.callbackConsumed) {
      throw new ThermiteError("CONFLICT", "Sign-in completion is already in progress.");
    }
    const secret = s.secret;
    if (
      !secret ||
      (secret.type !== "chatgpt-paste" &&
        secret.type !== "grok-paste" &&
        secret.type !== "openrouter-pkce" &&
        secret.type !== "huggingface-pkce")
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "This sign-in session uses device-code polling and cannot be finished with a pasted code.",
      );
    }

    s.finishing = true;
    try {
      if (secret.type === "chatgpt-paste") {
        let creds: Awaited<ReturnType<typeof chatgptSignIn.finishSignIn>>;
        try {
          creds = await chatgptSignIn.finishSignIn(secret.signIn, code, { fetch: fxFetch });
        } catch (err) {
          throw mapLibfxError(err);
        }
        if (!sessions.has(s.id)) {
          throw new ThermiteError("NOT_FOUND", "Sign-in session was cancelled.");
        }
        const provider = await saveSubscription(s, "openai-chatgpt", creds);
        markDone(s, provider);
        return { status: "done", provider };
      }

      if (secret.type === "grok-paste") {
        let creds: Awaited<ReturnType<typeof grokSignIn.finishSignIn>>;
        try {
          creds = await grokSignIn.finishSignIn(secret.signIn, code, { fetch: fxFetch });
        } catch (err) {
          throw mapLibfxError(err);
        }
        if (!sessions.has(s.id)) {
          throw new ThermiteError("NOT_FOUND", "Sign-in session was cancelled.");
        }
        const provider = await saveSubscription(s, "grok", creds);
        markDone(s, provider);
        return { status: "done", provider };
      }

      if (secret.type === "openrouter-pkce") {
        const { code: authCode } = extractPastedCode(code);
        const { apiKey } = await exchangeOpenRouterKey(
          { code: authCode, codeVerifier: secret.pkce.verifier },
          { fetch: doFetch, now },
        );
        if (!sessions.has(s.id)) {
          throw new ThermiteError("NOT_FOUND", "Sign-in session was cancelled.");
        }
        const provider = await persistCredentials(s, "openrouter", { apiKey });
        markDone(s, provider);
        return { status: "done", provider };
      }

      const { code: authCode, state: pastedState } = extractPastedCode(code);
      if (pastedState && !safeEqual(pastedState, secret.pkce.state)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "That callback address is from a different sign-in session.",
        );
      }
      const tok = await exchangePkceCode(
        {
          tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
          clientId: secret.clientId,
          redirectUri: secret.redirectUri,
          ...(secret.clientSecret ? { clientSecret: secret.clientSecret } : {}),
        },
        { code: authCode, verifier: secret.pkce.verifier },
        { fetch: doFetch, now },
      );
      if (!sessions.has(s.id)) {
        throw new ThermiteError("NOT_FOUND", "Sign-in session was cancelled.");
      }
      const provider = await persistCredentials(s, "huggingface", {
        accessToken: tok.accessToken,
        ...(tok.refreshToken ? { refreshToken: tok.refreshToken } : {}),
        ...(tok.expiresAt !== undefined ? { expiresAt: tok.expiresAt } : {}),
      });
      markDone(s, provider);
      return { status: "done", provider };
    } finally {
      s.finishing = false;
    }
  };

  const cancel = (id: string): boolean => {
    sweep();
    const s = sessions.get(id);
    if (!s) return false;
    clearSecret(s);
    sessions.delete(id);
    return true;
  };

  const handleCallback = async (params: URLSearchParams): Promise<ProviderSignInCallbackResult> => {
    sweep();
    const sessionParam = params.get("session")?.trim() ?? "";
    const stateParam = params.get("state")?.trim() ?? "";
    const codeParam = params.get("code")?.trim() ?? "";
    const errorParam = params.get("error")?.trim() ?? "";
    const errorDesc = params.get("error_description")?.trim() ?? "";

    if (sessionParam) {
      const s = sessions.get(sessionParam);
      if (
        s?.status !== "pending" ||
        s.callbackConsumed ||
        s.finishing ||
        s.secret?.type !== "openrouter-pkce" ||
        !safeEqual(s.id, sessionParam)
      ) {
        return { ok: false, error: "Invalid or already used sign-in session." };
      }
      const secret = s.secret;
      s.callbackConsumed = true;
      if (errorParam) {
        const msg = errorDesc || errorParam;
        markError(s, msg);
        return { ok: false, error: msg };
      }
      if (!codeParam) {
        const msg = "Missing authorization code in callback.";
        markError(s, msg);
        return { ok: false, error: msg };
      }
      try {
        const { apiKey } = await exchangeOpenRouterKey(
          { code: codeParam, codeVerifier: secret.pkce.verifier },
          { fetch: doFetch, now },
        );
        if (!sessions.has(s.id)) return { ok: false, error: "Sign-in session was cancelled." };
        const provider = await persistCredentials(s, "openrouter", { apiKey });
        markDone(s, provider);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markError(s, msg);
        return { ok: false, error: msg };
      }
    }

    if (stateParam) {
      const id = stateToId.get(stateParam);
      const s = id ? sessions.get(id) : undefined;
      if (
        s?.status !== "pending" ||
        s.callbackConsumed ||
        s.finishing ||
        s.secret?.type !== "huggingface-pkce" ||
        !safeEqual(s.secret.pkce.state, stateParam)
      ) {
        return { ok: false, error: "Invalid or already used sign-in state." };
      }
      const secret = s.secret;
      stateToId.delete(stateParam);
      s.callbackConsumed = true;
      if (errorParam) {
        const msg = errorDesc || errorParam;
        markError(s, msg);
        return { ok: false, error: msg };
      }
      if (!codeParam) {
        const msg = "Missing authorization code in callback.";
        markError(s, msg);
        return { ok: false, error: msg };
      }
      try {
        const tok = await exchangePkceCode(
          {
            tokenUrl: OAUTH_PRESETS.huggingface.tokenUrl,
            clientId: secret.clientId,
            redirectUri: secret.redirectUri,
            ...(secret.clientSecret ? { clientSecret: secret.clientSecret } : {}),
          },
          { code: codeParam, verifier: secret.pkce.verifier },
          { fetch: doFetch, now },
        );
        if (!sessions.has(s.id)) return { ok: false, error: "Sign-in session was cancelled." };
        const provider = await persistCredentials(s, "huggingface", {
          accessToken: tok.accessToken,
          ...(tok.refreshToken ? { refreshToken: tok.refreshToken } : {}),
          ...(tok.expiresAt !== undefined ? { expiresAt: tok.expiresAt } : {}),
        });
        markDone(s, provider);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markError(s, msg);
        return { ok: false, error: msg };
      }
    }

    return { ok: false, error: "Missing session or state parameter." };
  };

  return { start, poll, finish, cancel, handleCallback };
}
