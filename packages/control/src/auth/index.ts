import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DoorAuth } from "@thermite/core/api";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import type { PluginSql as Q } from "@thermite/core/plugin";
import * as P from "@thermite/core/policy";

export const SESSION_COOKIE_NAME = "thermite_session";
type S = string;
type R<X> = Readonly<X>;
type Row = Record<S, unknown>;
type G1 = { label: S; principalKind: P.PrincipalKind; profile?: P.PolicyProfileName };
type G2 = { capabilities?: readonly S[]; scope?: P.PolicyScope; expiresAt?: S };
export type CreateGrantTokenInput = R<G1 & G2>;
export type JoinTokenSummary = R<{ tokenId: S; label: S; expiresAt: S }>;
export type AuthenticateOptions = R<{ noAuthLoopback?: boolean; nowMs?: number }>;
export type LoginOptions = R<{ secure?: boolean; ttlMs?: number; nowMs?: number }>;
type Sock = R<{ remoteAddress?: S }> | null;
export type RequestLike = Pick<IncomingMessage, "headers"> & { readonly socket?: Sock };
const TTL = 7 * 86_400_000;
const err = (c: ThermiteErrorCode, m: S) => new ThermiteError(c, m);
const rnd = (n: number, e: BufferEncoding = "hex") => randomBytes(n).toString(e);
const derive = (pw: S, s: Buffer) =>
  new Promise<Buffer>((ok, no) => scrypt(pw, s, 64, (e, k) => (e ? no(e) : ok(k))));
export const sha256Hex = (raw: S) => createHash("sha256").update(raw).digest("hex");
export const isLoopbackAddress = (a: S | undefined) =>
  a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
const ck = (v: S, sec: boolean, x = "") =>
  `${SESSION_COOKIE_NAME}=${v}; HttpOnly; SameSite=Lax; Path=/${x}${sec ? "; Secure" : ""}`;
