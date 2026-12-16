import { createHash, createSign, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ThermiteError } from "@thermite/core/errors";

type R<T> = Readonly<T>;
type P<T> = Promise<T>;
type S = string;
type Rec = Record<S, unknown>;
type StrMap = R<Record<S, S>>;
type Form = Record<S, S | undefined>;
type SleepFn = (ms: number, signal?: AbortSignal) => P<void>;
type Rt1 = { fetch?: typeof fetch; now?: () => number; sleep?: SleepFn };
export type OAuthRuntime = R<Rt1 & { signal?: AbortSignal }>;
type Df1 = { deviceCodeUrl: S; tokenUrl: S; clientId: S };
export type DeviceFlowConfig = R<Df1 & { scope?: S; grantType?: S; extraParams?: StrMap }>;
type Ds1 = { deviceCode: S; userCode: S; verificationUri: S; verificationUriComplete?: S };
export type DeviceCodeState = R<Ds1 & { expiresAt: number; intervalSec: number }>;
type Tk1 = { accessToken: S; refreshToken?: S; tokenType?: S; scope?: S };
export type OAuthTokenSet = R<Tk1 & { expiresAt?: number; idToken?: S; accountId?: S }>;
export type PkceChallenge = R<{ verifier: S; challenge: S; method: "S256"; state: S }>;
type Pk1 = { authorizeUrl: S; tokenUrl: S; clientId: S; redirectUri: S };
export type PkceOAuthConfig = R<Pk1 & { scope?: S; clientSecret?: S; extraParams?: StrMap }>;
type Sa1 = { client_email: S; private_key: S };
export type GoogleServiceAccount = R<Sa1 & { token_uri?: S; project_id?: S }>;
const [V, O] = ["https://api.vercel.com/login/oauth", "https://openrouter.ai"];
const [A, H] = ["https://auth.openai.com", "https://huggingface.co/oauth"];
const G = "https://auth.x.ai/oauth2";
const [OADC, OISC] = [
  `${A}/api/accounts/deviceauth/usercode`,
  "openid profile email offline_access",
];
const vcP = { deviceCodeUrl: `${V}/device-authorization`, tokenUrl: `${V}/token` } as const;
const orP = { authorizeUrl: `${O}/auth`, tokenUrl: `${O}/api/v1/auth/keys` } as const;
const oa1 = { deviceCodeUrl: OADC, tokenUrl: `${A}/oauth/token` } as const;
const oa2 = { authorizeUrl: `${A}/oauth/authorize`, scope: OISC } as const;
const gk1 = { deviceCodeUrl: `${G}/device/code`, tokenUrl: `${G}/token` } as const;
const gk2 = {
  authorizeUrl: `${G}/authorize`,
  scope: `${OISC} grok-cli:access api:access`,
} as const;
const hfP = { authorizeUrl: `${H}/authorize`, tokenUrl: `${H}/token` } as const;
export const OAUTH_PRESETS = {
  vercel: { flow: "device", ...vcP, scope: "openid offline_access" },
  openrouter: { flow: "openrouter_pkce", ...orP },
  "openai-chatgpt": { flow: "device", ...oa1, ...oa2 },
  grok: { flow: "device", ...gk1, ...gk2 },
  huggingface: { flow: "pkce", ...hfP, scope: "openid profile inference-api" },
} as const;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const JWT_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const CLOUD_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const b64u = (v: S) => Buffer.from(v, "utf8").toString("base64url");
const unauth = (m: S, d?: unknown) => new ThermiteError("UNAUTHORIZED", m, d);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const desc = (r: { status: number; data: Rec }) =>
  String(r.data.error_description ?? r.data.error ?? `HTTP ${r.status}`);
const abortErr = (s?: AbortSignal): Error =>
  s?.reason instanceof Error ? s.reason : new DOMException("OAuth flow aborted.", "AbortError");
