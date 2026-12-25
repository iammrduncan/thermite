import { defineAction } from "@thermite/core/api";
import { z } from "zod";
import { MAX_ALLOWED_BODY_BYTES, WEB_PROVIDER_IDS } from "./catalog.ts";

export const WebProviderIdSchema = z
  .enum(WEB_PROVIDER_IDS)
  .describe("Supported web search, fetch, or deep-research provider identifier.");
export const WebCapabilitySchema = z
  .enum(["search", "fetch", "research"])
  .describe("Web operation supported by a provider (search, fetch, or research).");
export const WebCategorySchema = z
  .enum(["builtin", "ai-native", "serp", "self-hosted"])
  .describe("Provider category (builtin, ai-native, serp, or self-hosted).");
export const WebAuthKindSchema = z
  .enum(["none", "free_mcp", "api_key", "endpoint"])
  .describe("Authentication mechanism required by the web provider.");
export const WebHealthSchema = z
  .enum(["ready", "unreachable", "untested"])
  .describe("Last recorded health status of the web provider.");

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
  enabled: z.literal(true).describe("Whether the bundled web plugin is active."),
  offlineMode: z
    .boolean()
    .describe("Whether Control offlineMode blocks all outbound web requests."),
  searchOrder: z
    .array(WebProviderIdSchema)
    .describe("Configured provider failover order for search."),
  fetchOrder: z
    .array(WebProviderIdSchema)
    .describe("Configured provider failover order for fetch."),
  activeSearchProviders: z
    .array(WebProviderIdSchema)
    .describe("Enabled and configured search providers currently eligible for failover."),
  activeFetchProviders: z
    .array(WebProviderIdSchema)
    .describe("Enabled and configured fetch providers currently eligible for failover."),
  parallelFreeEnabled: z
    .boolean()
    .describe("Whether the built-in Parallel Free MCP provider is enabled."),
  allowNonAirGappedWorkers: z
    .boolean()
    .describe("Whether non-air-gapped workers may invoke web tools."),
  maxCallsPerTurn: z
    .number()
    .int()
    .positive()
    .describe("Maximum web tool calls permitted per agent turn."),
  requestTimeoutMs: z
    .number()
    .int()
    .positive()
    .describe("Per-request HTTP timeout in milliseconds."),
  maxBodyBytes: z
    .number()
    .int()
    .positive()
    .describe("Maximum downloaded response body size in bytes."),
  allowDomains: z
    .array(z.string())
    .describe("Explicit domain allowlist (empty allows all non-blocked public domains)."),
  blockDomains: z.array(z.string()).describe("Blocked domain list denied for search and fetch."),
  providerCount: z.number().int().positive().describe("Total supported web providers in catalog."),
  configuredCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Number of web providers currently configured."),
});

export const WebProvidersListOutputSchema = z.object({
  offlineMode: z.boolean().describe("Whether offlineMode currently disables outbound web access."),
  searchOrder: z.array(WebProviderIdSchema).describe("Configured failover order for web search."),
  fetchOrder: z.array(WebProviderIdSchema).describe("Configured failover order for web fetch."),
  parallelFreeEnabled: z.boolean().describe("Whether Parallel Free MCP is enabled."),
  allowNonAirGappedWorkers: z.boolean().describe("Whether workers may use web search/fetch."),
  maxCallsPerTurn: z.number().int().positive().describe("Maximum web calls per agent turn."),
  requestTimeoutMs: z.number().int().positive().describe("Per-request timeout in milliseconds."),
  maxBodyBytes: z.number().int().positive().describe("Maximum fetched response body bytes."),
  allowDomains: z.array(z.string()).describe("Allowed domain rules."),
  blockDomains: z.array(z.string()).describe("Blocked domain rules."),
  providers: z
    .array(WebProviderSummarySchema)
    .describe("All supported web providers with configuration and health state."),
});

export const WebSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(512).describe("Search query string."),
  count: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Maximum number of search results to return (1-20)."),
  domains: z
    .array(z.string().trim().min(1).max(255))
    .max(32)
    .optional()
    .describe("Restrict search hits to these hostnames or domains."),
  excludeDomains: z
    .array(z.string().trim().min(1).max(255))
    .max(32)
    .optional()
    .describe("Exclude search hits from these hostnames or domains."),
  recency: z
    .enum(["day", "week", "month", "year"])
    .optional()
    .describe("Optional publication recency window (day, week, month, or year)."),
  topic: z
    .enum(["general", "news", "academic"])
    .optional()
    .describe("Optional search vertical hint (general, news, or academic)."),
  provider: WebProviderIdSchema.optional().describe(
    "Pin a specific configured search provider instead of following searchOrder.",
  ),
});

