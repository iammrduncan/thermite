import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import type { AuthKind } from "@thermite/core/plugin";
import { z } from "zod";

type R<T> = Readonly<T>;
type S = string;
type Rec = Record<S, unknown>;
const [s, os, ob] = [z.string().min(1), z.string().optional(), z.boolean().optional()];
const [ou, e, o, arr] = [z.string().url().optional(), z.enum, z.object, z.array];
const A1 = ["api_key", "gateway", "chatgpt_plan", "grok_plan"] as const;
const A2 = ["claude_subscription", "local_http", "service_account"] as const;
export const AuthKindSchema = e([...A1, ...A2]);
const S1 = ["openai_chat", "openai_responses", "anthropic_messages", "gateway", "plan"] as const;
export const ApiShapeSchema = e(S1);
export type ProviderApiShape = z.infer<typeof ApiShapeSchema>;
const Conn = e(["device", "key", "url", "service-account"]);
type ConnT = z.infer<typeof Conn>;
const Opt = o({ value: s, label: s });
const Field = o({ name: s, label: s, default: os, hint: os, options: arr(Opt).optional() });
const OA1 = { flow: e(["device", "pkce", "openrouter_pkce"]), preset: s.optional(), scope: os };
const OAuth = o({ ...OA1, authorizeUrl: ou, deviceCodeUrl: ou, tokenUrl: ou });
const CONN: Record<S, ConnT> = { "sign-in": "device", key: "key", cloud: "service-account" };
const AUTH = { device: "gateway", key: "api_key", url: "local_http" } as const;
const f1 = { id: s, name: s, about: s, group: s, connect: Conn.optional() };
const f2 = { order: z.number().int().optional(), signIn: ob, keyless: ob };
const f3 = { models: e(["list", "typed", "none"]).optional(), baseUrl: ou, keyPage: ou, hint: os };
const f4 = { fields: arr(Field).optional(), authKind: AuthKindSchema.optional() };
const f5 = {
  apiShape: ApiShapeSchema.optional(),
  defaultModels: arr(s).optional(),
  modelsDev: z.union([s, arr(s)]).optional(),
};
const raw = z.looseObject({ ...f1, ...f2, ...f3, ...f4, ...f5, oauth: OAuth.optional() });
export const ProviderCatalogEntrySchema = raw.transform((x) => {
  const local = x.group === "local" || x.group === "custom";
  const connect: ConnT = x.connect ?? CONN[x.group] ?? (local ? "url" : "key");
  const authKind: AuthKind =
    x.authKind ?? (connect === "service-account" ? "service_account" : AUTH[connect]);
  const signIn = x.signIn ?? (x.oauth ? true : undefined);
  const keyless = x.keyless ?? (authKind === "local_http" ? true : undefined);
  const apiShape = x.apiShape ?? ("openai_chat" as ProviderApiShape);
  const sOpt = signIn !== undefined ? { signIn } : {};
  const kOpt = keyless !== undefined ? { keyless } : {};
  const models = x.models ?? ("list" as const);
  return { ...x, connect, authKind, apiShape, models, ...sOpt, ...kOpt };
});
const vPos = z.number().int().positive();
const reg = o({ version: vPos, providers: arr(ProviderCatalogEntrySchema).min(1) });
const uniqIds = (r: { providers: readonly { id: S }[] }) =>
  new Set(r.providers.map((p) => p.id)).size === r.providers.length;
export const ProviderRegistrySchema = reg.refine(uniqIds, "Duplicate provider id");
export type ProviderCatalogEntry = z.output<typeof ProviderCatalogEntrySchema>;
export type ProviderRegistry = z.output<typeof ProviderRegistrySchema>;
export type ProviderModelInfo = R<{ id: S; name?: S; contextWindow?: number }>;
type Ps1 = { kind?: S; authKind: AuthKind; apiShape: ProviderApiShape; baseUrl?: S };
export type ProviderProbeSpec = R<
  Ps1 & { headers?: R<Record<S, S>>; apiKey?: S; accessToken?: S; accountId?: S }
>;
type Pr1 = { ok: boolean; models: readonly ProviderModelInfo[]; latencyMs: number };
export type ProviderProbeResult = R<Pr1 & { status?: number; error?: S }>;
export type ProbeOptions = R<{ fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number }>;
const LOOP4 = /^127(?:\.\d{1,3}){3}$/;
const CODEX_CLIENT_VERSION = "0.173.0";
const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";
const bad = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const isLoop = (h: S) => ["localhost", "::1", "[::1]"].includes(h.toLowerCase()) || LOOP4.test(h);
const str = (v: unknown) => (typeof v === "string" ? v : "");
function extractChatgptAccountId(token?: S): S {
  const part = token?.split(".")[1];
  if (!part) return "";
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Rec;
    const auth = claims[CHATGPT_AUTH_CLAIM];
    return auth && typeof auth === "object" ? str((auth as Rec).chatgpt_account_id) : "";
  } catch {
    return "";
  }
}
let cached: readonly ProviderCatalogEntry[] | null = null;
export function loadProviderCatalog(): readonly ProviderCatalogEntry[] {
  if (!cached) {
    const json = readFileSync(new URL("./providers-registry.json", import.meta.url), "utf8");
    const { providers } = ProviderRegistrySchema.parse(JSON.parse(json));
    cached = Object.freeze(providers.map((p, i) => ({ ...p, order: p.order ?? i + 1 })));
  }
  return cached;
}
export const getProviderCatalogEntry = (id: S) => loadProviderCatalog().find((p) => p.id === id);
export function normalizeProviderBaseUrl(rawUrl: S, opts?: R<{ allowHttpLan?: boolean }>): S {
  const t = rawUrl.trim();
  const u = t ? URL.parse(t) : null;
  if (!u) throw bad(`Invalid provider baseUrl "${t}".`);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw bad(`Bad scheme "${u.protocol}".`);
  if (u.username || u.password) throw bad("Provider baseUrl must not include credentials.");
  if (u.protocol === "http:" && !opts?.allowHttpLan && !isLoop(u.hostname))
    throw bad("Plain HTTP baseUrl requires allowHttpLan or loopback.");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}
