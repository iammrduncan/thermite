import * as parts from "@iammrduncan/magnesium/parts";
import * as primitives from "@iammrduncan/magnesium/primitives";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import type { UsageTotals } from "@thermite/core/machine";
import {
  type CampaignExtensionOverride,
  type CampaignExtensions,
  PLUGIN_UI_SLOTS,
  type PluginUiSlot,
} from "@thermite/core/plugin";
import React, { type ComponentType, type ReactNode, useSyncExternalStore } from "react";
import ReactDOM from "react-dom";
import { Thermy } from "../brand/thermy.tsx";
import type * as Api from "./api.ts";

export type PluginTabLayout = "screen" | "workbench";
export type PluginTabContext = {
  client: ThermiteClient;
  pluginId: string;
  navigate?: (hash: string) => void;
  query?: string;
  grant?: Api.CorePolicyGrant | null;
};
export type MagnesiumChartsModule = typeof import("@iammrduncan/magnesium/charts");
export type MagnesiumChatModule = typeof import("@iammrduncan/magnesium/chat");
export type PluginTabSpec = {
  id: string;
  label: string;
  pluginName: string;
  icon?: ComponentType<{ className?: string }>;
  iconNode?: ReactNode;
  endComponent?: ComponentType;
  navSection?: "primary" | "before-explorer" | "plugins";
  navOrder?: number;
  suppressesCorner?: boolean;
  hidesHomeNeedsBadge?: boolean;
  composerSelector?: string;
  layout?: PluginTabLayout;
  showInNav?: boolean;
  visible?: () => boolean;
  render: (ctx: PluginTabContext) => ReactNode;
};
export { type CampaignExtensionOverride, type CampaignExtensions, PLUGIN_UI_SLOTS };
export type PluginSlotName = PluginUiSlot;
export type CampaignExtensionsChangeHandler = (next: CampaignExtensions | null | undefined) => void;
export type PluginRunSlotContext = Readonly<{
  run: Api.RunDetail;
  attempts: readonly Api.AttemptSummary[];
  openNeeds: readonly Api.NeedSummary[];
  selectedAttemptId?: string;
  onSelectAttempt: (attemptId: string) => void;
  onRefresh: () => void;
}>;
export type PluginRouteContext = Readonly<{
  kind: string;
  hash: string;
  label: string;
  runId?: string;
  machineId?: string;
  pluginId?: string;
  setupSection?: string;
}>;
export type PluginHomeSlotContext = Readonly<{
  loading: boolean;
  error: string;
  actionError: string;
  needs: readonly Api.NeedSummary[];
  runs: readonly Api.RunSummary[];
  activeRuns: readonly Api.RunSummary[];
  shownRuns: readonly Api.RunSummary[];
  machines: readonly Api.MachineSummary[];
  providers: readonly Api.ProviderRecord[];
  events: readonly Api.EventListItem[];
  runNames: ReadonlyMap<string, string>;
  waitingRunIds: ReadonlySet<string>;
  blockedRunIds: ReadonlySet<string>;
  onlineCount: number;
  drainingCount: number;
  offlineCount: number;
  enabledProviders: number;
  runningCount: number;
  pausedCount: number;
  totalAttempts: number;
  totalUsage: UsageTotals | undefined;
  readinessMissing: readonly (readonly [string, string])[];
  readinessDismissed: boolean;
  onDismissReadiness: () => void;
  busyNeedId: string;
  notes: Readonly<Record<string, string>>;
  openNotes: Readonly<Record<string, boolean>>;
  onNoteChange: (needId: string, value: string) => void;
  onToggleNote: (needId: string) => void;
  onResolveNeed: (need: Api.NeedSummary, resolution: Api.NeedResolution) => void;
  onReload: () => void;
  onRefresh: () => void;
}>;
export type RuntimeArtifactsSurface = "create" | "bootstrap" | "config";
type SlotCbs = {
  navigate?: (hash: string) => void;
  onClose?: () => void;
  onRefresh?: () => void;
  runContext?: PluginRunSlotContext;
  homeContext?: PluginHomeSlotContext;
  routeContext?: PluginRouteContext;
  cornerOpen?: boolean;
  onCornerOpenChange?: (open: boolean) => void;
  /** Renders the built-in core fallback view inside a matching `run.summary.main` or `home.main` plugin slot. */
  renderDefault?: () => ReactNode;
  surface?: RuntimeArtifactsSurface;
  mode?: string;
  campaignMode?: string;
  runId?: string;
  device?: string;
  machines?: readonly Api.MachineSummary[];
  runtime?: Partial<Api.CampaignRuntimeSpec>;
  onRuntimeChange?: (next: Partial<Api.CampaignRuntimeSpec>) => void;
  extensions?: CampaignExtensions;
  onChangeExtensions?: CampaignExtensionsChangeHandler;
  /** Alias for `extensions` matching the Wave C plugin slot context contract. */
  campaignExtensions?: CampaignExtensions;
  /** Alias for `onChangeExtensions` matching the Wave C plugin slot context contract. */
  onCampaignExtensionsChange?: CampaignExtensionsChangeHandler;
  disabled?: boolean;
  canEditJudge?: boolean;
  machine?: Api.MachineSummary;
};
export type PluginSlotContext = PluginTabContext & SlotCbs;

