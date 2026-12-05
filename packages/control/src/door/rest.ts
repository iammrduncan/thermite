import type { IncomingMessage, ServerResponse } from "node:http";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import { assertSubjectToken } from "@thermite/core/bus";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import type { PluginEndpointAuth, PluginHost, PluginSql } from "@thermite/core/plugin";
import { type Capability, evaluatePolicy } from "@thermite/core/policy";
import { z } from "zod";
import * as A from "../auth/index.ts";
import type { ControlBus, LiveMessage, SubscriptionHandle } from "../bus/index.ts";
import type { RunLiveBuffer } from "../engine/live-buffer.ts";
import type { ProviderModelCache } from "../providers/cache.ts";
import * as Prov from "../providers/index.ts";
import {
  assertSafeProviderUrl,
  defaultResolveProviderHost,
  type ResolveProviderHost,
  verifySafeProviderHost,
} from "../providers/ssrf.ts";
import { handleMcpRpc, rpcError } from "./mcp.ts";
import * as Ptl from "./portal.ts";

const MAX_BODY = 2 * 1024 * 1024;
const MCP_ERR: Record<string, number> = {
  VALIDATION_ERROR: -32700,
  FORBIDDEN: -32003,
  UNAUTHORIZED: -32001,
};
const SPA_STATIC = new Set(
  "/onboarding /home /compute /knowledge /campaigns /explorer /setup /profile".split(" "),
);
const START_SIGNIN_SCHEMA = z.object({
  kind: z.string().trim().min(1),
  way: z.enum(["device", "redirect", "paste"]).optional(),
  name: z.string().max(200).optional(),
  callbackOrigin: z.string().max(512).optional(),
});
const FINISH_SIGNIN_SCHEMA = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(16 * 1024),
});
const SIGNIN_CALLBACK_OK_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connected to Thermite</title>
  </head>
  <body>
    <main>
      <h1>Connected to Thermite — you can close this tab.</h1>
      <p>Return to Thermite to continue.</p>
    </main>
  </body>
</html>`;
const SIGNIN_CALLBACK_ERR_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign-in did not finish — Thermite</title>
  </head>
  <body>
    <main>
      <h1>Sign-in could not be completed.</h1>
      <p>Return to Thermite and start the sign-in again, or close this tab.</p>
    </main>
  </body>
</html>`;
const TEST_PROVIDER_SCHEMA = z.object({
  providerId: z.string().optional(),
  kind: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  accessToken: z.string().optional(),
});
const UPDATE_PROVIDER_ENDPOINT_SCHEMA = z.object({
  baseUrl: z.string().max(2048),
});
const UPDATE_OWNER_PROFILE_SCHEMA = z.object({
  username: z.string().optional(),
  displayName: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
});
const CHANGE_OWNER_PASSWORD_SCHEMA = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
});
type S = string;
type Obj = Record<S, unknown>;
type StrMap = Record<S, S>;
export type TestProviderInput = Readonly<{
  providerId?: S;
  kind: S;
  baseUrl?: S;
  apiKey?: S;
  accessToken?: S;
}>;
export type TestProviderResult = Readonly<{
  ok: boolean;
  latencyMs: number;
  models?: readonly Prov.ProviderModelInfo[];
  error?: S;
}>;
export type { ResolveProviderHost };
export type RestNonActionBucket =
  | "owner_session_credential"
  | "auth_session"
  | "transport"
  | "static_ui"
  | "meta"
  | "plugin_mount";
