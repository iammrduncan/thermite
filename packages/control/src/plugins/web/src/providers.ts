import { createHash } from "node:crypto";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { isValidSafeHttpsUrl } from "@thermite/core/net";
import { assertSafeProviderUrl, verifySafeProviderHost } from "../../../providers/ssrf.ts";
import type { ResolveHost } from "../../../walls/ssrf.ts";
import {
  DEFAULT_FETCH_MAX_CHARS,
  DEFAULT_MAX_BODY_BYTES,
  getWebProviderSpec,
  MAX_FETCH_MAX_CHARS,
  WEB_DATA_NOTICE,
  type WebHealthStatus,
  type WebProviderId,
  type WebProviderSpec,
} from "./catalog.ts";
import {
  assertSafeTargetUrl,
  directFetchMarkdown,
  domainMatchesPattern,
  intersectAllowDomainTiers,
  normalizeDomainPatterns,
  readBoundedResponseText,
  redactWebSecrets,
} from "./direct-fetch.ts";
import type { WebProviderRecord, WebSettingsRecord, WebStore } from "./store.ts";

export type WebSearchHit = Readonly<{
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  score?: number;
}>;

export type WebFallbackAttempt = Readonly<{
  providerId: WebProviderId;
  error: string;
  status?: number;
}>;

export type WebSearchInput = Readonly<{
  query: string;
  count?: number;
  domains?: readonly string[];
  excludeDomains?: readonly string[];
  recency?: "day" | "week" | "month" | "year";
  topic?: "general" | "news" | "academic";
  provider?: WebProviderId;
}>;

export type WebSearchOutput = Readonly<{
  notice: string;
  query: string;
  providerUsed: WebProviderId;
  fallbackAttempts: readonly WebFallbackAttempt[];
  results: readonly WebSearchHit[];
}>;

export type WebFetchInput = Readonly<{
  url: string;
  maxChars?: number;
  format?: "markdown" | "text";
  onlyMainContent?: boolean;
  provider?: WebProviderId;
  allowDomains?: readonly string[];
  allowDomainTiers?: readonly (readonly string[] | undefined)[];
  blockDomains?: readonly string[];
}>;

export type WebFetchOutput = Readonly<{
  notice: string;
  url: string;
  finalUrl: string;
  title: string;
  providerUsed: WebProviderId;
  contentType: string;
  truncated: boolean;
  sha256: string;
  markdown: string;
  fallbackAttempts: readonly WebFallbackAttempt[];
}>;

export type WebDeepResearchOutput = Readonly<{
  providerUsed: WebProviderId;
  synthesis: string;
  sources: readonly WebSearchHit[];
}>;

export type WebProviderTestResult = Readonly<{
  ok: boolean;
  providerId: WebProviderId;
  latencyMs: number;
  health: WebHealthStatus;
  detail: string;
  previewTitle?: string;
  previewUrl?: string;
}>;

export type WebProviderRuntimeDeps = Readonly<{
  store: WebStore;
  getSecret: (key: string) => Promise<string | null>;
  isOfflineMode: () => Promise<boolean> | boolean;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  now?: () => number;
}>;

type AdapterCallContext = Readonly<{
  spec: WebProviderSpec;
  baseUrl: string;
  fetchBaseUrl: string;
  secret: string | null;
  options: Readonly<Record<string, unknown>>;
  timeoutMs: number;
  maxBodyBytes: number;
  baseFetch: typeof fetch;
  resolveHost?: ResolveHost;
  now: () => number;
  signal?: AbortSignal;
}>;

type ProviderAdapter = Readonly<{
  search?: (ctx: AdapterCallContext, input: WebSearchInput) => Promise<readonly WebSearchHit[]>;
  fetch?: (
    ctx: AdapterCallContext,
    input: WebFetchInput,
    safeTargetUrl: string,
  ) => Promise<
    Readonly<{ title: string; finalUrl: string; contentType: string; markdown: string }>
  >;
  deepResearch?: (
    ctx: AdapterCallContext,
    question: string,
    maxSources: number,
  ) => Promise<WebDeepResearchOutput>;
  test?: (
    ctx: AdapterCallContext,
    opts?: Readonly<{ query?: string; url?: string }>,
  ) => Promise<Readonly<{ detail: string; previewTitle?: string; previewUrl?: string }>>;
}>;

export const OFFLINE_MODE_ERROR_CODE = "OFFLINE_MODE" as const;
const MAX_API_JSON_BYTES = 1024 * 1024; // 1 MiB for search/extract API envelopes
const MAX_SEARCH_COUNT = 20;

export function providerSecretKey(providerId: WebProviderId): string {
  return `provider:${providerId}`;
}

export function offlineModeError(): ThermiteError {
  return new ThermiteError(
    "FORBIDDEN",
    "OFFLINE_MODE: Outbound web search and fetch are disabled while settings.offlineMode is active.",
    { reason: OFFLINE_MODE_ERROR_CODE },
  );
}

const AUTH_HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_AUTH_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-connection",
  "content-type",
  "accept",
]);

function isValidAuthHeaderName(name: string): boolean {
  return AUTH_HEADER_NAME_RE.test(name) && !FORBIDDEN_AUTH_HEADER_NAMES.has(name.toLowerCase());
}

/**
 * Validates provider-specific `options` supplied to `POST /providers/:providerId/configure`.
 * Enforces strict header-name syntax on `authHeaderName` and full endpoint SSRF validation on
 * `fetchBaseUrl` (when overridden).
 */
