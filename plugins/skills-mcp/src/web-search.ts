import { ThermiteError } from "@thermite/core/errors";
import { type AgentExtensionTool, MAX_EXTENSION_TOOL_OUTPUT_BYTES } from "@thermite/core/plugin";
import { scrubLogText, sliceUtf8HeadTail, utf8ByteLength } from "@thermite/core/telemetry";
import { computeToolsSchemaHash, isMcpToolWriteOrDestructive } from "./mcp-client.ts";
import { type ResolveHost, readResponseTextBounded, safeHttpsFetch } from "./ssrf.ts";
import {
  computeApprovalTargetHash,
  type DiscoveredMcpTool,
  type SkillsMcpEntryRecord,
} from "./store.ts";

const MAX_WEB_SEARCH_RESPONSE_BYTES = 256 * 1024;
const MAX_WEB_SEARCH_RESULTS = 10;

export const DEFAULT_WEB_SEARCH_TOOL: DiscoveredMcpTool = Object.freeze({
  name: "web_search",
  description:
    "Search public technical documentation, papers, and benchmarks over read-only SSRF-safe HTTPS.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query string." },
      count: {
        type: "integer",
        minimum: 1,
        maximum: MAX_WEB_SEARCH_RESULTS,
        description: "Maximum number of results to return (default 5).",
      },
    },
    required: ["query"],
  },
  writes: false,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
});

export const DEFAULT_WEB_SEARCH_TOOLS_SCHEMA_HASH = computeToolsSchemaHash([
  DEFAULT_WEB_SEARCH_TOOL,
]);

export type WebSearchHit = Readonly<{
  title: string;
  url: string;
  snippet: string;
}>;

export type WebSearchResult = Readonly<{
  query: string;
  results: readonly WebSearchHit[];
}>;

export type ExecuteWebSearchOptions = Readonly<{
  isOfflineMode: () => Promise<boolean> | boolean;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
  apiKey?: string | null;
  signal?: AbortSignal;
}>;

export type BuildWebSearchToolsOptions = Readonly<{
  isOfflineMode: () => Promise<boolean> | boolean;
  getLiveEntry: (id: string) => Promise<SkillsMcpEntryRecord | null>;
  getSecret: (key: string) => Promise<string | null>;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
}>;

function extractSearchHits(raw: unknown, limit: number): readonly WebSearchHit[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const root = raw as Record<string, unknown>;
  const webObj =
    root.web && typeof root.web === "object" && !Array.isArray(root.web)
      ? (root.web as Record<string, unknown>)
      : null;
  const list = Array.isArray(webObj?.results)
    ? webObj.results
    : Array.isArray(root.results)
      ? root.results
      : Array.isArray(root.items)
        ? root.items
        : [];
  const hits: WebSearchHit[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const title = scrubLogText(String(rec.title ?? ""))
      .trim()
      .slice(0, 240);
    const url = scrubLogText(String(rec.url ?? rec.link ?? ""))
      .trim()
      .slice(0, 512);
    const snippet = scrubLogText(String(rec.description ?? rec.snippet ?? rec.content ?? ""))
      .trim()
      .slice(0, 600);
    if (!title && !url && !snippet) continue;
    hits.push(Object.freeze({ title, url, snippet }));
    if (hits.length >= limit) break;
  }
  return Object.freeze(hits);
}

/**
 * Executes a read-only SSRF-safe HTTPS web search query honoring `isOfflineMode()` (`0` fetches
 * when offline) and capping output to `60 KiB` UTF-8.
 */