export type RestNonActionEntry = Readonly<{
  method: "GET" | "POST" | "PATCH" | "DELETE" | "*";
  path: S;
  bucket: RestNonActionBucket;
  reason: S;
}>;
export const REST_NON_ACTION_ALLOWLIST: readonly RestNonActionEntry[] = [
  { method: "GET", path: "/", bucket: "static_ui", reason: "Web app SPA HTML shell." },
  { method: "GET", path: "/index.html", bucket: "static_ui", reason: "Web app SPA HTML shell." },
  { method: "GET", path: "/:spaRoute", bucket: "static_ui", reason: "SPA deep-link redirect." },
  { method: "GET", path: "/docs", bucket: "static_ui", reason: "API Portal HTML shell." },
  { method: "GET", path: "/docs/", bucket: "static_ui", reason: "API Portal HTML shell." },
  { method: "GET", path: "/docs/favicon.svg", bucket: "static_ui", reason: "API Portal favicon." },
  { method: "GET", path: "/favicon.svg", bucket: "static_ui", reason: "Web app favicon." },
  { method: "GET", path: "/docs/assets/*", bucket: "static_ui", reason: "Portal static assets." },
  { method: "GET", path: "/assets/*", bucket: "static_ui", reason: "Web app static assets." },
  { method: "GET", path: "/v1/openapi.json", bucket: "meta", reason: "Generated OpenAPI spec." },
  { method: "GET", path: "/v1/catalog.json", bucket: "meta", reason: "Generated API catalog." },
  {
    method: "GET",
    path: "/v1/dev/demo-tokens",
    bucket: "meta",
    reason: "Optional dev demo tokens.",
  },
  {
    method: "GET",
    path: "/v1/health",
    bucket: "transport",
    reason: "Unauthenticated liveness probe.",
  },
  {
    method: "GET",
    path: "/v1/auth/status",
    bucket: "auth_session",
    reason: "Session bootstrap probe.",
  },
  {
    method: "POST",
    path: "/v1/auth/bootstrap",
    bucket: "auth_session",
    reason: "One-time owner setup cookie.",
  },
  {
    method: "POST",
    path: "/v1/auth/login",
    bucket: "auth_session",
    reason: "Browser cookie login.",
  },
  {
    method: "POST",
    path: "/v1/auth/logout",
    bucket: "auth_session",
    reason: "Browser cookie logout.",
  },
  {
    method: "GET",
    path: "/v1/auth/me",
    bucket: "auth_session",
    reason: "Caller auth introspection.",
  },
  {
    method: "GET",
    path: "/v1/auth/profile",
    bucket: "owner_session_credential",
    reason: "Owner account profile read.",
  },
  {
    method: "PATCH",
    path: "/v1/auth/profile",
    bucket: "owner_session_credential",
    reason: "Owner account profile mutation.",
  },
  {
    method: "POST",
    path: "/v1/auth/password",
    bucket: "owner_session_credential",
    reason: "Owner password rotation.",
  },
  {
    method: "POST",
    path: "/v1/providers",
    bucket: "owner_session_credential",
    reason: "Seal provider credentials.",
  },
  {
    method: "POST",
    path: "/v1/providers/signin/start",
    bucket: "owner_session_credential",
    reason: "Start OAuth/device sign-in.",
  },
  {
    method: "GET",
    path: "/v1/providers/signin/callback",
    bucket: "transport",
    reason: "OAuth PKCE browser redirect callback.",
  },
  {
    method: "GET",
    path: "/v1/providers/signin/:id",
    bucket: "owner_session_credential",
    reason: "Poll OAuth/device sign-in.",
  },
  {
    method: "POST",
    path: "/v1/providers/signin/:id/finish",
    bucket: "owner_session_credential",
    reason: "Exchange pasted OAuth code.",
  },
  {
    method: "DELETE",
    path: "/v1/providers/signin/:id",
    bucket: "owner_session_credential",
    reason: "Cancel OAuth/device sign-in.",
  },
  {
    method: "POST",
    path: "/v1/providers/test",
    bucket: "owner_session_credential",
    reason: "Probe provider credentials.",
  },
  {
    method: "PATCH",
    path: "/v1/providers/:providerId/endpoint",
    bucket: "owner_session_credential",
    reason: "Update sealed provider base URL.",
  },
  {
    method: "DELETE",
    path: "/v1/providers/:providerId",
    bucket: "owner_session_credential",
    reason: "Delete provider and sealed secret.",
  },
  {
    method: "GET",
    path: "/v1/runs/:runId/live",
    bucket: "transport",
    reason: "Long-lived SSE stream.",
  },
  {
    method: "POST",
    path: "/v1/machines/preflight",
    bucket: "transport",
    reason: "Pre-enrollment join-token check.",
  },
  { method: "POST", path: "/mcp", bucket: "transport", reason: "JSON-RPC 2.0 MCP transport." },
  {
    method: "*",
    path: "/v1/plugins/*",
    bucket: "plugin_mount",
    reason: "Auth-annotated plugin HTTP routes.",
  },
] as const;
export const REST_AD_HOC_ALLOWLIST = REST_NON_ACTION_ALLOWLIST;
type O1 = {
  door: Api.DoorExecutor;
  sql: PluginSql;
  bus?: ControlBus;
  pluginHost?: PluginHost;
};
type O2 = {
  natsUrl: S;
  wsFallbackUrl: S;
  busCaPem?: S;
  noAuthLoopback?: boolean;
  now?: () => number;
  devDemoTokens?: () => Obj;
  portalDistDir?: S;
  providerStore?: Prov.ProviderStore;
  providerModelCache?: ProviderModelCache;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  liveBuffer?: RunLiveBuffer;
};
export type RestHandlerOptions = Readonly<O1 & O2>;
const str = String;
const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const isSpaRoute = (p: S) => SPA_STATIC.has(p) || /^\/(?:runs|plugins)\/[^/]+$/.test(p);

