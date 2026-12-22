import { ThermiteError } from "@thermite/core/errors";
import { MAX_EXTENSION_TOOL_OUTPUT_BYTES } from "@thermite/core/plugin";
import { sliceUtf8HeadTail, utf8ByteLength } from "@thermite/core/telemetry";
import type { ResolveHost } from "../../../walls/ssrf.ts";
import { WEB_DATA_NOTICE, type WebProviderId } from "./catalog.ts";
import {
  assertSafeTargetUrl,
  intersectAllowDomainTiers,
  normalizeDomainPatterns,
  redactWebSecrets,
} from "./direct-fetch.ts";
import type { WebFallbackAttempt, WebProviderEngine, WebSearchHit } from "./providers.ts";

export type WebResearchMode = "auto" | "native_deep" | "local_orchestration";

export type WebResearchInput = Readonly<{
  question: string;
  queries?: readonly string[];
  maxSources?: number;
  maxCharsPerSource?: number;
  mode?: WebResearchMode;
  provider?: WebProviderId;
}>;

export type WebResearchSource = Readonly<{
  url: string;
  finalUrl: string;
  title: string;
  providerUsed: WebProviderId;
  sha256: string;
  excerpt: string;
  truncated: boolean;
}>;

export type WebResearchOutput = Readonly<{
  notice: string;
  question: string;
  modeUsed: "native_deep" | "local_orchestration";
  providerUsed: WebProviderId;
  queriesRun: readonly string[];
  sources: readonly WebResearchSource[];
  synthesis?: string;
  dossier: string;
  truncated: boolean;
  fallbackAttempts: readonly WebFallbackAttempt[];
}>;

const MAX_RESEARCH_QUERIES = 3;
const DEFAULT_MAX_SOURCES = 4;
const MAX_RESEARCH_SOURCES = 6;
const MAX_CONCURRENCY = 3;
const DEFAULT_CHARS_PER_SOURCE = 6_000;
const MAX_DOSSIER_BYTES = MAX_EXTENSION_TOOL_OUTPUT_BYTES - 4 * 1024; // Leave headroom for JSON envelope

function canonicalizeUrl(rawUrl: string): string | null {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  parsed.hash = "";
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await fn(item);
      }
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function buildCitedDossier(
  question: string,
  sources: readonly WebResearchSource[],
  synthesis?: string,
): Readonly<{ dossier: string; truncated: boolean }> {
  const parts: string[] = [
    `# Web Research Dossier`,
    `> ${WEB_DATA_NOTICE}`,
    "",
    `**Question:** ${question}`,
  ];
  if (synthesis?.trim()) {
    parts.push("", "## Synthesis", synthesis.trim());
  }
  parts.push("", `## Sources (${sources.length})`);
  if (sources.length === 0) {
    parts.push("No public sources could be fetched.");
  } else {
    for (let i = 0; i < sources.length; i += 1) {
      const s = sources[i];
      if (!s) continue;
      parts.push(
        "",
        `### [${i + 1}] ${s.title}`,
        `- URL: ${s.finalUrl}`,
        `- Provider: ${s.providerUsed} · sha256:${s.sha256.slice(0, 12)}`,
        "",
        s.excerpt,
      );
    }
  }
  const full = redactWebSecrets(parts.join("\n"));
  if (utf8ByteLength(full) > MAX_DOSSIER_BYTES) {
    return {
      dossier: sliceUtf8HeadTail(full, MAX_DOSSIER_BYTES),
      truncated: true,
    };
  }
  return { dossier: full, truncated: false };
}