const defaultSleep: SleepFn = (ms, signal) => delay(ms, undefined, { signal });
function parseJson(text: S): Rec {
  try {
    const v: unknown = text.trim() ? JSON.parse(text) : {};
    return v && typeof v === "object" ? (v as Rec) : {};
  } catch {
    return { error_description: text.slice(0, 200) };
  }
}
async function postReq(url: S, body: S, ct: S, o?: OAuthRuntime) {
  const headers = { "content-type": ct, accept: "application/json" };
  const init = { method: "POST", headers, body, signal: o?.signal };
  const res = await (o?.fetch ?? globalThis.fetch)(url, init);
  return { status: res.status, ok: res.ok, data: parseJson(await res.text()) };
}
function postForm(url: S, params: Form, o?: OAuthRuntime) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) form.set(k, v);
  return postReq(url, form.toString(), "application/x-www-form-urlencoded", o);
}
function parseTokens(d: Rec, nowMs: number, fbRefresh?: S): OAuthTokenSet {
  const accessToken = str(d.access_token);
  if (!accessToken) throw unauth("OAuth response missing access_token.");
  const [rt, tt, sc] = [str(d.refresh_token) || fbRefresh, str(d.token_type), str(d.scope)];
  const [idToken, accountId, exp] = [str(d.id_token), str(d.account_id), Number(d.expires_in)];
  const a = { ...(rt && { refreshToken: rt }), ...(tt && { tokenType: tt }) };
  const b = { ...(sc && { scope: sc }), ...(idToken && { idToken }) };
  const c = { ...(accountId && { accountId }), ...(exp > 0 && { expiresAt: nowMs + exp * 1000 }) };
  return { accessToken, ...a, ...b, ...c };
}
async function postToken(url: S, p: Form, label: S, o?: OAuthRuntime, fb?: S) {
  const res = await postForm(url, p, o);
  if (!res.ok) {
    const oauthError = str(res.data.error).trim() || undefined;
    throw unauth(`${label}: ${desc(res)}`, {
      status: res.status,
      ...(oauthError ? { oauthError } : {}),
    });
  }
  return parseTokens(res.data, (o?.now ?? Date.now)(), fb);
}
export async function startDeviceCodeFlow(cfg: DeviceFlowConfig, o?: OAuthRuntime) {
  const p = { client_id: cfg.clientId, scope: cfg.scope, ...cfg.extraParams };
  const res = await postForm(cfg.deviceCodeUrl, p, o);
  if (!res.ok) throw unauth(`Device authorization failed: ${desc(res)}`);
  const [deviceCode, userCode] = [str(res.data.device_code), str(res.data.user_code)];
  const verificationUri = str(res.data.verification_uri ?? res.data.verification_url);
  if (!deviceCode || !userCode || !verificationUri)
    throw new ThermiteError("INTERNAL", "Incomplete device flow.");
  const complete = str(res.data.verification_uri_complete);
  const ttl = Math.max(1, Number(res.data.expires_in) || 600) * 1000;
  const expiresAt = (o?.now ?? Date.now)() + ttl;
  const intervalSec = Math.max(1, Number(res.data.interval) || 5);
  const opt = complete ? { verificationUriComplete: complete } : {};
  return { deviceCode, userCode, verificationUri, ...opt, expiresAt, intervalSec };
}
export async function pollDeviceCodeToken(
  cfg: DeviceFlowConfig,
  st: DeviceCodeState,
  o?: OAuthRuntime,
) {
  const [now, sleep] = [o?.now ?? Date.now, o?.sleep ?? defaultSleep];
  let intervalSec = Math.max(1, st.intervalSec);
  const gt = cfg.grantType ?? DEVICE_GRANT;
  const params = { grant_type: gt, device_code: st.deviceCode, client_id: cfg.clientId };
  for (;;) {
    if (o?.signal?.aborted) throw abortErr(o.signal);
    if (now() >= st.expiresAt)
      throw unauth("Device code expired.", { oauthError: "expired_token" });
    const res = await postForm(cfg.tokenUrl, params, o);
    if (res.ok && str(res.data.access_token)) return parseTokens(res.data, now());
    const code = str(res.data.error);
    if (code === "authorization_pending" || code === "slow_down") {
      if (code === "slow_down") intervalSec += 5;
      await sleep(intervalSec * 1000, o?.signal);
      continue;
    }
    const denied = code === "access_denied" ? "Authorization denied by user." : "";
    const expired = code === "expired_token" ? "Device code expired." : "";
    throw unauth(denied || expired || `Device token poll failed: ${desc(res)}`, {
      oauthError: code,
    });
  }
}
export function createPkceChallenge(): PkceChallenge {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256", state: randomBytes(24).toString("base64url") };
}
export function buildPkceAuthorizeUrl(cfg: PkceOAuthConfig, pkce: PkceChallenge): S {
  const u = new URL(cfg.authorizeUrl);
  const p1 = { response_type: "code", client_id: cfg.clientId, redirect_uri: cfg.redirectUri };
  const [c, m, st] = [pkce.challenge, pkce.method, pkce.state];
  const p2 = { code_challenge: c, code_challenge_method: m, state: st };
  for (const [k, v] of Object.entries({ ...p1, ...p2, scope: cfg.scope, ...cfg.extraParams }))
    if (v) u.searchParams.set(k, v);
  return u.toString();
}
type ExCfg = Pick<PkceOAuthConfig, "tokenUrl" | "clientId" | "redirectUri" | "clientSecret">;
export function exchangePkceCode(cfg: ExCfg, i: R<{ code: S; verifier: S }>, o?: OAuthRuntime) {
  const [id, sec] = [cfg.clientId, cfg.clientSecret];
  const p1 = { grant_type: "authorization_code", client_id: id, client_secret: sec };
  const p2 = { redirect_uri: cfg.redirectUri, code: i.code, code_verifier: i.verifier };
  return postToken(cfg.tokenUrl, { ...p1, ...p2 }, "PKCE exchange failed", o);
}
type RefCfg = R<{ tokenUrl: S; clientId: S; clientSecret?: S; scope?: S }>;
export function refreshOAuthToken(cfg: RefCfg, refreshToken: S, o?: OAuthRuntime) {
  const [id, sec] = [cfg.clientId, cfg.clientSecret];
  const p = { grant_type: "refresh_token", client_id: id, client_secret: sec };
  const all = { ...p, refresh_token: refreshToken, scope: cfg.scope };
  return postToken(cfg.tokenUrl, all, "OAuth refresh failed", o, refreshToken);
}
type OrIn = R<{ code: S; codeVerifier: S; codeChallengeMethod?: "S256"; baseUrl?: S }>;
export async function exchangeOpenRouterKey(i: OrIn, o?: OAuthRuntime) {
  const raw = (i.baseUrl ?? O).replace(/\/+$/, "");
  const url = raw.endsWith("/api/v1") ? `${raw}/auth/keys` : `${raw}/api/v1/auth/keys`;
  const [cv, m] = [i.codeVerifier, i.codeChallengeMethod ?? "S256"];
  const body = JSON.stringify({ code: i.code, code_verifier: cv, code_challenge_method: m });
  const res = await postReq(url, body, "application/json", o);
  const apiKey = str(res.data.key);
  if (!res.ok || !apiKey) throw unauth(`OpenRouter key exchange failed: HTTP ${res.status}`);
  return { apiKey, ...(str(res.data.user_id) ? { userId: str(res.data.user_id) } : {}) };
}
export function parseServiceAccount(raw: S | GoogleServiceAccount): GoogleServiceAccount {
  const obj = typeof raw === "string" ? parseJson(raw) : raw;
  const r = obj && typeof obj === "object" ? (obj as Rec) : null;
  const [email, key] = [str(r?.client_email).trim(), str(r?.private_key)];
  if (!email || !key)
    throw new ThermiteError("VALIDATION_ERROR", "SA needs client_email and private_key.");
  const [tu, pi] = [str(r?.token_uri), str(r?.project_id)];
  const extra = { ...(tu && { token_uri: tu }), ...(pi && { project_id: pi }) };
  return { client_email: email, private_key: key, ...extra };
}
type JwtOpts = R<{ scope?: S; nowSec?: number; lifetimeSec?: number }>;
export function createGoogleServiceAccountJwt(saJson: S | GoogleServiceAccount, opts?: JwtOpts): S {
  const sa = parseServiceAccount(saJson);
  const iat = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = iat + Math.min(3600, Math.max(60, opts?.lifetimeSec ?? 3600));
  const [iss, aud] = [sa.client_email, sa.token_uri || GOOGLE_TOKEN_URI];
  const body = { iss, sub: iss, aud, scope: opts?.scope ?? CLOUD_SCOPE, iat, exp };
  const input = `${b64u('{"alg":"RS256","typ":"JWT"}')}.${b64u(JSON.stringify(body))}`;
  return `${input}.${createSign("RSA-SHA256").update(input).end().sign(sa.private_key, "base64url")}`;
}
type SaOpts = OAuthRuntime & R<{ scope?: S }>;
export async function exchangeServiceAccountToken(saJson: S | GoogleServiceAccount, opts?: SaOpts) {
  const sa = parseServiceAccount(saJson);
  const nowMs = (opts?.now ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);
  const assertion = createGoogleServiceAccountJwt(sa, { scope: opts?.scope, nowSec });
  const uri = sa.token_uri || GOOGLE_TOKEN_URI;
  const tok = await postToken(uri, { grant_type: JWT_GRANT, assertion }, "SA token failed", opts);
  return { accessToken: tok.accessToken, expiresAt: tok.expiresAt ?? nowMs + 3_600_000 };
}
