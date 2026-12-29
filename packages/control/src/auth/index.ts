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
export type AuthenticateOptions = R<{
  noAuthLoopback?: boolean;
  nowMs?: number;
  bypassCache?: boolean;
}>;
export type LoginOptions = R<{ secure?: boolean; ttlMs?: number; nowMs?: number }>;
export type OwnerProfile = R<{
  ownerId: S;
  username: S;
  displayName: S | null;
  avatarUrl: S | null;
  createdAt: S;
  updatedAt: S;
}>;
export type UpdateOwnerProfileInput = R<{
  username?: S;
  displayName?: S | null;
  avatarUrl?: S | null;
}>;
type Sock = R<{ remoteAddress?: S }> | null;
export type RequestLike = Pick<IncomingMessage, "headers"> & {
  readonly socket?: Sock;
  readonly url?: S;
  readonly method?: S;
};
const AUTH_CACHE_TTL_MS = 10_000;
const AUTH_CACHE_MAX_ENTRIES = 512;
type CachedGrantEntry = R<{
  kind: "grant";
  principalId: S;
  grant: P.PolicyGrant;
  grantId: S;
  cachedAtMs: number;
  cachedWallMs: number;
}>;
type CachedSessionEntry = R<{
  kind: "session";
  principalId: S;
  grant: P.PolicyGrant;
  ownerId: S;
  expiresAtMs: number;
  cachedAtMs: number;
  cachedWallMs: number;
}>;
type AuthCacheEntry = CachedGrantEntry | CachedSessionEntry;
const authCacheBySql = new WeakMap<Q, Map<S, AuthCacheEntry>>();

function getAuthCache(q: Q): Map<S, AuthCacheEntry> {
  let cache = authCacheBySql.get(q);
  if (!cache) {
    cache = new Map<S, AuthCacheEntry>();
    authCacheBySql.set(q, cache);
  }
  return cache;
}