export const WebSearchOutputSchema = z.object({
  notice: z.string().describe("Untrusted external data notice attached to web results."),
  query: z.string().describe("Executed search query string."),
  providerUsed: WebProviderIdSchema.describe("Provider that fulfilled the search request."),
  fallbackAttempts: z
    .array(WebFallbackAttemptSchema)
    .describe("Earlier provider errors encountered before succeeding."),
  results: z.array(WebSearchHitSchema).describe("Returned search result hits."),
});

export const WebFetchInputSchema = z.object({
  url: z.string().trim().min(1).max(4096).describe("Public HTTP(S) URL to fetch and extract."),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(55_000)
    .optional()
    .describe("Maximum character length of returned content (500-55000)."),
  format: z
    .enum(["markdown", "text"])
    .optional()
    .describe("Desired extracted text format (markdown or text)."),
  onlyMainContent: z
    .boolean()
    .optional()
    .describe("Strip page chrome and boilerplate to keep primary article content."),
  provider: WebProviderIdSchema.optional().describe(
    "Pin a specific configured fetch provider instead of following fetchOrder.",
  ),
});

export const WebFetchOutputSchema = z.object({
  notice: z.string().describe("Untrusted external data notice attached to fetched content."),
  url: z.string().describe("Requested URL."),
  finalUrl: z.string().describe("Final resolved URL after following safe redirects."),
  title: z.string().describe("Extracted page title."),
  providerUsed: WebProviderIdSchema.describe("Provider that fetched the URL."),
  contentType: z.string().describe("HTTP Content-Type returned by the origin."),
  truncated: z.boolean().describe("True when extracted output was truncated to maxChars."),
  sha256: z.string().describe("SHA-256 digest of the fetched content for citation provenance."),
  markdown: z.string().describe("Extracted Markdown or plain-text content."),
  fallbackAttempts: z
    .array(WebFallbackAttemptSchema)
    .describe("Earlier provider errors encountered before succeeding."),
});

export const WebResearchInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .describe("Research question to investigate across primary web sources."),
  queries: z
    .array(z.string().trim().min(1).max(512))
    .max(3)
    .optional()
    .describe("Optional explicit search queries (up to 3) overriding auto-generated queries."),
  maxSources: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe("Maximum number of sources to fetch and cite (1-6)."),
  maxCharsPerSource: z
    .number()
    .int()
    .min(500)
    .max(14_000)
    .optional()
    .describe("Maximum excerpt character length retained per fetched source (500-14000)."),
  mode: z
    .enum(["auto", "native_deep", "local_orchestration"])
    .optional()
    .describe(
      "Execution strategy: auto, native_deep provider API, or local_orchestration fan-out.",
    ),
  provider: WebProviderIdSchema.optional().describe("Pin a specific research or search provider."),
});

export const WebResearchSourceSchema = z.object({
  url: z.string().describe("Original source URL."),
  finalUrl: z.string().describe("Final resolved source URL."),
  title: z.string().describe("Extracted source page title."),
  providerUsed: WebProviderIdSchema.describe("Provider used to retrieve this source."),
  sha256: z.string().describe("SHA-256 hash of the archived source content."),
  excerpt: z.string().describe("Bounded extracted text excerpt from the source."),
  truncated: z.boolean().describe("True when the excerpt was truncated to maxCharsPerSource."),
});

export const WebResearchOutputSchema = z.object({
  notice: z.string().describe("Untrusted external data notice attached to the research dossier."),
  question: z.string().describe("Original research question."),
  modeUsed: z
    .enum(["native_deep", "local_orchestration"])
    .describe("Actual research execution strategy used."),
  providerUsed: WebProviderIdSchema.describe("Primary provider used to run the research."),
  queriesRun: z.array(z.string()).describe("Search queries executed during research."),
  sources: z.array(WebResearchSourceSchema).describe("Fetched and hashed primary sources."),
  synthesis: z.string().optional().describe("Provider-generated synthesis when native_deep ran."),
  dossier: z.string().describe("Combined cited Markdown research dossier."),
  truncated: z.boolean().describe("True when the combined dossier hit output bounds."),
  fallbackAttempts: z
    .array(WebFallbackAttemptSchema)
    .describe("Earlier provider errors encountered during fallback."),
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
