import dns from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import { assertSubjectToken } from "@thermite/core/bus";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import { type Capability, evaluatePolicy } from "@thermite/core/policy";
import { z } from "zod";
import * as A from "../auth/index.ts";
import type { ControlBus, SubscriptionHandle } from "../bus/index.ts";
import { MATMUL_CPU_SAMPLE_YAML } from "../campaigns/index.ts";
import * as Prov from "../providers/index.ts";
import type { ControlRecord } from "../record/index.ts";
import * as LH from "./local-host.ts";
import { handleMcpRpc, rpcError } from "./mcp.ts";
import * as Ptl from "./portal.ts";
import * as RD from "./run-data.ts";

const MAX_BODY = 2 * 1024 * 1024;
const MCP_ERR: Record<string, number> = {
  VALIDATION_ERROR: -32700,
  FORBIDDEN: -32003,
  UNAUTHORIZED: -32001,
};
const SPA_STATIC = new Set(
  "/onboarding /home /compute /knowledge /campaigns /explorer /setup /profile".split(" "),
);
const META_HOSTS = new Set(
  "0.0.0.0 :: fd00:ec2::254 metadata.google.internal metadata.goog metadata instance-data instance-data.ec2.internal".split(
    " ",
  ),
);
const CONNECT_PROVIDER_SCHEMA = z.object({
  id: z.string().optional(),
  kind: z.string().trim().min(1),
  name: z.string().optional(),
  authKind: Prov.AuthKindSchema.optional(),
  apiShape: Prov.ApiShapeSchema.optional(),
  baseUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  apiKey: z.string().optional(),
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  accountId: z.string().optional(),
  serviceAccount: z.string().optional(),
  expiresAt: z.number().finite().optional(),
  fields: z.record(z.string(), z.string()).optional(),
  modelIds: z.array(z.string()).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
});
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
export type ResolveProviderHost = (hostname: S) => Promise<readonly S[]>;
export type OnReverifyMachine = (machineId: S) => Promise<{ queued: true; machineId: S }>;
type O1 = {
  door: Api.DoorExecutor;
  record?: ControlRecord;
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
  dataDir?: S;
  reposDir?: S;
  controlRequestsDir?: S;
  machineTransports?: ReadonlyMap<S, S>;
  providerStore?: Prov.ProviderStore;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  onReverifyMachine?: OnReverifyMachine;
};
export type RestHandlerOptions = Readonly<O1 & O2>;
const str = String;
const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const isSpaRoute = (p: S) => SPA_STATIC.has(p) || /^\/(?:runs|plugins)\/[^/]+$/.test(p);
const normHost = (h: S) =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
const blockedV4 = (a: number, b: number, c: number, d: number) =>
  a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
const defaultResolveHost: ResolveProviderHost = async (h) =>
  (await dns.lookup(h, { all: true, verbatim: true })).map((r) => r.address);

function isBlockedProviderIp(rawIp: S): boolean {
  const ip = normHost(rawIp).split("%")[0] ?? "";
  if (net.isIPv4(ip)) {
    const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
    return blockedV4(a, b, c, d);
  }
  if (!net.isIPv6(ip)) return false;
  const s = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v: S) => {
    const [a = 0, b = 0, c = 0, d = 0] = v.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [l = "", r] = s.split("::");
  const [la, ra] = [l ? l.split(":") : [], r ? r.split(":") : []];
  const pad = r !== undefined ? Array<S>(Math.max(0, 8 - la.length - ra.length)).fill("0") : [];
  const gs = [...la, ...pad, ...ra].map((x) => Number.parseInt(x, 16));
  if (gs.length !== 8 || gs.some((n) => !Number.isFinite(n))) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = gs;
  const z4 = !g0 && !g1 && !g2 && !g3;
  if (z4 && !g4 && !g5 && !g6 && !g7) return true;
  if (z4 && !g4 && !g5 && !g6 && g7 === 1) return false;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if ((z4 && ((!g4 && (g5 === 0xffff || !g5)) || (g4 === 0xffff && !g5))) || nat64)
    return blockedV4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x2002 && blockedV4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff)) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  return g0 === 0xfd00 && g1 === 0x0ec2 && !g2 && !g3 && !g4 && !g5 && !g6 && g7 === 0x0254;
}

function assertSafeProviderUrl(rawUrl: S, allowHttpLan: boolean): S {
  const t = rawUrl.trim();
  const u = t ? URL.parse(t) : null;
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:"))
    throw new ThermiteError("VALIDATION_ERROR", `Invalid provider baseUrl "${t}".`);
  const host = normHost(u.hostname);
  if (
    META_HOSTS.has(host) ||
    host.endsWith(".metadata.google.internal") ||
    isBlockedProviderIp(host)
  )
    throw new ThermiteError("VALIDATION_ERROR", `Blocked metadata/reserved host "${host}".`);
  return Prov.normalizeProviderBaseUrl(t, { allowHttpLan });
}