/**
 * Normalizes campaign plugin extension overrides so empty records or pure
 * `{ inheritWorkspaceDefaults: true }` entries collapse to `undefined` (omitted from YAML).
 */
export function normalizeCampaignExtensions(
  raw: CampaignExtensions | null | undefined,
): CampaignExtensions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, CampaignExtensionOverride> = {};
  for (const [slug, cfg] of Object.entries(raw)) {
    if (!cfg || typeof cfg !== "object") continue;
    const roleOverrides: Record<string, Record<string, boolean>> = {};
    if (cfg.roleOverrides && typeof cfg.roleOverrides === "object") {
      for (const [key, inner] of Object.entries(cfg.roleOverrides)) {
        if (!inner || typeof inner !== "object") continue;
        const boolEntries = Object.entries(inner).filter(([, v]) => typeof v === "boolean");
        if (boolEntries.length > 0) {
          roleOverrides[key] = Object.fromEntries(boolEntries);
        }
      }
    }
    const cleaned: CampaignExtensionOverride = {
      ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}),
      ...(cfg.inheritWorkspaceDefaults !== undefined
        ? { inheritWorkspaceDefaults: cfg.inheritWorkspaceDefaults }
        : {}),
      ...(cfg.disabledIds && cfg.disabledIds.length > 0
        ? { disabledIds: [...cfg.disabledIds] }
        : {}),
      ...(cfg.enabledIds && cfg.enabledIds.length > 0 ? { enabledIds: [...cfg.enabledIds] } : {}),
      ...(Object.keys(roleOverrides).length > 0 ? { roleOverrides } : {}),
    };
    const keys = Object.keys(cleaned);
    if (keys.length === 0 || (keys.length === 1 && cleaned.inheritWorkspaceDefaults === true)) {
      continue;
    }
    out[slug] = cleaned;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
type SlotMeta = {
  slot: PluginSlotName;
  label?: string;
  order?: number;
  campaignMode?: string;
  width?: "default" | "wide";
  /** When true on a route-owning slot (e.g. `home.main`), suppresses `shell.corner` on that route. */
  suppressesCorner?: boolean;
  /** Optional CSS selector for an inline composer to focus on `⌘J` / `Ctrl+J` while corner is suppressed. */
  composerSelector?: string;
  /** Optional per-run predicate for run-scoped slots (`run.summary.main`, `run.header.action`). */
  matches?: (ctx: PluginRunSlotContext) => boolean;
};
export type PluginSlotSpec = Omit<PluginTabSpec, "label" | "render"> &
  SlotMeta & { render: (ctx: PluginSlotContext) => ReactNode };

const ActEl = parts.Act as ComponentType<{
  onClick?: () => void;
  className?: string;
  children?: ReactNode;
}>;

