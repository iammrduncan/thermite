import type { IncomingMessage, ServerResponse } from "node:http";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import * as A from "../auth/index.ts";
import { handleMcpRpc, rpcError } from "./mcp.ts";
import {
  buildApiCatalog,
  buildOpenApiSpec,
  type PortalResponse,
  readPortalAsset,
  readPortalFavicon,
  renderApiPortalPage,
} from "./portal.ts";

const MAX_BODY = 2 * 1024 * 1024;
const MCP_ERR: Record<string, number> = {
  VALIDATION_ERROR: -32700,
  FORBIDDEN: -32003,
  UNAUTHORIZED: -32001,
};
type S = string;
type Obj = Record<S, unknown>;
type StrMap = Record<S, S>;
type O1 = { door: Api.DoorExecutor; sql: PluginSql; pluginHost?: PluginHost; natsUrl: S };
type O2 = {
  wsFallbackUrl: S;
  busCaPem?: S;
  noAuthLoopback?: boolean;
  now?: () => number;
  devDemoTokens?: () => Obj;
  portalDistDir?: S;
};
export type RestHandlerOptions = Readonly<O1 & O2>;
const str = String;
const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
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
  const out: StrMap = {};
  for (let i = 0; i < ts.length; i++) {
    const [t = "", p = ""] = [ts[i], ps[i]];
    if (t.startsWith(":")) out[t.slice(1)] = decodeURIComponent(p);
    else if (t !== p) return null;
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
  const readObj = async (req: IncomingMessage) => asObj(await readJson(req));

  return async function handleRest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://localhost");
    const [p, key] = [url.pathname, `${method} ${url.pathname}`];
    const send = (st: number, body: unknown, h?: StrMap): true => {
      res.writeHead(st, body === null ? h : { "content-type": "application/json", ...h });
      res.end(body === null ? "" : JSON.stringify(body));
      return true;
    };
    const sendPortal = (r: PortalResponse): true => {
      res.writeHead(r.status, {
        "content-type": r.contentType,
        "cache-control": r.cacheControl,
        "x-content-type-options": "nosniff",
      });
      res.end(r.body);
      return true;
    };
    try {
      if (key === "GET /docs" || key === "GET /docs/")
        return sendPortal(renderApiPortalPage(opts.portalDistDir));
      if (key === "GET /docs/favicon.svg" || key === "GET /favicon.svg") {
        const fav = readPortalFavicon(opts.portalDistDir);
        if (fav) return sendPortal(fav);
      }
      if (method === "GET" && (p.startsWith("/docs/assets/") || p.startsWith("/assets/"))) {
        const rawName = p.slice(
          p.startsWith("/docs/assets/") ? "/docs/assets/".length : "/assets/".length,
        );
        const asset = readPortalAsset(rawName, opts.portalDistDir);
        if (!asset)
          return send(404, {
            error: { code: "NOT_FOUND", message: "Asset not found.", status: 404 },
          });
        return sendPortal(asset);
      }
      if (key === "GET /v1/openapi.json") return send(200, buildOpenApiSpec(door.listActions()));
      if (key === "GET /v1/catalog.json") return send(200, buildApiCatalog(door.listActions()));
      if (key === "GET /v1/dev/demo-tokens" && opts.devDemoTokens)
        return send(200, opts.devDemoTokens(), { "cache-control": "no-store" });
      if (key === "GET /v1/health") return send(200, health);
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
      if (key === "POST /v1/machines/preflight") {
        const { t } = await peekJoin(sql, await readObj(req), now());
        return send(200, { valid: true, label: t.label, expiresAt: t.expiresAt });
      }
      if (key === "POST /v1/machines/enroll") {
        const [a, b] = [await A.authenticateRequest(req, sql, authOpts()), await readObj(req)];
        const auth = a.grant ? a : (await peekJoin(sql, b, a.nowMs)).auth;
        const out = await door.execute("machines.enroll", b, auth);
        return send(200, { ...out, wsFallbackUrl, ...ca });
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
      const msg = err instanceof Error ? err.message : "Internal error.";
      const e = isThermiteError(err) ? err : new ThermiteError("INTERNAL", msg);
      return send(e.status, { error: e.toJSON() });
    }
  };
}