export async function validateWebProviderOptions(
  spec: WebProviderSpec,
  rawOptions: Readonly<Record<string, unknown>>,
  resolveHost?: ResolveHost,
): Promise<Record<string, unknown>> {
  const next: Record<string, unknown> = { ...rawOptions };

  if ("authHeaderName" in next) {
    const rawHeader = next.authHeaderName;
    if (rawHeader === null || rawHeader === undefined || rawHeader === "") {
      delete next.authHeaderName;
    } else if (typeof rawHeader !== "string") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "options.authHeaderName must be a valid HTTP header name string.",
      );
    } else {
      const trimmed = rawHeader.trim();
      if (!isValidAuthHeaderName(trimmed)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid options.authHeaderName "${trimmed.slice(0, 64)}" (must be an ASCII header token and not a reserved framing header).`,
        );
      }
      next.authHeaderName = trimmed;
    }
  }

  if ("fetchBaseUrl" in next) {
    const rawFetchUrl = next.fetchBaseUrl;
    if (rawFetchUrl === null || rawFetchUrl === undefined || rawFetchUrl === "") {
      delete next.fetchBaseUrl;
    } else if (typeof rawFetchUrl !== "string") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "options.fetchBaseUrl must be a valid endpoint URL string.",
      );
    } else {
      const trimmed = rawFetchUrl.trim();
      if (!trimmed) {
        delete next.fetchBaseUrl;
      } else {
        next.fetchBaseUrl = await validateProviderEndpointUrl(spec, trimmed, resolveHost, true);
      }
    }
  }

  return next;
}

/**
 * Validates a provider endpoint URL:
 * - Cloud providers require public HTTPS (rejects HTTP, loopback, RFC1918, metadata IPs — even when
 *   `skipDns = true` during `/configure`!).
 * - Self-hosted providers (`firecrawl-local`, `searxng`) permit loopback/LAN HTTP(S) while still
 *   blocking link-local cloud metadata / unspecified IPs (`0.0.0.0`, `fd00:ec2::254`, etc.).
 */
export async function validateProviderEndpointUrl(
  spec: WebProviderSpec,
  rawUrl: string,
  resolveHost?: ResolveHost,
  skipDns = false,
): Promise<string> {
  const safeUrl = assertSafeProviderUrl(rawUrl, spec.allowHttpLan);
  const parsed = URL.parse(safeUrl);
  if (!parsed) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid baseUrl for provider "${spec.id}".`);
  }
  if (!spec.allowHttpLan) {
    if (parsed.protocol !== "https:" || !isValidSafeHttpsUrl(safeUrl)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Cloud web provider "${spec.id}" requires a public HTTPS endpoint URL.`,
      );
    }
    if (!skipDns) {
      await assertSafeTargetUrl(safeUrl, { resolveHost });
    }
  } else if (!skipDns) {
    const dnsCheck = await verifySafeProviderHost(safeUrl, resolveHost);
    if (!dnsCheck.ok) {
      throw new ThermiteError("INTERNAL", dnsCheck.error);
    }
  }
  return safeUrl;
}

function buildSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const tSig = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, tSig]) : tSig;
}

function buildAuthHeaders(
  spec: WebProviderSpec,
  secret: string | null,
  options?: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!secret) return headers;
  const candidateHeader =
    typeof options?.authHeaderName === "string" ? options.authHeaderName.trim() : "";
  const customHeader =
    candidateHeader && isValidAuthHeaderName(candidateHeader) ? candidateHeader : spec.authHeader;
  if (!customHeader) return headers;
  if (spec.authScheme === "Bearer") {
    headers[customHeader] = `Bearer ${secret}`;
  } else if (spec.authScheme === "Bot") {
    headers[customHeader] = `Bot ${secret}`;
  } else {
    headers[customHeader] = secret;
  }
  return headers;
}

function joinEndpoint(base: string, path: string): string {
  const cleanBase = base.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

async function callProviderHttp(
  ctx: AdapterCallContext,
  targetUrl: string,
  init: Readonly<{
    method: "GET" | "POST";
    headers?: Readonly<Record<string, string>>;
    body?: string;
  }>,
): Promise<Readonly<{ status: number; contentType: string; text: string }>> {
  const safeEndpoint = await validateProviderEndpointUrl(
    ctx.spec,
    targetUrl,
    ctx.resolveHost,
    false,
  );
  const sig = buildSignal(ctx.timeoutMs, ctx.signal);
  let res: Response;
  try {
    res = await ctx.baseFetch(safeEndpoint, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "manual",
      signal: sig,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError("INTERNAL", redactWebSecrets(rawMsg, [ctx.secret]), {
      providerId: ctx.spec.id,
      retryable: true,
    });
  }

  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      "FORBIDDEN",
      `Blocked redirect response (${res.status || "opaque"}) from provider "${ctx.spec.id}".`,
      { providerId: ctx.spec.id, status: res.status },
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  const { text } = await readBoundedResponseText(res, MAX_API_JSON_BYTES, sig);
  if (!res.ok) {
    const detail = redactWebSecrets(text.slice(0, 300), [ctx.secret]).trim();
    throw new ThermiteError(
      "INTERNAL",
      `Provider "${ctx.spec.id}" returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      {
        providerId: ctx.spec.id,
        status: res.status,
        retryable: res.status === 408 || res.status === 429 || res.status >= 500,
      },
    );
  }
  return { status: res.status, contentType, text };
}

function parseJsonSafe(raw: string, providerId: WebProviderId, secret: string | null): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ThermiteError(
      "INTERNAL",
      `Provider "${providerId}" returned malformed JSON: ${redactWebSecrets(raw.slice(0, 120), [secret])}`,
      { providerId, retryable: true },
    );
  }
}

function asRec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function normalizeHits(
  items: readonly unknown[],
  count: number,
  secret: string | null,
  mapper?: (rec: Record<string, unknown>) => WebSearchHit | null,
): readonly WebSearchHit[] {
  const out: WebSearchHit[] = [];
  for (const raw of items) {
    const rec = asRec(raw);
    if (!rec) continue;
    let hit: WebSearchHit | null;
    if (mapper) {
      hit = mapper(rec);
    } else {
      const title = asStr(rec.title ?? rec.name);
      const url = asStr(rec.url ?? rec.link);
      const snippet = asStr(
        rec.snippet ??
          rec.description ??
          rec.content ??
          rec.text ??
          (Array.isArray(rec.highlights)
            ? rec.highlights.filter((x): x is string => typeof x === "string").join(" ... ")
            : Array.isArray(rec.excerpts)
              ? rec.excerpts.filter((x): x is string => typeof x === "string").join(" ... ")
              : Array.isArray(rec.snippets)
                ? rec.snippets.filter((x): x is string => typeof x === "string").join(" ... ")
                : ""),
      );
      const publishedAt = asStr(
        rec.publishedAt ??
          rec.published_date ??
          rec.publishedDate ??
          rec.date ??
          rec.published ??
          rec.age,
      );
      const score = asNum(rec.score ?? rec.relevance_score);
      hit =
        title || url || snippet
          ? {
              title,
              url,
              snippet,
              ...(publishedAt ? { publishedAt } : {}),
              ...(score !== undefined ? { score } : {}),
            }
          : null;
    }
    if (!hit) continue;
    out.push(
      Object.freeze({
        title: redactWebSecrets(hit.title, [secret]).slice(0, 300),
        url: redactWebSecrets(hit.url, [secret]).slice(0, 1024),
        snippet: redactWebSecrets(hit.snippet, [secret]).slice(0, 1200),
        ...(hit.publishedAt ? { publishedAt: hit.publishedAt.slice(0, 64) } : {}),
        ...(hit.score !== undefined ? { score: hit.score } : {}),
      }),
    );
    if (out.length >= count) break;
  }
  return Object.freeze(out);
}

