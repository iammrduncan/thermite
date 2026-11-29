import * as parts from "@iammrduncan/magnesium/parts";
import * as primitives from "@iammrduncan/magnesium/primitives";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import React, { type ComponentType, type ReactNode, useSyncExternalStore } from "react";
import ReactDOM from "react-dom";

export type PluginTabContext = { client: ThermiteClient; pluginId: string };
export type PluginTabSpec = {
  id: string;
  label: string;
  pluginName: string;
  icon?: ComponentType<{ className?: string }>;
  render: (ctx: PluginTabContext) => ReactNode;
};
export interface ThermitePluginRuntime {
  readonly version: string;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly magnesium: Readonly<{
    readonly parts: typeof parts;
    readonly primitives: typeof primitives;
  }>;
  readonly client: ThermiteClient;
  registerTab(spec: PluginTabSpec): () => void;
  unregisterTab(id: string): void;
  getTabs(): readonly PluginTabSpec[];
  subscribe(listener: () => void): () => void;
  loadModule(url: string): Promise<unknown>;
}

declare global {
  interface Window {
    __THERMITE_PLUGIN_RUNTIME__?: ThermitePluginRuntime;
  }
}

const tabMap = new Map<string, PluginTabSpec>();
const listeners = new Set<() => void>();
let snapshot: readonly PluginTabSpec[] = Object.freeze([]);
const emit = () => {
  snapshot = Object.freeze([...tabMap.values()]);
  for (const fn of listeners) fn();
};

export function registerTab(spec: PluginTabSpec): () => void {
  tabMap.set(spec.id, spec);
  emit();
  return () => unregisterTab(spec.id);
}
export function unregisterTab(id: string): void {
  if (tabMap.delete(id)) emit();
}
export const getTabs = (): readonly PluginTabSpec[] => snapshot;
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const ALLOWED_MODULE_PREFIXES = ["/v1/plugins/", "/assets/"] as const;

export async function loadModule(url: string): Promise<unknown> {
  if (typeof url !== "string" || !url.trim()) {
    throw new Error("Plugin module URL must be a non-empty string.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.origin);
  } catch {
    throw new Error(`Invalid plugin module URL: "${url}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed plugin module protocol: "${parsed.protocol}".`);
  }
  if (parsed.origin !== window.location.origin) {
    throw new Error(`Cross-origin plugin module blocked: "${parsed.origin}".`);
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new Error("Malformed percent-encoding in plugin module path.");
  }
  const hasTraversal = (p: string) => p.includes("\\") || p.split("/").includes("..");
  const allowedPrefix = (p: string) => ALLOWED_MODULE_PREFIXES.some((pre) => p.startsWith(pre));
  if (
    hasTraversal(parsed.pathname) ||
    hasTraversal(decodedPath) ||
    !allowedPrefix(parsed.pathname) ||
    !allowedPrefix(decodedPath)
  ) {
    throw new Error(
      `Plugin module path must stay under /v1/plugins/ or /assets/: "${parsed.pathname}".`,
    );
  }
  return import(/* @vite-ignore */ parsed.href);
}
export const usePluginTabs = () => useSyncExternalStore(subscribe, getTabs, getTabs);

export function installPluginRuntimeBridge(client: ThermiteClient): ThermitePluginRuntime {
  const existing = Object.getOwnPropertyDescriptor(window, "__THERMITE_PLUGIN_RUNTIME__");
  if (existing?.value) return existing.value as ThermitePluginRuntime;
  const runtime: ThermitePluginRuntime = Object.freeze({
    version: THERMITE_VERSION,
    React,
    ReactDOM,
    magnesium: Object.freeze({ parts, primitives }),
    client,
    registerTab,
    unregisterTab,
    getTabs,
    subscribe,
    loadModule,
  });
  Object.defineProperty(window, "__THERMITE_PLUGIN_RUNTIME__", {
    value: runtime,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  return runtime;
}