async function defaultTestProvider(
  input: TestProviderInput,
  store?: Prov.ProviderStore,
  resolveHost: ResolveProviderHost = defaultResolveHost,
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
  const host = normHost(new URL(baseUrl).hostname);
  if (!net.isIP(host)) {
    let addrs: readonly S[];
    try {
      addrs = await resolveHost(host);
    } catch (err) {
      return {
        ok: false,
        latencyMs: 0,
        error: err instanceof Error ? err.message : "DNS lookup failed.",
      };
    }
    if (!addrs.length)
      return { ok: false, latencyMs: 0, error: `DNS lookup returned no addresses for "${host}".` };
    for (const ip of addrs) {
      if (isBlockedProviderIp(ip))
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Blocked metadata/reserved IP "${ip}" for host "${host}".`,
        );
    }
  }
  const headers = usingStored ? saved?.headers : undefined;
  const probe = await Prov.testProviderConnection(
    { kind: entry.id, authKind, apiShape, baseUrl, headers, apiKey, accessToken, accountId },
    { timeoutMs: 3_000, fetch: (u, init) => fetch(u, { ...init, redirect: "manual" }) },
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
): Promise<true> {
  let safeId: S;
  try {
    safeId = assertSubjectToken(runId, "runId");
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid runId "${runId}".`);
  }
  let closed = false;
  let ready = false;
  const pending: S[] = [];
  let sub: SubscriptionHandle | null = null;
  const writeSse = (c: S) => {
    if (closed || res.writableEnded || res.destroyed) return;
    if (!ready) {
      if (pending.length < 256) pending.push(c);
      return;
    }
    res.write(c);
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
        writeSse(
          `event: live\ndata: ${JSON.stringify({ subject: m.subject, data: m.data, at: m.at })}\n\n`,
        );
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
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  ready = true;
  writeSse(`event: connected\ndata: ${JSON.stringify({ runId: safeId })}\n\n`);
  for (const chunk of pending) writeSse(chunk);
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
    else if (t === "boolean") out[k] = raw === "true" ? true : raw === "false" ? false : raw;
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
export function createRestHandler(opts: RestHandlerOptions) {
  const { door, sql, pluginHost, natsUrl, wsFallbackUrl } = opts;
  const now = opts.now ?? Date.now;
  const authOpts = () => ({ noAuthLoopback: opts.noAuthLoopback, nowMs: now() });
  const sec = (r: IncomingMessage) => r.headers["x-forwarded-proto"] === "https";
  const ca = opts.busCaPem ? { busCaPem: opts.busCaPem } : {};
  const health = { ok: true, version: THERMITE_VERSION, natsUrl, wsFallbackUrl, ...ca };
  const providerSignIn = opts.providerStore
    ? Prov.createProviderSignInManager({
        providerStore: opts.providerStore,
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
  const isOwnerSessionAuth = (auth: Api.DoorAuth | null): boolean =>
    Boolean(
      auth?.grant &&
        auth.grant.principalKind === "owner_session" &&
        !auth.principalId.startsWith("token:") &&
        (auth.grant.id.startsWith("session:") || auth.grant.id === "loopback-dev"),
    );
  const resolveOwnerProfile = async (req: IncomingMessage): Promise<A.OwnerProfile> => {
    const auth = await A.authenticateRequest(req, sql, authOpts());
    if (!auth.grant) throw new ThermiteError("UNAUTHORIZED", "Not authenticated.");
    if (!isOwnerSessionAuth(auth)) throw new ThermiteError("FORBIDDEN", "Owner session required.");
    const profile =
      auth.grant.grantedBy !== "loopback"
        ? await A.getOwnerProfile(sql, auth.grant.grantedBy)
        : await A.getFirstOwnerProfile(sql);
    if (!profile) throw new ThermiteError("NOT_FOUND", "No owner account configured.");
    return profile;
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
      if (key === "GET /" || key === "GET /index.html")
        return sendPortal(Ptl.renderAppPage(opts.portalDistDir));
      if (method === "GET" && isSpaRoute(p))
        return send(302, null, { location: `/#${p}${url.search}` });
      if (key === "GET /docs" || key === "GET /docs/")
        return sendPortal(Ptl.renderApiPortalPage(opts.portalDistDir));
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
        const profile = await resolveOwnerProfile(req);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "PATCH /v1/auth/profile") {
        const current = await resolveOwnerProfile(req);
        const parsed = UPDATE_OWNER_PROFILE_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid owner profile payload.", {
            issues: parsed.error.issues,
          });
        const profile = await A.updateOwnerProfile(sql, current.ownerId, parsed.data);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/auth/password") {
        const current = await resolveOwnerProfile(req);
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
        return send(200, out, { "cache-control": "no-store" });
      }
      if (key === "GET /v1/providers/catalog") {
        await requirePolicy(req, "settings:read");
        const hfSignInReady = Boolean(process.env.THERMITE_HF_OAUTH_CLIENT_ID?.trim());
        const providers = Prov.loadProviderCatalog().map((entry) => {
          if (entry.id !== "huggingface" || hfSignInReady) return entry;
          const { signIn: _omit, ...rest } = entry;
          return rest;
        });
        return send(200, { providers });
      }
      if (key === "GET /v1/providers") {
        await requirePolicy(req, "settings:read");
        return send(200, {
          providers: opts.providerStore ? await opts.providerStore.listProviders() : [],
        });
      }
      if (key === "POST /v1/providers") {
        await requirePolicy(req, "settings:write");
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = CONNECT_PROVIDER_SCHEMA.safeParse(await readJson(req));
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
        return send(200, { provider });
      }
      if (key === "POST /v1/providers/signin/start") {
        await requirePolicy(req, "settings:write");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = START_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in payload.", {
            issues: parsed.error.issues,
          });
        const signIn = await providerSignIn.start(parsed.data);
        return send(200, { signIn }, { "cache-control": "no-store" });
      }
      if (key === "GET /v1/providers/signin/callback") {
        A.assertNotInternalCaller(req);
        if (!providerSignIn) return sendSignInHtml(503, SIGNIN_CALLBACK_ERR_HTML);
        const result = await providerSignIn.handleCallback(url.searchParams);
        return sendSignInHtml(
          result.ok ? 200 : 400,
          result.ok ? SIGNIN_CALLBACK_OK_HTML : SIGNIN_CALLBACK_ERR_HTML,
        );
      }
      const pollSignIn = method === "GET" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (pollSignIn) {
        await requirePolicy(req, "settings:write");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const out = await providerSignIn.poll(pollSignIn.id ?? "");
        return send(200, out, { "cache-control": "no-store" });
      }
      const finishSignIn =
        method === "POST" ? matchPath("/v1/providers/signin/:id/finish", p) : null;
      if (finishSignIn) {
        await requirePolicy(req, "settings:write");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = FINISH_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in finish payload.", {
            issues: parsed.error.issues,
          });
        const out = await providerSignIn.finish(finishSignIn.id ?? "", parsed.data.code);
        return send(200, out, { "cache-control": "no-store" });
      }
      const cancelSignIn = method === "DELETE" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (cancelSignIn) {
        await requirePolicy(req, "settings:write");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        providerSignIn.cancel(cancelSignIn.id ?? "");
        return send(200, { cancelled: true }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/providers/test") {
        await requirePolicy(req, "settings:write");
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
        return send(200, out);
      }
      const delProv = method === "DELETE" ? matchPath("/v1/providers/:providerId", p) : null;
      if (delProv) {
        await requirePolicy(req, "settings:write");
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const providerId = delProv.providerId ?? "";
        await opts.providerStore.removeProvider(providerId);
        return send(200, { providerId, removed: true });
      }
      if (key === "GET /v1/samples/matmul-cpu") {
        await requirePolicy(req, "runs:read");
        return send(200, { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML });
      }
      if (key === "GET /v1/campaigns") {
        const auth = await requirePolicy(req, "runs:read");
        const out = await RD.listCampaigns(sql, auth.grant?.scope?.campaignIds);
        return send(200, out);
      }
      if (key === "GET /v1/events") {
        const runId = url.searchParams.get("runId")?.trim() || undefined;
        const auth = await requirePolicy(req, "runs:read", runId ? { runId } : undefined);
        const out = await RD.listEvents(sql, {
          runId,
          type: url.searchParams.get("type") ?? undefined,
          sinceSeq: url.searchParams.get("sinceSeq") ?? undefined,
          limit: url.searchParams.get("limit") ?? undefined,
          allowedRunIds: auth.grant?.scope?.runIds,
          allowedCampaignIds: auth.grant?.scope?.campaignIds,
          runsById: opts.record?.getState().runs,
        });
        return send(200, out);
      }
      const diffMatch =
        method === "GET" ? matchPath("/v1/runs/:runId/attempts/:attemptId/diff", p) : null;
      if (diffMatch) {
        const runId = diffMatch.runId ?? "";
        const attemptId = diffMatch.attemptId ?? "";
        await requirePolicy(req, "runs:read", { runId });
        const out = await RD.getAttemptDiff({
          sql,
          record: opts.record,
          reposDir: opts.reposDir,
          runId,
          attemptId,
        });
        return send(200, out);
      }
      const dirMatch = method === "POST" ? matchPath("/v1/runs/:runId/directives", p) : null;
      if (dirMatch) {
        const runId = dirMatch.runId ?? "";
        const auth = await requirePolicy(req, "runs:write", { runId });
        const out = await RD.mutateRunDirectives({
          record: opts.record,
          door,
          auth,
          runId,
          body: await readJson(req),
          nowMs: now(),
        });
        return send(200, out);
      }
      const liveMatch = method === "GET" ? matchPath("/v1/runs/:runId/live", p) : null;
      if (liveMatch) {
        const runId = liveMatch.runId ?? "";
        await requirePolicy(req, "runs:read", { runId });
        return await streamRunLive(req, res, runId, opts.bus);
      }
      if (key === "GET /v1/machines/local-host") {
        const auth = await requirePolicy(req, "compute:read");
        const canManage = evaluatePolicy(
          auth.grant,
          { capability: "compute:manage", principalId: auth.principalId },
          auth.nowMs,
        ).ok;
        const status = await LH.getLocalHostStatus({
          sql,
          record: opts.record,
          machineTransports: opts.machineTransports,
          dataDir: opts.dataDir,
          controlRequestsDir: opts.controlRequestsDir,
          canManage,
        });
        return send(200, status, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/machines/local-host/configure") {
        const auth = await requirePolicy(req, "compute:manage");
        const result = await LH.configureLocalHost({
          body: await readJson(req),
          auth,
          door,
          sql,
          record: opts.record,
          machineTransports: opts.machineTransports,
          dataDir: opts.dataDir,
          controlRequestsDir: opts.controlRequestsDir,
          now,
        });
        return send(202, result, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/machines/preflight") {
        const { t } = await peekJoin(sql, await readObj(req), now());
        return send(200, { valid: true, label: t.label, expiresAt: t.expiresAt });
      }
      if (key === "POST /v1/machines/enroll") {
        const [a, b] = [await A.authenticateRequest(req, sql, authOpts()), await readObj(req)];
        const base = a.grant ? a : (await peekJoin(sql, b, a.nowMs)).auth;
        const auth = a.viaWebPairing ? { ...base, viaWebPairing: true } : base;
        const out = await door.execute("machines.enroll", b, auth);
        return send(200, { ...out, wsFallbackUrl, ...ca });
      }
      const reverifyMatch =
        method === "POST" ? matchPath("/v1/machines/:machineId/reverify", p) : null;
      if (reverifyMatch) {
        await requirePolicy(req, "compute:manage");
        const machineId = reverifyMatch.machineId ?? "";
        if (opts.onReverifyMachine) {
          const out = await opts.onReverifyMachine(machineId);
          return send(202, out, { "cache-control": "no-store" });
        }
        const live = opts.record?.getState().machines[machineId];
        let status: string | undefined = live?.status;
        if (!status) {
          const [row] = await sql<{ status: string }>`
            SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
          `;
          if (!row) throw new ThermiteError("NOT_FOUND", `Machine "${machineId}" not found.`);
          status = String(row.status);
        }
        if (status === "retired") {
          throw new ThermiteError(
            "CONFLICT",
            `Machine "${machineId}" is retired and cannot be reverified.`,
          );
        }
        return send(202, { queued: true, machineId }, { "cache-control": "no-store" });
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
        const auth = await A.authenticateRequest(req, sql, authOpts());
        const body = method === "GET" ? {} : await readObj(req);
        const inp = { ...coerceQuery(best.action, url.searchParams), ...body, ...best.params };
        return send(200, await door.execute(best.action.name, inp, auth));
      }
      if (pluginHost && p.startsWith("/v1/plugins/")) {
        A.assertNotInternalCaller(req);
        for (const ep of pluginHost.routes.values()) {
          if (ep.method !== method || !matchPath(ep.fullPath, p)) continue;
          const ac = new AbortController();
          res.on("close", () => ac.abort());
          const body = method === "GET" || method === "HEAD" ? undefined : await readJson(req);
          const [headers, query] = [flatHeaders(req), Object.fromEntries(url.searchParams)];
          const { signal } = ac;
          const out = await ep.handler({ method, path: p, headers, query, body, signal });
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
