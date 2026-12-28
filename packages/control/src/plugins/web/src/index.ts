import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import {
  type AgentExtensionTool,
  type CampaignExtensionOverride,
  MAX_EXTENSION_TOOL_OUTPUT_BYTES,
  type PluginApi,
  type PluginManifest,
  type PluginSetup,
  parsePluginManifest,
  type RouteReq,
} from "@thermite/core/plugin";
import { sliceUtf8HeadTail, utf8ByteLength } from "@thermite/core/telemetry";
import type { ResolveHost } from "../../../walls/ssrf.ts";
import {
  ConfigureWebProviderBodySchema,
  TestWebProviderBodySchema,
  UpdateWebSettingsBodySchema,
  WEB_PLUGIN_ACTIONS,
} from "./actions.ts";
import {
  getWebProviderSpec,
  isWebProviderId,
  maskSecretHint,
  WEB_DATA_NOTICE,
  WEB_PROVIDER_CATALOG,
  type WebProviderId,
} from "./catalog.ts";
import { redactWebSecrets } from "./direct-fetch.ts";
import {
  createWebProviderEngine,
  offlineModeError,
  providerSecretKey,
  resolveActiveFetchChain,
  resolveActiveSearchChain,
  validateProviderEndpointUrl,
  validateWebProviderOptions,
  type WebProviderEngine,
} from "./providers.ts";
import { runWebResearch } from "./research.ts";
import { createWebStore, type WebProviderRecord, type WebStore } from "./store.ts";

export * from "./actions.ts";
export * from "./catalog.ts";
export * from "./direct-fetch.ts";
export * from "./providers.ts";
export * from "./research.ts";
export * from "./store.ts";

export const WEB_PLUGIN_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

export const WEB_PLUGIN_DEFAULTS = Object.freeze({
  bundled: true,
  defaultEnabled: true,
  core: false,
} as const);

const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);
const NO_STORE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export type WebPluginDeps = Readonly<{
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  now?: () => number;
}>;

export type WebProvidedApi = Readonly<{
  manifest: PluginManifest;
  store: WebStore;
  engine: WebProviderEngine;
  isAllowNonAirGappedWorkers: () => Promise<boolean>;
}>;

const PROVIDER_ROUTE_RE = /^\/v1\/plugins\/web\/providers\/([^/]+)\/(configure|credentials|test)$/;

function extractProviderId(req: RouteReq): WebProviderId {
  const fromParam = req.params?.providerId?.trim();
  const raw =
    fromParam ||
    (() => {
      const m = PROVIDER_ROUTE_RE.exec(req.path);
      if (!m?.[1]) return "";
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return "";
      }
    })();
  if (!isWebProviderId(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", `Unknown web provider "${raw}".`);
  }
  return raw;
}

function assertDirectOwnerRoute(req: RouteReq): void {
  if (req.auth?.viaWebPairing === true) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Direct interactive owner session required (blocked via web pairing).",
    );
  }
}

function parseCampaignWebHints(override?: CampaignExtensionOverride): Readonly<{
  preferredProvider?: WebProviderId;
  allowDomains: readonly string[];
  blockDomains: readonly string[];
}> {
  let preferredProvider: WebProviderId | undefined;
  const allowDomains: string[] = [];
  const blockDomains: string[] = [];
  for (const raw of override?.enabledIds ?? []) {
    if (raw.startsWith("provider:")) {
      const pid = raw.slice("provider:".length);
      if (isWebProviderId(pid)) preferredProvider = pid;
    } else if (raw.startsWith("allow:")) {
      const dom = raw.slice("allow:".length).trim().toLowerCase();
      if (dom) allowDomains.push(dom);
    } else if (isWebProviderId(raw) && !preferredProvider) {
      preferredProvider = raw;
    }
  }
  for (const raw of override?.disabledIds ?? []) {
    if (raw.startsWith("block:")) {
      const dom = raw.slice("block:".length).trim().toLowerCase();
      if (dom) blockDomains.push(dom);
    }
  }
  return {
    ...(preferredProvider ? { preferredProvider } : {}),
    allowDomains,
    blockDomains,
  };
}

