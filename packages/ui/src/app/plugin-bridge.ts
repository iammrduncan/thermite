import type * as MagnesiumParts from "@iammrduncan/magnesium/parts";
import { Act, Wrong } from "@iammrduncan/magnesium/parts";
import type * as MagnesiumPrimitives from "@iammrduncan/magnesium/primitives";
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
import type * as Api from "./api.ts";
import type { PluginBrand } from "./plugin-magnesium.ts";

declare const __THERMITE_UI_VERSION__: string | undefined;
const RUNTIME_VERSION =
  typeof __THERMITE_UI_VERSION__ === "string" ? __THERMITE_UI_VERSION__ : "1.0.0-alpha.5";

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

export type GuidedCampaignDraftPatch = Readonly<{
  yaml: string;
  name?: string;
  repoUrl?: string;
  gitCredentialId?: string;
  live?: boolean;
  summary?: string;
}>;

export type PluginGuidedCampaignContext = Readonly<{
  entry: "guided" | "template_guided";
  template: Api.TemplateDetail | null;
  blankMode: "hill_climb" | "goal" | "research" | null;
  initialPrompt?: string;
  draftId?: string | null;
  guidedSessionId?: string;
  guidedScopeId?: string;
  draftSaveStatus?: "idle" | "saving" | "saved";
  draftUpdatedAt?: string;
  draftYaml: string;
  draftName: string;
  draftMode: "hill_climb" | "goal" | "research";
  draftDevice: string;
  draftRepoUrl: string;
  draftGitCredentialChoice: string;
  dryRun: Api.DryRunOut | null;
  dryRunBusy: boolean;
  machines: readonly Api.MachineSummary[];
  providers: readonly Api.ProviderRecord[];
  gitCredentials: readonly Api.GitCredentialSummary[];
  lastPatchSummary: string;
  onBindGuidedSession?: (binding: { sessionId: string; scopeId: string }) => void;
  onChangeRepoUrl: (repoUrl: string) => void;
  onChangeGitCredentialChoice: (choice: string) => void;
  onApplyDraftPatch: (patch: GuidedCampaignDraftPatch) => void;
  onRunDryRun: () => void;
  onOpenManual: () => void;
  onBackToPaths: () => void;
}>;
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
  campaignId?: string;
  campaignName?: string;
  machineId?: string;
  pluginId?: string;
  setupSection?: string;
}>;

export const UI_RUN_TABS = ["summary", "live", "attempts", "results", "journal"] as const;
export type UiRunTab = (typeof UI_RUN_TABS)[number];
export const UI_INSPECTOR_TABS = ["trace", "diff", "queue", "steer"] as const;
export type UiInspectorTab = (typeof UI_INSPECTOR_TABS)[number];
export const UI_DIFF_COMPARE_VALUES = ["parent", "base", "epoch_base"] as const;
export type UiDiffCompareTo = (typeof UI_DIFF_COMPARE_VALUES)[number];
export const UI_RUN_FILTER_SURFACES = ["attempts", "journal"] as const;
export type UiRunFilterSurface = (typeof UI_RUN_FILTER_SURFACES)[number];

const UI_SETS = {
  runTab: new Set<string>(UI_RUN_TABS),
  inspectorTab: new Set<string>(UI_INSPECTOR_TABS),
  compareTo: new Set<string>(UI_DIFF_COMPARE_VALUES),
  filterSurface: new Set<string>(UI_RUN_FILTER_SURFACES),
  attemptsFilter: new Set<string>([
    "all",
    "frontier",
    "partial",
    "failed",
    "aborted",
    "promoted",
    "held",
    "regressed",
  ]),
  journalFilter: new Set<string>(["all", "records", "workers", "advisors", "research"]),
  configSection: new Set<string>([
    "paths",
    "commands",
    "runtime",
    "limits",
    "yaml",
    "history",
    "compute",
    "git",
  ]),
} as const;