function setAuthCacheEntry(q: Q, key: S, entry: AuthCacheEntry): void {
  const cache = getAuthCache(q);
  if (cache.has(key)) cache.delete(key);
  cache.set(key, entry);
  while (cache.size > AUTH_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function getFreshAuthCacheEntry(q: Q, key: S, nowMs: number): AuthCacheEntry | null {
  const cache = authCacheBySql.get(q);
  if (!cache) return null;
  const entry = cache.get(key);
  if (!entry) return null;
  const wallNow = Date.now();
  if (
    nowMs < entry.cachedAtMs ||
    nowMs - entry.cachedAtMs >= AUTH_CACHE_TTL_MS ||
    wallNow - entry.cachedWallMs >= AUTH_CACHE_TTL_MS
  ) {
    cache.delete(key);
    return null;
  }
  // Refresh LRU recency on hit
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

export function invalidateAuthCache(q: Q): void {
  authCacheBySql.get(q)?.clear();
}

export function invalidateAuthTokenHash(q: Q, tokenHash: S): void {
  const cache = authCacheBySql.get(q);
  if (!cache) return;
  cache.delete(`s:${tokenHash}`);
  cache.delete(`g:${tokenHash}`);
}

export function invalidateAuthOwner(q: Q, ownerId: S, keepTokenHash?: S): void {
  const cache = authCacheBySql.get(q);
  if (!cache) return;
  const keepKey = keepTokenHash ? `s:${keepTokenHash}` : undefined;
  for (const [k, v] of cache.entries()) {
    if (v.kind === "session" && v.ownerId === ownerId && k !== keepKey) {
      cache.delete(k);
    }
  }
}

export function invalidateAuthGrantId(q: Q, grantId: S): void {
  const cache = authCacheBySql.get(q);
  if (!cache) return;
  for (const [k, v] of cache.entries()) {
    if (v.kind === "grant" && v.grantId === grantId) {
      cache.delete(k);
    }
  }
}

/**
 * Interactive owner-session credential routes must always hit PostgreSQL synchronously
 * and bypass the 10s auth token-hash cache.
 */
export function isOwnerCredentialRoute(req: RequestLike): boolean {
  const rawUrl = req.url;
  if (!rawUrl) return false;
  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const path = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const method = (req.method ?? "GET").toUpperCase();
  if (path === "/v1/auth/profile" || path === "/v1/auth/password" || path === "/v1/auth/logout") {
    return true;
  }
  if (path === "/v1/git/credentials" || path.startsWith("/v1/git/credentials/")) {
    return true;
  }
  if (path === "/v1/providers/signin" || path.startsWith("/v1/providers/signin/")) {
    return true;
  }
  if (path === "/v1/providers/test") {
    return true;
  }
  if (path === "/v1/providers" && method !== "GET") {
    return true;
  }
  if (
    path.startsWith("/v1/providers/") &&
    (method === "DELETE" || path.endsWith("/credentials") || path.endsWith("/endpoint"))
  ) {
    return true;
  }
  if (path === "/v1/plugins" && method === "POST") {
    return true;
  }
  return false;
}
const TTL = 7 * 86_400_000;
const USERNAME_RE = /^[A-Za-z0-9._-]+$/;
const AVATAR_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_USERNAME_LEN = 64;
const MAX_DISPLAY_NAME_LEN = 80;
const MAX_AVATAR_URL_LEN = 350_000;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 1024;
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
  if (!token) return;
  const h = sha256Hex(token);
  invalidateAuthTokenHash(q, h);
  await q`DELETE FROM thermite_sessions WHERE token_hash=${h}`;
}
const toIso = (v: unknown): S => {
  if (v instanceof Date) return v.toISOString();
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v);
};
const toOwnerProfile = (r: Row): OwnerProfile => ({
  ownerId: String(r.id),
  username: String(r.username),
  displayName: r.display_name == null ? null : String(r.display_name),
  avatarUrl: r.avatar_url == null ? null : String(r.avatar_url),
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});
const isUniqueViolation = (e: unknown): boolean =>
  Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");
function hasControlChar(s: S): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}
function validateUsername(raw: S): S {
  if (hasControlChar(raw))
    throw err("VALIDATION_ERROR", "Username must not contain control characters.");
  const u = raw.trim();
  if (u.length < 1 || u.length > MAX_USERNAME_LEN || !USERNAME_RE.test(u))
    throw err(
      "VALIDATION_ERROR",
      "Username must be 1-64 characters using letters, numbers, '.', '_', or '-'.",
    );
  return u;
}
function validateDisplayName(raw: S | null): S | null {
  if (raw === null) return null;
  if (hasControlChar(raw))
    throw err("VALIDATION_ERROR", "Display name must not contain control characters.");
  const d = raw.trim();
  if (!d) return null;
  if (d.length > MAX_DISPLAY_NAME_LEN)
    throw err("VALIDATION_ERROR", "Display name must be at most 80 characters.");
  return d;
}
function validateAvatarUrl(raw: S | null): S | null {
  if (raw === null || raw === "") return null;
  if (raw.length > MAX_AVATAR_URL_LEN)
    throw err("VALIDATION_ERROR", "Avatar image exceeds maximum size (350,000 characters).");
  if (!AVATAR_URL_RE.test(raw))
    throw err("VALIDATION_ERROR", "Avatar must be a base64 PNG, JPEG, or WebP data URL.");
  return raw;
}
export async function getOwnerProfile(q: Q, ownerId: S): Promise<OwnerProfile | null> {
  const [r] =
    await q`SELECT id,username,display_name,avatar_url,created_at,updated_at FROM thermite_owners WHERE id=${ownerId}`;
  return r ? toOwnerProfile(r) : null;
}
export async function getFirstOwnerProfile(q: Q): Promise<OwnerProfile | null> {
  const [r] =
    await q`SELECT id,username,display_name,avatar_url,created_at,updated_at FROM thermite_owners ORDER BY created_at ASC LIMIT 1`;
  return r ? toOwnerProfile(r) : null;
}
export async function updateOwnerProfile(
  q: Q,
  ownerId: S,
  input: UpdateOwnerProfileInput,
): Promise<OwnerProfile> {
  const nextUsername = input.username !== undefined ? validateUsername(input.username) : undefined;
  const nextDisplayName =
    input.displayName !== undefined ? validateDisplayName(input.displayName) : undefined;
  const nextAvatarUrl =
    input.avatarUrl !== undefined ? validateAvatarUrl(input.avatarUrl) : undefined;
  const run = async (tx: Q): Promise<OwnerProfile> => {
    const existing = await getOwnerProfile(tx, ownerId);
    if (!existing) throw err("NOT_FOUND", "Owner account not found.");
    const username = nextUsername ?? existing.username;
    if (nextUsername !== undefined && nextUsername !== existing.username) {
      const clash =
        await tx`SELECT id FROM thermite_owners WHERE username=${nextUsername} AND id<>${ownerId} LIMIT 1`;
      if (clash.length) throw err("CONFLICT", `Username "${nextUsername}" is already taken.`);
    }
    const displayName =
      input.displayName !== undefined ? (nextDisplayName ?? null) : existing.displayName;
    const avatarUrl = input.avatarUrl !== undefined ? (nextAvatarUrl ?? null) : existing.avatarUrl;
    try {
      const [updated] =
        await tx`UPDATE thermite_owners SET username=${username},display_name=${displayName},avatar_url=${avatarUrl},updated_at=NOW() WHERE id=${ownerId} RETURNING id,username,display_name,avatar_url,created_at,updated_at`;
      if (!updated) throw err("NOT_FOUND", "Owner account not found.");
      return toOwnerProfile(updated);
    } catch (e) {
      if (isUniqueViolation(e)) throw err("CONFLICT", `Username "${username}" is already taken.`);
      throw e;
    }
  };
  const updated = await (q.begin ? q.begin(run) : run(q));
  invalidateAuthOwner(q, ownerId);
  return updated;
}
export async function changeOwnerPassword(
  q: Q,
  ownerId: S,
  currentPassword: S,
  newPassword: S,
  keepSessionToken?: S,
): Promise<{ ok: true }> {
  const [r] = await q`SELECT id,password_hash FROM thermite_owners WHERE id=${ownerId}`;
  if (!r) throw err("NOT_FOUND", "Owner account not found.");
  if (!(await verifyPassword(currentPassword, String(r.password_hash))))
    throw err("UNAUTHORIZED", "Current password is incorrect.");
  if (newPassword.length < MIN_PASSWORD_LEN || newPassword.length > MAX_PASSWORD_LEN)
    throw err(
      "VALIDATION_ERROR",
      `New password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
    );
  const nextHash = await hashPassword(newPassword);
  const run = async (tx: Q): Promise<void> => {
    const updated =
      await tx`UPDATE thermite_owners SET password_hash=${nextHash},updated_at=NOW() WHERE id=${ownerId} RETURNING id`;
    if (!updated.length) throw err("NOT_FOUND", "Owner account not found.");
    if (keepSessionToken) {
      await tx`DELETE FROM thermite_sessions WHERE owner_id=${ownerId} AND token_hash<>${sha256Hex(keepSessionToken)}`;
    }
  };
  await (q.begin ? q.begin(run) : run(q));
  invalidateAuthOwner(q, ownerId, keepSessionToken ? sha256Hex(keepSessionToken) : undefined);
  return { ok: true };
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
  invalidateAuthGrantId(q, grantId);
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
export async function unconsumeJoinToken(q: Q, mid: S): Promise<void> {
  await q`UPDATE thermite_join_tokens SET consumed_at=NULL,consumed_by_machine_id=NULL WHERE consumed_by_machine_id=${mid}`;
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
  const bypassCache = o?.bypassCache === true || isOwnerCredentialRoute(req);
  const auth = hdr(req, "authorization")?.trim();
  if (auth) {
    const tok = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
    if (!tok) throw err("UNAUTHORIZED", "Expected Bearer token.");
    const tokenHash = sha256Hex(tok);
    const cacheKey = `g:${tokenHash}`;
    if (!bypassCache) {
      const hit = getFreshAuthCacheEntry(q, cacheKey, nowMs);
      if (hit && hit.kind === "grant") {
        const act = P.isGrantActive(hit.grant, nowMs);
        if (!act.ok) {
          invalidateAuthTokenHash(q, tokenHash);
          throw err("UNAUTHORIZED", act.reason);
        }
        return ret(hit.principalId, act.grant);
      }
    }
    const [r] =
      await q`SELECT id,grant_json,revoked_at FROM thermite_grants WHERE token_hash=${tokenHash}`;
    const act = P.isGrantActive(r ? parseGrant(r) : null, nowMs);
    if (!act.ok) throw err("UNAUTHORIZED", act.reason);
    const principalId = `token:${act.grant.id}`;
    if (!bypassCache) {
      setAuthCacheEntry(q, cacheKey, {
        kind: "grant",
        principalId,
        grant: act.grant,
        grantId: act.grant.id,
        cachedAtMs: nowMs,
        cachedWallMs: Date.now(),
      });
    }
    return ret(principalId, act.grant);
  }
  const sess = parseCookies(hdr(req, "cookie"))[SESSION_COOKIE_NAME];
  if (sess) {
    const tokenHash = sha256Hex(sess);
    const cacheKey = `s:${tokenHash}`;
    if (!bypassCache) {
      const hit = getFreshAuthCacheEntry(q, cacheKey, nowMs);
      if (hit && hit.kind === "session") {
        if (hit.expiresAtMs <= nowMs) {
          invalidateAuthTokenHash(q, tokenHash);
          throw err("UNAUTHORIZED", "Invalid session.");
        }
        const act = P.isGrantActive(hit.grant, nowMs);
        if (!act.ok) {
          invalidateAuthTokenHash(q, tokenHash);
          throw err("UNAUTHORIZED", act.reason);
        }
        return ret(hit.principalId, act.grant);
      }
    }
    const [r] =
      await q`SELECT s.id,s.owner_id,o.username,s.expires_at FROM thermite_sessions s JOIN thermite_owners o ON o.id=s.owner_id WHERE s.token_hash=${tokenHash}`;
    const exp = r ? Date.parse(String(r.expires_at)) : Number.NaN;
    if (!r || !Number.isFinite(exp) || exp <= nowMs) throw err("UNAUTHORIZED", "Invalid session.");
    const [u, expIso] = [String(r.username), new Date(exp).toISOString()];
    const grant = own(`session:${r.id}`, `owner:${u}`, String(r.owner_id), expIso);
    const principalId = `owner:${u}`;
    if (!bypassCache) {
      setAuthCacheEntry(q, cacheKey, {
        kind: "session",
        principalId,
        grant,
        ownerId: String(r.owner_id),
        expiresAtMs: exp,
        cachedAtMs: nowMs,
        cachedWallMs: Date.now(),
      });
    }
    return ret(principalId, grant);
  }
  if (o?.noAuthLoopback && isLoopbackAddress(req.socket?.remoteAddress))
    return ret("owner:loopback", own("loopback-dev", "loopback-dev", "loopback"));
  return ret("anonymous", null);
}
