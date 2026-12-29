import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import * as P from "@thermite/core/plugin";
import { mountPluginUiAssetRoute } from "../../loader.ts";
import { DASHBOARDS_PLUGIN_ACTIONS } from "./actions.ts";
import { createDashboardsStore, type DashboardsStore } from "./store.ts";

export * from "./actions.ts";
export * from "./starters.ts";
export * from "./store.ts";

export const DASHBOARDS_EDITABLE_CAPABILITY = "dashboards.editable" as const;
export const DASHBOARDS_EDITABLE_REQUIRED_MESSAGE =
  "Custom dashboard editing requires Thermite Pro or Enterprise.";

export const DASHBOARDS_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);

export type DashboardsProvidedApi = Readonly<{
  manifest: P.PluginManifest;
  store: DashboardsStore;
  isEditable: () => boolean;
}>;

function hasEditableCapability(api: Record<string, unknown> | null | undefined): boolean {
  if (!api || typeof api !== "object") return false;
  if (api[DASHBOARDS_EDITABLE_CAPABILITY] === true) return true;
  if (api.editable === true) return true;
  if (
    Array.isArray(api.capabilities) &&
    api.capabilities.includes(DASHBOARDS_EDITABLE_CAPABILITY)
  ) {
    return true;
  }
  return false;
}

function isDashboardsEditable(t: P.PluginApi): boolean {
  return t.dependents().some((dep) => hasEditableCapability(dep.api));
}

export function createDashboardsPlugin(): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    const store = createDashboardsStore(t.sql);
    await store.init();
    const isEditable = () => isDashboardsEditable(t);

    await mountPluginUiAssetRoute(t, {
      pluginName: "dashboards",
      filePath: UI_CLIENT_URL,
    });

    t.registerActions([
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.list, async (input, ctx) => {
        const dashboards = await store.list(ctx.grant, {
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
          ...(input.includeBuiltin !== undefined ? { includeBuiltin: input.includeBuiltin } : {}),
        });
        return { dashboards, editable: isEditable() };
      }),
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.save, async (input, ctx) => {
        if (!isEditable()) {
          throw new ThermiteError("FORBIDDEN", DASHBOARDS_EDITABLE_REQUIRED_MESSAGE);
        }
        const dashboard = await store.save(ctx.grant, ctx.actor.principalId, input);
        return { dashboard };
      }),
      definePluginAction(DASHBOARDS_PLUGIN_ACTIONS.delete, async (input, ctx) => {
        if (!isEditable()) {
          throw new ThermiteError("FORBIDDEN", DASHBOARDS_EDITABLE_REQUIRED_MESSAGE);
        }
        return store.delete(ctx.grant, input.dashboardId);
      }),
    ]);

    const provided: DashboardsProvidedApi = {
      manifest: DASHBOARDS_PLUGIN_MANIFEST,
      store,
      isEditable,
    };
    t.provide(provided);
  };

  return { manifest: DASHBOARDS_PLUGIN_MANIFEST, setup };
}

export default createDashboardsPlugin;