async function defaultTestProvider(
  input: TestProviderInput,
  store?: Prov.ProviderStore,
  resolveHost: ResolveProviderHost = defaultResolveProviderHost,
): Promise<TestProviderResult> {
  const saved = input.providerId && store ? await store.getProvider(input.providerId) : null;
  if (input.providerId && store && !saved)
    throw new ThermiteError("NOT_FOUND", `Provider "${input.providerId}" not found.`);
  const kind = input.kind || saved?.kind || "";
  const entry = Prov.getProviderCatalogEntry(kind);
  if (!entry) throw new ThermiteError("VALIDATION_ERROR", `Unknown provider kind "${kind}".`);
  const [authKind, apiShape] = [
    saved?.authKind ?? entry.authKind,
    saved?.apiShape ?? entry.apiShape,
  ];
  const allowLan = authKind === "local_http";
  const usingStored = Boolean(input.providerId && !input.apiKey && !input.accessToken && store);
  const expectedUrl = usingStored
    ? assertSafeProviderUrl(saved?.baseUrl ?? entry.baseUrl ?? "", allowLan)
    : undefined;
  let baseUrl: S;
  if (usingStored && expectedUrl !== undefined) {
    if (input.baseUrl) {
      const reqUrl = assertSafeProviderUrl(input.baseUrl, allowLan);
      if (reqUrl !== expectedUrl)
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Cannot override baseUrl when testing with stored credentials.",
        );
    }
    baseUrl = expectedUrl;
  } else {
    baseUrl = assertSafeProviderUrl(
      input.baseUrl ?? saved?.baseUrl ?? entry.baseUrl ?? "",
      allowLan,
    );
  }
  let { apiKey, accessToken } = input;
  let accountId: S | undefined;
  if (usingStored && input.providerId && store) {
    const creds = await store.resolveCredentials(input.providerId);
    [apiKey, accessToken, accountId] = [creds.apiKey, creds.accessToken, creds.accountId];
  }
  if (authKind === "api_key" && !apiKey && !accessToken)
    return { ok: false, latencyMs: 0, error: "API key is required to test this provider." };
  const dnsCheck = await verifySafeProviderHost(baseUrl, resolveHost);
  if (!dnsCheck.ok) return { ok: false, latencyMs: 0, error: dnsCheck.error };
  const headers = usingStored ? saved?.headers : undefined;
  const probe = await Prov.testProviderConnection(
    { kind: entry.id, authKind, apiShape, baseUrl, headers, apiKey, accessToken, accountId },
    { timeoutMs: 3_000, resolveHost },
  );
  return probe.ok
    ? { ok: true, latencyMs: probe.latencyMs, models: probe.models }
    : {
        ok: false,
        latencyMs: probe.latencyMs,
        error: probe.status ? `HTTP ${probe.status}` : (probe.error ?? "Connection failed."),
      };
}

