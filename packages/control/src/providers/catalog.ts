import { readFileSync } from "node:fs";
import { THERMITE_VERSION } from "@thermite/core";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import type { AuthKind } from "@thermite/core/plugin";
import {
  formatOpenCodeGoUserAgent,
  isOpenCodeGoProvider,
  resolveOpenCodeGoModelsUrl,
} from "@thermite/core/providers";
import { z } from "zod";
import {
  assertNoRedirectResponse,
  assertSafeProviderUrl,
  createSafeProviderFetch,
  normalizeProviderBaseUrl,
  type ResolveProviderHost,
} from "./ssrf.ts";

export { normalizeProviderBaseUrl };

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
const f3 = {
  models: e(["list", "typed", "none"]).optional(),
  baseUrl: ou,
  keyPage: ou,
  steps: arr(s).optional(),
  docs: ou,
  hint: os,
};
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
  return {
    ...x,
    connect,
    authKind,
    apiShape,
    models: x.models ?? ("list" as const),
    ...sOpt,
    ...kOpt,
  };
});
const vPos = z.number().int().positive();
const reg = o({ version: vPos, providers: arr(ProviderCatalogEntrySchema).min(1) });
const uniqIds = (r: { providers: readonly { id: S }[] }) =>
  new Set(r.providers.map((p) => p.id)).size === r.providers.length;
export const ProviderRegistrySchema = reg.refine(uniqIds, "Duplicate provider id");
export type ProviderCatalogEntry = z.output<typeof ProviderCatalogEntrySchema>;
export type ProviderRegistry = z.output<typeof ProviderRegistrySchema>;
type Mi1 = { id: S; name?: S; contextWindow?: number };
export type ProviderModelInfo = R<
  Mi1 & { supportedEfforts?: readonly S[]; supportsReasoning?: boolean }
>;
type Ps1 = { kind?: S; authKind: AuthKind; apiShape: ProviderApiShape; baseUrl?: S };
export type ProviderProbeSpec = R<
  Ps1 & { headers?: R<Record<S, S>>; apiKey?: S; accessToken?: S; accountId?: S }