function parseModels(body: unknown): ProviderModelInfo[] {
  const r = body && typeof body === "object" ? (body as Rec) : null;
  const rows = Array.isArray(body) ? body : ((r?.data ?? r?.models) as unknown[]);
  if (!Array.isArray(rows)) return [];
  const ranked: Array<{ info: ProviderModelInfo; prio: number; idx: number }> = [];
  const seen = new Set<S>();
  for (let idx = 0; idx < rows.length; idx += 1) {
    const item = rows[idx];
    if (!item || typeof item !== "object") continue;
    const m = item as Rec;
    if (m.visibility === "hide" || m.supported_in_api === false) continue;
    const id = str(m.slug) || str(m.id) || str(m.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = str(m.display_name) || str(m.name);
    const ctx = m.context_window ?? m.context_length ?? m.max_model_len;
    const cw = typeof ctx === "number" && Number.isFinite(ctx) ? ctx : 0;
    const nOpt = label && label !== id ? { name: label } : {};
    const prio =
      typeof m.priority === "number" && Number.isFinite(m.priority)
        ? m.priority
        : Number.POSITIVE_INFINITY;
    ranked.push({ info: { id, ...nOpt, ...(cw && { contextWindow: cw }) }, prio, idx });
  }
  ranked.sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.idx - b.idx));
  return ranked.map((x) => x.info);
}
async function probeModels(spec: ProviderProbeSpec, opts?: ProbeOptions) {
  const t0 = performance.now();
  const ms = () => Math.max(0, Math.round(performance.now() - t0));
  const fail = (error: S, status?: number, latencyMs = ms()): ProviderProbeResult => {
    const base = { ok: false, models: [] as ProviderModelInfo[], latencyMs, error };
    return status ? { ...base, status } : base;
  };
  try {
    const headers: Record<S, S> = { accept: "application/json", ...spec.headers };
    const fb = spec.kind ? getProviderCatalogEntry(spec.kind)?.baseUrl : undefined;
    const lan = spec.authKind === "local_http";
    const base = normalizeProviderBaseUrl(spec.baseUrl ?? fb ?? "", { allowHttpLan: lan });
    const tok = spec.accessToken ?? spec.apiKey;
    let url = `${base}/models`;
    if (spec.apiShape === "anthropic_messages") {
      headers["anthropic-version"] ??= "2023-06-01";
      if (spec.apiKey) headers["x-api-key"] = spec.apiKey;
      else if (spec.accessToken) headers.authorization = `Bearer ${spec.accessToken}`;
      url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
    } else if (spec.authKind === "chatgpt_plan") {
      if (!url.includes("client_version=")) {
        url += `${url.includes("?") ? "&" : "?"}client_version=${CODEX_CLIENT_VERSION}`;
      }
      if (tok) headers.authorization = `Bearer ${tok}`;
      const acct = spec.accountId?.trim() || extractChatgptAccountId(tok);
      if (acct) headers["chatgpt-account-id"] = acct;
    } else if (tok) headers.authorization = `Bearer ${tok}`;
    const s1 = opts?.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
    const signal = opts?.signal && s1 ? AbortSignal.any([opts.signal, s1]) : (opts?.signal ?? s1);
    const init = { method: "GET", headers, signal };
    const res = await (opts?.fetch ?? globalThis.fetch)(url, init);
    const [latencyMs, text] = [ms(), await res.text()];
    if (!res.ok) return fail(`HTTP ${res.status}: ${text.slice(0, 200)}`, res.status, latencyMs);
    const models = parseModels(text.trim() ? JSON.parse(text) : {});
    return { ok: true, models, latencyMs, status: res.status };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
export async function listProviderModels(spec: ProviderProbeSpec, opts?: ProbeOptions) {
  const r = await probeModels(spec, opts);
  const code = r.status === 401 || r.status === 403 ? "UNAUTHORIZED" : "INTERNAL";
  if (!r.ok) throw new ThermiteError(code, r.error ?? "Model list failed.");
  return [...r.models];
}
export const testProviderConnection = probeModels;