function parseMcpStreamablePayload(
  rawText: string,
  contentType: string,
  providerId: WebProviderId,
  secret: string | null,
): Record<string, unknown> {
  if (
    contentType.toLowerCase().includes("text/event-stream") ||
    rawText.trimStart().startsWith("data:")
  ) {
    let lastObj: Record<string, unknown> | null = null;
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = asRec(JSON.parse(payload));
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          lastObj = parsed;
        }
      } catch {
        // Skip non-JSON SSE keepalive frames.
      }
    }
    if (lastObj) return lastObj;
  }
  const obj = asRec(parseJsonSafe(rawText, providerId, secret));
  if (!obj) {
    throw new ThermiteError("INTERNAL", `Provider "${providerId}" returned invalid MCP payload.`, {
      providerId,
      retryable: true,
    });
  }
  return obj;
}

function extractMcpToolPayload(
  envelope: Record<string, unknown>,
  providerId: WebProviderId,
  secret: string | null,
): Record<string, unknown> {
  if (envelope.error) {
    const errRec = asRec(envelope.error);
    const msg = redactWebSecrets(asStr(errRec?.message) || "MCP JSON-RPC error", [secret]);
    throw new ThermiteError("INTERNAL", `Provider "${providerId}" MCP error: ${msg}`, {
      providerId,
      retryable: true,
    });
  }
  const res = asRec(envelope.result) ?? envelope;
  const structured = asRec(res.structuredContent);
  if (structured) return structured;
  const content = Array.isArray(res.content) ? res.content : [];
  for (const item of content) {
    const rec = asRec(item);
    const txt = asStr(rec?.text);
    if (!txt) continue;
    if (txt.startsWith("{") || txt.startsWith("[")) {
      try {
        const parsed = JSON.parse(txt) as unknown;
        if (Array.isArray(parsed)) return { results: parsed };
        const parsedRec = asRec(parsed);
        if (parsedRec) return parsedRec;
      } catch {
        return { text: txt };
      }
    }
    return { text: txt };
  }
  return res;
}

// -----------------------------------------------------------------------------
// Shared Firecrawl v2 Adapter (`firecrawl` Cloud + `firecrawl-local` Sidecar)
// -----------------------------------------------------------------------------
function createFirecrawlV2Adapter(isLocal: boolean): ProviderAdapter {
  return {
    async search(ctx, input) {
      if (isLocal && ctx.options.enableSearch !== true) {
        throw new ThermiteError(
          "FORBIDDEN",
          "Firecrawl Local search is off by default (set enableSearch: true only if FIRECRAWL_CLOUD is enabled).",
          { providerId: ctx.spec.id },
        );
      }
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v2/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ query: input.query, limit: count }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const data = json?.data;
      const list = Array.isArray(data)
        ? data
        : Array.isArray(asRec(data)?.web)
          ? (asRec(data)?.web as unknown[])
          : Array.isArray(json?.results)
            ? (json?.results as unknown[])
            : [];
      return normalizeHits(list, count, ctx.secret, (rec) => {
        const title = asStr(rec.title ?? asRec(rec.metadata)?.title);
        const url = asStr(rec.url ?? asRec(rec.metadata)?.sourceURL);
        const snippet = asStr(rec.description ?? rec.snippet ?? rec.markdown).slice(0, 1200);
        return title || url || snippet ? { title, url, snippet } : null;
      });
    },
    async fetch(ctx, input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v2/scrape"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          url: safeTargetUrl,
          formats: ["markdown"],
          onlyMainContent: input.onlyMainContent !== false,
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const data = asRec(json?.data) ?? json;
      const meta = asRec(data?.metadata);
      const markdown = asStr(data?.markdown ?? data?.content);
      if (!markdown) {
        throw new ThermiteError(
          "INTERNAL",
          `Provider "${ctx.spec.id}" returned empty markdown for "${safeTargetUrl}".`,
          { providerId: ctx.spec.id, retryable: true },
        );
      }
      return {
        title: asStr(meta?.title) || safeTargetUrl,
        finalUrl: asStr(meta?.sourceURL ?? meta?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
    async test(ctx, opts) {
      if (isLocal) {
        const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/health"), {
          method: "GET",
          headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        });
        return {
          detail: `GET /health → ${res.status} OK (${ctx.baseUrl})`,
        };
      }
      const hits = await this.search?.(ctx, {
        query: opts?.query || "CUDA programming guide",
        count: 1,
      });
      return {
        detail: `POST /v2/search → 200 OK (${hits?.length ?? 0} result)`,
        ...(hits?.[0]?.title ? { previewTitle: hits[0].title } : {}),
        ...(hits?.[0]?.url ? { previewUrl: hits[0].url } : {}),
      };
    },
  };
}

function recencyToStartIso(recency: WebSearchInput["recency"], nowMs: number): string | undefined {
  if (!recency) return undefined;
  const days = recency === "day" ? 1 : recency === "week" ? 7 : recency === "month" ? 30 : 365;
  return new Date(nowMs - days * 86_400_000).toISOString();
}

function recencyToBraveFreshness(recency: WebSearchInput["recency"]): string | undefined {
  if (recency === "day") return "pd";
  if (recency === "week") return "pw";
  if (recency === "month") return "pm";
  if (recency === "year") return "py";
  return undefined;
}