export type UiRouteSnapshot = Readonly<{
  kind: string;
  path: string;
  label?: string;
  runId?: string;
  campaignId?: string;
  campaignName?: string;
  machineId?: string;
  pluginId?: string;
  setupSection?: string;
}>;
export type UiRunViewFilters = Readonly<{ attempts?: string; journal?: string }>;
export type UiRunViewSnapshot = Readonly<{
  runId: string;
  campaignId?: string;
  campaignName?: string;
  mode?: string;
  status?: string;
  activeTab: UiRunTab;
  availableTabs: readonly UiRunTab[];
  inspectorOpen: boolean;
  inspectorTab: UiInspectorTab;
  availableInspectorTabs: readonly UiInspectorTab[];
  selectedAttemptId?: string;
  selectedAttemptSeq?: number;
  diffCompareTo?: UiDiffCompareTo;
  configOpen?: boolean;
  configSection?: string;
  filters?: UiRunViewFilters;
}>;
export type UiCampaignSetupSnapshot = Readonly<{
  step: "pick" | "guided" | "manual";
  entry?: "guided" | "template_guided";
  templateId?: string;
  templateName?: string;
  blankMode?: "hill_climb" | "goal" | "research";
  draftName?: string;
  draftMode: "hill_climb" | "goal" | "research";
  draftDevice?: string;
  draftRepoUrl?: string;
  dryRunStatus?: string;
  dryRunValid?: boolean;
}>;
export type UiViewSnapshot = Readonly<{
  route: UiRouteSnapshot;
  run?: UiRunViewSnapshot;
  campaignSetup?: UiCampaignSetupSnapshot;
  updatedAtMs: number;
}>;
export type UiNavigationCommand =
  | Readonly<{ kind: "run.select_tab"; tab: UiRunTab }>
  | Readonly<{ kind: "run.set_inspector"; open: boolean; tab?: UiInspectorTab }>
  | Readonly<{
      kind: "run.select_attempt";
      attemptId?: string;
      seq?: number;
      openDiff?: boolean;
      compareTo?: UiDiffCompareTo;
    }>
  | Readonly<{ kind: "run.set_filter"; surface: UiRunFilterSurface; filter: string }>
  | Readonly<{ kind: "run.open_config_preview"; open: boolean; section?: string }>;
export type UiNavigationResult = Readonly<{ ok: boolean; error?: string; view: UiViewSnapshot }>;
export type RunViewControllerOutcome = Readonly<{
  ok: boolean;
  error?: string;
  nextRun?: UiRunViewSnapshot;
}>;
export type RunViewController = Readonly<{
  snapshot: UiRunViewSnapshot;
  dispatch: (command: UiNavigationCommand) => RunViewControllerOutcome;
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
  providersError?: boolean;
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
  guidedCampaignContext?: PluginGuidedCampaignContext;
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
  description?: string;
  order?: number;
  campaignMode?: string;
  width?: "default" | "wide";
  /** Optional readiness status badge or note for assistant/guided slots. */
  statusNote?: string;
  /** True when the guided slot is configured and ready (e.g. has an active model provider). */
  ready?: boolean;
  /** When true on a route-owning slot (e.g. `home.main`), suppresses `shell.corner` on that route. */
  suppressesCorner?: boolean;
  /** Optional CSS selector for an inline composer to focus on `⌘J` / `Ctrl+J` while corner is suppressed. */
  composerSelector?: string;
  /** Optional per-run predicate for run-scoped slots (`run.summary.main`, `run.header.action`). */
  matches?: (ctx: PluginRunSlotContext) => boolean;
};
export type PluginSlotSpec = Omit<PluginTabSpec, "label" | "render"> &
  SlotMeta & { render: (ctx: PluginSlotContext) => ReactNode };

