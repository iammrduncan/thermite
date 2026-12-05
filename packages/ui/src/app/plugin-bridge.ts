import * as parts from "@iammrduncan/magnesium/parts";
import * as primitives from "@iammrduncan/magnesium/primitives";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import { PLUGIN_UI_SLOTS, type PluginUiSlot } from "@thermite/core/plugin";
import React, { type ComponentType, type ReactNode, useSyncExternalStore } from "react";
import ReactDOM from "react-dom";
import type * as Api from "./api.ts";

export type PluginTabLayout = "screen" | "workbench";
export type PluginTabContext = {
  client: ThermiteClient;
  pluginId: string;
  navigate?: (hash: string) => void;
};
export type PluginTabSpec = {
  id: string;
  label: string;
  pluginName: string;
  icon?: ComponentType<{ className?: string }>;
  layout?: PluginTabLayout;
  showInNav?: boolean;
  visible?: () => boolean;
  render: (ctx: PluginTabContext) => ReactNode;
};
export type PluginSlotName = PluginUiSlot;
export type PluginRunSlotContext = Readonly<{
  run: Api.RunDetail;
  attempts: readonly Api.AttemptSummary[];
  openNeeds: readonly Api.NeedSummary[];
  selectedAttemptId?: string;
  onSelectAttempt: (attemptId: string) => void;
  onRefresh: () => void;
}>;
export type RuntimeArtifactsSurface = "create" | "bootstrap" | "config";
type SlotCbs = {
  navigate?: (hash: string) => void;
  onClose?: () => void;
  onRefresh?: () => void;
  runContext?: PluginRunSlotContext;
  surface?: RuntimeArtifactsSurface;
  mode?: string;
  device?: string;
  machines?: readonly Api.MachineSummary[];
  runtime?: Partial<Api.CampaignRuntimeSpec>;
  onRuntimeChange?: (next: Partial<Api.CampaignRuntimeSpec>) => void;
  disabled?: boolean;
  canEditJudge?: boolean;
  machine?: Api.MachineSummary;
};
export type PluginSlotContext = PluginTabContext & SlotCbs;
type SlotMeta = {
  slot: PluginSlotName;
  label?: string;
  order?: number;
  campaignMode?: string;
  width?: "default" | "wide";
};
export type PluginSlotSpec = Omit<PluginTabSpec, "label" | "render"> &
  SlotMeta & { render: (ctx: PluginSlotContext) => ReactNode };

const ActEl = parts.Act as ComponentType<{
  onClick?: () => void;
  className?: string;
  children?: ReactNode;
}>;

export class PluginErrorBoundary extends React.Component<
  { pluginName: string; fallback?: ReactNode; children: ReactNode },
  { error: string }
> {
  override state = { error: "" };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  override render() {
    if (!this.state.error) return this.props.children;
    const { fallback, pluginName } = this.props;
    const said = fallback
      ? `Plugin "${pluginName}" crashed (${this.state.error}) — showing fallback view.`
      : `Plugin "${pluginName}" crashed: ${this.state.error}`;
    const btn = React.createElement(
      ActEl,
      {
        onClick: () => this.setState({ error: "" }),
        className: fallback ? "h-7 px-2.5 text-xs" : undefined,
      },
      "Retry plugin",
    );
    const banner = React.createElement(parts.Wrong, { said }, btn);
    if (!fallback) return banner;
    return React.createElement(
      "div",
      { className: "flex flex-col gap-3", "data-testid": "plugin-error-fallback" },
      banner,
      fallback,
    );
  }
}
export interface ThermitePluginRuntime {
  readonly version: string;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly magnesium: Readonly<{
    readonly parts: typeof parts;
    readonly primitives: typeof primitives;
  }>;
  readonly client: ThermiteClient;
  readonly navigate: (hash: string) => void;
  registerTab(spec: PluginTabSpec): () => void;
  unregisterTab(id: string): void;
  setTabNavVisible(id: string, visible: boolean): void;
  getTabs(): readonly PluginTabSpec[];
  registerSlot(spec: PluginSlotSpec): () => void;
  unregisterSlot(id: string): void;
  unregisterPlugin(pluginName: string): void;
  getSlots(slot?: PluginSlotName): readonly PluginSlotSpec[];
  usePluginSlots(slot: PluginSlotName): readonly PluginSlotSpec[];
  subscribe(listener: () => void): () => void;
  loadModule(url: string): Promise<unknown>;
}

declare global {
  interface Window {
    __THERMITE_PLUGIN_RUNTIME__?: ThermitePluginRuntime;
  }
}