// -----------------------------------------------------------------------------
// Table-Driven Registry of All 18 Backends
// -----------------------------------------------------------------------------
const ADAPTERS: Readonly<Record<WebProviderId, ProviderAdapter>> = {
  direct: {
    async fetch(ctx, input, safeTargetUrl) {
      const out = await directFetchMarkdown(safeTargetUrl, {
        baseFetch: ctx.baseFetch,
        resolveHost: ctx.resolveHost,
        timeoutMs: ctx.timeoutMs,
        maxBodyBytes: ctx.maxBodyBytes,
        maxChars: input.maxChars,
        format: input.format,
        onlyMainContent: input.onlyMainContent,
        allowDomains: input.allowDomains,
        allowDomainTiers: input.allowDomainTiers,
        blockDomains: input.blockDomains,
        signal: ctx.signal,
      });
      return {
        title: out.title,
        finalUrl: out.finalUrl,
        contentType: out.contentType,
        markdown: out.markdown,
      };
    },
    async test(ctx, opts) {
      if (opts?.url) {
        const out = await directFetchMarkdown(opts.url, {
          baseFetch: ctx.baseFetch,
          resolveHost: ctx.resolveHost,
          timeoutMs: ctx.timeoutMs,
          maxBodyBytes: ctx.maxBodyBytes,
          signal: ctx.signal,
        });
        return {
          detail: `Direct SSRF-safe Fetch → 200 OK (${out.bytesRead} B)`,
          previewTitle: out.title,
          previewUrl: out.finalUrl,
        };
      }
      return {
        detail: "Built-in Direct Fetch ready (DNS pre-flight SSRF guard active · <= 2 MiB)",
      };
    },
  },

  "parallel-free": {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, ctx.baseUrl, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "web_search_preview",
            arguments: {
              objective: input.query,
              search_queries: [input.query],
              max_results: count,
            },
          },
        }),
      });
      const env = parseMcpStreamablePayload(res.text, res.contentType, ctx.spec.id, ctx.secret);
      const data = extractMcpToolPayload(env, ctx.spec.id, ctx.secret);
      const list = Array.isArray(data.results) ? data.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, ctx.baseUrl, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "web_fetch",
            arguments: { urls: [safeTargetUrl] },
          },
        }),
      });
      const env = parseMcpStreamablePayload(res.text, res.contentType, ctx.spec.id, ctx.secret);
      const data = extractMcpToolPayload(env, ctx.spec.id, ctx.secret);
      const first = Array.isArray(data.results) ? asRec(data.results[0]) : data;
      const markdown = asStr(
        first?.full_content ??
          first?.markdown ??
          first?.content ??
          first?.text ??
          (Array.isArray(first?.excerpts)
            ? first.excerpts.filter((x): x is string => typeof x === "string").join("\n\n")
            : ""),
      );
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Parallel Free MCP returned empty fetch content.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
    async test(ctx) {
      const res = await callProviderHttp(ctx, ctx.baseUrl, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const env = parseMcpStreamablePayload(res.text, res.contentType, ctx.spec.id, ctx.secret);
      const result = asRec(env.result);
      const toolCount = Array.isArray(result?.tools) ? result.tools.length : 0;
      return {
        detail: `Streamable HTTP MCP OK (${toolCount} tools advertised at ${ctx.baseUrl})`,
      };
    },
  },

  keiro: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const useContent = ctx.options.searchMode === "content";
      const path = useContent ? "/api/v2/search/content" : "/api/v2/search/lite";
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, path), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          query: input.query,
          limit: count,
          zdr: ctx.options.zdr !== false,
          ...(input.domains?.length ? { include_domains: [...input.domains] } : {}),
          ...(input.excludeDomains?.length ? { exclude_domains: [...input.excludeDomains] } : {}),
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const data = asRec(json?.data);
      const list = Array.isArray(json?.results)
        ? json.results
        : Array.isArray(data?.results)
          ? data.results
          : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/api/v2/extract"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          urls: [safeTargetUrl],
          format: "markdown",
          zdr: ctx.options.zdr !== false,
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results)
        ? json.results
        : Array.isArray(asRec(json?.data)?.results)
          ? (asRec(json?.data)?.results as unknown[])
          : [];
      const first = asRec(list[0]) ?? asRec(json?.data) ?? json;
      const markdown = asStr(first?.markdown ?? first?.content ?? first?.text);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Keiro extract returned empty markdown.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
    async deepResearch(ctx, question, maxSources) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/api/v2/deep"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          query: question,
          max_sources: maxSources,
          zdr: ctx.options.zdr !== false,
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const data = asRec(json?.data) ?? json;
      const synthesis = redactWebSecrets(
        asStr(data?.report ?? data?.synthesis ?? data?.answer ?? data?.markdown ?? data?.summary),
        [ctx.secret],
      );
      const rawSources = Array.isArray(data?.sources)
        ? data.sources
        : Array.isArray(data?.citations)
          ? data.citations
          : Array.isArray(data?.results)
            ? data.results
            : [];
      return {
        providerUsed: "keiro",
        synthesis,
        sources: normalizeHits(rawSources, maxSources, ctx.secret),
      };
    },
  },

  exa: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const startPublishedDate = recencyToStartIso(input.recency, ctx.now());
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          query: input.query,
          numResults: count,
          type: "auto",
          contents: { highlights: true, text: { maxCharacters: 600 } },
          ...(input.domains?.length ? { includeDomains: [...input.domains] } : {}),
          ...(input.excludeDomains?.length ? { excludeDomains: [...input.excludeDomains] } : {}),
          ...(startPublishedDate ? { startPublishedDate } : {}),
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/contents"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ urls: [safeTargetUrl], text: true }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const first = Array.isArray(json?.results) ? asRec(json.results[0]) : null;
      const markdown = asStr(first?.text ?? first?.markdown);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Exa contents returned empty text.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  firecrawl: createFirecrawlV2Adapter(false),
  "firecrawl-local": createFirecrawlV2Adapter(true),

  tavily: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          query: input.query,
          max_results: count,
          ...(input.topic === "news" ? { topic: "news" } : { topic: "general" }),
          ...(input.domains?.length ? { include_domains: [...input.domains] } : {}),
          ...(input.excludeDomains?.length ? { exclude_domains: [...input.excludeDomains] } : {}),
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/extract"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ urls: [safeTargetUrl] }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const first = Array.isArray(json?.results) ? asRec(json.results[0]) : null;
      const markdown = asStr(first?.raw_content ?? first?.content ?? first?.markdown);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Tavily extract returned empty content.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  brave: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const u = new URL(joinEndpoint(ctx.baseUrl, "/res/v1/web/search"));
      u.searchParams.set("q", input.query);
      u.searchParams.set("count", String(count));
      const freshness = recencyToBraveFreshness(input.recency);
      if (freshness) u.searchParams.set("freshness", freshness);
      const res = await callProviderHttp(ctx, u.toString(), {
        method: "GET",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const web = asRec(json?.web);
      const list = Array.isArray(web?.results) ? web.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },

  perplexity: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          query: input.query,
          max_results: count,
          ...(input.domains?.length ? { search_domain_filter: [...input.domains] } : {}),
          ...(input.recency ? { search_recency_filter: input.recency } : {}),
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },

  parallel: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          objective: input.query,
          search_queries: [input.query],
          max_results: count,
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/extract"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ urls: [safeTargetUrl] }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const first = Array.isArray(json?.results) ? asRec(json.results[0]) : null;
      const markdown = asStr(
        first?.full_content ??
          first?.markdown ??
          (Array.isArray(first?.excerpts)
            ? first.excerpts.filter((x): x is string => typeof x === "string").join("\n\n")
            : ""),
      );
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Parallel AI extract returned empty content.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  jina: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const url = joinEndpoint(ctx.baseUrl, `/${encodeURIComponent(input.query)}`);
      const res = await callProviderHttp(ctx, url, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        },
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.results)
          ? json.results
          : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const readerUrl = `${ctx.fetchBaseUrl.replace(/\/+$/, "")}/${safeTargetUrl}`;
      const res = await callProviderHttp(ctx, readerUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        },
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const data = asRec(json?.data) ?? json;
      const markdown = asStr(data?.content ?? data?.markdown);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Jina reader returned empty markdown.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(data?.title) || safeTargetUrl,
        finalUrl: asStr(data?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  linkup: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({
          q: input.query,
          depth: "standard",
          outputType: "searchResults",
          ...(input.domains?.length ? { includeDomains: [...input.domains] } : {}),
          ...(input.excludeDomains?.length ? { excludeDomains: [...input.excludeDomains] } : {}),
        }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/fetch"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ url: safeTargetUrl, renderJs: true }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const markdown = asStr(json?.markdown ?? json?.content);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Linkup fetch returned empty markdown.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(json?.title) || safeTargetUrl,
        finalUrl: asStr(json?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  serper: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ q: input.query, num: count }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.organic) ? json.organic : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },

  serpapi: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const u = new URL(joinEndpoint(ctx.baseUrl, "/search.json"));
      u.searchParams.set(
        "engine",
        typeof ctx.options.engine === "string" ? ctx.options.engine : "google",
      );
      u.searchParams.set("q", input.query);
      u.searchParams.set("num", String(count));
      if (ctx.secret) u.searchParams.set("api_key", ctx.secret);
      const res = await callProviderHttp(ctx, u.toString(), { method: "GET" });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.organic_results) ? json.organic_results : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },

  you: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const u = new URL(joinEndpoint(ctx.baseUrl, "/search"));
      u.searchParams.set("query", input.query);
      u.searchParams.set("count", String(count));
      const res = await callProviderHttp(ctx, u.toString(), {
        method: "GET",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const resultsObj = asRec(json?.results);
      const list = Array.isArray(json?.hits)
        ? json.hits
        : Array.isArray(resultsObj?.web)
          ? resultsObj.web
          : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },

  kagi: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const u = new URL(joinEndpoint(ctx.baseUrl, "/api/v0/search"));
      u.searchParams.set("q", input.query);
      u.searchParams.set("limit", String(count));
      const res = await callProviderHttp(ctx, u.toString(), {
        method: "GET",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const rawData = Array.isArray(json?.data) ? json.data : [];
      const organic = rawData.filter((item) => {
        const rec = asRec(item);
        return rec && (rec.t === undefined || rec.t === 0);
      });
      return normalizeHits(organic, count, ctx.secret);
    },
  },

  valyu: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/search"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ query: input.query, max_num_results: count }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
    async fetch(ctx, _input, safeTargetUrl) {
      const res = await callProviderHttp(ctx, joinEndpoint(ctx.baseUrl, "/v1/contents"), {
        method: "POST",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
        body: JSON.stringify({ urls: [safeTargetUrl] }),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const first = Array.isArray(json?.results) ? asRec(json.results[0]) : null;
      const markdown = asStr(first?.content ?? first?.markdown);
      if (!markdown) {
        throw new ThermiteError("INTERNAL", "Valyu contents returned empty content.", {
          providerId: ctx.spec.id,
          retryable: true,
        });
      }
      return {
        title: asStr(first?.title) || safeTargetUrl,
        finalUrl: asStr(first?.url) || safeTargetUrl,
        contentType: "text/markdown",
        markdown,
      };
    },
  },

  searxng: {
    async search(ctx, input) {
      const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, input.count ?? 5));
      const u = new URL(joinEndpoint(ctx.baseUrl, "/search"));
      u.searchParams.set("q", input.query);
      u.searchParams.set("format", "json");
      const res = await callProviderHttp(ctx, u.toString(), {
        method: "GET",
        headers: buildAuthHeaders(ctx.spec, ctx.secret, ctx.options),
      });
      const json = asRec(parseJsonSafe(res.text, ctx.spec.id, ctx.secret));
      const list = Array.isArray(json?.results) ? json.results : [];
      return normalizeHits(list, count, ctx.secret);
    },
  },
};

