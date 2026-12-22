import { defineAction } from "@thermite/core/api";
import { z } from "zod";
import { MAX_ALLOWED_BODY_BYTES, WEB_PROVIDER_IDS } from "./catalog.ts";

export const WebProviderIdSchema = z.enum(WEB_PROVIDER_IDS);
export const WebCapabilitySchema = z.enum(["search", "fetch", "research"]);
export const WebCategorySchema = z.enum(["builtin", "ai-native", "serp", "self-hosted"]);
export const WebAuthKindSchema = z.enum(["none", "free_mcp", "api_key", "endpoint"]);
export const WebHealthSchema = z.enum(["ready", "unreachable", "untested"]);

export const WebFallbackAttemptSchema = z.object({
  providerId: WebProviderIdSchema,
  error: z.string(),
  status: z.number().int().optional(),
});

export const WebSearchHitSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  publishedAt: z.string().optional(),
  score: z.number().optional(),
});

export const WebProviderSummarySchema = z.object({
  id: WebProviderIdSchema,
  name: z.string(),
  category: WebCategorySchema,
  capabilities: z.array(WebCapabilitySchema),
  authKind: WebAuthKindSchema,
  defaultBaseUrl: z.string().optional(),
  summary: z.string(),
  licenseNote: z.string().optional(),
  requiresSecret: z.boolean(),
  allowHttpLan: z.boolean(),
  alwaysEnabled: z.boolean(),
  configured: z.boolean(),
  enabled: z.boolean(),
  baseUrl: z.string(),
  hasSecret: z.boolean(),
  secretHint: z.string(),
  health: WebHealthSchema,
  healthDetail: z.string(),
  lastTestedAt: z.string().nullable(),
  options: z.record(z.string(), z.unknown()),
});

export const WebStatusOutputSchema = z.object({
  enabled: z.literal(true),
  offlineMode: z.boolean(),
  searchOrder: z.array(WebProviderIdSchema),
  fetchOrder: z.array(WebProviderIdSchema),
  activeSearchProviders: z.array(WebProviderIdSchema),
  activeFetchProviders: z.array(WebProviderIdSchema),
  parallelFreeEnabled: z.boolean(),
  allowNonAirGappedWorkers: z.boolean(),
  maxCallsPerTurn: z.number().int().positive(),
  requestTimeoutMs: z.number().int().positive(),
  maxBodyBytes: z.number().int().positive(),
  allowDomains: z.array(z.string()),
  blockDomains: z.array(z.string()),
  providerCount: z.number().int().positive(),
  configuredCount: z.number().int().nonnegative(),
});

export const WebProvidersListOutputSchema = z.object({
  offlineMode: z.boolean(),
  searchOrder: z.array(WebProviderIdSchema),
  fetchOrder: z.array(WebProviderIdSchema),
  parallelFreeEnabled: z.boolean(),
  allowNonAirGappedWorkers: z.boolean(),
  maxCallsPerTurn: z.number().int().positive(),
  requestTimeoutMs: z.number().int().positive(),
  maxBodyBytes: z.number().int().positive(),
  allowDomains: z.array(z.string()),
  blockDomains: z.array(z.string()),
  providers: z.array(WebProviderSummarySchema),
});

export const WebSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(512),
  count: z.number().int().min(1).max(20).optional(),
  domains: z.array(z.string().trim().min(1).max(255)).max(32).optional(),
  excludeDomains: z.array(z.string().trim().min(1).max(255)).max(32).optional(),
  recency: z.enum(["day", "week", "month", "year"]).optional(),
  topic: z.enum(["general", "news", "academic"]).optional(),
  provider: WebProviderIdSchema.optional(),
});

export const WebSearchOutputSchema = z.object({
  notice: z.string(),
  query: z.string(),
  providerUsed: WebProviderIdSchema,
  fallbackAttempts: z.array(WebFallbackAttemptSchema),
  results: z.array(WebSearchHitSchema),
});

export const WebFetchInputSchema = z.object({
  url: z.string().trim().min(1).max(4096),
  maxChars: z.number().int().min(500).max(55_000).optional(),
  format: z.enum(["markdown", "text"]).optional(),
  onlyMainContent: z.boolean().optional(),
  provider: WebProviderIdSchema.optional(),
});