/**
 * Evaluates whether a specific tool (`web_search`, `web_fetch`, `web_research`) is opted in for
 * `worker_code` under `manifest.extensions.web.roleOverrides`, matching both role-first and
 * entry-first layouts cleanly (aligned with Core Trust-Wall).
 */
function isWorkerCodeToolOptedIn(
  override: CampaignExtensionOverride | undefined,
  toolName: "web_search" | "web_fetch" | "web_research",
): boolean {
  if (!override || override.enabled === false || !override.roleOverrides) return false;
  const ro = override.roleOverrides;
  const checkKey = (key: string): boolean | undefined => {
    const roleFirst = ro.worker_code?.[key];
    if (typeof roleFirst === "boolean") return roleFirst;
    const entryFirst = ro[key]?.worker_code;
    if (typeof entryFirst === "boolean") return entryFirst;
    return undefined;
  };
  const exact = checkKey(toolName);
  if (exact !== undefined) return exact;
  const transportKey = toolName === "web_fetch" ? "web_fetch" : "web_search";
  const byTransport = checkKey(transportKey);
  if (byTransport !== undefined) return byTransport;
  const wildcard = checkKey("web") ?? checkKey("enabled") ?? checkKey("all");
  return wildcard === true;
}

function serializeProviderSummary(
  specId: WebProviderId,
  rec: WebProviderRecord | undefined,
  parallelFreeEnabled: boolean,
) {
  const spec = getWebProviderSpec(specId);
  if (!spec) {
    throw new ThermiteError("INTERNAL", `Missing catalog entry for "${specId}".`);
  }
  const isDirect = spec.id === "direct";
  const isParallelFree = spec.id === "parallel-free";
  const enabled = isDirect ? true : isParallelFree ? parallelFreeEnabled : Boolean(rec?.enabled);
  const configured = isDirect || isParallelFree || Boolean(rec);
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    capabilities: [...spec.capabilities],
    authKind: spec.authKind,
    ...(spec.defaultBaseUrl ? { defaultBaseUrl: spec.defaultBaseUrl } : {}),
    summary: spec.summary,
    ...(spec.licenseNote ? { licenseNote: spec.licenseNote } : {}),
    requiresSecret: spec.requiresSecret,
    allowHttpLan: spec.allowHttpLan,
    alwaysEnabled: Boolean(spec.alwaysEnabled),
    configured,
    enabled,
    baseUrl: rec?.baseUrl || spec.defaultBaseUrl || "",
    hasSecret: Boolean(rec?.hasSecret),
    secretHint: rec?.secretHint ?? "",
    health: isDirect ? ("ready" as const) : (rec?.lastHealth ?? ("untested" as const)),
    healthDetail:
      rec?.lastHealthDetail || (isDirect ? "Built-in SSRF-safe HTML-to-Markdown fetcher" : ""),
    lastTestedAt: rec?.lastTestedAt ?? null,
    options: { ...(rec?.options ?? {}) },
  };
}

function serializeToolOutput(payload: unknown): string {
  const scrubbed = redactWebSecrets(JSON.stringify(payload));
  if (utf8ByteLength(scrubbed) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES) return scrubbed;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    const shrinkField =
      typeof obj.markdown === "string"
        ? "markdown"
        : typeof obj.dossier === "string"
          ? "dossier"
          : null;
    if (shrinkField) {
      const emptyEncoded = redactWebSecrets(
        JSON.stringify({ ...obj, [shrinkField]: "", truncated: true }),
      );
      const overhead = utf8ByteLength(emptyEncoded);
      let budget = Math.max(0, MAX_EXTENSION_TOOL_OUTPUT_BYTES - overhead - 32);
      let candidate = obj[shrinkField] as string;
      let encoded = scrubbed;
      for (let i = 0; i < 6 && utf8ByteLength(encoded) > MAX_EXTENSION_TOOL_OUTPUT_BYTES; i += 1) {
        candidate = budget > 0 ? sliceUtf8HeadTail(candidate, budget) : "";
        encoded = redactWebSecrets(
          JSON.stringify({ ...obj, [shrinkField]: candidate, truncated: true }),
        );
        const over = utf8ByteLength(encoded) - MAX_EXTENSION_TOOL_OUTPUT_BYTES;
        if (over <= 0) return encoded;
        budget = Math.max(0, Math.floor(utf8ByteLength(candidate) - over - 64));
      }
      if (utf8ByteLength(encoded) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES) return encoded;
    }
  }
  return sliceUtf8HeadTail(scrubbed, MAX_EXTENSION_TOOL_OUTPUT_BYTES);
}