const ActEl = Act as ComponentType<{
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
    const banner = React.createElement(Wrong, { said }, btn);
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
    readonly parts: typeof MagnesiumParts;
    readonly primitives: typeof MagnesiumPrimitives;
    readonly loadCharts: () => Promise<MagnesiumChartsModule>;
    readonly loadChat: () => Promise<MagnesiumChatModule>;
  }>;
  readonly brand: PluginBrand;
  readonly client: ThermiteClient;
  readonly navigate: (hash: string) => void;
  registerTab(spec: PluginTabSpec): () => void;
  unregisterTab(id: string): void;
  setTabNavVisible(id: string, visible: boolean): void;
  getTabs(): readonly PluginTabSpec[];
  registerSlot(spec: PluginSlotSpec): () => void;
  unregisterSlot(id: string): void;
  unregisterPlugin(pluginName: string): void;
  /** Runs `cleanup` once when the plugin is disabled, updated or uninstalled. Returns an undo. */
  registerCleanup(pluginName: string, cleanup: () => void): () => void;
  getSlots(slot?: PluginSlotName): readonly PluginSlotSpec[];
  usePluginSlots(slot: PluginSlotName): readonly PluginSlotSpec[];
  subscribe(listener: () => void): () => void;
  loadModule(url: string): Promise<unknown>;
  getUiView(): UiViewSnapshot;
  subscribeUiView(listener: () => void): () => void;
  dispatchUiNavigation(command: UiNavigationCommand): UiNavigationResult;
}

declare global {
  interface Window {
    __THERMITE_PLUGIN_RUNTIME__?: ThermitePluginRuntime;
  }
}

const tabMap = new Map<string, PluginTabSpec>();
const tabNavOverrides = new Map<string, boolean>();
const slotMap = new Map<string, PluginSlotSpec>();
const cleanupMap = new Map<string, Set<() => void>>();
const listeners = new Set<() => void>();
const emptySlots: readonly PluginSlotSpec[] = Object.freeze([]);
let snapshot: readonly PluginTabSpec[] = Object.freeze([]);
let slotSnaps: Record<string, readonly PluginSlotSpec[]> = { "": emptySlots };
const nextSetup: string[] = [];

let activeRouteSnapshot: UiRouteSnapshot = Object.freeze({ kind: "home", path: "#/" });
let activeRunSnapshot: UiRunViewSnapshot | undefined;
let activeCampaignSetupSnapshot: UiCampaignSetupSnapshot | undefined;
let activeRunController: {
  token: symbol;
  dispatch: (command: UiNavigationCommand) => RunViewControllerOutcome;
} | null = null;
const uiViewListeners = new Set<() => void>();
let uiViewSnapshot: UiViewSnapshot = Object.freeze({
  route: activeRouteSnapshot,
  updatedAtMs: 0,
});

function freezeDefined<T extends Record<string, unknown>>(rec: T): Readonly<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v !== undefined) out[k] = Array.isArray(v) ? Object.freeze([...v]) : v;
  }
  return Object.freeze(out) as Readonly<T>;
}

function freezeRunSnapshot(run: UiRunViewSnapshot): UiRunViewSnapshot {
  const filters = run.filters ? freezeDefined(run.filters) : undefined;
  return freezeDefined({ ...run, filters });
}

const sameSnapshot = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function emitUiView(): void {
  const mergedRoute: UiRouteSnapshot =
    activeRunSnapshot &&
    activeRouteSnapshot.kind === "run" &&
    activeRouteSnapshot.runId === activeRunSnapshot.runId
      ? freezeDefined({
          ...activeRouteSnapshot,
          ...(activeRunSnapshot.campaignId ? { campaignId: activeRunSnapshot.campaignId } : {}),
          ...(activeRunSnapshot.campaignName
            ? { campaignName: activeRunSnapshot.campaignName }
            : {}),
        })
      : activeRouteSnapshot;
  if (
    sameSnapshot(uiViewSnapshot.route, mergedRoute) &&
    sameSnapshot(uiViewSnapshot.run, activeRunSnapshot) &&
    sameSnapshot(uiViewSnapshot.campaignSetup, activeCampaignSetupSnapshot)
  ) {
    return;
  }
  uiViewSnapshot = Object.freeze({
    route: mergedRoute,
    ...(activeRunSnapshot ? { run: activeRunSnapshot } : {}),
    ...(activeCampaignSetupSnapshot ? { campaignSetup: activeCampaignSetupSnapshot } : {}),
    updatedAtMs: Date.now(),
  });
  for (const fn of [...uiViewListeners]) fn();
}

