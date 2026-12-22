import { THERMITE_VERSION } from "@thermite/core";

export const PACKAGE = { name: "@thermite/control", version: THERMITE_VERSION } as const;

export * from "./auth/index.ts";
export * from "./bus/index.ts";
export * from "./campaigns/index.ts";
export * from "./door/index.ts";
export * from "./engine/index.ts";
export * from "./git-http.ts";
export * from "./kb/index.ts";
export * from "./lib/task-scope.ts";
export * from "./plugins/git-sync/index.ts";
export * from "./plugins/nats/index.ts";
export {
  createWebPlugin,
  WEB_PLUGIN_DEFAULTS,
  WEB_PLUGIN_MANIFEST,
  type WebPluginDeps,
  type WebProvidedApi,
} from "./plugins/web/src/index.ts";
export * from "./providers/index.ts";
export * from "./record/index.ts";
export * from "./registries.ts";
export * from "./resources.ts";
export * from "./runtime.ts";
export * from "./secrets.ts";
export * from "./server.ts";
export * from "./walls/index.ts";
export * from "./ws-proxy.ts";