export function createWebPlugin(deps?: WebPluginDeps): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = async (t: PluginApi) => {
    const store = createWebStore(t.sql);
    await store.init();

    const engine = createWebProviderEngine({
      store,
      getSecret: (k) => t.secrets.get(k),
      isOfflineMode: () => t.isOfflineMode(),
      baseFetch: deps?.fetch,
      resolveHost: deps?.resolveHost,
      now: deps?.now,
    });

    // -------------------------------------------------------------------------
    // 1. Public Browser ESM UI Asset (`GET /v1/plugins/web/ui.js`)
    // -------------------------------------------------------------------------
    let cachedUiJs: string | null = null;
    t.route(
      "GET",
      "/ui.js",
      async () => {
        if (cachedUiJs === null) {
          cachedUiJs = await readFile(UI_CLIENT_URL, "utf8");
        }
        return {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
          body: cachedUiJs,
        };
      },
      { auth: "public" },
    );

    // -------------------------------------------------------------------------
    // 2. Five Plugin Actions (`web.{status,providers_list,search,fetch,research}`)
    // -------------------------------------------------------------------------
    t.registerActions([
      definePluginAction(WEB_PLUGIN_ACTIONS.status, async () => {
        const [offlineMode, settings, records] = await Promise.all([
          t.isOfflineMode(),
          store.getSettings(),
          store.listProviders(),
        ]);
        const byId = new Map(records.map((r) => [r.providerId, r]));
        const activeSearch = offlineMode ? [] : resolveActiveSearchChain(settings, byId);
        const activeFetch = offlineMode ? [] : resolveActiveFetchChain(settings, byId);
        const configuredCount = records.filter(
          (r) => r.providerId === "direct" || r.enabled || r.hasSecret || Boolean(r.baseUrl),
        ).length;
        return {
          enabled: true as const,
          offlineMode,
          searchOrder: [...settings.searchOrder],
          fetchOrder: [...settings.fetchOrder],
          activeSearchProviders: [...activeSearch],
          activeFetchProviders: [...activeFetch],
          parallelFreeEnabled: settings.parallelFreeEnabled,
          allowNonAirGappedWorkers: settings.allowNonAirGappedWorkers,
          maxCallsPerTurn: settings.maxCallsPerTurn,
          requestTimeoutMs: settings.requestTimeoutMs,
          maxBodyBytes: settings.maxBodyBytes,
          allowDomains: [...settings.allowDomains],
          blockDomains: [...settings.blockDomains],
          providerCount: WEB_PROVIDER_CATALOG.length,
          configuredCount,
        };
      }),

      definePluginAction(WEB_PLUGIN_ACTIONS.providersList, async () => {
        const [offlineMode, settings, records] = await Promise.all([
          t.isOfflineMode(),
          store.getSettings(),
          store.listProviders(),
        ]);
        const byId = new Map(records.map((r) => [r.providerId, r]));
        return {
          offlineMode,
          searchOrder: [...settings.searchOrder],
          fetchOrder: [...settings.fetchOrder],
          parallelFreeEnabled: settings.parallelFreeEnabled,
          allowNonAirGappedWorkers: settings.allowNonAirGappedWorkers,
          maxCallsPerTurn: settings.maxCallsPerTurn,
          requestTimeoutMs: settings.requestTimeoutMs,
          maxBodyBytes: settings.maxBodyBytes,
          allowDomains: [...settings.allowDomains],
          blockDomains: [...settings.blockDomains],
          providers: WEB_PROVIDER_CATALOG.map((spec) =>
            serializeProviderSummary(spec.id, byId.get(spec.id), settings.parallelFreeEnabled),
          ),
        };
      }),

      definePluginAction(WEB_PLUGIN_ACTIONS.search, async (input) => {
        const out = await engine.search(input);
        return {
          notice: out.notice,
          query: out.query,
          providerUsed: out.providerUsed,
          fallbackAttempts: [...out.fallbackAttempts],
          results: [...out.results],
        };
      }),

      definePluginAction(WEB_PLUGIN_ACTIONS.fetch, async (input) => {
        const out = await engine.fetchUrl(input);
        return {
          notice: out.notice,
          url: out.url,
          finalUrl: out.finalUrl,
          title: out.title,
          providerUsed: out.providerUsed,
          contentType: out.contentType,
          truncated: out.truncated,
          sha256: out.sha256,
          markdown: out.markdown,
          fallbackAttempts: [...out.fallbackAttempts],
        };
      }),

      definePluginAction(WEB_PLUGIN_ACTIONS.research, async (input) => {
        const out = await runWebResearch(engine, input, { resolveHost: deps?.resolveHost });
        return {
          notice: out.notice,
          question: out.question,
          modeUsed: out.modeUsed,
          providerUsed: out.providerUsed,
          queriesRun: [...out.queriesRun],
          sources: [...out.sources],
          ...(out.synthesis !== undefined ? { synthesis: out.synthesis } : {}),
          dossier: out.dossier,
          truncated: out.truncated,
          fallbackAttempts: [...out.fallbackAttempts],
        };
      }),
    ]);

    // -------------------------------------------------------------------------
    // 3. Four Owner-Only Management Routes (`auth: "owner"`, audited in `thermite_audit`)
    // -------------------------------------------------------------------------
    t.route(
      "POST",
      "/providers/:providerId/configure",
      async (req) => {
        assertDirectOwnerRoute(req);
        const providerId = extractProviderId(req);
        const spec = getWebProviderSpec(providerId);
        if (!spec) {
          throw new ThermiteError("VALIDATION_ERROR", `Unknown web provider "${providerId}".`);
        }
        const parsed = ConfigureWebProviderBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider configure payload.", {
            issues: parsed.error.issues,
          });
        }
        const body = parsed.data;
        const [existing, curSettings] = await Promise.all([
          store.getProvider(providerId),
          store.getSettings(),
        ]);

        let nextBaseUrl = existing?.baseUrl || spec.defaultBaseUrl || "";
        if (body.baseUrl !== undefined) {
          const trimmedUrl = body.baseUrl.trim();
          if (trimmedUrl) {
            nextBaseUrl = await validateProviderEndpointUrl(
              spec,
              trimmedUrl,
              deps?.resolveHost,
              true,
            );
          } else {
            nextBaseUrl = spec.defaultBaseUrl || "";
          }
        }

        let nextHasSecret = existing?.hasSecret ?? false;
        let nextSecretHint = existing?.secretHint ?? "";
        const rawKey = body.apiKey?.trim() ?? "";
        if (body.clearSecret) {
          await t.secrets.set(providerSecretKey(providerId), null);
          nextHasSecret = false;
          nextSecretHint = "";
        } else if (rawKey) {
          await t.secrets.set(providerSecretKey(providerId), rawKey);
          nextHasSecret = true;
          nextSecretHint = maskSecretHint(rawKey);
        }

        const nextEnabled =
          providerId === "direct"
            ? true
            : body.enabled !== undefined
              ? body.enabled
              : (existing?.enabled ?? true);
        if (spec.requiresSecret && nextEnabled && !nextHasSecret) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Provider "${spec.name}" requires an API key before enabling.`,
          );
        }

        const mergedOptions =
          body.options !== undefined
            ? { ...(existing?.options ?? {}), ...body.options }
            : (existing?.options ?? {});
        const nextOptions = await validateWebProviderOptions(
          spec,
          mergedOptions,
          deps?.resolveHost,
        );

        const saved = await store.upsertProvider({
          providerId,
          enabled: nextEnabled,
          baseUrl: nextBaseUrl,
          hasSecret: nextHasSecret,
          secretHint: nextSecretHint,
          options: nextOptions,
          ...(rawKey || body.baseUrl !== undefined
            ? { lastHealth: "untested", lastHealthDetail: "Configuration updated" }
            : {}),
        });

        const nextSearchOrder = [...curSettings.searchOrder];
        let nextFetchOrder = [...curSettings.fetchOrder];
        let nextParallelFree = curSettings.parallelFreeEnabled;

        if (providerId === "parallel-free") {
          nextParallelFree = nextEnabled;
          if (!nextSearchOrder.includes("parallel-free")) {
            nextSearchOrder.push("parallel-free");
          }
        } else {
          if (
            spec.capabilities.includes("search") &&
            nextEnabled &&
            !nextSearchOrder.includes(providerId)
          ) {
            const pfIdx = nextSearchOrder.indexOf("parallel-free");
            if (pfIdx >= 0) nextSearchOrder.splice(pfIdx, 0, providerId);
            else nextSearchOrder.push(providerId);
          }
          if (
            spec.capabilities.includes("fetch") &&
            nextEnabled &&
            !nextFetchOrder.includes(providerId)
          ) {
            if (providerId === "firecrawl-local") {
              nextFetchOrder = ["firecrawl-local", ...nextFetchOrder];
            } else {
              nextFetchOrder.push(providerId);
            }
          }
        }

        const updatedSettings = await store.updateSettings({
          searchOrder: nextSearchOrder,
          fetchOrder: nextFetchOrder,
          parallelFreeEnabled: nextParallelFree,
        });

        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: {
            provider: serializeProviderSummary(
              providerId,
              saved,
              updatedSettings.parallelFreeEnabled,
            ),
            searchOrder: [...updatedSettings.searchOrder],
            fetchOrder: [...updatedSettings.fetchOrder],
            parallelFreeEnabled: updatedSettings.parallelFreeEnabled,
          },
        };
      },
      { auth: "owner" },
    );

    t.route(
      "DELETE",
      "/providers/:providerId/credentials",
      async (req) => {
        assertDirectOwnerRoute(req);
        const providerId = extractProviderId(req);
        const spec = getWebProviderSpec(providerId);
        if (!spec) {
          throw new ThermiteError("VALIDATION_ERROR", `Unknown web provider "${providerId}".`);
        }
        await t.secrets.set(providerSecretKey(providerId), null);

        const removeEntry = req.query.remove === "true" || req.query.remove === "1";
        const curSettings = await store.getSettings();
        if (removeEntry && providerId !== "direct") {
          await store.deleteProvider(providerId);
          const nextSearch = curSettings.searchOrder.filter((id) => id !== providerId);
          const nextFetch = curSettings.fetchOrder.filter((id) => id !== providerId);
          await store.updateSettings({
            searchOrder: nextSearch.length > 0 ? nextSearch : ["parallel-free"],
            fetchOrder: nextFetch.includes("direct") ? nextFetch : [...nextFetch, "direct"],
            ...(providerId === "parallel-free" ? { parallelFreeEnabled: false } : {}),
          });
          return {
            status: 200,
            headers: NO_STORE_HEADERS,
            body: { providerId, cleared: true, removed: true },
          };
        }

        const existing = await store.getProvider(providerId);
        const updated = await store.upsertProvider({
          providerId,
          enabled:
            providerId === "direct"
              ? true
              : spec.requiresSecret
                ? false
                : (existing?.enabled ?? false),
          hasSecret: false,
          secretHint: "",
          lastHealth: providerId === "direct" ? "ready" : "untested",
          lastHealthDetail:
            providerId === "direct"
              ? "Built-in SSRF-safe HTML-to-Markdown fetcher"
              : "Credentials cleared",
        });
        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: {
            providerId,
            cleared: true,
            removed: false,
            provider: serializeProviderSummary(
              providerId,
              updated,
              curSettings.parallelFreeEnabled,
            ),
          },
        };
      },
      { auth: "owner" },
    );

    t.route(
      "POST",
      "/providers/:providerId/test",
      async (req) => {
        assertDirectOwnerRoute(req);
        const providerId = extractProviderId(req);
        const parsed = TestWebProviderBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider test payload.", {
            issues: parsed.error.issues,
          });
        }
        const result = await engine.testProvider(providerId, {
          ...parsed.data,
          signal: req.signal,
        });
        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: result,
        };
      },
      { auth: "owner" },
    );

    t.route(
      "PATCH",
      "/settings",
      async (req) => {
        assertDirectOwnerRoute(req);
        const parsed = UpdateWebSettingsBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid web settings payload.", {
            issues: parsed.error.issues,
          });
        }
        const updated = await store.updateSettings(parsed.data);
        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: { settings: updated },
        };
      },
      { auth: "owner" },
    );

    // -------------------------------------------------------------------------
    // 4. AgentRoleExtension (`web_search`, `web_fetch`, `web_research`)
    // -------------------------------------------------------------------------
    t.registerAgentExtension({
      id: "web",
      roles: ["teacher", "worker_research", "worker_code"],

      async getPromptSection(ctx) {
        if (
          ctx.role === "reviewer" ||
          ctx.role === "auditor" ||
          ctx.role === "combiner" ||
          ctx.offlineMode ||
          (await t.isOfflineMode())
        ) {
          return null;
        }
        if (ctx.campaignConfig?.enabled === false) return null;
        const [settings, records] = await Promise.all([store.getSettings(), store.listProviders()]);
        if (ctx.role === "worker_code") {
          const allowed =
            settings.allowNonAirGappedWorkers &&
            (isWorkerCodeToolOptedIn(ctx.campaignConfig, "web_search") ||
              isWorkerCodeToolOptedIn(ctx.campaignConfig, "web_fetch") ||
              isWorkerCodeToolOptedIn(ctx.campaignConfig, "web_research"));
          if (!allowed) return null;
        }
        const byId = new Map(records.map((r) => [r.providerId, r]));
        const searchChain = resolveActiveSearchChain(settings, byId);
        const activeTools = [
          "web_fetch",
          ...(searchChain.length > 0 ? ["web_search", "web_research"] : []),
        ];
        const lines = [
          `### Bundled Web Research Tools (${activeTools.join(", ")})`,
          `- Active tools: ${activeTools.map((n) => `\`${n}\``).join(", ")} (read-only, capped at ${settings.maxCallsPerTurn} calls/turn).`,
          `- ${WEB_DATA_NOTICE}`,
        ];
        if (ctx.role === "teacher") {
          lines.push(
            "- Distill verified external specifications, papers, or API details with verbatim source URLs into concise `research/*.md` Knowledge Base notes via `kb_write` rather than pasting raw web pages.",
          );
        }
        return lines.join("\n");
      },

      async getTools(ctx): Promise<readonly AgentExtensionTool[]> {
        if (ctx.role === "reviewer" || ctx.role === "auditor" || ctx.role === "combiner") {
          return [];
        }
        if (ctx.offlineMode || (await t.isOfflineMode())) return [];
        if (ctx.campaignConfig?.enabled === false) return [];

        const [settings, records] = await Promise.all([store.getSettings(), store.listProviders()]);

        const allowToolForRole = (
          toolName: "web_search" | "web_fetch" | "web_research",
        ): boolean => {
          if (ctx.role === "teacher" || ctx.role === "worker_research") return true;
          if (ctx.role === "worker_code") {
            return (
              settings.allowNonAirGappedWorkers === true &&
              isWorkerCodeToolOptedIn(ctx.campaignConfig, toolName)
            );
          }
          return false;
        };

        const hints = parseCampaignWebHints(ctx.campaignConfig);
        const byId = new Map(records.map((r) => [r.providerId, r]));
        const hasSearch =
          resolveActiveSearchChain(settings, byId, hints.preferredProvider).length > 0;

        let turnCalls = 0;
        const maxCalls = settings.maxCallsPerTurn;
        const consumeTurnBudget = (toolName: string) => {
          if (turnCalls >= maxCalls) {
            throw new ThermiteError(
              "FORBIDDEN",
              `Web tool "${toolName}" exceeded per-turn call budget (${maxCalls} calls/turn).`,
            );
          }
          turnCalls += 1;
        };

        const tools: AgentExtensionTool[] = [];

        if (allowToolForRole("web_fetch")) {
          tools.push({
            name: "web_fetch",
            description:
              "Fetch a public HTTP/HTTPS URL and return clean LLM-ready Markdown (SSRF-protected, bounded <= 2 MiB read).",
            inputSchema: {
              type: "object",
              properties: {
                url: { type: "string", description: "Public HTTP/HTTPS URL to fetch." },
                maxChars: {
                  type: "integer",
                  minimum: 500,
                  maximum: 55000,
                  description: "Optional max characters to return (default 24000).",
                },
                format: { type: "string", enum: ["markdown", "text"] },
                onlyMainContent: { type: "boolean" },
              },
              required: ["url"],
            },
            idempotent: true,
            writes: false as const,
            readOnly: true as const,
            destructive: false as const,
            transport: "web_fetch" as const,
            usesSecrets: false,
            async execute(input, execCtx) {
              if (execCtx.signal.aborted) {
                throw new ThermiteError("CONFLICT", 'Tool "web_fetch" aborted.');
              }
              if (await t.isOfflineMode()) throw offlineModeError();
              consumeTurnBudget("web_fetch");
              const rec =
                input && typeof input === "object" && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : {};
              const out = await engine.fetchUrl(
                {
                  url: typeof rec.url === "string" ? rec.url : "",
                  ...(typeof rec.maxChars === "number" ? { maxChars: rec.maxChars } : {}),
                  ...(rec.format === "markdown" || rec.format === "text"
                    ? { format: rec.format }
                    : {}),
                  ...(typeof rec.onlyMainContent === "boolean"
                    ? { onlyMainContent: rec.onlyMainContent }
                    : {}),
                },
                {
                  signal: execCtx.signal,
                  extraAllowDomains: hints.allowDomains,
                  extraBlockDomains: hints.blockDomains,
                },
              );
              return serializeToolOutput(out);
            },
          });
        }

        if (hasSearch && allowToolForRole("web_search")) {
          tools.push({
            name: "web_search",
            description:
              "Search the public web across configured search backends with automatic failover, returning titles, URLs, and snippets.",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string", description: "Search query string." },
                count: {
                  type: "integer",
                  minimum: 1,
                  maximum: 20,
                  description: "Maximum number of results (default 5).",
                },
                domains: {
                  type: "array",
                  items: { type: "string" },
                  description: "Optional allowlist of domains to restrict search results.",
                },
                excludeDomains: {
                  type: "array",
                  items: { type: "string" },
                  description: "Optional blocklist of domains to exclude.",
                },
                recency: { type: "string", enum: ["day", "week", "month", "year"] },
                topic: { type: "string", enum: ["general", "news", "academic"] },
              },
              required: ["query"],
            },
            idempotent: true,
            writes: false as const,
            readOnly: true as const,
            destructive: false as const,
            transport: "web_search" as const,
            usesSecrets: false,
            async execute(input, execCtx) {
              if (execCtx.signal.aborted) {
                throw new ThermiteError("CONFLICT", 'Tool "web_search" aborted.');
              }
              if (await t.isOfflineMode()) throw offlineModeError();
              consumeTurnBudget("web_search");
              const rec =
                input && typeof input === "object" && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : {};
              const out = await engine.search(
                {
                  query: typeof rec.query === "string" ? rec.query : "",
                  ...(typeof rec.count === "number" ? { count: rec.count } : {}),
                  ...(Array.isArray(rec.domains)
                    ? { domains: rec.domains.filter((d): d is string => typeof d === "string") }
                    : {}),
                  ...(Array.isArray(rec.excludeDomains)
                    ? {
                        excludeDomains: rec.excludeDomains.filter(
                          (d): d is string => typeof d === "string",
                        ),
                      }
                    : {}),
                  ...(rec.recency === "day" ||
                  rec.recency === "week" ||
                  rec.recency === "month" ||
                  rec.recency === "year"
                    ? { recency: rec.recency }
                    : {}),
                  ...(rec.topic === "general" || rec.topic === "news" || rec.topic === "academic"
                    ? { topic: rec.topic }
                    : {}),
                  ...(hints.preferredProvider ? { provider: hints.preferredProvider } : {}),
                },
                {
                  signal: execCtx.signal,
                  extraAllowDomains: hints.allowDomains,
                  extraBlockDomains: hints.blockDomains,
                },
              );
              return serializeToolOutput(out);
            },
          });
        }

        if (hasSearch && allowToolForRole("web_research")) {
          tools.push({
            name: "web_research",
            description:
              "Perform deeper multi-source web research (fan-out search + top-source Markdown fetch or native deep research) and return a URL-cited evidence dossier.",
            inputSchema: {
              type: "object",
              properties: {
                question: { type: "string", description: "Technical research question." },
                queries: {
                  type: "array",
                  items: { type: "string" },
                  maxItems: 3,
                  description: "Optional up to 3 explicit search queries.",
                },
                maxSources: {
                  type: "integer",
                  minimum: 1,
                  maximum: 6,
                  description: "Maximum sources to fetch (default 4, max 6).",
                },
                maxCharsPerSource: {
                  type: "integer",
                  minimum: 500,
                  maximum: 14000,
                },
                mode: { type: "string", enum: ["auto", "native_deep", "local_orchestration"] },
              },
              required: ["question"],
            },
            idempotent: true,
            writes: false as const,
            readOnly: true as const,
            destructive: false as const,
            transport: "web_search" as const,
            usesSecrets: false,
            async execute(input, execCtx) {
              if (execCtx.signal.aborted) {
                throw new ThermiteError("CONFLICT", 'Tool "web_research" aborted.');
              }
              if (await t.isOfflineMode()) throw offlineModeError();
              consumeTurnBudget("web_research");
              const rec =
                input && typeof input === "object" && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : {};
              const out = await runWebResearch(
                engine,
                {
                  question: typeof rec.question === "string" ? rec.question : "",
                  ...(Array.isArray(rec.queries)
                    ? { queries: rec.queries.filter((q): q is string => typeof q === "string") }
                    : {}),
                  ...(typeof rec.maxSources === "number" ? { maxSources: rec.maxSources } : {}),
                  ...(typeof rec.maxCharsPerSource === "number"
                    ? { maxCharsPerSource: rec.maxCharsPerSource }
                    : {}),
                  ...(rec.mode === "auto" ||
                  rec.mode === "native_deep" ||
                  rec.mode === "local_orchestration"
                    ? { mode: rec.mode }
                    : {}),
                  ...(hints.preferredProvider ? { provider: hints.preferredProvider } : {}),
                },
                {
                  resolveHost: deps?.resolveHost,
                  signal: execCtx.signal,
                  extraAllowDomains: hints.allowDomains,
                  extraBlockDomains: hints.blockDomains,
                },
              );
              return serializeToolOutput(out);
            },
          });
        }

        return tools;
      },
    });

    // -------------------------------------------------------------------------
    // 5. Teacher Lifecycle Hook (`teacher.before_round`)
    // -------------------------------------------------------------------------
    t.registerHook(
      "teacher.before_round",
      async (input) => {
        if (await t.isOfflineMode()) return undefined;
        const [settings, records] = await Promise.all([store.getSettings(), store.listProviders()]);
        const byId = new Map(records.map((r) => [r.providerId, r]));
        const searchChain = resolveActiveSearchChain(settings, byId);
        const fetchChain = resolveActiveFetchChain(settings, byId);
        const capabilities =
          searchChain.length > 0
            ? `web_search/web_research (${searchChain.join(" -> ")}) and web_fetch (${fetchChain.join(" -> ")})`
            : `web_fetch (${fetchChain.join(" -> ")}; no external search provider configured yet)`;
        const parts: string[] = [
          `Bundled web plugin active: ${capabilities} (max ${settings.maxCallsPerTurn} calls/turn).`,
        ];
        if (input.reason === "kickoff") {
          parts.push(
            "Kickoff pass: verify unfamiliar external APIs, specifications, papers, or repositories against primary sources and distill URL-cited findings into concise research/*.md KB notes via kb_write so workers start grounded.",
          );
        } else if (input.pendingRequests.length > 0 || input.focusTopic) {
          parts.push(
            "Prioritize answering the pending worker research requests and focus topic with primary-source verification, saving concise URL-cited notes under research/*.md via kb_write (never dump raw unedited web pages to KB).",
          );
        } else {
          parts.push(
            "When external verification helps unblock workers, verify against primary sources and save concise URL-cited notes under research/*.md via kb_write.",
          );
        }
        return { extraPrompt: parts.join(" ") };
      },
      { priority: 50 },
    );

    const provided: WebProvidedApi = {
      manifest: WEB_PLUGIN_MANIFEST,
      store,
      engine,
      isAllowNonAirGappedWorkers: async () => (await store.getSettings()).allowNonAirGappedWorkers,
    };
    t.provide(provided);
  };

  return { manifest: WEB_PLUGIN_MANIFEST, setup };
}

export const createPlugin = createWebPlugin;
export default createWebPlugin;