const tabMap = new Map<string, PluginTabSpec>();
const tabNavOverrides = new Map<string, boolean>();
const slotMap = new Map<string, PluginSlotSpec>();
const listeners = new Set<() => void>();
const emptySlots: readonly PluginSlotSpec[] = Object.freeze([]);
let snapshot: readonly PluginTabSpec[] = Object.freeze([]);
let slotSnaps: Record<string, readonly PluginSlotSpec[]> = { "": emptySlots };
const nextSetup: string[] = [];
const emit = () => {
  snapshot = Object.freeze([...tabMap.values()]);
  const all = Object.freeze(
    [...slotMap.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100)),
  );
  slotSnaps = { "": all };
  for (const k of PLUGIN_UI_SLOTS) {
    slotSnaps[k] = Object.freeze(all.filter((s) => s.slot === k));
  }
  for (const fn of listeners) fn();
};

export function registerTab(spec: PluginTabSpec): () => void {
  const override = tabNavOverrides.get(spec.id);
  const nextSpec: PluginTabSpec =
    override !== undefined ? { ...spec, showInNav: override } : { ...spec };
  tabMap.set(spec.id, nextSpec);
  emit();
  return () => unregisterTab(spec.id);
}
export function unregisterTab(id: string): void {
  tabNavOverrides.delete(id);
  if (tabMap.delete(id)) emit();
}
export function setTabNavVisible(id: string, visible: boolean): void {
  tabNavOverrides.set(id, visible);
  const existing = tabMap.get(id);
  if (!existing) return;
  if (existing.showInNav === visible) return;
  tabMap.set(id, { ...existing, showInNav: visible });
  emit();
}
export function isPluginTabVisibleInNav(tab: PluginTabSpec): boolean {
  if (tab.showInNav === false) return false;
  if (typeof tab.visible === "function") {
    try {
      if (tab.visible() === false) return false;
    } catch {
      return false;
    }
  }
  return true;
}
export const getTabs = (): readonly PluginTabSpec[] => snapshot;
export function registerSlot(spec: PluginSlotSpec): () => void {
  slotMap.set(spec.id, spec);
  emit();
  return () => unregisterSlot(spec.id);
}
export const unregisterSlot = (id: string) => void (slotMap.delete(id) && emit());
export function unregisterPlugin(pluginName: string): void {
  let changed = false;
  for (const [id, spec] of [...tabMap.entries()]) {
    if (spec.pluginName === pluginName) {
      tabMap.delete(id);
      tabNavOverrides.delete(id);
      changed = true;
    }
  }
  for (const [id, spec] of [...slotMap.entries()]) {
    if (spec.pluginName === pluginName) {
      slotMap.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}
export const getSlots = (s?: PluginSlotName) => slotSnaps[s ?? ""] ?? emptySlots;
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
const setupSeg = (h: string) => {
  const seg = /^#\/setup\/([^/?#]+)/.exec(h)?.[1];
  try {
    return seg ? decodeURIComponent(seg) : null;
  } catch {
    return seg ?? null;
  }
};
export const usePluginSlots = (s: PluginSlotName) => {
  const snap = () => getSlots(s);
  return useSyncExternalStore(subscribe, snap, snap);
};
export const readSetupTab = () => {
  const tab = nextSetup[0] ?? setupSeg(window.location.hash);
  if (nextSetup.length) queueMicrotask(() => void nextSetup.splice(0));
  return tab;
};
export const goPluginHash = (h: string, onSetup?: (id: string) => void) => {
  const seg = setupSeg(h);
  if (seg && onSetup) return onSetup(seg);
  nextSetup.splice(0, 1, ...(seg ? [seg] : []));
  window.location.hash = seg ? "#/setup" : h;
};

export function installPluginRuntimeBridge(client: ThermiteClient): ThermitePluginRuntime {
  const existing = Object.getOwnPropertyDescriptor(window, "__THERMITE_PLUGIN_RUNTIME__");
  if (existing?.value) return existing.value as ThermitePluginRuntime;
  const runtime: ThermitePluginRuntime = Object.freeze({
    version: THERMITE_VERSION,
    React,
    ReactDOM,
    magnesium: Object.freeze({ parts, primitives }),
    client,
    navigate: (hash: string) => goPluginHash(hash),
    registerTab,
    unregisterTab,
    setTabNavVisible,
    getTabs,
    registerSlot,
    unregisterSlot,
    unregisterPlugin,
    getSlots,
    usePluginSlots,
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