function isProviderEnabledForSearch(
  spec: WebProviderSpec,
  rec: WebProviderRecord | undefined,
  settings: WebSettingsRecord,
): boolean {
  if (!spec.capabilities.includes("search")) return false;
  if (spec.id === "parallel-free") return settings.parallelFreeEnabled;
  if (!rec?.enabled) return false;
  if (spec.searchOptIn && rec.options.enableSearch !== true) return false;
  if (spec.requiresSecret && !rec.hasSecret) return false;
  return true;
}

function isProviderEnabledForFetch(
  spec: WebProviderSpec,
  rec: WebProviderRecord | undefined,
  settings: WebSettingsRecord,
): boolean {
  if (!spec.capabilities.includes("fetch")) return false;
  if (spec.id === "direct") return true;
  if (spec.id === "parallel-free") return settings.parallelFreeEnabled;
  if (!rec?.enabled) return false;
  if (spec.requiresSecret && !rec.hasSecret) return false;
  return true;
}

export function resolveActiveSearchChain(
  settings: WebSettingsRecord,
  recordsById: ReadonlyMap<WebProviderId, WebProviderRecord>,
  preferred?: WebProviderId,
): readonly WebProviderId[] {
  const ordered: WebProviderId[] = [];
  const pushIfReady = (id: WebProviderId) => {
    if (ordered.includes(id)) return;
    const spec = getWebProviderSpec(id);
    if (!spec) return;
    if (isProviderEnabledForSearch(spec, recordsById.get(id), settings)) {
      ordered.push(id);
    }
  };
  if (preferred) pushIfReady(preferred);
  for (const id of settings.searchOrder) pushIfReady(id);
  for (const rec of recordsById.values()) pushIfReady(rec.providerId);
  if (settings.parallelFreeEnabled) pushIfReady("parallel-free");
  return Object.freeze(ordered);
}