>;
type Pr1 = { ok: boolean; models: readonly ProviderModelInfo[]; latencyMs: number };
export type ProviderProbeResult = R<Pr1 & { status?: number; error?: S }>;
export type ProbeProviderModelsResult = R<{
  models: readonly ProviderModelInfo[];
  latencyMs: number;
}>;
type Po1 = { fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number };
export type ProbeOptions = R<Po1 & { resolveHost?: ResolveProviderHost; maxBodyBytes?: number }>;
const CODEX_CLIENT_VERSION = "0.173.0";
const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_MAX_PROBE_BODY_BYTES = 4 * 1024 * 1024;
const NON_LANG_TYPES = new Set(["embedding", "audio", "image", "tts", "whisper", "moderation"]);
const KNOWN_EFFORTS = new Set(["default", "off", "low", "medium", "high", "xhigh", "max"]);
const str = (v: unknown) => (typeof v === "string" ? v : "");
function jwtClaims(token?: S): Rec | null {
  const part = token?.split(".")[1];
  if (!part) return null;
  try {
    const p = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return p && typeof p === "object" ? (p as Rec) : null;
  } catch {
    return null;
  }
}
const extractChatgptAccountId = (tok?: S): S => {
  const auth = jwtClaims(tok)?.[CHATGPT_AUTH_CLAIM];
  return auth && typeof auth === "object" ? str((auth as Rec).chatgpt_account_id) : "";
};
const extractGrokUserId = (tok?: S): S => {
  const c = jwtClaims(tok);
  return str(c?.sub) || str(c?.user_id) || str(c?.userid);
};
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
function parseEfforts(v: unknown): S[] {
  if (!Array.isArray(v)) return [];
  const out: S[] = [];
  for (const x of v) {
    const raw =
      typeof x === "string"
        ? x
        : x && typeof x === "object"
          ? str((x as Rec).effort) || str((x as Rec).level) || str((x as Rec).id)
          : "";
    const norm = raw.trim().toLowerCase();
    if (KNOWN_EFFORTS.has(norm) && !out.includes(norm)) out.push(norm);
  }
  return out;
}
function parseReasoning(
  m: Rec,
  efforts: readonly S[],
  capReasoning: Rec | boolean | null,
): boolean | undefined {
  for (const k of ["supportsReasoning", "supports_reasoning", "reasoning"] as const)
    if (typeof m[k] === "boolean") return m[k];
  if (typeof capReasoning === "boolean") return capReasoning;
  if (typeof capReasoning?.supported === "boolean") return capReasoning.supported;
  if (efforts.length) return true;
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
  if (params.some((p) => p === "reasoning" || p === "include_reasoning")) return true;
  return Array.isArray(m.tags) && m.tags.includes("reasoning") ? true : undefined;
}
export function parseModels(body: unknown): ProviderModelInfo[] {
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
    const rawType = str(m.type).trim().toLowerCase();
    if (rawType && NON_LANG_TYPES.has(rawType)) continue;
    const arch =
      m.architecture && typeof m.architecture === "object" ? (m.architecture as Rec) : null;
    if (
      Array.isArray(arch?.output_modalities) &&
      !arch.output_modalities.some(
        (x) => typeof x === "string" && x.trim().toLowerCase() === "text",
      )
    )
      continue;
    const id = str(m.slug) || str(m.id) || str(m.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = str(m.display_name) || str(m.name);
    const limit = m.limit && typeof m.limit === "object" ? (m.limit as Rec) : null;
    const ctx = m.context_window ?? m.context_length ?? m.max_model_len ?? limit?.context;
    const cw = typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0 ? Math.trunc(ctx) : 0;
    const caps =
      m.capabilities && typeof m.capabilities === "object" ? (m.capabilities as Rec) : null;
    const capReasoning: Rec | boolean | null =
      typeof caps?.reasoning === "boolean"
        ? caps.reasoning
        : caps?.reasoning && typeof caps.reasoning === "object"
          ? (caps.reasoning as Rec)
          : null;
    const capReasoningObj = capReasoning && typeof capReasoning === "object" ? capReasoning : null;
    const mReasoning = m.reasoning && typeof m.reasoning === "object" ? (m.reasoning as Rec) : null;
    let efforts: S[] = [];
    for (const candidate of [
      m.supported_reasoning_levels,
      m.supportedEfforts,
      m.supported_efforts,
      m.reasoning_efforts,
      m.reasoningEfforts,
      mReasoning?.supported_efforts,
      m.reasoning_options,
      capReasoningObj?.effort,
      capReasoningObj?.supported_efforts,
    ]) {
      efforts = parseEfforts(candidate);
      if (efforts.length > 0) break;
    }
    const reasoning = parseReasoning(m, efforts, capReasoning);
    const info: ProviderModelInfo = {
      id,
      ...(label && label !== id ? { name: label } : {}),
      ...(cw ? { contextWindow: cw } : {}),
      ...(efforts.length ? { supportedEfforts: efforts } : {}),
      ...(reasoning !== undefined ? { supportsReasoning: reasoning } : {}),
    };
    const prio =
      typeof m.priority === "number" && Number.isFinite(m.priority)
        ? m.priority
        : Number.POSITIVE_INFINITY;
    ranked.push({ info, prio, idx });
  }
  ranked.sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.idx - b.idx));
  return ranked.map((x) => x.info);
}
function buildProbeRequest(spec: ProviderProbeSpec) {
  const headers: Record<S, S> = { accept: "application/json", ...spec.headers };
  const fb = spec.kind ? getProviderCatalogEntry(spec.kind)?.baseUrl : undefined;
  const allowHttpLan = spec.authKind === "local_http";
  const base = assertSafeProviderUrl(spec.baseUrl ?? fb ?? "", allowHttpLan);
  const tok = spec.accessToken ?? spec.apiKey;
  const isOpenCodeGo = isOpenCodeGoProvider({ kind: spec.kind });
  const openCodeModelsUrl = isOpenCodeGo ? resolveOpenCodeGoModelsUrl(base) : undefined;
  let url = openCodeModelsUrl ?? `${base}/models`;
  if (spec.apiShape === "anthropic_messages") {
    headers["anthropic-version"] ??= "2023-06-01";
    if (spec.apiKey) headers["x-api-key"] = spec.apiKey;
    else if (spec.accessToken) headers.authorization = `Bearer ${spec.accessToken}`;
    url = openCodeModelsUrl ?? (base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`);
  } else if (spec.authKind === "chatgpt_plan") {
    if (!url.includes("client_version="))
      url += `${url.includes("?") ? "&" : "?"}client_version=${CODEX_CLIENT_VERSION}`;
    if (tok) headers.authorization = `Bearer ${tok}`;
    const acct = spec.accountId?.trim() || extractChatgptAccountId(tok);
    if (acct) headers["chatgpt-account-id"] = acct;
  } else if (spec.authKind === "grok_plan") {
    if (tok) headers.authorization = `Bearer ${tok}`;
    const uid = spec.accountId?.trim() || extractGrokUserId(tok);
    if (uid) headers["x-userid"] = uid;
  } else if (tok) headers.authorization = `Bearer ${tok}`;
  if (isOpenCodeGo && !Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")) {
    headers["user-agent"] = formatOpenCodeGoUserAgent(THERMITE_VERSION);
  }
  return { url, headers, allowHttpLan };
}
async function readBoundedText(res: Response, maxBytes: number): Promise<S> {
  const cl = Number(res.headers.get("content-length"));
  const tooBig = () =>
    new ThermiteError("INTERNAL", `Provider response exceeded ${maxBytes} bytes.`);
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw tooBig();
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooBig();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}
async function runProbe(
  spec: ProviderProbeSpec,
  opts: ProbeOptions | undefined,
  requireDns: boolean,
) {
  const t0 = performance.now();
  const { url, headers, allowHttpLan } = buildProbeRequest(spec);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const s1 = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = opts?.signal && s1 ? AbortSignal.any([opts.signal, s1]) : (opts?.signal ?? s1);
  const rawFetch = opts?.fetch;
  const doFetch: typeof fetch =
    requireDns || opts?.resolveHost || !rawFetch
      ? createSafeProviderFetch({
          allowHttpLan,
          ...(rawFetch ? { fetch: rawFetch } : {}),
          ...(opts?.resolveHost ? { resolveHost: opts.resolveHost } : {}),
        })
      : async (input, init) =>
          assertNoRedirectResponse(await rawFetch(input, { ...init, redirect: "manual" }));
  const res = await doFetch(url, { method: "GET", headers, signal });
  const text = await readBoundedText(res, opts?.maxBodyBytes ?? DEFAULT_MAX_PROBE_BODY_BYTES);
  const latencyMs = Math.max(0, Math.round(performance.now() - t0));
  if (!res.ok) {
    const code = res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "INTERNAL";
    throw new ThermiteError(code, `HTTP ${res.status}: ${text.slice(0, 200)}`, {
      status: res.status,
      latencyMs,
    });
  }
  return {
    models: parseModels(text.trim() ? JSON.parse(text) : {}),
    latencyMs,
    status: res.status,
  };
}
export async function probeProviderModels(
  spec: ProviderProbeSpec,
  opts?: ProbeOptions,
): Promise<ProbeProviderModelsResult> {
  try {
    const { models, latencyMs } = await runProbe(spec, opts, true);
    return { models, latencyMs };
  } catch (err) {
    if (isThermiteError(err)) throw err;
    throw new ThermiteError("INTERNAL", err instanceof Error ? err.message : String(err));
  }
}
async function probeModels(
  spec: ProviderProbeSpec,
  opts?: ProbeOptions,
): Promise<ProviderProbeResult> {
  const t0 = performance.now();
  try {
    const { models, latencyMs, status } = await runProbe(spec, opts, false);
    return { ok: true, models, latencyMs, status };
  } catch (err) {
    const d =
      isThermiteError(err) && err.details && typeof err.details === "object"
        ? (err.details as Rec)
        : null;
    const status = typeof d?.status === "number" ? d.status : undefined;
    const latencyMs =
      typeof d?.latencyMs === "number"
        ? d.latencyMs
        : Math.max(0, Math.round(performance.now() - t0));
    return {
      ok: false,
      models: [],
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
      ...(status !== undefined ? { status } : {}),
    };
  }
}
export async function listProviderModels(spec: ProviderProbeSpec, opts?: ProbeOptions) {
  const r = await probeModels(spec, opts);
  const code = r.status === 401 || r.status === 403 ? "UNAUTHORIZED" : "INTERNAL";
  if (!r.ok) throw new ThermiteError(code, r.error ?? "Model list failed.");
  return [...r.models];
}
export const testProviderConnection = probeModels;
