import { readFileSync } from "node:fs";
import {
  AGENT_EXTENSION_CONFIGURABLE_ROLES,
  type AgentExtensionSkillPackage,
  type AgentExtensionTool,
  type CampaignExtensionOverride,
  type PluginApi,
  type PluginManifest,
  type PluginSetup,
  parsePluginManifest,
  roleAllowsExternalTools,
  roleAllowsSecretOrStdioTools,
} from "@thermite/core/plugin";
import { registerSkillsMcpActionsAndRoutes } from "./actions.ts";
import {
  loadBuiltInStarterPacks,
  resolveEffectiveEntriesForRole,
  resolveEffectiveMatrix,
} from "./catalog.ts";
import { buildHttpMcpExtensionTools } from "./mcp-client.ts";
import type { ResolveHost } from "./ssrf.ts";
import {
  buildStdioMcpExtensionTools,
  createStdioMcpRunner,
  type StdioMcpRunner,
  type StdioMcpRunnerOptions,
} from "./stdio-runner.ts";
import { createSkillsMcpStore, type SkillsMcpStore } from "./store.ts";
import { buildWebSearchExtensionTools } from "./web-search.ts";

export * from "./actions.ts";
export * from "./catalog.ts";
export * from "./mcp-client.ts";
export * from "./ssrf.ts";
export * from "./stdio-runner.ts";
export * from "./store.ts";
export * from "./web-search.ts";
export * from "./zip.ts";

export const SKILLS_MCP_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const UI_CLIENT_JS = readFileSync(new URL("../ui/client.mjs", import.meta.url), "utf8");
const UI_JS_HEADERS = Object.freeze({
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

const STARTER_SEED_CACHE_KEY = "starter_packs_seeded_v1";

export type SkillsMcpPluginOptions = Readonly<{
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
  seedStarterPacks?: boolean;
  stdio?: Omit<StdioMcpRunnerOptions, "signal">;
}>;

export type SkillsMcpProvidedApi = Readonly<{
  manifest: PluginManifest;
  store: SkillsMcpStore;
  stdioRunner: StdioMcpRunner;
  resolveEffective: (
    override?: CampaignExtensionOverride,
  ) => Promise<Record<string, readonly string[]>>;
}>;

export function createSkillsMcpPlugin(opts?: SkillsMcpPluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = async (t: PluginApi) => {
    const store = createSkillsMcpStore(t.sql);
    await store.init();

    // Seed built-in static starter packs strictly once on initial activation (never resurrecting deleted packs).
    if (opts?.seedStarterPacks !== false) {
      const marker = await store.getCache(STARTER_SEED_CACHE_KEY);
      if (!marker) {
        const starterPacks = loadBuiltInStarterPacks();
        for (const pack of starterPacks) {
          const exists = await store.getEntry(pack.id);
          if (!exists) {
            await store.createEntry({
              id: pack.id,
              kind: "skill_package",
              name: pack.name,
              description: pack.description,
              source: pack.source,
              enabled: true,
              files: pack.parsed.files,
              manifestSha256: pack.parsed.manifestSha256,
              roles: pack.defaultRoles,
            });
          }
        }
        await store.setCache(STARTER_SEED_CACHE_KEY, {
          seeded: true,
          version: SKILLS_MCP_MANIFEST.version,
        });
      }
    }

    const stdioRunner = createStdioMcpRunner({
      ...opts?.stdio,
      signal: t.signal,
    });

    // Zero-bare-import browser ESM UI bundle at /v1/plugins/skills-mcp/ui.js
    t.route(
      "GET",
      "/ui.js",
      () => ({
        status: 200,
        headers: UI_JS_HEADERS,
        body: UI_CLIENT_JS,
      }),
      { auth: "public" },
    );

    registerSkillsMcpActionsAndRoutes(t, {
      store,
      stdioRunner,
      baseFetch: opts?.baseFetch,
      resolveHost: opts?.resolveHost,
      timeoutMs: opts?.timeoutMs,
    });

    // Surface verified static skill packages & strict allowlisted read-only tools into Core's Trust-Wall.
    t.registerAgentExtension({
      id: "skills-mcp",
      roles: AGENT_EXTENSION_CONFIGURABLE_ROLES,
      async getPromptSkills(ctx): Promise<readonly AgentExtensionSkillPackage[]> {
        if (ctx.role === "combiner") return [];
        const entries = await store.listEntries("skill_package");
        const active = resolveEffectiveEntriesForRole(entries, ctx.role, ctx.campaignConfig);
        return active.map((entry) => {
          const skillMd = entry.files.find((f) => f.path === "SKILL.md")?.contentUtf8 ?? "";
          return {
            id: entry.id,
            name: entry.name,
            description: entry.description,
            source: entry.source,
            manifestSha256: entry.manifestSha256,
            markdown: skillMd,
            files: entry.files.map((f) => ({
              path: f.path,
              contentUtf8: f.contentUtf8,
              sha256: f.sha256,
            })),
            roles: [ctx.role],
          };
        });
      },
      async getTools(ctx): Promise<readonly AgentExtensionTool[]> {
        if (ctx.role === "combiner" || !roleAllowsExternalTools(ctx.role)) return [];
        const entries = await store.listEntries();
        const active = resolveEffectiveEntriesForRole(entries, ctx.role, ctx.campaignConfig);
        const offline = Boolean(ctx.offlineMode) || (await t.isOfflineMode());
        const tools: AgentExtensionTool[] = [];

        for (const entry of active) {
          if (entry.kind === "http_mcp") {
            if (offline) continue;
            tools.push(
              ...buildHttpMcpExtensionTools(entry, {
                isOfflineMode: () => t.isOfflineMode(),
                getLiveEntry: (id) => store.getEntry(id),
                getSecret: (key) => t.secrets.get(key),
                baseFetch: opts?.baseFetch,
                resolveHost: opts?.resolveHost,
                timeoutMs: opts?.timeoutMs,
              }),
            );
          } else if (entry.kind === "web_search") {
            if (offline) continue;
            tools.push(
              ...buildWebSearchExtensionTools(entry, {
                isOfflineMode: () => t.isOfflineMode(),
                getLiveEntry: (id) => store.getEntry(id),
                getSecret: (key) => t.secrets.get(key),
                baseFetch: opts?.baseFetch,
                resolveHost: opts?.resolveHost,
                timeoutMs: opts?.timeoutMs,
              }),
            );
          } else if (entry.kind === "stdio_mcp") {
            if (!roleAllowsSecretOrStdioTools(ctx.role)) continue;
            tools.push(
              ...buildStdioMcpExtensionTools(entry, {
                runner: stdioRunner,
                getLiveEntry: (id) => store.getEntry(id),
              }),
            );
          }
        }
        return tools;
      },
    });

    const provided: SkillsMcpProvidedApi = {
      manifest: SKILLS_MCP_MANIFEST,
      store,
      stdioRunner,
      resolveEffective: async (override) =>
        resolveEffectiveMatrix(await store.listEntries(), override),
    };
    t.provide(provided);

    return async () => {
      await stdioRunner.dispose();
    };
  };

  return { manifest: SKILLS_MCP_MANIFEST, setup };
}

export const createPlugin = createSkillsMcpPlugin;
export default createSkillsMcpPlugin;