export class PluginErrorBoundary extends React.Component<
  { pluginName: string; fallback?: ReactNode; children?: ReactNode },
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
    readonly loadCharts: () => Promise<MagnesiumChartsModule>;
    readonly loadChat: () => Promise<MagnesiumChatModule>;
  }>;
  readonly brand: Readonly<{
    readonly Thermy: typeof Thermy;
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

export type PluginSlotProps = Readonly<{
  slot: PluginSlotName;
  client: ThermiteClient;
  className?: string;
  testId?: string;
  /** Optional node rendered before the slot container strictly when >= 1 plugin is registered. */
  leading?: ReactNode;
  /** Optional node rendered after the slot container strictly when >= 1 plugin is registered. */
  trailing?: ReactNode;
}> &
  Omit<SlotCbs, "campaignExtensions" | "onCampaignExtensionsChange">;

/**
 * Renders every plugin registered on `slot` inside a `PluginErrorBoundary`.
 * Guarantees strictly 0 DOM nodes (returns `null`) when no plugin is registered on the slot.
 */
export function PluginSlot(props: PluginSlotProps): ReactNode {
  const slots = usePluginSlots(props.slot);
  if (slots.length === 0) return null;

  const {
    slot: _slot,
    client,
    className,
    testId,
    leading,
    trailing,
    mode,
    campaignMode,
    extensions,
    onChangeExtensions,
    ...rest
  } = props;
  const effectiveMode = campaignMode ?? mode;

  const children = slots.map((spec) =>
    React.createElement(
      PluginErrorBoundary,
      { key: spec.id, pluginName: spec.pluginName },
      spec.render({
        client,
        pluginId: spec.id,
        ...rest,
        ...(effectiveMode !== undefined
          ? { mode: effectiveMode, campaignMode: effectiveMode }
          : {}),
        ...(extensions !== undefined ? { extensions, campaignExtensions: extensions } : {}),
        ...(onChangeExtensions !== undefined
          ? {
              onChangeExtensions,
              onCampaignExtensionsChange: onChangeExtensions,
            }
          : {}),
      }),
    ),
  );

  const body = React.createElement(
    "div",
    {
      className: className ?? "flex flex-col gap-3",
      ...(testId ? { "data-testid": testId } : {}),
    },
    ...children,
  );

  if (!leading && !trailing) return body;
  return React.createElement(React.Fragment, null, leading ?? null, body, trailing ?? null);
}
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

let chartsModulePromise: Promise<MagnesiumChartsModule> | null = null;
let chatModulePromise: Promise<MagnesiumChatModule> | null = null;

/**
 * Lazily loads `@iammrduncan/magnesium/charts` (and its `chart.js` dependency) in a dedicated
 * Vite async chunk so non-Dashboard routes ship 0 KB of charting code in the initial bundle.
 */
export function loadCharts(): Promise<MagnesiumChartsModule> {
  if (!chartsModulePromise) {
    chartsModulePromise = import("@iammrduncan/magnesium/charts").catch((err) => {
      chartsModulePromise = null;
      throw err;
    });
  }
  return chartsModulePromise;
}

/**
 * Lazily loads `@iammrduncan/magnesium/chat` (`Markdown`, `TraceSteps`, `Message`, `Bubble`)
 * for conversational plugins without inflating routes that do not render chat threads.
 */
export function loadChat(): Promise<MagnesiumChatModule> {
  if (!chatModulePromise) {
    chatModulePromise = import("@iammrduncan/magnesium/chat").catch((err) => {
      chatModulePromise = null;
      throw err;
    });
  }
  return chatModulePromise;
}

export function installPluginRuntimeBridge(client: ThermiteClient): ThermitePluginRuntime {
  const existing = Object.getOwnPropertyDescriptor(window, "__THERMITE_PLUGIN_RUNTIME__");
  if (existing?.value) return existing.value as ThermitePluginRuntime;
  const runtime: ThermitePluginRuntime = Object.freeze({
    version: THERMITE_VERSION,
    React,
    ReactDOM,
    magnesium: Object.freeze({ parts, primitives, loadCharts, loadChat }),
    brand: Object.freeze({ Thermy }),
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
