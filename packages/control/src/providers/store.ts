import { randomBytes } from "node:crypto";
import { type ProviderAuthMeta, parseProviderAuthMeta } from "@thermite/core";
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
export type ProviderDefaultEffort = "default" | "off" | "low" | "medium" | "high" | "xhigh" | "max";
type U1 = { name?: S; enabled?: boolean; defaultModel?: S | null };
type U2 = {
  defaultEffort?: ProviderDefaultEffort | null;
  modelIds?: readonly S[];
  contextWindow?: number | null;
  temperature?: number | null;
  topP?: number | null;
};
export type UpdateProviderConfigInput = R<U1 & U2>;
type S1 = { connectProvider(i: ConnectProviderInput): P<ProviderRecord> };
type S2 = { listProviders(): P<ProviderRecord[]>; getProvider(id: S): P<ProviderRecord | null> };
type S3 = { removeProvider(id: S): P<void>; resolveCredentials(id: S): P<ProviderCredentials> };
export type UpdateCredentialsOptions = R<{
  /** Replace all stored credentials instead of merging with prior fields (used for in-place re-auth / key rotation). */
  replace?: boolean;
  /** Clear any recorded `_auth` failure state (defaults to `true`). */
  clearAuthError?: boolean;
  /** Optional deterministic timestamp in ms for `_auth.checkedAt` / `refreshedAt`. */
  nowMs?: number;
}>;
type S4 = {
  updateCredentials(id: S, next: R<Rec>, opts?: UpdateCredentialsOptions): P<ProviderCredentials>;
  recordAuthState(id: S, meta: ProviderAuthMeta | null): P<ProviderRecord>;
};
type S5 = {
  updateProviderConfig(id: S, patch: UpdateProviderConfigInput): P<ProviderRecord>;
  updateProviderBaseUrl(id: S, baseUrl: S): P<ProviderRecord>;
  getWorkspaceDefaultProviderId(): P<S | null>;
  setWorkspaceDefaultProviderId(providerId: S | null): P<S | null>;
};
export type ProviderStore = R<S1 & S2 & S3 & S4 & S5>;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const [CRED_KEY, MODELS_SEC, MAX_MODEL_BYTES, MAX_NAME] = ["credentials", "models", 1024, 200];
const STR_KEYS = ["apiKey", "accessToken", "refreshToken", "accountId", "serviceAccount"] as const;
const AUTH_META_KEY = "_auth";
const BAD_HDRS = new Set(["authorization", "x-api-key", "api-key"]);
const BAD_CFG = new Set([
  "apiKey",
  "accessToken",
  "refreshToken",
  "serviceAccount",
  "private_key",
  AUTH_META_KEY,
]);
const ALLOWED_UPD = new Set([
  "name",
  "enabled",
  "defaultModel",
  "defaultEffort",
  "modelIds",
  "contextWindow",
  "temperature",
  "topP",
]);
const FORBIDDEN_UPD = new Set(
  "baseUrl base_url headers apiKey accessToken refreshToken serviceAccount private_key privateKey accountId expiresAt secret token authorization _auth".split(
    " ",
  ),
);
const EFFORTS = new Set<S>(["default", "off", "low", "medium", "high", "xhigh", "max"]);
const scope = (id: S) => `provider:${id}`;
const bad = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const jp = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();
const hasCtrl = (v: S) => {
  for (let i = 0; i < v.length; i += 1)
    if (v.charCodeAt(i) < 0x20 || v.charCodeAt(i) === 0x7f) return true;
  return false;
};
function cleanModelId(v: unknown, field: S): S {
  const t = typeof v === "string" ? v.trim() : "";
  if (!t || Buffer.byteLength(t, "utf8") > MAX_MODEL_BYTES || hasCtrl(t))
    throw bad(
      `${field} must be a non-empty string (<= ${MAX_MODEL_BYTES} bytes) with no control characters.`,
    );
  return t;
}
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
function applyConfigPatch(base: R<Rec>, patch: UpdateProviderConfigInput): Rec {
  const cfg: Rec = { ...base };
  if (patch.defaultModel !== undefined) {
    if (patch.defaultModel === null) delete cfg.defaultModel;
    else cfg.defaultModel = cleanModelId(patch.defaultModel, "defaultModel");
  }
  if (patch.defaultEffort !== undefined) {
    if (patch.defaultEffort === null) delete cfg.defaultEffort;
    else if (typeof patch.defaultEffort === "string" && EFFORTS.has(patch.defaultEffort))
      cfg.defaultEffort = patch.defaultEffort;
    else throw bad(`Invalid defaultEffort "${String(patch.defaultEffort)}".`);
  }
  if (patch.modelIds !== undefined) {
    if (!Array.isArray(patch.modelIds)) throw bad("modelIds must be an array of strings.");
    const cleaned: S[] = [];
    for (const item of patch.modelIds) {
      const m = cleanModelId(item, "modelIds[]");
      if (!cleaned.includes(m)) cleaned.push(m);
    }
    if (cleaned.length) cfg.modelIds = cleaned;
    else delete cfg.modelIds;
  }
  if (patch.contextWindow !== undefined) {
    if (patch.contextWindow === null) delete cfg.contextWindow;
    else if (
      typeof patch.contextWindow === "number" &&
      Number.isInteger(patch.contextWindow) &&
      patch.contextWindow > 0
    )
      cfg.contextWindow = patch.contextWindow;
    else throw bad("contextWindow must be a positive integer or null.");
  }
  if (patch.temperature !== undefined) {
    if (patch.temperature === null) delete cfg.temperature;
    else if (
      typeof patch.temperature === "number" &&
      Number.isFinite(patch.temperature) &&
      patch.temperature >= 0 &&
      patch.temperature <= 2
    )
      cfg.temperature = patch.temperature;
    else throw bad("temperature must be a finite number in [0, 2] or null.");
  }
  if (patch.topP !== undefined) {
    if (patch.topP === null) delete cfg.topP;
    else if (
      typeof patch.topP === "number" &&
      Number.isFinite(patch.topP) &&
      patch.topP > 0 &&
      patch.topP <= 1
    )
      cfg.topP = patch.topP;
    else throw bad("topP must be a finite number in (0, 1] or null.");
  }
  return cfg;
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
  const readModelsSettings = async (): P<Rec> => {
    const [r] = await sql`SELECT value FROM thermite_settings WHERE section=${MODELS_SEC}`;
    const v = r ? jp<unknown>(r.value) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Rec) } : {};
  };
  const getWorkspaceDefaultProviderId = async (): P<S | null> => {
    const cur = (await readModelsSettings()).defaultProviderId;
    return typeof cur === "string" && cur.trim() ? cur.trim() : null;
  };
  const setWorkspaceDefaultProviderId = async (providerId: S | null): P<S | null> => {
    let nextId: S | null = null;
    if (providerId !== null) {
      nextId = typeof providerId === "string" ? providerId.trim() : "";
      if (!nextId) throw bad("providerId must be a non-empty string or null.");
      const prov = await getProvider(nextId);
      if (!prov) throw new ThermiteError("NOT_FOUND", `Provider "${nextId}" not found.`);
      if (!prov.enabled)
        throw bad(`Provider "${nextId}" is disabled and cannot be workspace default.`);
    }
    const nextVal = JSON.stringify({ ...(await readModelsSettings()), defaultProviderId: nextId });
    await sql`INSERT INTO thermite_settings (section,value,updated_at) VALUES (${MODELS_SEC},${nextVal}::jsonb,NOW()) ON CONFLICT (section) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`;
    return nextId;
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
  const updateProviderConfig = async (
    id: S,
    patch: UpdateProviderConfigInput,
  ): P<ProviderRecord> => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch))
      throw bad("Invalid provider config update payload.");
    for (const k of Object.keys(patch)) {
      if (FORBIDDEN_UPD.has(k)) throw bad(`Field "${k}" cannot be updated via provider config.`);
      if (!ALLOWED_UPD.has(k)) throw bad(`Unknown field "${k}" in provider config update.`);
    }
    let nextName: S | undefined;
    if (patch.name !== undefined) {
      const t = typeof patch.name === "string" ? patch.name.trim() : "";
      if (!t || t.length > MAX_NAME || hasCtrl(t)) throw bad(`name must be 1..${MAX_NAME} chars.`);
      nextName = t;
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean")
      throw bad("enabled must be a boolean.");
    const existing = await getProvider(id);
    if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    const existingAuth = parseProviderAuthMeta(existing.config[AUTH_META_KEY]);
    const baseCfg: Rec = { ...existing.config };
    delete baseCfg[AUTH_META_KEY];
    const patchedCfg = applyConfigPatch(baseCfg, patch);
    if (existingAuth) patchedCfg[AUTH_META_KEY] = existingAuth;
    const cj = JSON.stringify(patchedCfg);
    const [finalName, finalEn] = [nextName ?? existing.name, patch.enabled ?? existing.enabled];
    await sql`UPDATE thermite_providers SET name=${finalName},enabled=${finalEn},config=${cj}::jsonb,updated_at=NOW() WHERE id=${id}`;
    const updated = await getProvider(id);
    if (!updated) throw new ThermiteError("INTERNAL", `Failed to load provider "${id}".`);
    return updated;
  };
  const updateProviderBaseUrl = async (id: S, rawUrl: S): P<ProviderRecord> => {
    const existing = await getProvider(id);
    if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
    const entry = C.getProviderCatalogEntry(existing.kind);
    const lan = existing.authKind === "local_http";
    let nextBaseUrl: S | null;
    if (!trimmed) {
      if (entry?.connect === "url") throw bad(`Provider "${existing.kind}" requires a baseUrl.`);
      nextBaseUrl = entry?.baseUrl
        ? C.normalizeProviderBaseUrl(entry.baseUrl, { allowHttpLan: lan })
        : null;
    } else {
      nextBaseUrl = C.normalizeProviderBaseUrl(trimmed, { allowHttpLan: lan });
    }
    await sql`UPDATE thermite_providers SET base_url=${nextBaseUrl},updated_at=NOW() WHERE id=${id}`;
    const updated = await getProvider(id);
    if (!updated) throw new ThermiteError("INTERNAL", `Failed to load provider "${id}".`);
    return updated;
  };
  const removeProvider = async (id: S): P<void> => {
    if (!(await sql`DELETE FROM thermite_providers WHERE id=${id} RETURNING id`).length)
      throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    await secrets.set(scope(id), CRED_KEY, null);
    await sql`DELETE FROM thermite_secrets WHERE scope=${scope(id)}`;
    if ((await getWorkspaceDefaultProviderId()) === id) await setWorkspaceDefaultProviderId(null);
  };
  const resolveCredentials = async (id: S) => {
    await mustExist(id);
    return load(id);
  };
  const recordAuthState = async (id: S, meta: ProviderAuthMeta | null): P<ProviderRecord> => {
    const existing = await getProvider(id);
    if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    const cfg: Rec = { ...existing.config };
    if (meta === null) delete cfg[AUTH_META_KEY];
    else {
      const validated = parseProviderAuthMeta(meta);
      if (!validated) throw bad("Invalid provider auth metadata.");
      cfg[AUTH_META_KEY] = validated;
    }
    await sql`UPDATE thermite_providers SET config=${JSON.stringify(cfg)}::jsonb,updated_at=NOW() WHERE id=${id}`;
    const updated = await getProvider(id);
    if (!updated) throw new ThermiteError("INTERNAL", `Failed to load provider "${id}".`);
    return updated;
  };
  const updateCredentials = async (
    id: S,
    next: R<Rec>,
    opts?: UpdateCredentialsOptions,
  ): P<ProviderCredentials> => {
    const existing = await getProvider(id);
    if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${id}" not found.`);
    const merged: Record<S, S | number> = opts?.replace ? {} : { ...pickCreds(await load(id)) };
    for (const [k, v] of Object.entries(next)) if (v === null) delete merged[k];
    Object.assign(merged, pickCreds(next));
    if (existing.authKind === "service_account" && merged.serviceAccount !== undefined) {
      parseServiceAccount(String(merged.serviceAccount));
    }
    await save(id, merged);
    const clearAuth = opts?.clearAuthError ?? true;
    const prevAuth = parseProviderAuthMeta(existing.config[AUTH_META_KEY]);
    if (clearAuth && (prevAuth?.status === "reauth_required" || opts?.nowMs !== undefined)) {
      const tsIso = new Date(opts?.nowMs ?? Date.now()).toISOString();
      const nextCfg: Rec = {
        ...existing.config,
        [AUTH_META_KEY]: {
          status: "ok",
          checkedAt: tsIso,
          refreshedAt: tsIso,
        } satisfies ProviderAuthMeta,
      };
      await sql`UPDATE thermite_providers SET config=${JSON.stringify(nextCfg)}::jsonb,updated_at=NOW() WHERE id=${id}`;
    } else {
      await sql`UPDATE thermite_providers SET updated_at=NOW() WHERE id=${id}`;
    }
    return merged as ProviderCredentials;
  };
  const m1 = { connectProvider, listProviders, getProvider, removeProvider };
  const m2 = {
    resolveCredentials,
    updateCredentials,
    recordAuthState,
    updateProviderConfig,
    updateProviderBaseUrl,
  };
  return { ...m1, ...m2, getWorkspaceDefaultProviderId, setWorkspaceDefaultProviderId };
}