export function resolveActiveFetchChain(
  settings: WebSettingsRecord,
  recordsById: ReadonlyMap<WebProviderId, WebProviderRecord>,
  preferred?: WebProviderId,
): readonly WebProviderId[] {
  const ordered: WebProviderId[] = [];
  const pushIfReady = (id: WebProviderId) => {
    if (ordered.includes(id)) return;
    const spec = getWebProviderSpec(id);
    if (!spec) return;
    if (isProviderEnabledForFetch(spec, recordsById.get(id), settings)) {
      ordered.push(id);
    }
  };
  if (preferred) pushIfReady(preferred);
  // If firecrawl-local is enabled and not explicitly ordered after direct in settings, prioritize ahead of direct.
  const localRec = recordsById.get("firecrawl-local");
  if (localRec?.enabled && !settings.fetchOrder.includes("firecrawl-local")) {
    pushIfReady("firecrawl-local");
  }
  for (const id of settings.fetchOrder) pushIfReady(id);
  for (const rec of recordsById.values()) pushIfReady(rec.providerId);
  pushIfReady("direct");
  return Object.freeze(ordered);
}

function filterHitsByDomains(
  hits: readonly WebSearchHit[],
  allowDomainTiers: readonly (readonly string[] | undefined)[],
  blockDomains?: readonly string[],
): readonly WebSearchHit[] {
  const activeTiers = allowDomainTiers
    .map((t) => normalizeDomainPatterns(t))
    .filter((t) => t.length > 0);
  const blocked = normalizeDomainPatterns(blockDomains);
  if (activeTiers.length === 0 && blocked.length === 0) return hits;
  return hits.filter((hit) => {
    const parsed = URL.parse(hit.url);
    if (!parsed) return false;
    if (blocked.some((b) => domainMatchesPattern(parsed.hostname, b))) return false;
    for (const tier of activeTiers) {
      if (!tier.some((a) => domainMatchesPattern(parsed.hostname, a))) {
        return false;
      }
    }
    return true;
  });
}

