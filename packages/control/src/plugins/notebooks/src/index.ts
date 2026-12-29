import { readFileSync } from "node:fs";
import * as P from "@thermite/core/plugin";
import { buildNotebookActionBindings, NOTEBOOKS_PLUGIN_ACTIONS } from "./actions.ts";
import { registerJupyterApiRoutes } from "./jupyter-api.ts";
import { registerNotebookUiRoutes } from "./jupyter-ui.ts";
import {
  createNotebookSessionManager,
  type NotebookSessionManager,
  type NotebooksPluginDeps,
} from "./session-manager.ts";
import { createNotebooksStore, type NotebooksStore } from "./store.ts";
import { registerNotebookWsBridge } from "./ws-bridge.ts";

export * from "./actions.ts";
export * from "./jupyter-api.ts";
export * from "./jupyter-ui.ts";
export * from "./jupyter-ws-v1.ts";
export * from "./nbformat.ts";
export * from "./session-manager.ts";
export * from "./store.ts";
export * from "./ws-bridge.ts";

export const NOTEBOOKS_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

export type NotebooksProvidedApi = Readonly<{
  manifest: P.PluginManifest;
  store: NotebooksStore;
  sessions: NotebookSessionManager;
}>;

export function createNotebooksPlugin(
  deps: NotebooksPluginDeps = {},
  opts?: Readonly<{ distDir?: string; skipBootReconcile?: boolean }>,
): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    const store = createNotebooksStore(t.sql, deps.now);
    await store.init();

    const sessions = createNotebookSessionManager(store, deps);

    // Expose live notebook GPU/CPU leases to Control's canAdmitJobOnMachine scheduler.
    const unregisterLeases = t.registerResourceLeaseProvider(() =>
      sessions.getExternalMachineLeases(),
    );

    // Watch machine liveness & bootId changes to release leases & disconnect orphaned sessions.
    t.onEvent("machine.heartbeat", (ev) => sessions.handleDomainEvent(ev));
    t.onEvent("machine.status_changed", (ev) => sessions.handleDomainEvent(ev));

    // Register all 15 notebooks.* Door/MCP/CLI actions.
    t.registerActions(buildNotebookActionBindings(t, store, sessions));

    // Mount standard Jupyter Server REST API, Notebook 7 static UI host, export/blobs, and WS bridge.
    registerJupyterApiRoutes(t, store, sessions, deps);
    await registerNotebookUiRoutes(t, store, deps, opts);
    registerNotebookWsBridge(t, sessions);

    if (!opts?.skipBootReconcile) {
      await sessions.reconcileOnBoot();
    }

    const provided: NotebooksProvidedApi = {
      manifest: NOTEBOOKS_PLUGIN_MANIFEST,
      store,
      sessions,
    };
    t.provide(provided);

    return async () => {
      unregisterLeases();
      await sessions.close();
    };
  };

  return { manifest: NOTEBOOKS_PLUGIN_MANIFEST, setup };
}

export { NOTEBOOKS_PLUGIN_ACTIONS };
export default createNotebooksPlugin;