export const buildSessionCookie = (tok: S, sec = false) => ck(tok, sec);
export const clearSessionCookie = (sec = false) => ck("", sec, "; Max-Age=0");
export async function hashPassword(pw: S): Promise<S> {
  const s = randomBytes(16);
  return `scrypt:${s.toString("hex")}:${(await derive(pw, s)).toString("hex")}`;
}
export async function verifyPassword(pw: S, stored: S): Promise<boolean> {
  const [alg, sh = "", hh = ""] = stored.split(":");
  const [salt, exp] = [Buffer.from(sh, "hex"), Buffer.from(hh, "hex")];
  if (alg !== "scrypt" || salt.length !== 16 || exp.length !== 64) return false;
  const act = await derive(pw, salt);
  return act.length === exp.length && timingSafeEqual(act, exp);
}
export function parseCookies(h: S | undefined): Record<S, S> {
  const out: Record<S, S> = {};
  for (const p of h?.split(";") ?? []) {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return out;
}
export async function bootstrapOwner(q: Q, username: S, password: S) {
  const u = username.trim();
  if (!u || password.length < 8) throw err("VALIDATION_ERROR", "Username & password >= 8 needed.");
  if ((await q`SELECT id FROM thermite_owners LIMIT 1`).length)
    throw err("CONFLICT", "Owner exists.");
  const [ownerId, hash] = [`own_${rnd(12)}`, await hashPassword(password)];
  await q`INSERT INTO thermite_owners (id,username,password_hash) VALUES (${ownerId},${u},${hash})`;
  return { ownerId, username: u };
}
export async function loginOwner(q: Q, user: S, pw: S, o?: LoginOptions) {
  const u = user.trim();
  const [r] = await q`SELECT id,username,password_hash FROM thermite_owners WHERE username=${u}`;
  if (!r || !(await verifyPassword(pw, String(r.password_hash))))
    throw err("UNAUTHORIZED", "Bad login.");
  const expiresAt = new Date((o?.nowMs ?? Date.now()) + (o?.ttlMs ?? TTL)).toISOString();
  const [sessionId, token] = [`ses_${rnd(12)}`, `thm_sess_${rnd(32, "base64url")}`];
  const [ownerId, username] = [String(r.id), String(r.username)];
  await q`INSERT INTO thermite_sessions (id,owner_id,token_hash,expires_at) VALUES (${sessionId},${ownerId},${sha256Hex(token)},${expiresAt})`;
  return { sessionId, ownerId, username, token, cookie: ck(token, o?.secure === true), expiresAt };
}
export async function logoutOwner(q: Q, token: S): Promise<void> {
  if (token) await q`DELETE FROM thermite_sessions WHERE token_hash=${sha256Hex(token)}`;
}
const parseGrant = (r: Row): P.PolicyGrant => {
  const raw = typeof r.grant_json === "string" ? JSON.parse(r.grant_json) : r.grant_json;
  const g = raw as P.PolicyGrant;
  return { ...g, revoked: g.revoked === true || r.revoked_at !== null };
};
export async function createGrantToken(q: Q, i: CreateGrantTokenInput, by: S) {
  const base = i.profile ? P.POLICY_PROFILES[i.profile] : [];
  const caps = [...new Set<P.Capability>([...base, ...((i.capabilities ?? []) as P.Capability[])])];
  if (!caps.length) throw err("VALIDATION_ERROR", "Grant requires profile or capabilities.");
  if (i.expiresAt !== undefined && !Number.isFinite(Date.parse(i.expiresAt)))
    throw err("VALIDATION_ERROR", "Invalid expiresAt.");
  const [id, token] = [`gr_${rnd(12)}`, `thm_tok_${rnd(24, "base64url")}`];
  const g1 = { id, label: i.label, principalKind: i.principalKind, capabilities: caps };
  const g2 = { grantedBy: by, revoked: false, ...(i.scope ? { scope: i.scope } : {}) };
  const grant: P.PolicyGrant = { ...g1, ...g2, ...(i.expiresAt ? { expiresAt: i.expiresAt } : {}) };
  await q`INSERT INTO thermite_grants (id,label,principal_kind,token_hash,grant_json,granted_by,expires_at) VALUES (${id},${i.label},${i.principalKind},${sha256Hex(token)},${JSON.stringify(grant)}::jsonb,${by},${i.expiresAt ?? null})`;
  return { grant, token };
}
export async function listGrants(q: Q, incRev = false): Promise<P.PolicyGrant[]> {
  const rows = await q`SELECT id,grant_json,revoked_at FROM thermite_grants ORDER BY created_at`;
  const all = rows.map(parseGrant);
  return incRev ? all : all.filter((g) => !g.revoked);
}
export async function revokeGrant(q: Q, grantId: S) {
  const r =
    await q`UPDATE thermite_grants SET revoked_at=COALESCE(revoked_at,NOW()) WHERE id=${grantId} RETURNING id`;
  if (!r.length) throw err("NOT_FOUND", `Grant "${grantId}" not found.`);
  return { grantId, revoked: true as const };
}
export async function createJoinToken(q: Q, l: S, ttl = 900, now = Date.now(), by = "owner") {
  const [tokenId, token] = [`jt_${rnd(12)}`, `thm_join_${rnd(24, "base64url")}`];
  const expiresAt = new Date(now + ttl * 1000).toISOString();
  await q`INSERT INTO thermite_join_tokens (id,label,token_hash,created_by,expires_at) VALUES (${tokenId},${l},${sha256Hex(token)},${by},${expiresAt})`;
  return { tokenId, token, label: l, expiresAt };
}
export async function peekJoinToken(q: Q, raw: S, now = Date.now()) {
  const [r] =
    await q`SELECT id,label,expires_at,consumed_at FROM thermite_join_tokens WHERE token_hash=${sha256Hex(raw)}`;
  const exp = r && r.consumed_at === null ? Date.parse(String(r.expires_at)) : Number.NaN;
  if (!r || !Number.isFinite(exp) || exp <= now) return null;
  return { tokenId: String(r.id), label: String(r.label), expiresAt: new Date(exp).toISOString() };
}
export async function consumeJoinToken(q: Q, raw: S, mid: S, now = Date.now()) {
  const [iso, h] = [new Date(now).toISOString(), sha256Hex(raw)];
  const [r] =
    await q`UPDATE thermite_join_tokens SET consumed_at=${iso},consumed_by_machine_id=${mid} WHERE token_hash=${h} AND consumed_at IS NULL AND expires_at>${iso} RETURNING id,label,expires_at`;
  if (!r) throw err("UNAUTHORIZED", "Join token invalid, expired, or used.");
  const expiresAt = new Date(Date.parse(String(r.expires_at))).toISOString();
  return { tokenId: String(r.id), label: String(r.label), expiresAt } satisfies JoinTokenSummary;
}
const hdr = (req: RequestLike, k: S) =>
  Array.isArray(req.headers[k]) ? req.headers[k][0] : req.headers[k];
const own = (id: S, label: S, by: S, exp?: S): P.PolicyGrant => {
  const b = { id, label, principalKind: "owner_session" as const, capabilities: ["*"] as const };
  return { ...b, grantedBy: by, ...(exp ? { expiresAt: exp } : {}) };
};
export function assertNotInternalCaller(req: RequestLike): void {
  const role = hdr(req, "x-thermite-internal-role")?.trim();
  if (role && P.isInternalPrincipal(role)) throw err("FORBIDDEN", "Internal callers blocked.");
}
export async function authenticateRequest(req: RequestLike, q: Q, o?: AuthenticateOptions) {
  const nowMs = o?.nowMs ?? Date.now();
  const wp = [req.headers["x-thermite-web-pairing"]]
    .flat()
    .some((v) => typeof v === "string" && v.trim() !== "");
  const ret = (principalId: S, grant: P.PolicyGrant | null): DoorAuth => ({
    principalId,
    grant,
    nowMs,
    ...(wp ? { viaWebPairing: true } : {}),
  });
  assertNotInternalCaller(req);
  const auth = hdr(req, "authorization")?.trim();
  if (auth) {
    const tok = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
    if (!tok) throw err("UNAUTHORIZED", "Expected Bearer token.");
    const [r] =
      await q`SELECT id,grant_json,revoked_at FROM thermite_grants WHERE token_hash=${sha256Hex(tok)}`;
    const act = P.isGrantActive(r ? parseGrant(r) : null, nowMs);
    if (!act.ok) throw err("UNAUTHORIZED", act.reason);
    return ret(`token:${act.grant.id}`, act.grant);
  }
  const sess = parseCookies(hdr(req, "cookie"))[SESSION_COOKIE_NAME];
  if (sess) {
    const [r] =
      await q`SELECT s.id,s.owner_id,o.username,s.expires_at FROM thermite_sessions s JOIN thermite_owners o ON o.id=s.owner_id WHERE s.token_hash=${sha256Hex(sess)}`;
    const exp = r ? Date.parse(String(r.expires_at)) : Number.NaN;
    if (!r || !Number.isFinite(exp) || exp <= nowMs) throw err("UNAUTHORIZED", "Invalid session.");
    const [u, expIso] = [String(r.username), new Date(exp).toISOString()];
    return ret(`owner:${u}`, own(`session:${r.id}`, `owner:${u}`, String(r.owner_id), expIso));
  }
  if (o?.noAuthLoopback && isLoopbackAddress(req.socket?.remoteAddress))
    return ret("owner:loopback", own("loopback-dev", "loopback-dev", "loopback"));
  return ret("anonymous", null);
}