function errorStatusOf(err: unknown): number | undefined {
  if (isThermiteError(err) && err.details && typeof err.details === "object") {
    const status = (err.details as Record<string, unknown>).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

export function createWebProviderEngine(deps: WebProviderRuntimeDeps) {
  const baseFetch = deps.baseFetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;

  async function assertOnline(): Promise<void> {
    if (await deps.isOfflineMode()) {
      throw offlineModeError();
    }
  }

  async function buildCallContext(
    providerId: WebProviderId,
    settings: WebSettingsRecord,
    rec: WebProviderRecord | undefined,
    overrides?: Readonly<{
      apiKey?: string;
      baseUrl?: string;
      signal?: AbortSignal;
    }>,
  ): Promise<AdapterCallContext> {
    const spec = getWebProviderSpec(providerId);
    if (!spec) {
      throw new ThermiteError("VALIDATION_ERROR", `Unknown web provider "${providerId}".`);
    }
    const baseUrl = overrides?.baseUrl?.trim() || rec?.baseUrl?.trim() || spec.defaultBaseUrl || "";
    const fetchBaseUrl =
      (typeof rec?.options?.fetchBaseUrl === "string" && rec.options.fetchBaseUrl.trim()) ||
      spec.fetchBaseUrl ||
      baseUrl;
    const secret =
      overrides?.apiKey !== undefined
        ? overrides.apiKey.trim() || null
        : rec?.hasSecret || spec.requiresSecret
          ? await deps.getSecret(providerSecretKey(providerId))
          : null;
    if (spec.requiresSecret && !secret) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Provider "${spec.name}" requires a sealed API key.`,
      );
    }
    return {
      spec,
      baseUrl,
      fetchBaseUrl,
      secret,
      options: rec?.options ?? {},
      timeoutMs: settings.requestTimeoutMs,
      maxBodyBytes: settings.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      baseFetch,
      resolveHost: deps.resolveHost,
      now,
      signal: overrides?.signal,
    };
  }

  async function search(
    input: WebSearchInput,
    opts?: Readonly<{
      signal?: AbortSignal;
      extraAllowDomains?: readonly string[];
      extraBlockDomains?: readonly string[];
    }>,
  ): Promise<WebSearchOutput> {
    await assertOnline();
    const query = input.query.trim();
    if (!query || query.length > 512) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Search query must be a non-empty string (<= 512 chars).",
      );
    }
    if (opts?.signal?.aborted) {
      throw new ThermiteError("CONFLICT", "Web search aborted.");
    }

    const [settings, records] = await Promise.all([
      deps.store.getSettings(),
      deps.store.listProviders(),
    ]);
    const recordsById = new Map(records.map((r) => [r.providerId, r]));
    const chain = resolveActiveSearchChain(settings, recordsById, input.provider);
    if (chain.length === 0) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "No active web search provider configured. Enable Parallel Free MCP or configure an API-key / SearXNG provider in Setup › Web.",
      );
    }

    const allowDomainTiers = [settings.allowDomains, opts?.extraAllowDomains, input.domains];
    const blockDomains = normalizeDomainPatterns([
      ...(input.excludeDomains ?? []),
      ...settings.blockDomains,
      ...(opts?.extraBlockDomains ?? []),
    ]);
    const effectiveAllow = intersectAllowDomainTiers(allowDomainTiers, blockDomains);
    if (effectiveAllow.constrained && effectiveAllow.domains.length === 0) {
      throw new ThermiteError(
        "FORBIDDEN",
        "Requested search domains are disallowed by web domain policy.",
      );
    }

    const attempts: WebFallbackAttempt[] = [];
    for (const providerId of chain) {
      if (opts?.signal?.aborted) {
        throw new ThermiteError("CONFLICT", "Web search aborted.");
      }
      const adapter = ADAPTERS[providerId];
      if (!adapter.search) continue;
      let secretForRedaction: string | null = null;
      try {
        const ctx = await buildCallContext(providerId, settings, recordsById.get(providerId), {
          signal: opts?.signal,
        });
        secretForRedaction = ctx.secret;
        const rawHits = await adapter.search(ctx, {
          ...input,
          query,
          domains: effectiveAllow.constrained ? effectiveAllow.domains : undefined,
          excludeDomains: blockDomains.length > 0 ? blockDomains : undefined,
        });
        const filtered = filterHitsByDomains(rawHits, allowDomainTiers, blockDomains);
        return Object.freeze({
          notice: WEB_DATA_NOTICE,
          query,
          providerUsed: providerId,
          fallbackAttempts: Object.freeze(attempts),
          results: Object.freeze(filtered),
        });
      } catch (err) {
        if (opts?.signal?.aborted) {
          throw new ThermiteError("CONFLICT", "Web search aborted.");
        }
        const status = errorStatusOf(err);
        const msg = redactWebSecrets(err instanceof Error ? err.message : String(err), [
          secretForRedaction,
        ]);
        attempts.push(
          Object.freeze({
            providerId,
            error: msg,
            ...(status !== undefined ? { status } : {}),
          }),
        );
      }
    }

    throw new ThermiteError(
      "SERVICE_UNAVAILABLE",
      `All web search providers failed (${attempts.map((a) => `${a.providerId}: ${a.error}`).join("; ")}).`,
      { fallbackAttempts: attempts },
    );
  }

  async function fetchUrl(
    input: WebFetchInput,
    opts?: Readonly<{
      signal?: AbortSignal;
      extraAllowDomains?: readonly string[];
      extraBlockDomains?: readonly string[];
    }>,
  ): Promise<WebFetchOutput> {
    await assertOnline();
    if (opts?.signal?.aborted) {
      throw new ThermiteError("CONFLICT", "Web fetch aborted.");
    }

    const [settings, records] = await Promise.all([
      deps.store.getSettings(),
      deps.store.listProviders(),
    ]);

    const allowDomainTiers = [settings.allowDomains, opts?.extraAllowDomains, input.allowDomains];
    const blockDomains = normalizeDomainPatterns([
      ...(input.blockDomains ?? []),
      ...settings.blockDomains,
      ...(opts?.extraBlockDomains ?? []),
    ]);

    // DEFENSE-IN-DEPTH (REQ-131): ALWAYS run Thermite's own DNS-resolving assertPublicUrl + domain
    // policy BEFORE forwarding to firecrawl-local, cloud extractors, or Direct Fetch!
    const checkedTarget = await assertSafeTargetUrl(input.url, {
      resolveHost: deps.resolveHost,
      allowDomainTiers,
      blockDomains,
    });
    const safeTargetUrl = checkedTarget.url.toString();

    const recordsById = new Map(records.map((r) => [r.providerId, r]));
    const chain = resolveActiveFetchChain(settings, recordsById, input.provider);
    const maxChars = Math.min(
      MAX_FETCH_MAX_CHARS,
      Math.max(500, Math.floor(input.maxChars ?? DEFAULT_FETCH_MAX_CHARS)),
    );

    const attempts: WebFallbackAttempt[] = [];
    for (const providerId of chain) {
      if (opts?.signal?.aborted) {
        throw new ThermiteError("CONFLICT", "Web fetch aborted.");
      }
      const adapter = ADAPTERS[providerId];
      if (!adapter.fetch) continue;
      let secretForRedaction: string | null = null;
      try {
        const ctx = await buildCallContext(providerId, settings, recordsById.get(providerId), {
          signal: opts?.signal,
        });
        secretForRedaction = ctx.secret;
        const out = await adapter.fetch(
          ctx,
          {
            ...input,
            url: safeTargetUrl,
            maxChars,
            allowDomains: undefined,
            allowDomainTiers,
            blockDomains,
          },
          safeTargetUrl,
        );
        // Re-check finalUrl with full SSRF + domain policy in case extractor followed a redirect
        // (e.g. to loopback, cloud metadata, RFC1918, non-http scheme, or disallowed domain).
        const reportedFinalUrl = out.finalUrl?.trim();
        if (reportedFinalUrl && reportedFinalUrl !== safeTargetUrl) {
          try {
            await assertSafeTargetUrl(reportedFinalUrl, {
              resolveHost: deps.resolveHost,
              allowDomainTiers,
              blockDomains,
            });
          } catch (finalErr) {
            const msg = finalErr instanceof Error ? finalErr.message : String(finalErr);
            throw new ThermiteError(
              "FORBIDDEN",
              `Blocked unsafe redirect finalUrl from provider "${providerId}": ${msg}`,
              { providerId, reason: "SSRF_FINAL_URL_BLOCKED", failFast: true },
            );
          }
        }
        const scrubbed = redactWebSecrets(out.markdown, [ctx.secret]);
        const sha256 = createHash("sha256").update(scrubbed, "utf8").digest("hex");
        const truncated = scrubbed.length > maxChars;
        const markdown = truncated
          ? `${scrubbed.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]...`
          : scrubbed;
        return Object.freeze({
          notice: WEB_DATA_NOTICE,
          url: safeTargetUrl,
          finalUrl: redactWebSecrets(out.finalUrl, [ctx.secret]),
          title: redactWebSecrets(out.title, [ctx.secret]).slice(0, 300),
          providerUsed: providerId,
          contentType: out.contentType || "text/markdown",
          truncated,
          sha256,
          markdown,
          fallbackAttempts: Object.freeze(attempts),
        });
      } catch (err) {
        if (opts?.signal?.aborted) {
          throw new ThermiteError("CONFLICT", "Web fetch aborted.");
        }
        // Fail fast on SSRF / domain policy / offline errors (never bypass policy via another backend!).
        const errFailFast =
          isThermiteError(err) &&
          err.details &&
          typeof err.details === "object" &&
          (err.details as Record<string, unknown>).failFast === true;
        if (
          errFailFast ||
          (isThermiteError(err) &&
            err.code === "FORBIDDEN" &&
            (providerId === "direct" ||
              /domain|SSRF|loopback|private|protocol|DNS lookup|OFFLINE_MODE|embedded credentials/i.test(
                err.message,
              )))
        ) {
          throw err;
        }
        const status = errorStatusOf(err);
        const msg = redactWebSecrets(err instanceof Error ? err.message : String(err), [
          secretForRedaction,
        ]);
        attempts.push(
          Object.freeze({
            providerId,
            error: msg,
            ...(status !== undefined ? { status } : {}),
          }),
        );
      }
    }

    throw new ThermiteError(
      "SERVICE_UNAVAILABLE",
      `All web fetch providers failed (${attempts.map((a) => `${a.providerId}: ${a.error}`).join("; ")}).`,
      { fallbackAttempts: attempts },
    );
  }

  async function tryNativeDeepResearch(
    question: string,
    maxSources: number,
    signal?: AbortSignal,
  ): Promise<WebDeepResearchOutput | null> {
    await assertOnline();
    const [settings, keiroRec] = await Promise.all([
      deps.store.getSettings(),
      deps.store.getProvider("keiro"),
    ]);
    if (!keiroRec?.enabled || !keiroRec.hasSecret) return null;
    const adapter = ADAPTERS.keiro;
    if (!adapter.deepResearch) return null;
    const ctx = await buildCallContext("keiro", settings, keiroRec, { signal });
    return adapter.deepResearch(ctx, question, maxSources);
  }

  async function testProvider(
    providerId: WebProviderId,
    opts?: Readonly<{
      apiKey?: string;
      baseUrl?: string;
      query?: string;
      url?: string;
      signal?: AbortSignal;
    }>,
  ): Promise<WebProviderTestResult> {
    await assertOnline();
    const spec = getWebProviderSpec(providerId);
    if (!spec) {
      throw new ThermiteError("VALIDATION_ERROR", `Unknown web provider "${providerId}".`);
    }
    const [settings, existing] = await Promise.all([
      deps.store.getSettings(),
      deps.store.getProvider(providerId),
    ]);

    // Security invariant: never let a caller override baseUrl while reusing a stored secret
    // (prevents exfiltrating a sealed API key to an attacker-controlled host).
    const usingStoredSecret = !opts?.apiKey && Boolean(existing?.hasSecret);
    if (usingStoredSecret && opts?.baseUrl?.trim()) {
      const savedUrl = existing?.baseUrl?.trim() || spec.defaultBaseUrl || "";
      const normReq = await validateProviderEndpointUrl(spec, opts.baseUrl, deps.resolveHost, true);
      const normSaved = savedUrl
        ? await validateProviderEndpointUrl(spec, savedUrl, deps.resolveHost, true)
        : "";
      if (normReq !== normSaved) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Cannot override baseUrl when testing with stored credentials.",
        );
      }
    }

    const startedMs = now();
    let secretForRedaction: string | null = opts?.apiKey?.trim() || null;
    try {
      const ctx = await buildCallContext(providerId, settings, existing ?? undefined, {
        apiKey: opts?.apiKey,
        baseUrl: opts?.baseUrl,
        signal: opts?.signal,
      });
      secretForRedaction = ctx.secret;
      const adapter = ADAPTERS[providerId];
      let res: Readonly<{ detail: string; previewTitle?: string; previewUrl?: string }>;
      if (adapter.test) {
        res = await adapter.test(ctx, { query: opts?.query, url: opts?.url });
      } else if (adapter.search) {
        const hits = await adapter.search(ctx, {
          query: opts?.query || "CUDA programming guide",
          count: 1,
        });
        res = {
          detail: `200 OK · ${hits.length} result${hits.length === 1 ? "" : "s"}`,
          ...(hits[0]?.title ? { previewTitle: hits[0].title } : {}),
          ...(hits[0]?.url ? { previewUrl: hits[0].url } : {}),
        };
      } else {
        res = { detail: "Ready" };
      }

      const latencyMs = Math.max(0, Math.round(now() - startedMs));
      const detail = redactWebSecrets(res.detail, [secretForRedaction]);
      if (existing || providerId === "direct") {
        await deps.store.upsertProvider({
          providerId,
          ...(existing ? {} : { enabled: true }),
          lastHealth: "ready",
          lastHealthDetail: detail,
          lastTestedAt: new Date(now()).toISOString(),
        });
      }
      return Object.freeze({
        ok: true,
        providerId,
        latencyMs,
        health: "ready",
        detail,
        ...(res.previewTitle ? { previewTitle: res.previewTitle } : {}),
        ...(res.previewUrl ? { previewUrl: res.previewUrl } : {}),
      });
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(now() - startedMs));
      const detail = redactWebSecrets(err instanceof Error ? err.message : String(err), [
        secretForRedaction,
      ]);
      if (existing) {
        await deps.store.upsertProvider({
          providerId,
          lastHealth: "unreachable",
          lastHealthDetail: detail,
          lastTestedAt: new Date(now()).toISOString(),
        });
      }
      return Object.freeze({
        ok: false,
        providerId,
        latencyMs,
        health: "unreachable",
        detail,
      });
    }
  }

  async function getDomainPolicy(): Promise<
    Readonly<{ allowDomains: readonly string[]; blockDomains: readonly string[] }>
  > {
    const settings = await deps.store.getSettings();
    return Object.freeze({
      allowDomains: settings.allowDomains,
      blockDomains: settings.blockDomains,
    });
  }

  return {
    search,
    fetchUrl,
    tryNativeDeepResearch,
    testProvider,
    assertOnline,
    getDomainPolicy,
  };
}

export type WebProviderEngine = ReturnType<typeof createWebProviderEngine>;