async function streamRunLive(
  req: IncomingMessage,
  res: ServerResponse,
  runId: S,
  bus?: ControlBus,
  liveBuffer?: RunLiveBuffer,
): Promise<true> {
  let safeId: S;
  try {
    safeId = assertSubjectToken(runId, "runId");
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid runId "${runId}".`);
  }
  let closed = false;
  let ready = false;
  let snapshotLastSeq = 0;
  const pending: LiveMessage[] = [];
  let sub: SubscriptionHandle | null = null;
  const writeSse = (c: S) => {
    if (closed || res.writableEnded || res.destroyed) return;
    res.write(c);
  };
  const shouldEmitLive = (m: LiveMessage): boolean => {
    if (snapshotLastSeq > 0 && m.data && typeof m.data === "object" && !Array.isArray(m.data)) {
      const rawSeq = (m.data as Record<string, unknown>).liveSeq;
      if (typeof rawSeq === "number" && rawSeq <= snapshotLastSeq) return false;
    }
    return true;
  };
  const writeLive = (m: LiveMessage) => {
    if (!shouldEmitLive(m)) return;
    writeSse(
      `event: live\ndata: ${JSON.stringify({ subject: m.subject, data: m.data, at: m.at })}\n\n`,
    );
  };
  const ping = setInterval(() => {
    if (ready) writeSse(": ping\n\n");
  }, 15_000);
  ping.unref();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    clearInterval(ping);
    sub?.unsubscribe();
    sub = null;
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
  if (bus) {
    try {
      sub = await bus.subscribeLive(`t.run.${safeId}.live.*`, (m) => {
        if (closed || res.writableEnded || res.destroyed) return;
        if (!ready) {
          if (pending.length < 512) pending.push(m);
          return;
        }
        writeLive(m);
      });
    } catch (err) {
      cleanup();
      throw err;
    }
    if (closed) {
      sub.unsubscribe();
      sub = null;
      return true;
    }
  }
  const snapshot = liveBuffer ? liveBuffer.getSnapshot(safeId) : null;
  snapshotLastSeq = snapshot?.lastSeq ?? 0;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  ready = true;
  writeSse(`event: connected\ndata: ${JSON.stringify({ runId: safeId })}\n\n`);
  if (snapshot) {
    writeSse(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
  }
  for (const m of pending) writeLive(m);
  pending.length = 0;
  return true;
}
export const flatHeaders = (req: IncomingMessage): StrMap =>
  Object.fromEntries(
    Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])),
  );
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    n += b.length;
    if (n > MAX_BODY) throw new ThermiteError("VALIDATION_ERROR", "Body too large.");
    chunks.push(b);
  }
  try {
    return n ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Malformed JSON body.");
  }
}
export function matchPath(tpl: S, path: S): StrMap | null {
  const [ts, ps] = [tpl.split("/").filter(Boolean), path.split("/").filter(Boolean)];
  if (ts.length !== ps.length) return null;
  for (let i = 0; i < ts.length; i++) {
    if (!ts[i]?.startsWith(":") && ts[i] !== ps[i]) return null;
  }
  const out: StrMap = {};
  for (let i = 0; i < ts.length; i++) {
    const [t = "", p = ""] = [ts[i], ps[i]];
    if (!t.startsWith(":")) continue;
    try {
      out[t.slice(1)] = decodeURIComponent(p);
    } catch {
      throw new ThermiteError("VALIDATION_ERROR", "Malformed URI encoding in route parameter.");
    }
  }
  return out;
}
function coerceQuery(def: Api.ActionDef, sp: URLSearchParams): Obj {
  const props = (Api.actionToJsonSchema(def).properties ?? {}) as Record<S, Obj>;
  const out: Obj = {};
  for (const k of new Set(sp.keys())) {
    const [vals, t] = [sp.getAll(k), props[k]?.type];
    const raw = vals[vals.length - 1] ?? "";
    if (t === "array") out[k] = vals;
    else if (t === "boolean")
      out[k] = raw === "true" || raw === "1" ? true : raw === "false" || raw === "0" ? false : raw;
    else if ((t === "integer" || t === "number") && /^-?\d+(\.\d+)?$/.test(raw)) out[k] = +raw;
    else out[k] = raw;
  }
  return out;
}
async function peekJoin(sql: PluginSql, b: Obj, nowMs: number) {
  const raw = typeof b.token === "string" ? b.token : "";
  const t = raw ? await A.peekJoinToken(sql, raw, nowMs) : null;
  if (!t) throw new ThermiteError("UNAUTHORIZED", "Join token invalid or expired.");
  const g1 = { id: `join:${t.tokenId}`, label: t.label, grantedBy: "join-token" };
  const g2 = { principalKind: "operator_token" as const, expiresAt: t.expiresAt };
  const grant = { ...g1, ...g2, capabilities: ["compute:manage" as const] };
  return { t, auth: { principalId: g1.id, grant, nowMs } satisfies Api.DoorAuth };
}
export const isOwnerSessionAuth = (auth: Api.DoorAuth | null): boolean =>
  Boolean(
    auth?.grant &&
      auth.grant.principalKind === "owner_session" &&
      !auth.principalId.startsWith("token:") &&
      (auth.grant.id.startsWith("session:") || auth.grant.id === "loopback-dev"),
  );
export async function authorizePluginEndpoint(
  req: A.RequestLike,
  sql: PluginSql,
  authOpts: A.AuthenticateOptions,
  endpointAuth: PluginEndpointAuth | undefined,
  pluginName?: S,
): Promise<Api.DoorAuth | null> {
  A.assertNotInternalCaller(req);
  if (!endpointAuth) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Plugin endpoint has no declared auth policy and is denied by default.",
    );
  }
  if (endpointAuth === "public") return null;
  const auth = await A.authenticateRequest(req, sql, authOpts);
  if (!auth.grant) throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
  if (endpointAuth === "authenticated") return auth;
  if (endpointAuth === "owner") {
    if (!isOwnerSessionAuth(auth)) throw new ThermiteError("FORBIDDEN", "Owner session required.");
    return auth;
  }
  const dec = evaluatePolicy(
    auth.grant,
    { capability: endpointAuth.capability, principalId: auth.principalId },
    auth.nowMs,
    pluginName ? { installedPluginPrefixes: [pluginName] } : undefined,
  );
  if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
  return auth;
}
export function createRestHandler(opts: RestHandlerOptions) {
  const { door, sql, pluginHost, natsUrl, wsFallbackUrl } = opts;
  const now = opts.now ?? Date.now;
  const authOpts = () => ({ noAuthLoopback: opts.noAuthLoopback, nowMs: now() });
  const sec = (r: IncomingMessage) => r.headers["x-forwarded-proto"] === "https";
  const ca = opts.busCaPem ? { busCaPem: opts.busCaPem } : {};
  const health = { ok: true, version: THERMITE_VERSION, natsUrl, wsFallbackUrl, ...ca };
  const signInStore =
    opts.providerStore && opts.providerModelCache
      ? {
          ...opts.providerStore,
          connectProvider: async (input: Prov.ConnectProviderInput) => {
            const p = await opts.providerStore?.connectProvider(input);
            if (!p) throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
            opts.providerModelCache?.invalidate(p.id);
            return p;
          },
        }
      : opts.providerStore;
  const providerSignIn = signInStore
    ? Prov.createProviderSignInManager({
        providerStore: signInStore,
        fetch: opts.oauthFetch,
        now,
      })
    : null;
  const readObj = async (req: IncomingMessage) => asObj(await readJson(req));
  const requirePolicy = async (
    req: IncomingMessage,
    capability: Capability,
    scope?: { runId?: S; campaignId?: S },
  ) => {
    const auth = await A.authenticateRequest(req, sql, authOpts());
    const dec = evaluatePolicy(
      auth.grant,
      { capability, principalId: auth.principalId, ...scope },
      auth.nowMs,
    );
    if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
    return auth;
  };
  const requireOwnerSession = async (req: IncomingMessage, message: S): Promise<Api.DoorAuth> => {
    const auth = await A.authenticateRequest(req, sql, authOpts());
    if (!auth.grant) throw new ThermiteError("UNAUTHORIZED", "Not authenticated.");
    if (!isOwnerSessionAuth(auth)) throw new ThermiteError("FORBIDDEN", message);
    return auth;
  };
  const recordAudit = async (action: S, capability: Capability, auth: Api.DoorAuth) => {
    if (!auth.grant) return;
    await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok) VALUES (${new Date(auth.nowMs).toISOString()},${action},${capability},${auth.principalId},${auth.grant.principalKind},${auth.grant.id},TRUE)`;
  };
  const resolveOwnerProfile = async (
    req: IncomingMessage,
  ): Promise<{ auth: Api.DoorAuth; profile: A.OwnerProfile }> => {
    const auth = await requireOwnerSession(req, "Owner session required.");
    const profile =
      auth.grant && auth.grant.grantedBy !== "loopback"
        ? await A.getOwnerProfile(sql, auth.grant.grantedBy)
        : await A.getFirstOwnerProfile(sql);
    if (!profile) throw new ThermiteError("NOT_FOUND", "No owner account configured.");
    return { auth, profile };
  };

  return async function handleRest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\"))
      return false;
    const url = new URL(rawUrl, "http://localhost");
    const [p, key] = [url.pathname, `${method} ${url.pathname}`];
    const send = (st: number, body: unknown, h?: StrMap): true => {
      res.writeHead(st, body === null ? h : { "content-type": "application/json", ...h });
      res.end(body === null ? "" : JSON.stringify(body));
      return true;
    };
    const sendSignInHtml = (st: number, html: S): true => {
      res.writeHead(st, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end(html);
      return true;
    };
    const sendPortal = (r: Ptl.PortalResponse): true => {
      res.writeHead(r.status, {
        "content-type": r.contentType,
        "cache-control": r.cacheControl,
        "x-content-type-options": "nosniff",
      });
      res.end(r.body);
      return true;
    };
    try {
      if (key !== "POST /mcp") A.assertNotInternalCaller(req);
      if (key === "GET /" || key === "GET /index.html") {
        const activeTheme = await Ptl.resolveActiveTheme(sql, pluginHost);
        return sendPortal(Ptl.renderAppPage(opts.portalDistDir, activeTheme));
      }
      if (method === "GET" && isSpaRoute(p))
        return send(302, null, { location: `/#${p}${url.search}` });
      if (key === "GET /docs" || key === "GET /docs/") {
        const activeTheme = await Ptl.resolveActiveTheme(sql, pluginHost);
        return sendPortal(Ptl.renderApiPortalPage(opts.portalDistDir, activeTheme));
      }
      if (key === "GET /docs/favicon.svg" || key === "GET /favicon.svg") {
        const fav = Ptl.readPortalFavicon(opts.portalDistDir);
        if (fav) return sendPortal(fav);
      }
      if (method === "GET" && (p.startsWith("/docs/assets/") || p.startsWith("/assets/"))) {
        const rawName = p.slice(p.startsWith("/docs/assets/") ? 13 : 8);
        const asset = Ptl.readPortalAsset(rawName, opts.portalDistDir);
        return asset
          ? sendPortal(asset)
          : send(404, { error: { code: "NOT_FOUND", message: "Asset not found.", status: 404 } });
      }
      if (key === "GET /v1/openapi.json")
        return send(200, Ptl.buildOpenApiSpec(door.listActions()));
      if (key === "GET /v1/catalog.json") return send(200, Ptl.buildApiCatalog(door.listActions()));
      if (key === "GET /v1/dev/demo-tokens" && opts.devDemoTokens)
        return send(200, opts.devDemoTokens(), { "cache-control": "no-store" });
      if (key === "GET /v1/health") return send(200, health);
      if (key === "GET /v1/auth/status") {
        const hasOwner = (await sql`SELECT 1 FROM thermite_owners LIMIT 1`).length > 0;
        let auth: Api.DoorAuth | null = null;
        try {
          auth = await A.authenticateRequest(req, sql, authOpts());
        } catch (err) {
          if (!isThermiteError(err) || err.code !== "UNAUTHORIZED") throw err;
        }
        const ok = Boolean(auth?.grant);
        const profile =
          isOwnerSessionAuth(auth) && auth?.grant
            ? auth.grant.grantedBy !== "loopback"
              ? await A.getOwnerProfile(sql, auth.grant.grantedBy)
              : await A.getFirstOwnerProfile(sql)
            : null;
        const u =
          profile?.username ??
          (ok && auth?.principalId.startsWith("owner:") ? auth.principalId.slice(6) : "");
        const body = {
          hasOwner,
          authenticated: ok,
          ...(u ? { username: u } : {}),
          ...(profile?.displayName ? { displayName: profile.displayName } : {}),
          ...(profile?.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
          ...(ok && auth ? { principalId: auth.principalId } : {}),
          noAuthLoopback: Boolean(opts.noAuthLoopback),
        };
        return send(200, body, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/auth/bootstrap" || key === "POST /v1/auth/login") {
        const b = await readObj(req);
        const [u, pw, boot] = [str(b.username ?? ""), str(b.password ?? ""), key.endsWith("p")];
        if (boot) await A.bootstrapOwner(sql, u, pw);
        const s = await A.loginOwner(sql, u, pw, { secure: sec(req), nowMs: now() });
        const { ownerId, username, expiresAt } = s;
        return send(boot ? 201 : 200, { ownerId, username, expiresAt }, { "set-cookie": s.cookie });
      }
      if (key === "POST /v1/auth/logout") {
        await A.logoutOwner(sql, A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE_NAME] ?? "");
        return send(200, { ok: true }, { "set-cookie": A.clearSessionCookie(sec(req)) });
      }
      if (key === "GET /v1/auth/me") {
        const a = await A.authenticateRequest(req, sql, authOpts());
        if (!a.grant) throw new ThermiteError("UNAUTHORIZED", "Not authenticated.");
        return send(200, { principalId: a.principalId, grant: a.grant });
      }
      if (key === "GET /v1/auth/profile") {
        const { profile } = await resolveOwnerProfile(req);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "PATCH /v1/auth/profile") {
        const { auth, profile: current } = await resolveOwnerProfile(req);
        const parsed = UPDATE_OWNER_PROFILE_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid owner profile payload.", {
            issues: parsed.error.issues,
          });
        const profile = await A.updateOwnerProfile(sql, current.ownerId, parsed.data);
        await recordAudit("auth.profile_update", "settings:write", auth);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/auth/password") {
        const { auth, profile: current } = await resolveOwnerProfile(req);
        const parsed = CHANGE_OWNER_PASSWORD_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid password change payload.", {
            issues: parsed.error.issues,
          });
        const sessionToken = A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE_NAME] || undefined;
        const out = await A.changeOwnerPassword(
          sql,
          current.ownerId,
          parsed.data.currentPassword,
          parsed.data.newPassword,
          sessionToken,
        );
        await recordAudit("auth.password_change", "settings:write", auth);
        return send(200, out, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/providers") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to connect a model provider.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = Ptl.CONNECT_PROVIDER_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider payload.", {
            issues: parsed.error.issues,
          });
        const { fields, modelIds, contextWindow, config, ...b } = parsed.data;
        const cleanModels = modelIds?.map((m) => m.trim()).filter(Boolean);
        const hasExtraConfig =
          config !== undefined ||
          fields !== undefined ||
          Boolean(cleanModels?.length) ||
          typeof contextWindow === "number";
        const mergedConfig = hasExtraConfig
          ? {
              ...(fields ? { ...fields } : {}),
              ...(cleanModels?.length ? { modelIds: cleanModels } : {}),
              ...(typeof contextWindow === "number" ? { contextWindow } : {}),
              ...(config ?? {}),
            }
          : undefined;
        const entry = Prov.getProviderCatalogEntry(b.kind);
        if (entry && optStr(b.baseUrl))
          assertSafeProviderUrl(b.baseUrl ?? "", (b.authKind ?? entry.authKind) === "local_http");
        const provider = await opts.providerStore.connectProvider({
          ...b,
          ...(mergedConfig ? { config: mergedConfig } : {}),
        });
        opts.providerModelCache?.invalidate(provider.id);
        await recordAudit("providers.connect", "settings:write", auth);
        return send(200, { provider });
      }
      if (key === "POST /v1/providers/signin/start") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to start provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = START_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in payload.", {
            issues: parsed.error.issues,
          });
        const signIn = await providerSignIn.start(parsed.data);
        await recordAudit("providers.signin_start", "settings:write", auth);
        return send(200, { signIn }, { "cache-control": "no-store" });
      }
      if (key === "GET /v1/providers/signin/callback") {
        if (!providerSignIn) return sendSignInHtml(503, SIGNIN_CALLBACK_ERR_HTML);
        const result = await providerSignIn.handleCallback(url.searchParams);
        return sendSignInHtml(
          result.ok ? 200 : 400,
          result.ok ? SIGNIN_CALLBACK_OK_HTML : SIGNIN_CALLBACK_ERR_HTML,
        );
      }
      const pollSignIn = method === "GET" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (pollSignIn) {
        await requireOwnerSession(req, "Owner session required to poll provider sign-in.");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const out = await providerSignIn.poll(pollSignIn.id ?? "");
        return send(200, out, { "cache-control": "no-store" });
      }
      const finishSignIn =
        method === "POST" ? matchPath("/v1/providers/signin/:id/finish", p) : null;
      if (finishSignIn) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to finish provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = FINISH_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in finish payload.", {
            issues: parsed.error.issues,
          });
        const out = await providerSignIn.finish(finishSignIn.id ?? "", parsed.data.code);
        await recordAudit("providers.signin_finish", "settings:write", auth);
        return send(200, out, { "cache-control": "no-store" });
      }
      const cancelSignIn = method === "DELETE" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (cancelSignIn) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to cancel provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        providerSignIn.cancel(cancelSignIn.id ?? "");
        await recordAudit("providers.signin_cancel", "settings:write", auth);
        return send(200, { cancelled: true }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/providers/test") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to test provider credentials.",
        );
        const parsed = TEST_PROVIDER_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider test payload.", {
            issues: parsed.error.issues,
          });
        const b = parsed.data;
        const [providerId, baseUrl, apiKey, accessToken] = [
          optStr(b.providerId),
          optStr(b.baseUrl),
          optStr(b.apiKey),
          optStr(b.accessToken),
        ];
        const inp: TestProviderInput = {
          kind: (b.kind ?? "").trim(),
          ...(providerId ? { providerId } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(accessToken ? { accessToken } : {}),
        };
        const out = opts.testProvider
          ? await opts.testProvider(inp)
          : await defaultTestProvider(inp, opts.providerStore, opts.resolveProviderHost);
        await recordAudit("providers.test", "settings:write", auth);
        return send(200, out);
      }
      const updProvEp =
        method === "PATCH" ? matchPath("/v1/providers/:providerId/endpoint", p) : null;
      if (updProvEp) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to update a provider endpoint.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = UPDATE_PROVIDER_ENDPOINT_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider endpoint payload.", {
            issues: parsed.error.issues,
          });
        const providerId = updProvEp.providerId ?? "";
        const existing = await opts.providerStore.getProvider(providerId);
        if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${providerId}" not found.`);
        const allowLan = existing.authKind === "local_http";
        const trimmed = parsed.data.baseUrl.trim();
        const safeUrl = trimmed ? assertSafeProviderUrl(trimmed, allowLan) : "";
        const provider = await opts.providerStore.updateProviderBaseUrl(providerId, safeUrl);
        opts.providerModelCache?.invalidate(providerId);
        const defaultId = await opts.providerStore.getWorkspaceDefaultProviderId();
        await recordAudit("providers.endpoint_update", "settings:write", auth);
        return send(
          200,
          {
            provider: {
              ...provider,
              isDefault: provider.enabled && defaultId === provider.id,
            },
          },
          { "cache-control": "no-store" },
        );
      }
      const delProv = method === "DELETE" ? matchPath("/v1/providers/:providerId", p) : null;
      if (delProv) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to remove a model provider.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const providerId = delProv.providerId ?? "";
        await opts.providerStore.removeProvider(providerId);
        opts.providerModelCache?.invalidate(providerId);
        await recordAudit("providers.remove", "settings:write", auth);
        return send(200, { providerId, removed: true });
      }
      const liveMatch = method === "GET" ? matchPath("/v1/runs/:runId/live", p) : null;
      if (liveMatch) {
        const runId = liveMatch.runId ?? "";
        await requirePolicy(req, "runs:read", { runId });
        return await streamRunLive(req, res, runId, opts.bus, opts.liveBuffer);
      }
      if (key === "POST /v1/machines/preflight") {
        const { t } = await peekJoin(sql, await readObj(req), now());
        return send(200, { valid: true, label: t.label, expiresAt: t.expiresAt });
      }
      if (key === "POST /mcp") {
        try {
          const a = await A.authenticateRequest(req, sql, authOpts());
          if (!a.grant) throw new ThermiteError("UNAUTHORIZED", "Auth required.");
          const r = await handleMcpRpc(await readJson(req), door, a);
          return send(r.status, r.body);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Internal error.";
          const e = isThermiteError(err) ? err : new ThermiteError("INTERNAL", msg);
          const c = MCP_ERR[e.code] ?? -32603;
          return send(e.status, rpcError(null, c, e.message, e.toJSON(), e.status).body);
        }
      }
      let best: { action: Api.ActionDef; params: StrMap; n: number } | null = null;
      for (const action of door.listActions()) {
        const params = action.http.method === method ? matchPath(action.http.path, p) : null;
        if (!params) continue;
        const n = action.http.path.split("/").filter((s) => s && !s.startsWith(":")).length;
        if (!best || n > best.n) best = { action, params, n };
      }
      if (best) {
        const rawAuth = await A.authenticateRequest(req, sql, authOpts());
        const body = method === "GET" ? {} : await readObj(req);
        let auth = rawAuth;
        if (best.action.name === "machines.enroll" && !rawAuth.grant) {
          const base = (await peekJoin(sql, body, rawAuth.nowMs)).auth;
          auth = rawAuth.viaWebPairing ? { ...base, viaWebPairing: true } : base;
        }
        const inp = { ...coerceQuery(best.action, url.searchParams), ...body, ...best.params };
        const out = await door.execute(best.action.name, inp, auth);
        const status = best.action.http.status ?? 200;
        const headers = best.action.http.cacheControl
          ? { "cache-control": best.action.http.cacheControl }
          : undefined;
        return send(status, out, headers);
      }
      if (pluginHost && p.startsWith("/v1/plugins/")) {
        for (const ep of pluginHost.routes.values()) {
          if (ep.method !== method || !matchPath(ep.fullPath, p)) continue;
          const pluginAuth = await authorizePluginEndpoint(
            req,
            sql,
            authOpts(),
            ep.auth,
            ep.pluginName,
          );
          const ac = new AbortController();
          res.on("close", () => ac.abort());
          const body = method === "GET" || method === "HEAD" ? undefined : await readJson(req);
          const [headers, query] = [flatHeaders(req), Object.fromEntries(url.searchParams)];
          const { signal } = ac;
          const isMutating =
            method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
          const shouldAudit =
            Boolean(pluginAuth?.grant) &&
            (ep.auth === "owner" ||
              (isMutating && typeof ep.auth === "object" && ep.auth !== null));
          const writePluginAudit = async (status: number, ok: boolean, errorCode?: S) => {
            if (!shouldAudit || !pluginAuth?.grant) return;
            const authLabel =
              ep.auth === "owner"
                ? "owner"
                : typeof ep.auth === "object" && ep.auth !== null
                  ? ep.auth.capability
                  : String(ep.auth ?? "unknown");
            const scope = {
              actor: pluginAuth.principalId,
              method,
              path: p,
              status,
              pluginName: ep.pluginName,
              auth: authLabel,
            };
            await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date(pluginAuth.nowMs).toISOString()},${`plugin.route.${ep.pluginName}`},${authLabel},${pluginAuth.principalId},${pluginAuth.grant.principalKind},${pluginAuth.grant.id},${ok},${errorCode ?? null},${JSON.stringify(scope)}::jsonb)`;
          };
          let out: Awaited<ReturnType<typeof ep.handler>>;
          try {
            out = await ep.handler({ method, path: p, headers, query, body, signal });
          } catch (handlerErr) {
            const errStatus = isThermiteError(handlerErr) ? handlerErr.status : 500;
            const errCode = isThermiteError(handlerErr) ? handlerErr.code : "INTERNAL";
            await writePluginAudit(errStatus, false, errCode).catch(() => {});
            throw handlerErr;
          }
          await writePluginAudit(out.status, out.status < 400);
          if (typeof out.body !== "string" && !(out.body instanceof Uint8Array))
            return send(out.status, out.body ?? null, out.headers);
          res.writeHead(out.status, out.headers);
          res.end(out.body);
          return true;
        }
      }
      return false;
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return true;
      }
      const msg = err instanceof Error ? err.message : "Internal error.";
      const e = isThermiteError(err)
        ? err
        : err instanceof z.ZodError
          ? new ThermiteError("VALIDATION_ERROR", "Validation failed.", { issues: err.issues })
          : new ThermiteError("INTERNAL", msg);
      return send(e.status, { error: e.toJSON() });
    }
  };
}
