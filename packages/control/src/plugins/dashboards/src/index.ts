import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { definePluginAction } from "@thermite/core/api";
import * as P from "@thermite/core/plugin";
import { DASHBOARDS_PLUGIN_ACTIONS } from "./actions.ts";
import { createDashboardsStore, type DashboardsStore } from "./store.ts";

export * from "./actions.ts";
export * from "./starters.ts";
export * from "./store.ts";

export const DASHBOARDS_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);

export type DashboardsProvidedApi = Readonly<{
  manifest: P.PluginManifest;
  store: DashboardsStore;
}>;

export function createDashboardsPlugin(): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    const store = createDashboardsStore(t.sql);
    await store.init();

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

    t.registerActions([
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.list, async (input, ctx) => {
        const dashboards = await store.list(ctx.grant, {
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
          ...(input.includeBuiltin !== undefined ? { includeBuiltin: input.includeBuiltin } : {}),
        });
        return { dashboards };
      }),
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.save, async (input, ctx) => {
        const dashboard = await store.save(ctx.grant, ctx.actor.principalId, input);
        return { dashboard };
      }),
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.delete, async (input, ctx) =>
        store.delete(ctx.grant, input.dashboardId),
      ),
    ]);

    const provided: DashboardsProvidedApi = {
      manifest: DASHBOARDS_PLUGIN_MANIFEST,
      store,
    };
    t.provide(provided);
  };

  return { manifest: DASHBOARDS_PLUGIN_MANIFEST, setup };
}

export default createDashboardsPlugin;