export async function runWebResearch(
  engine: WebProviderEngine,
  input: WebResearchInput,
  opts?: Readonly<{
    resolveHost?: ResolveHost;
    signal?: AbortSignal;
    extraAllowDomains?: readonly string[];
    extraBlockDomains?: readonly string[];
  }>,
): Promise<WebResearchOutput> {
  await engine.assertOnline();

  const question = input.question.trim();
  if (!question || question.length > 1024) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Research question must be a non-empty string (<= 1024 chars).",
    );
  }
  const maxSources = Math.min(
    MAX_RESEARCH_SOURCES,
    Math.max(1, Math.floor(input.maxSources ?? DEFAULT_MAX_SOURCES)),
  );
  const maxCharsPerSource = Math.min(
    14_000,
    Math.max(500, Math.floor(input.maxCharsPerSource ?? DEFAULT_CHARS_PER_SOURCE)),
  );
  const mode = input.mode ?? "auto";
  const fallbackAttempts: WebFallbackAttempt[] = [];
  const workspacePolicy = await engine.getDomainPolicy();
  const allowDomainTiers = [workspacePolicy.allowDomains, opts?.extraAllowDomains];
  const blockDomains = normalizeDomainPatterns([
    ...workspacePolicy.blockDomains,
    ...(opts?.extraBlockDomains ?? []),
  ]);
  const effectiveAllow = intersectAllowDomainTiers(allowDomainTiers, blockDomains);
  if (effectiveAllow.constrained && effectiveAllow.domains.length === 0) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Configured web research domain allowlists are disjoint or fully blocked.",
    );
  }

  // 1. Fast path: native Keiro /api/v2/deep when enabled & allowed
  if (mode !== "local_orchestration") {
    try {
      const deep = await engine.tryNativeDeepResearch(question, maxSources, opts?.signal);
      if (deep && (deep.synthesis || deep.sources.length > 0)) {
        const sources: WebResearchSource[] = [];
        for (const hit of deep.sources.slice(0, maxSources)) {
          if (!hit.url) continue;
          try {
            await assertSafeTargetUrl(hit.url, {
              resolveHost: opts?.resolveHost,
              allowDomainTiers,
              blockDomains,
            });
          } catch {
            continue;
          }
          sources.push(
            Object.freeze({
              url: hit.url,
              finalUrl: hit.url,
              title: hit.title || hit.url,
              providerUsed: deep.providerUsed,
              sha256: "native-deep",
              excerpt: hit.snippet.slice(0, maxCharsPerSource),
              truncated: hit.snippet.length > maxCharsPerSource,
            }),
          );
        }
        const { dossier, truncated } = buildCitedDossier(question, sources, deep.synthesis);
        return Object.freeze({
          notice: WEB_DATA_NOTICE,
          question,
          modeUsed: "native_deep",
          providerUsed: deep.providerUsed,
          queriesRun: Object.freeze([question]),
          sources: Object.freeze(sources),
          ...(deep.synthesis ? { synthesis: deep.synthesis } : {}),
          dossier,
          truncated,
          fallbackAttempts: Object.freeze(fallbackAttempts),
        });
      }
    } catch (err) {
      if (mode === "native_deep") throw err;
      fallbackAttempts.push(
        Object.freeze({
          providerId: "keiro",
          error: redactWebSecrets(err instanceof Error ? err.message : String(err)),
        }),
      );
    }
  }

  // 2. Provider-agnostic fan-out: <= 3 queries -> dedupe canonical URLs -> SSRF check -> fetch top N
  const rawQueries = (input.queries ?? [])
    .map((q) => q.trim())
    .filter((q) => q.length > 0 && q.length <= 512);
  const queries = [...new Set(rawQueries.length > 0 ? rawQueries : [question])].slice(
    0,
    MAX_RESEARCH_QUERIES,
  );

  const candidateHits: WebSearchHit[] = [];
  const seenCanon = new Set<string>();
  let primaryProvider: WebProviderId | null = null;

  for (const q of queries) {
    const res = await engine.search(
      {
        query: q,
        count: Math.min(10, maxSources + 2),
        ...(input.provider ? { provider: input.provider } : {}),
      },
      {
        signal: opts?.signal,
        extraAllowDomains: opts?.extraAllowDomains,
        extraBlockDomains: opts?.extraBlockDomains,
      },
    );
    if (!primaryProvider) primaryProvider = res.providerUsed;
    for (const fa of res.fallbackAttempts) fallbackAttempts.push(fa);
    for (const hit of res.results) {
      const canon = canonicalizeUrl(hit.url);
      if (!canon || seenCanon.has(canon)) continue;
      seenCanon.add(canon);
      candidateHits.push(hit);
    }
  }

  // Validate every candidate URL with pre-flight assertPublicUrl + domain policy BEFORE fetching!
  const safeCandidates: WebSearchHit[] = [];
  for (const hit of candidateHits) {
    if (safeCandidates.length >= maxSources) break;
    try {
      await assertSafeTargetUrl(hit.url, {
        resolveHost: opts?.resolveHost,
        allowDomainTiers,
        blockDomains,
      });
      safeCandidates.push(hit);
    } catch {
      // Skip non-public / disallowed URLs cleanly.
    }
  }

  const fetchedMaybe = await runWithConcurrency(
    safeCandidates,
    MAX_CONCURRENCY,
    async (hit): Promise<WebResearchSource | null> => {
      try {
        const fetched = await engine.fetchUrl(
          {
            url: hit.url,
            maxChars: maxCharsPerSource,
            onlyMainContent: true,
          },
          {
            signal: opts?.signal,
            extraAllowDomains: opts?.extraAllowDomains,
            extraBlockDomains: opts?.extraBlockDomains,
          },
        );
        return Object.freeze({
          url: fetched.url,
          finalUrl: fetched.finalUrl,
          title: fetched.title || hit.title || fetched.url,
          providerUsed: fetched.providerUsed,
          sha256: fetched.sha256,
          excerpt: fetched.markdown,
          truncated: fetched.truncated,
        });
      } catch (err) {
        fallbackAttempts.push(
          Object.freeze({
            providerId: "direct",
            error: redactWebSecrets(err instanceof Error ? err.message : String(err)),
          }),
        );
        return null;
      }
    },
  );

  const sources = fetchedMaybe.filter((s): s is WebResearchSource => s !== null);
  const { dossier, truncated } = buildCitedDossier(question, sources);

  return Object.freeze({
    notice: WEB_DATA_NOTICE,
    question,
    modeUsed: "local_orchestration",
    providerUsed: primaryProvider ?? "direct",
    queriesRun: Object.freeze(queries),
    sources: Object.freeze(sources),
    dossier,
    truncated,
    fallbackAttempts: Object.freeze(fallbackAttempts),
  });
}
