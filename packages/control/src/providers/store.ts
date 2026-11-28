import { randomBytes } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import type { AuthKind, PluginSql } from "@thermite/core/plugin";
import type { SecretsStore } from "../secrets.ts";
import * as C from "./catalog.ts";
import { parseServiceAccount } from "./oauth.ts";

type R<T> = Readonly<T>;
type P<T> = Promise<T>;
type S = string;
type Rec = Record<S, unknown>;
type StrMap = R<Record<S, S>>;
type C1 = { apiKey?: S; accessToken?: S; refreshToken?: S };
export type ProviderCredentials = R<C1 & { accountId?: S; expiresAt?: number; serviceAccount?: S }>;
type P1 = { id: S; kind: S; name: S; authKind: AuthKind; apiShape: C.ProviderApiShape };
type P2 = { baseUrl: S | null; headers: StrMap; config: R<Rec> };
type P3 = { enabled: boolean; hasSecret: boolean; createdAt: S; updatedAt: S };
export type ProviderRecord = R<P1 & P2 & P3>;
type I1 = { id?: S; kind: S; name?: S; authKind?: AuthKind; apiShape?: C.ProviderApiShape };
type I2 = { baseUrl?: S; headers?: StrMap; config?: R<Rec>; enabled?: boolean };
export type ConnectProviderInput = R<I1 & I2 & ProviderCredentials>;
type S1 = { connectProvider(i: ConnectProviderInput): P<ProviderRecord> };
type S2 = { listProviders(): P<ProviderRecord[]>; getProvider(id: S): P<ProviderRecord | null> };
type S3 = { removeProvider(id: S): P<void>; resolveCredentials(id: S): P<ProviderCredentials> };
type S4 = { updateCredentials(id: S, next: R<Rec>): P<ProviderCredentials> };
export type ProviderStore = R<S1 & S2 & S3 & S4>;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const CRED_KEY = "credentials";
const STR_KEYS = ["apiKey", "accessToken", "refreshToken", "accountId", "serviceAccount"] as const;
const BAD_HDRS = new Set(["authorization", "x-api-key", "api-key"]);
const BAD_CFG = new Set(["apiKey", "accessToken", "refreshToken", "serviceAccount", "private_key"]);
const scope = (id: S) => `provider:${id}`;
const bad = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const jp = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();
function mapRow(r: Rec): ProviderRecord {
  const a = { id: String(r.id), kind: String(r.kind), name: String(r.name) };
  const b = { authKind: r.auth_kind as AuthKind, apiShape: r.api_shape as C.ProviderApiShape };
  const baseUrl = r.base_url == null ? null : String(r.base_url);
  const [headers, config] = [jp<Record<S, S>>(r.headers ?? {}), jp<Rec>(r.config ?? {})];
  const [enabled, hasSecret] = [Boolean(r.enabled), Boolean(r.has_secret)];
  const t = { createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
  return { ...a, ...b, baseUrl, headers, config, enabled, hasSecret, ...t };
}
function pickCreds(src: R<Rec>): Record<S, S | number> {
  const out: Record<S, S | number> = {};
  for (const k of STR_KEYS) if (typeof src[k] === "string" && src[k].trim()) out[k] = src[k].trim();
  const exp = src.expiresAt;
  if (typeof exp === "number" && Number.isFinite(exp)) out.expiresAt = exp;
  return out;
}
function cleanMaps(headers?: StrMap, config?: R<Rec>) {
  const [h, c] = [{} as Record<S, S>, {} as Rec];
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (BAD_HDRS.has(k.toLowerCase())) throw bad(`Header "${k}" belongs in sealed credentials.`);
    h[k] = String(v);
  }
  for (const [k, v] of Object.entries(config ?? {})) {
    if (BAD_CFG.has(k)) throw bad(`Config key "${k}" belongs in sealed credentials.`);
    c[k] = v;
  }
  return { hj: JSON.stringify(h), cj: JSON.stringify(c) };
}
export function createProviderStore(sql: PluginSql, secrets: SecretsStore): ProviderStore {
  const load = async (id: S): P<ProviderCredentials> =>
    JSON.parse((await secrets.get(scope(id), CRED_KEY)) ?? "{}") as ProviderCredentials;
  const save = (id: S, creds: Record<S, S | number>) =>
    secrets.set(scope(id), CRED_KEY, Object.keys(creds).length ? JSON.stringify(creds) : null);
  const mustExist = async (id: S) => {
    if (!(await sql`SELECT id FROM thermite_providers WHERE id=${id}`).length)
      throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
  };
  const getProvider = async (id: S) => {
    const [r] =
      await sql`SELECT p.*,EXISTS(SELECT 1 FROM thermite_secrets s WHERE s.scope='provider:'||p.id) AS has_secret FROM thermite_providers p WHERE p.id=${id}`;
    return r ? mapRow(r) : null;
  };
  const listProviders = async () => {
    const rows =
      await sql`SELECT p.*,EXISTS(SELECT 1 FROM thermite_secrets s WHERE s.scope='provider:'||p.id) AS has_secret FROM thermite_providers p ORDER BY p.created_at ASC,p.id ASC`;
    return rows.map(mapRow);
  };
  const connectProvider = async (input: ConnectProviderInput): P<ProviderRecord> => {
    const entry = C.getProviderCatalogEntry(input.kind);
    if (!entry) throw bad(`Unknown provider kind "${input.kind}".`);
    const id = input.id?.trim() || `prv_${randomBytes(6).toString("hex")}`;
    const name = (input.name ?? entry.name).trim();
    if (!ID_RE.test(id) || !name) throw bad(`Invalid provider id or name.`);
    const authKind = C.AuthKindSchema.parse(input.authKind ?? entry.authKind);
    const apiShape = C.ApiShapeSchema.parse(input.apiShape ?? entry.apiShape);
    const rawUrl = input.baseUrl?.trim() || entry.baseUrl || "";
    if (entry.connect === "url" && !rawUrl) throw bad(`Provider "${entry.id}" requires a baseUrl.`);
    const lan = authKind === "local_http";
    const baseUrl = rawUrl ? C.normalizeProviderBaseUrl(rawUrl, { allowHttpLan: lan }) : null;
    const { hj, cj } = cleanMaps(input.headers, input.config);
    const creds = pickCreds(input);
    if (authKind === "service_account") parseServiceAccount(String(creds.serviceAccount ?? ""));
    else if (!lan && !entry.keyless && !creds.apiKey && !creds.accessToken)
      throw bad(`Provider "${entry.id}" requires apiKey or accessToken.`);
    const en = input.enabled ?? true;
    await sql`INSERT INTO thermite_providers (id,kind,name,auth_kind,api_shape,base_url,headers,config,enabled) VALUES (${id},${entry.id},${name},${authKind},${apiShape},${baseUrl},${hj}::jsonb,${cj}::jsonb,${en}) ON CONFLICT (id) DO UPDATE SET kind=EXCLUDED.kind,name=EXCLUDED.name,auth_kind=EXCLUDED.auth_kind,api_shape=EXCLUDED.api_shape,base_url=EXCLUDED.base_url,headers=EXCLUDED.headers,config=EXCLUDED.config,enabled=EXCLUDED.enabled,updated_at=NOW()`;
    await save(id, creds);
    const saved = await getProvider(id);
    if (!saved) throw new ThermiteError("INTERNAL", `Failed to load provider "${id}".`);
    return saved;
  };
  const removeProvider = async (id: S): P<void> => {
    if (!(await sql`DELETE FROM thermite_providers WHERE id=${id} RETURNING id`).length)
      throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    await secrets.set(scope(id), CRED_KEY, null);
    await sql`DELETE FROM thermite_secrets WHERE scope=${scope(id)}`;
  };
  const resolveCredentials = async (id: S) => {
    await mustExist(id);
    return load(id);
  };
  const updateCredentials = async (id: S, next: R<Rec>): P<ProviderCredentials> => {
    await mustExist(id);
    const merged: Record<S, S | number> = { ...pickCreds(await load(id)) };
    for (const [k, v] of Object.entries(next)) if (v === null) delete merged[k];
    Object.assign(merged, pickCreds(next));
    await save(id, merged);
    await sql`UPDATE thermite_providers SET updated_at=NOW() WHERE id=${id}`;
    return merged as ProviderCredentials;
  };
  const m1 = { connectProvider, listProviders, getProvider, removeProvider };
  return { ...m1, resolveCredentials, updateCredentials };
}