export const WebFetchOutputSchema = z.object({
  notice: z.string(),
  url: z.string(),
  finalUrl: z.string(),
  title: z.string(),
  providerUsed: WebProviderIdSchema,
  contentType: z.string(),
  truncated: z.boolean(),
  sha256: z.string(),
  markdown: z.string(),
  fallbackAttempts: z.array(WebFallbackAttemptSchema),
});

export const WebResearchInputSchema = z.object({
  question: z.string().trim().min(1).max(1024),
  queries: z.array(z.string().trim().min(1).max(512)).max(3).optional(),
  maxSources: z.number().int().min(1).max(6).optional(),
  maxCharsPerSource: z.number().int().min(500).max(14_000).optional(),
  mode: z.enum(["auto", "native_deep", "local_orchestration"]).optional(),
  provider: WebProviderIdSchema.optional(),
});

export const WebResearchSourceSchema = z.object({
  url: z.string(),
  finalUrl: z.string(),
  title: z.string(),
  providerUsed: WebProviderIdSchema,
  sha256: z.string(),
  excerpt: z.string(),
  truncated: z.boolean(),
});

export const WebResearchOutputSchema = z.object({
  notice: z.string(),
  question: z.string(),
  modeUsed: z.enum(["native_deep", "local_orchestration"]),
  providerUsed: WebProviderIdSchema,
  queriesRun: z.array(z.string()),
  sources: z.array(WebResearchSourceSchema),
  synthesis: z.string().optional(),
  dossier: z.string(),
  truncated: z.boolean(),
  fallbackAttempts: z.array(WebFallbackAttemptSchema),
});

// Owner route payload schemas
export const ConfigureWebProviderBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    apiKey: z.string().max(4096).optional(),
    clearSecret: z.boolean().optional(),
    baseUrl: z.string().max(2048).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const TestWebProviderBodySchema = z
  .object({
    apiKey: z.string().max(4096).optional(),
    baseUrl: z.string().max(2048).optional(),
    query: z.string().trim().min(1).max(512).optional(),
    url: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();

export const UpdateWebSettingsBodySchema = z
  .object({
    searchOrder: z.array(WebProviderIdSchema).max(32).optional(),
    fetchOrder: z.array(WebProviderIdSchema).max(32).optional(),
    parallelFreeEnabled: z.boolean().optional(),
    allowNonAirGappedWorkers: z.boolean().optional(),
    maxCallsPerTurn: z.number().int().min(1).max(200).optional(),
    requestTimeoutMs: z.number().int().min(1_000).max(60_000).optional(),
    maxBodyBytes: z
      .number()
      .int()
      .min(16 * 1024)
      .max(MAX_ALLOWED_BODY_BYTES)
      .optional(),
    allowDomains: z.array(z.string().trim().max(255)).max(128).optional(),
    blockDomains: z.array(z.string().trim().max(255)).max(128).optional(),
  })
  .strict();

export const WEB_PLUGIN_ACTIONS = {
  status: defineAction({
    name: "web.status",
    summary:
      "Inspect bundled web plugin status, active failover chains, offline state, and policies.",
    capability: "web:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/web/status", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin web status" },
    input: z.object({}),
    output: WebStatusOutputSchema,
  }),
  providersList: defineAction({
    name: "web.providers_list",
    summary: "List all 18 supported web search/fetch backends with configured status and health.",
    capability: "web:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/web/providers", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin web providers-list" },
    input: z.object({}),
    output: WebProvidersListOutputSchema,
  }),
  search: defineAction({
    name: "web.search",
    summary: "Execute a web search across the ordered Search provider fallback chain.",
    capability: "web:search",
    idempotent: true,
    http: { method: "POST", path: "/v1/plugins/web/search", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin web search" },
    input: WebSearchInputSchema,
    output: WebSearchOutputSchema,
  }),
  fetch: defineAction({
    name: "web.fetch",
    summary:
      "Fetch a public URL as clean Markdown across the ordered Fetch fallback chain with pre-flight SSRF validation.",
    capability: "web:search",
    idempotent: true,
    http: { method: "POST", path: "/v1/plugins/web/fetch", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin web fetch" },
    input: WebFetchInputSchema,
    output: WebFetchOutputSchema,
  }),
  research: defineAction({
    name: "web.research",
    summary:
      "Run multi-source cited web research via native deep research or fan-out search + fetch.",
    capability: "web:search",
    idempotent: true,
    http: { method: "POST", path: "/v1/plugins/web/research", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin web research" },
    input: WebResearchInputSchema,
    output: WebResearchOutputSchema,
  }),
} as const;