export async function executeWebSearch(
  endpointUrl: string,
  rawQuery: string,
  rawCount: number | undefined,
  opts: ExecuteWebSearchOptions,
): Promise<WebSearchResult> {
  if (await opts.isOfflineMode()) {
    throw new ThermiteError("FORBIDDEN", "Offline mode is active; web search is blocked.");
  }
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!query || query.length > 512) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Web search query must be a non-empty string (<= 512 chars).",
    );
  }
  const count = Math.min(
    MAX_WEB_SEARCH_RESULTS,
    Math.max(
      1,
      Math.floor(typeof rawCount === "number" && Number.isFinite(rawCount) ? rawCount : 5),
    ),
  );

  let target: URL;
  try {
    target = new URL(endpointUrl);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid web_search endpoint URL.");
  }
  target.searchParams.set("q", query);
  target.searchParams.set("count", String(count));

  const isBrave = target.hostname.toLowerCase() === "api.search.brave.com";
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(opts.apiKey
      ? isBrave
        ? { "x-subscription-token": opts.apiKey }
        : { authorization: `Bearer ${opts.apiKey}` }
      : {}),
  };

  const res = await safeHttpsFetch(
    target.toString(),
    {
      method: "GET",
      headers,
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    {
      baseFetch: opts.baseFetch,
      resolveHost: opts.resolveHost,
      timeoutMs: opts.timeoutMs,
    },
  );
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError("INTERNAL", `Web search endpoint returned HTTP ${res.status}.`);
  }

  const bodyText = await readResponseTextBounded(
    res,
    MAX_WEB_SEARCH_RESPONSE_BYTES,
    "Web search response",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new ThermiteError("INTERNAL", "Web search endpoint returned invalid JSON.");
  }

  const results = extractSearchHits(parsed, count);
  return Object.freeze({ query, results });
}

export function buildWebSearchExtensionTools(
  entry: SkillsMcpEntryRecord,
  opts: BuildWebSearchToolsOptions,
): readonly AgentExtensionTool[] {
  if (!entry.enabled || entry.kind !== "web_search" || !entry.endpointUrl) return [];
  const discovered =
    entry.discoveredTools.length > 0 ? entry.discoveredTools : [DEFAULT_WEB_SEARCH_TOOL];
  const allowSet = new Set(entry.enabledTools);
  if (allowSet.size === 0) return [];

  const permitted = discovered.filter(
    (t) => allowSet.has(t.name) && !isMcpToolWriteOrDestructive(t),
  );
  const allowedNames = permitted.map((t) => t.name);
  if (allowedNames.length === 0) return [];

  const targetHash = computeApprovalTargetHash(entry);
  return permitted.map((tool) => ({
    name: tool.name,
    description: tool.description || DEFAULT_WEB_SEARCH_TOOL.description,
    inputSchema: { ...tool.inputSchema },
    idempotent: true,
    writes: false as const,
    readOnly: true as const,
    destructive: false as const,
    transport: "web_search" as const,
    usesSecrets: entry.usesSecrets,
    endpointUrl: entry.endpointUrl,
    approvalEntryId: entry.id,
    approvalTargetHash: targetHash,
    allowedToolNames: allowedNames,
    async execute(input, execCtx) {
      if (execCtx.signal.aborted) {
        throw new ThermiteError("CONFLICT", `Web search tool "${tool.name}" aborted.`);
      }
      if (await opts.isOfflineMode()) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Offline mode is active; web search tool "${tool.name}" is blocked.`,
        );
      }
      const live = await opts.getLiveEntry(entry.id);
      if (!live?.enabled || live.kind !== "web_search") {
        throw new ThermiteError(
          "FORBIDDEN",
          `Web search adapter "${entry.name}" is disabled or no longer installed.`,
        );
      }
      if (!live.enabledTools.includes(tool.name)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Web search tool "${tool.name}" is not in the active allowlist.`,
        );
      }
      const rec =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      const apiKey =
        live.usesSecrets && live.secretKey ? await opts.getSecret(live.secretKey) : null;
      const out = await executeWebSearch(
        live.endpointUrl,
        typeof rec.query === "string" ? rec.query : "",
        typeof rec.count === "number" ? rec.count : undefined,
        {
          isOfflineMode: opts.isOfflineMode,
          baseFetch: opts.baseFetch,
          resolveHost: opts.resolveHost,
          timeoutMs: opts.timeoutMs,
          apiKey,
          signal: execCtx.signal,
        },
      );
      const serialized = scrubLogText(JSON.stringify(out));
      return utf8ByteLength(serialized) > MAX_EXTENSION_TOOL_OUTPUT_BYTES
        ? sliceUtf8HeadTail(serialized, MAX_EXTENSION_TOOL_OUTPUT_BYTES)
        : serialized;
    },
  }));
}