export function publishRouteView(route: UiRouteSnapshot): void {
  const next = freezeDefined(route);
  if (sameSnapshot(activeRouteSnapshot, next)) return;
  activeRouteSnapshot = next;
  emitUiView();
}

export function publishCampaignSetupView(snapshot: UiCampaignSetupSnapshot | undefined): void {
  const next = snapshot ? freezeDefined(snapshot) : undefined;
  if (sameSnapshot(activeCampaignSetupSnapshot, next)) return;
  activeCampaignSetupSnapshot = next;
  emitUiView();
}

export function registerRunViewController(controller: RunViewController): () => void {
  const token = Symbol("run-view-controller");
  activeRunController = { token, dispatch: controller.dispatch };
  activeRunSnapshot = freezeRunSnapshot(controller.snapshot);
  emitUiView();
  return () => {
    if (activeRunController?.token !== token) return;
    activeRunController = null;
    activeRunSnapshot = undefined;
    emitUiView();
  };
}

export function updateRunViewSnapshot(nextSnapshot: UiRunViewSnapshot): void {
  if (!activeRunController) return;
  const next = freezeRunSnapshot(nextSnapshot);
  if (sameSnapshot(activeRunSnapshot, next)) return;
  activeRunSnapshot = next;
  emitUiView();
}

export const getUiView = (): UiViewSnapshot => uiViewSnapshot;
export function subscribeUiView(listener: () => void): () => void {
  uiViewListeners.add(listener);
  return () => void uiViewListeners.delete(listener);
}
export const useUiView = (): UiViewSnapshot =>
  useSyncExternalStore(subscribeUiView, getUiView, getUiView);

const NAV_ALLOWED_KEYS: Readonly<Record<UiNavigationCommand["kind"], ReadonlySet<string>>> = {
  "run.select_tab": new Set(["kind", "tab"]),
  "run.set_inspector": new Set(["kind", "open", "tab"]),
  "run.select_attempt": new Set(["kind", "attemptId", "seq", "openDiff", "compareTo"]),
  "run.set_filter": new Set(["kind", "surface", "filter"]),
  "run.open_config_preview": new Set(["kind", "open", "section"]),
};

function validateUiNavigationCommand(
  raw: unknown,
): { ok: true; command: UiNavigationCommand } | { ok: false; error: string } {
  const err = (error: string) => ({ ok: false as const, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("Navigation command must be an object.");
  }
  const rec = raw as Record<string, unknown>;
  const kind = typeof rec.kind === "string" ? rec.kind : "";
  const allowedKeys = Object.hasOwn(NAV_ALLOWED_KEYS, kind)
    ? NAV_ALLOWED_KEYS[kind as UiNavigationCommand["kind"]]
    : undefined;
  if (!allowedKeys) return err(`Unsupported navigation command "${kind}".`);
  for (const key of Object.keys(rec)) {
    if (rec[key] !== undefined && !allowedKeys.has(key)) {
      return err(`Unexpected property "${key}" on navigation command.`);
    }
  }

  switch (kind as UiNavigationCommand["kind"]) {
    case "run.select_tab":
      if (typeof rec.tab !== "string" || !UI_SETS.runTab.has(rec.tab)) {
        return err(`Invalid run tab "${String(rec.tab ?? "")}".`);
      }
      return { ok: true, command: { kind: "run.select_tab", tab: rec.tab as UiRunTab } };
    case "run.set_inspector":
      if (typeof rec.open !== "boolean") {
        return err("run.set_inspector requires a boolean open flag.");
      }
      if (
        rec.tab !== undefined &&
        (typeof rec.tab !== "string" || !UI_SETS.inspectorTab.has(rec.tab))
      ) {
        return err(`Invalid inspector tab "${String(rec.tab)}".`);
      }
      return {
        ok: true,
        command: {
          kind: "run.set_inspector",
          open: rec.open,
          ...(rec.tab !== undefined ? { tab: rec.tab as UiInspectorTab } : {}),
        },
      };
    case "run.select_attempt": {
      const attemptId =
        rec.attemptId === undefined
          ? undefined
          : typeof rec.attemptId === "string" && rec.attemptId.trim()
            ? rec.attemptId.trim()
            : null;
      if (attemptId === null) return err("attemptId must be a non-empty string.");
      const seq =
        rec.seq === undefined
          ? undefined
          : typeof rec.seq === "number" && Number.isSafeInteger(rec.seq) && rec.seq >= 1
            ? rec.seq
            : null;
      if (seq === null) return err("seq must be a positive integer.");
      if (attemptId === undefined && seq === undefined) {
        return err("run.select_attempt requires attemptId or seq.");
      }
      if (rec.openDiff !== undefined && typeof rec.openDiff !== "boolean") {
        return err("openDiff must be a boolean.");
      }
      if (
        rec.compareTo !== undefined &&
        (typeof rec.compareTo !== "string" || !UI_SETS.compareTo.has(rec.compareTo))
      ) {
        return err(`Invalid compareTo value "${String(rec.compareTo)}".`);
      }
      return {
        ok: true,
        command: {
          kind: "run.select_attempt",
          ...(attemptId !== undefined ? { attemptId } : {}),
          ...(seq !== undefined ? { seq } : {}),
          ...(rec.openDiff !== undefined ? { openDiff: rec.openDiff } : {}),
          ...(rec.compareTo !== undefined ? { compareTo: rec.compareTo as UiDiffCompareTo } : {}),
        },
      };
    }
    case "run.set_filter": {
      if (typeof rec.surface !== "string" || !UI_SETS.filterSurface.has(rec.surface)) {
        return err(`Invalid filter surface "${String(rec.surface ?? "")}".`);
      }
      const filter = typeof rec.filter === "string" ? rec.filter.trim() : "";
      const set = rec.surface === "attempts" ? UI_SETS.attemptsFilter : UI_SETS.journalFilter;
      if (!filter || !set.has(filter)) {
        return err(`Invalid ${rec.surface} filter "${String(rec.filter ?? "")}".`);
      }
      return {
        ok: true,
        command: { kind: "run.set_filter", surface: rec.surface as UiRunFilterSurface, filter },
      };
    }
    case "run.open_config_preview":
      if (typeof rec.open !== "boolean") {
        return err("run.open_config_preview requires a boolean open flag.");
      }
      if (
        rec.section !== undefined &&
        (typeof rec.section !== "string" || !UI_SETS.configSection.has(rec.section))
      ) {
        return err(`Invalid config section "${String(rec.section)}".`);
      }
      return {
        ok: true,
        command: {
          kind: "run.open_config_preview",
          open: rec.open,
          ...(rec.section !== undefined ? { section: rec.section } : {}),
        },
      };
  }
}

export function dispatchUiNavigation(command: UiNavigationCommand): UiNavigationResult {
  const validated = validateUiNavigationCommand(command);
  if (!validated.ok) return Object.freeze({ ok: false, error: validated.error, view: getUiView() });
  const controller = activeRunController;
  if (!controller) {
    return Object.freeze({
      ok: false,
      error: "No active run view is currently mounted.",
      view: getUiView(),
    });
  }
  let outcome: RunViewControllerOutcome;
  try {
    outcome = controller.dispatch(validated.command);
  } catch (err) {
    return Object.freeze({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      view: getUiView(),
    });
  }
  if (!outcome.ok) {
    return Object.freeze({
      ok: false,
      error: outcome.error || "Navigation command rejected.",
      view: getUiView(),
    });
  }
  if (outcome.nextRun) {
    activeRunSnapshot = freezeRunSnapshot(outcome.nextRun);
    emitUiView();
  }
  return Object.freeze({ ok: true, view: getUiView() });
}
let pluginBatchDepth = 0;
let pluginBatchDirty = false;

const flushPluginEmit = () => {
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

const emit = () => {
  if (pluginBatchDepth > 0) {
    pluginBatchDirty = true;
    return;
  }
  flushPluginEmit();
};

/**
 * Defers plugin tab/slot store notifications until the matching `endPluginBatch()` call.
 * Nested calls are ref-counted so parallel plugin module loads emit a single batched update.
 */
export function beginPluginBatch(): void {
  pluginBatchDepth += 1;
}

export function endPluginBatch(): void {
  if (pluginBatchDepth <= 0) return;
  pluginBatchDepth -= 1;
  if (pluginBatchDepth === 0 && pluginBatchDirty) {
    pluginBatchDirty = false;
    flushPluginEmit();
  }
}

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
export function registerCleanup(pluginName: string, cleanup: () => void): () => void {
  if (typeof pluginName !== "string" || !pluginName.trim() || typeof cleanup !== "function") {
    throw new TypeError("registerCleanup requires a non-empty pluginName and a cleanup function.");
  }
  const cleanups = cleanupMap.get(pluginName) ?? new Set<() => void>();
  cleanups.add(cleanup);
  cleanupMap.set(pluginName, cleanups);
  return () => {
    cleanups.delete(cleanup);
    if (!cleanups.size && cleanupMap.get(pluginName) === cleanups) cleanupMap.delete(pluginName);
  };
}
export function unregisterPlugin(pluginName: string): void {
  const cleanups = cleanupMap.get(pluginName);
  cleanupMap.delete(pluginName);
  for (const cleanup of cleanups ?? []) {
    try {
      cleanup();
    } catch (err) {
      // One plugin's faulty cleanup must not stop the rest, or the disable itself.
      console.error(`Plugin "${pluginName}" cleanup failed:`, err);
    }
  }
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
  await ensurePluginMagnesium();
  return import(/* @vite-ignore */ parsed.href);
}

export interface PluginUiLoaderDeps {
  loadModule?: (url: string) => Promise<unknown>;
  onError?: (name: string, url: string, err: unknown) => void;
}

export function createPluginUiLoader(deps: PluginUiLoaderDeps = {}) {
  const loadMod = deps.loadModule ?? loadModule;
  const onErr =
    deps.onError ?? ((n, u, e) => console.error(`Failed to load plugin UI "${n}" (${u}):`, e));
  const active = new Map<string, string>();
  const seen = new Set<string>();
  const seqBy = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  let gen = 0;
  let epoch = 0;
  let batches = 0;

  const bump = (n: string) => {
    const next = (seqBy.get(n) ?? 0) + 1;
    seqBy.set(n, next);
    return next;
  };
  const drop = (n: string) => {
    bump(n);
    active.delete(n);
    unregisterPlugin(n);
  };
  const isCurrent = (n: string, s: number, e: string) => seqBy.get(n) === s && active.get(n) === e;

  const unregisterAll = () => {
    epoch += 1;
    beginPluginBatch();
    try {
      for (const n of new Set([...active.keys(), ...inFlight.keys()])) drop(n);
    } finally {
      while (batches > 0) {
        batches -= 1;
        endPluginBatch();
      }
      endPluginBatch();
    }
  };

  const sync = async (
    plugins: readonly {
      readonly name: string;
      readonly enabled: boolean;
      readonly uiEntry?: string;
    }[],
    timeoutMs?: number,
  ) => {
    const enabled = new Map<string, string>();
    for (const p of plugins) {
      if (p.enabled && p.uiEntry?.startsWith("/v1/plugins/")) enabled.set(p.name, p.uiEntry);
    }
    const myEpoch = epoch;
    batches += 1;
    beginPluginBatch();
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      for (const [n, prev] of [...active.entries()]) {
        if (enabled.get(n) !== prev) drop(n);
      }
      const loads: Promise<void>[] = [];
      for (const [n, entry] of enabled) {
        if (active.get(n) === entry) continue;
        active.set(n, entry);
        const seq = bump(n);
        const url = seen.has(entry)
          ? `${entry}${entry.includes("?") ? "&" : "?"}reload=${++gen}`
          : entry;
        seen.add(entry);
        const prev = inFlight.get(n);
        const run = async () => {
          if (!isCurrent(n, seq, entry)) return;
          try {
            await loadMod(url);
            if (!isCurrent(n, seq, entry)) unregisterPlugin(n);
          } catch (err) {
            if (isCurrent(n, seq, entry)) active.delete(n);
            unregisterPlugin(n);
            onErr(n, url, err);
          }
        };
        const task = (prev ? prev.catch(() => {}).then(run) : run()).finally(() => {
          if (inFlight.get(n) === task) inFlight.delete(n);
        });
        inFlight.set(n, task);
        loads.push(task);
      }
      if (loads.length > 0) {
        const all = Promise.allSettled(loads);
        await (timeoutMs && timeoutMs > 0
          ? Promise.race([
              all,
              new Promise<void>((r) => {
                timerId = setTimeout(r, timeoutMs);
              }),
            ])
          : all);
      }
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
      if (myEpoch === epoch && batches > 0) {
        batches -= 1;
        endPluginBatch();
      }
    }
  };

  return { sync, unregisterAll, active };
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
let pluginMagnesiumPromise: Promise<void> | null = null;
let loadedPluginParts: typeof MagnesiumParts | null = null;
let loadedPluginPrimitives: typeof MagnesiumPrimitives | null = null;
let loadedPluginBrand: PluginBrand | null = null;

/**
 * Loads the full `@iammrduncan/magnesium/{parts,primitives}` namespaces on demand right before
 * executing any plugin UI module, keeping unused parts/Radix primitives out of the eager SPA entry.
 */
function ensurePluginMagnesium(): Promise<void> {
  if (loadedPluginParts && loadedPluginPrimitives && loadedPluginBrand) return Promise.resolve();
  if (!pluginMagnesiumPromise) {
    pluginMagnesiumPromise = import("./plugin-magnesium.ts")
      .then(({ parts: partsMod, primitives: primitivesMod, brand: brandMod }) => {
        loadedPluginParts = partsMod;
        loadedPluginPrimitives = primitivesMod;
        loadedPluginBrand = brandMod;
      })
      .catch((err) => {
        pluginMagnesiumPromise = null;
        throw err;
      });
  }
  return pluginMagnesiumPromise;
}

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
  const magnesium: ThermitePluginRuntime["magnesium"] = Object.freeze({
    get parts() {
      return loadedPluginParts ?? ({ Act, Wrong } as unknown as typeof MagnesiumParts);
    },
    get primitives() {
      return loadedPluginPrimitives ?? ({} as typeof MagnesiumPrimitives);
    },
    loadCharts,
    loadChat,
  });
  const runtime: ThermitePluginRuntime = Object.freeze({
    version: RUNTIME_VERSION,
    React,
    ReactDOM,
    magnesium,
    get brand() {
      return loadedPluginBrand ?? ({} as PluginBrand);
    },
    client,
    navigate: (hash: string) => goPluginHash(hash),
    registerTab,
    unregisterTab,
    setTabNavVisible,
    getTabs,
    registerSlot,
    unregisterSlot,
    unregisterPlugin,
    registerCleanup,
    getSlots,
    usePluginSlots,
    subscribe,
    loadModule,
    getUiView,
    subscribeUiView,
    dispatchUiNavigation,
  });
  Object.defineProperty(window, "__THERMITE_PLUGIN_RUNTIME__", {
    value: runtime,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  return runtime;
}
