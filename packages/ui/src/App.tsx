import type { AvatarLook } from "@iammrduncan/magnesium/avatars";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ActivityIcon,
  ArchiveIcon,
  BookMarkedIcon,
  BookOpenIcon,
  CpuIcon,
  FlaskConicalIcon,
  HomeIcon,
  type LucideIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { canGrantEditRun } from "./app/grant-helpers.ts";
import type { SidebarSnapshot } from "./app/HomeView.tsx";
import {
  beginPluginBatch,
  endPluginBatch,
  getUiView,
  installPluginRuntimeBridge,
  isPluginTabVisibleInNav,
  loadModule,
  PluginErrorBoundary,
  type PluginRouteContext,
  type PluginSlotSpec,
  type PluginTabSpec,
  publishRouteView,
  subscribeUiView,
  type UiRouteSnapshot,
  type UiRunViewSnapshot,
  unregisterPlugin,
  usePluginSlots,
  usePluginTabs,
} from "./app/plugin-bridge.ts";
import * as Api from "./app/shell-api.ts";
import {
  formatRunSidebarWord,
  notifyRunsChanged,
  sortRunsActiveFirst,
} from "./app/sidebar-helpers.ts";
import { setThermyAvatarLook } from "./brand/avatar-look.ts";
import { Mark, preloadBrandMark } from "./brand/mark.tsx";
import "./portal/theme.css";

const loadCampaignsView = () => import("./app/CampaignsView.tsx");
const loadComputeView = () => import("./app/ComputeView.tsx");
const loadExplorerView = () => import("./app/ExplorerView.tsx");
const loadHomeView = () => import("./app/HomeView.tsx");
const loadKnowledgeView = () => import("./app/KnowledgeView.tsx");
const loadMachineDetailView = () => import("./app/MachineDetailView.tsx");
const loadOnboarding = () => import("./app/Onboarding.tsx");
const loadProfileView = () => import("./app/ProfileView.tsx");
const loadRunView = () => import("./app/RunView.tsx");
const loadSetupView = () => import("./app/SetupView.tsx");

const CampaignsView = lazy(() => loadCampaignsView().then((m) => ({ default: m.CampaignsView })));
const ComputeView = lazy(() => loadComputeView().then((m) => ({ default: m.ComputeView })));
const ExplorerView = lazy(() => loadExplorerView().then((m) => ({ default: m.ExplorerView })));
const HomeView = lazy(() => loadHomeView().then((m) => ({ default: m.HomeView })));
const KnowledgeView = lazy(() => loadKnowledgeView().then((m) => ({ default: m.KnowledgeView })));
const MachineDetailView = lazy(() =>
  loadMachineDetailView().then((m) => ({ default: m.MachineDetailView })),
);
const Onboarding = lazy(() => loadOnboarding().then((m) => ({ default: m.Onboarding })));
const ProfileView = lazy(() => loadProfileView().then((m) => ({ default: m.ProfileView })));
const RunView = lazy(() => loadRunView().then((m) => ({ default: m.RunView })));
const SetupView = lazy(() => loadSetupView().then((m) => ({ default: m.SetupView })));

const PLUGIN_BOOT_TIMEOUT_MS = 1_500;

/** Single canonical selector for sidebar runs: excludes archived runs, sorts active-first, caps at 8. */
export function selectSidebarRuns(runs: readonly Api.RunSummary[]): Api.RunSummary[] {
  return sortRunsActiveFirst(runs.filter((r) => !r.archivedAt)).slice(0, 8);
}

function prefetchRouteChunk(route: Route): Promise<unknown> | undefined {
  switch (route.kind) {
    case "home":
      return loadHomeView();
    case "run":
      return loadRunView();
    case "compute":
      return loadComputeView();
    case "machine":
      return loadMachineDetailView();
    case "explorer":
      return loadExplorerView();
    case "campaigns":
      return loadCampaignsView();
    case "knowledge":
      return loadKnowledgeView();
    case "setup":
      return loadSetupView();
    case "profile":
      return loadProfileView();
    case "onboarding":
      return loadOnboarding();
    default:
      return;
  }
}

const THEME_KEY = "thermite-theme";
const LEGACY_PORTAL_THEME_KEY = "thermite-portal-theme";
const THEME_PLUGIN_CACHE_KEY = "thermite-theme-plugin";
export const THEME_SURFACE_CACHE_KEY = "thermite-theme-surface";
const LEGACY_UI_STYLE_KEY = "thermite-ui-style";
const THEME_LINK_ID = "thermite-theme-css";
const SIMPLE = new Set(["onboarding", "compute", "knowledge", "campaigns", "setup", "profile"]);

type ColorMode = "system" | "light" | "dark";
export type UiSurfaceStyle = "cozy" | "glass" | "crisp";
export const DEFAULT_UI_SURFACE: UiSurfaceStyle = "cozy";
type ActiveThemePlugin = { plugin: string; cssEntry: string };

export function normalizeUiSurface(raw: unknown): UiSurfaceStyle {
  return raw === "crisp" || raw === "glass" || raw === "cozy" ? raw : DEFAULT_UI_SURFACE;
}

export function readCachedUiSurface(): UiSurfaceStyle {
  if (typeof window === "undefined") return DEFAULT_UI_SURFACE;
  const bootSurface = (window as { __THERMITE_BOOT_THEME__?: { surface?: unknown } })
    .__THERMITE_BOOT_THEME__?.surface;
  if (bootSurface === "crisp" || bootSurface === "glass" || bootSurface === "cozy") {
    return bootSurface;
  }
  try {
    const raw =
      window.localStorage.getItem(THEME_SURFACE_CACHE_KEY) ||
      window.localStorage.getItem(LEGACY_UI_STYLE_KEY);
    return normalizeUiSurface(raw);
  } catch {
    return DEFAULT_UI_SURFACE;
  }
}

export function applyUiSurfaceDom(surface: UiSurfaceStyle, mirrorCache = true): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.dataset.uiStyle !== surface) {
      root.setAttribute("data-theme-switching", "");
      root.dataset.uiStyle = surface;
      void root.offsetHeight;
      root.removeAttribute("data-theme-switching");
    }
  }
  if (mirrorCache && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_SURFACE_CACHE_KEY, surface);
      window.localStorage.removeItem(LEGACY_UI_STYLE_KEY);
    } catch {
      // Storage unavailable; apply in-memory DOM attribute only.
    }
  }
}

export function resolvePostAuthRoute(params: {
  auth: Pick<Api.AuthStatus, "hasOwner" | "authenticated" | "noAuthLoopback">;
  onboarding: Api.OnboardingState;
  runsCount: number;
  providersCount: number;
  fromAuth: boolean;
  currentHash: string;
}): "#/home" | "#/onboarding" | null {
  const hasExistingWorkspace = params.runsCount > 0 || params.providersCount > 0;
  const isReturningOwner = Boolean(
    params.auth.hasOwner &&
      params.auth.authenticated &&
      params.onboarding.completed === undefined &&
      hasExistingWorkspace,
  );
  const onboardingDone = params.onboarding.completed === true || isReturningOwner;
  if (params.fromAuth) {
    return onboardingDone ? "#/home" : "#/onboarding";
  }
  if (
    params.onboarding.completed === false ||
    (params.onboarding.completed === undefined &&
      !isReturningOwner &&
      !params.auth.noAuthLoopback &&
      (!params.currentHash || params.currentHash === "#/"))
  ) {
    return "#/onboarding";
  }
  return null;
}

function isSafePluginCssHref(href: unknown): href is string {
  return (
    typeof href === "string" &&
    href.startsWith("/v1/plugins/") &&
    !href.includes("//") &&
    !/(?:^|\/)\.\.(?:\/|$)/.test(href)
  );
}

function writeThemePluginCache(val: ActiveThemePlugin | null) {
  try {
    if (val) {
      window.localStorage.setItem(THEME_PLUGIN_CACHE_KEY, JSON.stringify(val));
    } else {
      window.localStorage.removeItem(THEME_PLUGIN_CACHE_KEY);
    }
  } catch {
    // Storage unavailable; skip mirroring cache.
  }
}

function readThemePluginCache(raw: string | null): ActiveThemePlugin | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { plugin?: unknown; cssEntry?: unknown };
    if (
      typeof parsed.plugin === "string" &&
      parsed.plugin &&
      isSafePluginCssHref(parsed.cssEntry)
    ) {
      return { plugin: parsed.plugin, cssEntry: parsed.cssEntry };
    }
  } catch {
    // Ignore malformed cache payloads.
  }
  return null;
}

function clearPluginThemeDom() {
  const root = document.documentElement;
  const existing = document.getElementById(THEME_LINK_ID);
  if (!existing && !root.hasAttribute("data-theme")) return;
  root.setAttribute("data-theme-switching", "");
  existing?.remove();
  root.removeAttribute("data-theme");
  void root.offsetHeight;
  root.removeAttribute("data-theme-switching");
}

function PluginNavLine({ tab, chosen }: { tab: PluginTabSpec; chosen: boolean }) {
  const href = `#/plugins/${encodeURIComponent(tab.id)}`;
  const End = tab.endComponent;
  const end = End ? <End /> : undefined;
  if (tab.iconNode) {
    return (
      <M.NavLine href={href} iconNode={tab.iconNode} label={tab.label} chosen={chosen} end={end} />
    );
  }
  if (tab.icon) {
    return (
      <M.NavLine
        href={href}
        icon={tab.icon as LucideIcon}
        label={tab.label}
        chosen={chosen}
        end={end}
      />
    );
  }
  return (
    <M.NavLine
      href={href}
      iconNode={<M.PluginIcon iconKey={`com.usethermite/${tab.pluginName}`} size={16} />}
      label={tab.label}
      chosen={chosen}
      end={end}
    />
  );
}

export function resolveCornerSuppression(
  route: Route,
  homeSlots: readonly PluginSlotSpec[],
  pluginTabs: readonly PluginTabSpec[],
  guidedCampaignSlots: readonly PluginSlotSpec[] = [],
): { suppressed: boolean; composerSelector?: string } {
  if (route.kind === "home") {
    const primary = homeSlots[0];
    if (primary?.suppressesCorner) {
      return { suppressed: true, composerSelector: primary.composerSelector };
    }
    return { suppressed: false };
  }
  if (route.kind === "campaigns" && route.isNew) {
    const guided = guidedCampaignSlots[0];
    const sp = new URLSearchParams(route.query ?? "");
    const p = sp.get("path");
    const hasDraft = Boolean(sp.get("draft")?.trim());
    if (
      guided?.suppressesCorner &&
      (p === "guided" || p === "template-guided" || (hasDraft && p !== "manual"))
    ) {
      return { suppressed: true, composerSelector: guided.composerSelector };
    }
  }
  if (route.kind === "plugin") {
    const tab = pluginTabs.find((t) => t.id === route.pluginId);
    if (tab?.suppressesCorner) {
      return { suppressed: true, composerSelector: tab.composerSelector };
    }
  }
  return { suppressed: false };
}

export interface ExplorerRouteQuery {
  readonly run?: string;
  readonly attempt?: string;
  readonly job?: string;
  readonly step?: string;
  readonly source?: string;
  readonly stream?: string;
  readonly level?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly request?: string;
  readonly q?: string;
  readonly from?: string;
  readonly to?: string;
  readonly view?: string;
}

export type Route =
  | { kind: "onboarding" | "home" | "compute" | "knowledge" | "profile" }
  | { kind: "machine"; machineId: string }
  | { kind: "campaigns"; isNew?: boolean; query?: string }
  | { kind: "explorer"; runId?: string; query: ExplorerRouteQuery }
  | { kind: "setup"; section?: string }
  | { kind: "run"; runId: string; configSection?: string; attemptId?: string; tab?: string }
  | { kind: "plugin"; pluginId: string; query?: string };

const EXPLORER_QUERY_KEYS = [
  "run",
  "attempt",
  "job",
  "step",
  "source",
  "stream",
  "level",
  "model",
  "provider",
  "request",
  "q",
  "from",
  "to",
  "view",
] as const;

export function parseExplorerQuery(rawQuery: string): ExplorerRouteQuery {
  const sp = new URLSearchParams(rawQuery);
  const out: Record<string, string> = {};
  for (const key of EXPLORER_QUERY_KEYS) {
    const val = sp.get(key)?.trim();
    if (val) out[key] = val;
  }
  return out as ExplorerRouteQuery;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseHash(raw: string): Route {
  const stripped = raw.replace(/^#\/?/, "");
  const hashCut = stripped.split("#", 1)[0] ?? "";
  const qIdx = hashCut.indexOf("?");
  const path = (qIdx >= 0 ? hashCut.slice(0, qIdx) : hashCut).replace(/\/+$/, "");
  const query = qIdx >= 0 ? hashCut.slice(qIdx + 1) : "";

  if (path === "explorer") {
    const parsed = parseExplorerQuery(query);
    return parsed.run
      ? { kind: "explorer", runId: parsed.run, query: parsed }
      : { kind: "explorer", query: parsed };
  }
  if (path === "campaigns/new") {
    return { kind: "campaigns", isNew: true, ...(query ? { query } : {}) };
  }
  if (SIMPLE.has(path)) {
    return {
      kind: path as "onboarding" | "compute" | "knowledge" | "campaigns" | "setup" | "profile",
    };
  }
  if (path.startsWith("compute/") && path.length > 8) {
    const seg = path.slice(8).split("/", 1)[0] ?? "";
    return seg ? { kind: "machine", machineId: safeDecode(seg) } : { kind: "compute" };
  }
  if (path.startsWith("setup/") && path.length > 6) {
    const seg = path.slice(6).split("/", 1)[0] ?? "";
    return seg ? { kind: "setup", section: safeDecode(seg) } : { kind: "setup" };
  }
  if (path.startsWith("runs/") && path.length > 5) {
    const sp = new URLSearchParams(query);
    const configSection = sp.get("config")?.trim() || undefined;
    const attemptId = sp.get("attempt")?.trim() || undefined;
    const tab = sp.get("tab")?.trim() || undefined;
    return {
      kind: "run",
      runId: safeDecode(path.slice(5)),
      ...(configSection ? { configSection } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(tab ? { tab } : {}),
    };
  }
  if (path.startsWith("plugins/") && path.length > 8) {
    return {
      kind: "plugin",
      pluginId: safeDecode(path.slice(8)),
      ...(query ? { query } : {}),
    };
  }
  return { kind: "home" };
}

function readTheme(): { mode: ColorMode; isDark: boolean } {
  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (typeof window === "undefined") return { mode: "system", isDark: false };
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_KEY);
    if (!saved) {
      const legacy = window.localStorage.getItem(LEGACY_PORTAL_THEME_KEY);
      if (legacy === "light" || legacy === "dark") {
        saved = legacy;
        window.localStorage.setItem(THEME_KEY, legacy);
        window.localStorage.removeItem(LEGACY_PORTAL_THEME_KEY);
      }
    }
  } catch {
    // Storage unavailable; fall back to system preference.
  }
  if (saved === "light") return { mode: "light", isDark: false };
  if (saved === "dark") return { mode: "dark", isDark: true };
  return { mode: "system", isDark: prefersDark };
}

function PluginBody({
  tab,
  client,
  navigate,
  query,
  grant,
}: {
  tab: PluginTabSpec;
  client: ThermiteClient;
  navigate: (hash: string) => void;
  query?: string;
  grant?: Api.CorePolicyGrant | null;
}) {
  return (
    <>
      {tab.render({
        client,
        pluginId: tab.id,
        navigate,
        grant: grant ?? null,
        ...(query ? { query } : {}),
      })}
    </>
  );
}

export function PluginTabHost({
  tab,
  client,
  navigate,
  query,
  grant,
  pluginsReady = true,
}: {
  tab: PluginTabSpec | undefined;
  client: ThermiteClient;
  navigate: (hash: string) => void;
  query?: string;
  grant?: Api.CorePolicyGrant | null;
  pluginsReady?: boolean;
}) {
  if (!tab) {
    if (!pluginsReady) {
      return (
        <M.Screen kind="tool" title="Plugin">
          <M.Loading what="Loading plugin" />
        </M.Screen>
      );
    }
    return (
      <M.Screen kind="tool" title="Plugin">
        <M.Empty
          action={
            <M.Act look="main" href="#/setup">
              Open setup
            </M.Act>
          }
        >
          No UI plugin tab is registered under this route.
        </M.Empty>
      </M.Screen>
    );
  }
  if (tab.layout === "workbench") {
    return (
      <div
        data-testid={`plugin-workbench-${tab.id}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <PluginErrorBoundary key={tab.id} pluginName={tab.pluginName}>
          <PluginBody tab={tab} client={client} navigate={navigate} query={query} grant={grant} />
        </PluginErrorBoundary>
      </div>
    );
  }
  return (
    <M.Screen kind="tool" title={tab.label} sentence={`Provided by ${tab.pluginName}.`}>
      <PluginErrorBoundary key={tab.id} pluginName={tab.pluginName}>
        <PluginBody tab={tab} client={client} navigate={navigate} query={query} grant={grant} />
      </PluginErrorBoundary>
    </M.Screen>
  );
}

export function buildPluginRouteContext(params: {
  route: Route;
  hash: string;
  recentRuns: readonly Api.RunSummary[];
  pluginTabs: readonly PluginTabSpec[];
  activeRun?: Pick<UiRunViewSnapshot, "runId" | "campaignId" | "campaignName">;
}): PluginRouteContext {
  const { route, hash, recentRuns, pluginTabs, activeRun } = params;
  const resolvedHash = hash || "#/";
  if (route.kind === "run") {
    const matched = recentRuns.find((r) => r.runId === route.runId);
    const liveRun = activeRun?.runId === route.runId ? activeRun : undefined;
    const campaignId = liveRun?.campaignId ?? matched?.campaignId;
    const campaignName = liveRun?.campaignName ?? matched?.campaignName;
    const label = campaignName ? `${campaignName} · ${route.runId}` : route.runId;
    return {
      kind: "run",
      hash: resolvedHash,
      label,
      runId: route.runId,
      ...(campaignId ? { campaignId } : {}),
      ...(campaignName ? { campaignName } : {}),
    };
  }
  if (route.kind === "machine") {
    return {
      kind: "machine",
      hash: resolvedHash,
      label: route.machineId,
      machineId: route.machineId,
    };
  }
  if (route.kind === "plugin") {
    const tab = pluginTabs.find((t) => t.id === route.pluginId);
    return {
      kind: "plugin",
      hash: resolvedHash,
      label: tab?.label ?? route.pluginId,
      pluginId: route.pluginId,
    };
  }
  if (route.kind === "setup") {
    return {
      kind: "setup",
      hash: resolvedHash,
      label: route.section ? `Setup › ${route.section}` : "Setup",
      ...(route.section ? { setupSection: route.section } : {}),
    };
  }
  const labels: Record<string, string> = {
    home: "Home",
    compute: "Compute",
    knowledge: "Knowledge",
    explorer: "Explorer",
    campaigns: route.kind === "campaigns" && route.isNew ? "New campaign" : "Campaigns",
    profile: "Profile",
  };
  return { kind: route.kind, hash: resolvedHash, label: labels[route.kind] ?? route.kind };
}

export function toUiRouteSnapshot(ctx: PluginRouteContext): UiRouteSnapshot {
  return {
    kind: ctx.kind,
    path: ctx.hash,
    label: ctx.label,
    ...(ctx.runId ? { runId: ctx.runId } : {}),
    ...(ctx.campaignId ? { campaignId: ctx.campaignId } : {}),
    ...(ctx.campaignName ? { campaignName: ctx.campaignName } : {}),
    ...(ctx.machineId ? { machineId: ctx.machineId } : {}),
    ...(ctx.pluginId ? { pluginId: ctx.pluginId } : {}),
    ...(ctx.setupSection ? { setupSection: ctx.setupSection } : {}),
  };
}

export function App() {
  const client = useMemo(() => Api.createAppClient(), []);
  const pluginTabs = usePluginTabs();
  const homeSlots = usePluginSlots("home.main");
  const guidedCampaignSlots = usePluginSlots("campaign.guided");
  const cornerSlots = usePluginSlots("shell.corner");
  const [cornerOpen, setCornerOpen] = useState(false);
  const [theme, setTheme] = useState(readTheme);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [auth, setAuth] = useState<Api.AuthStatus | null>(null);
  const [authMe, setAuthMe] = useState<Api.AuthMe | null>(null);
  const [onboarding, setOnboarding] = useState<Api.OnboardingState>({});
  const [bootReady, setBootReady] = useState(false);
  const [pluginsReady, setPluginsReady] = useState(false);
  const [bootErr, setBootErr] = useState("");
  const [openNeeds, setOpenNeeds] = useState(0);
  const [recentRuns, setRecentRuns] = useState<Api.RunSummary[]>([]);

  const activePluginUi = useRef(new Map<string, string>());
  const everLoadedEntries = useRef(new Set<string>());
  const pluginLoadGen = useRef(0);
  const sidebarSyncSeq = useRef(0);
  const sidebarInFlightRef = useRef(false);
  const sidebarPendingRef = useRef(false);
  const themeSwapSeq = useRef(0);
  const pendingThemeLink = useRef<HTMLLinkElement | null>(null);
  const sessionGenRef = useRef(0);
  const bootHydratedGenRef = useRef(0);
  const sidebarHydratedGenRef = useRef(0);
  const pluginUiHydratedGenRef = useRef(0);
  const pluginThemeHydratedGenRef = useRef(0);

  const applyPluginTheme = useCallback((next: ActiveThemePlugin | null, mirrorCache = true) => {
    const swapSeq = ++themeSwapSeq.current;
    pendingThemeLink.current?.remove();
    pendingThemeLink.current = null;

    if (!next || !isSafePluginCssHref(next.cssEntry)) {
      clearPluginThemeDom();
      if (mirrorCache) writeThemePluginCache(null);
      return;
    }

    const current = document.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    if (current && current.getAttribute("href") === next.cssEntry) {
      current.dataset.themePlugin = next.plugin;
      document.documentElement.setAttribute("data-theme", next.plugin);
      if (mirrorCache) writeThemePluginCache(next);
      return;
    }

    const nextLink = document.createElement("link");
    nextLink.rel = "stylesheet";
    nextLink.href = next.cssEntry;
    nextLink.dataset.themePlugin = next.plugin;
    nextLink.dataset.themePreload = "1";
    pendingThemeLink.current = nextLink;

    nextLink.onload = () => {
      if (swapSeq !== themeSwapSeq.current) {
        nextLink.remove();
        return;
      }
      pendingThemeLink.current = null;
      const root = document.documentElement;
      root.setAttribute("data-theme-switching", "");
      const prev = document.getElementById(THEME_LINK_ID);
      if (prev && prev !== nextLink) prev.remove();
      nextLink.id = THEME_LINK_ID;
      delete nextLink.dataset.themePreload;
      root.setAttribute("data-theme", next.plugin);
      void root.offsetHeight;
      root.removeAttribute("data-theme-switching");
      if (mirrorCache) writeThemePluginCache(next);
    };

    nextLink.onerror = () => {
      if (swapSeq !== themeSwapSeq.current) {
        nextLink.remove();
        return;
      }
      pendingThemeLink.current = null;
      nextLink.remove();
      clearPluginThemeDom();
      if (mirrorCache) writeThemePluginCache(null);
    };

    document.head.appendChild(nextLink);
  }, []);

  const applyThemeFromSettings = useCallback(
    (rawThemeSetting: unknown, plugins: readonly Api.PluginSummary[]) => {
      const themeSetting = (rawThemeSetting ?? {}) as {
        plugin?: unknown;
        surface?: unknown;
        avatar?: unknown;
      };
      applyUiSurfaceDom(normalizeUiSurface(themeSetting.surface), true);
      if (
        themeSetting.avatar &&
        typeof themeSetting.avatar === "object" &&
        !Array.isArray(themeSetting.avatar)
      ) {
        setThermyAvatarLook(themeSetting.avatar as Partial<AvatarLook>);
      } else {
        setThermyAvatarLook(null);
      }
      const activeName =
        typeof themeSetting.plugin === "string" && themeSetting.plugin ? themeSetting.plugin : null;
      if (!activeName) {
        applyPluginTheme(null);
        return;
      }
      const match = plugins.find(
        (p) => p.name === activeName && p.enabled && isSafePluginCssHref(p.cssEntry),
      );
      if (match?.cssEntry) {
        applyPluginTheme({ plugin: match.name, cssEntry: match.cssEntry });
      } else {
        applyPluginTheme(null);
      }
    },
    [applyPluginTheme],
  );

  const loadPluginUiModules = useCallback(
    async (plugins: readonly Api.PluginSummary[], timeoutMs?: number) => {
      const enabled = new Map<string, string>();
      for (const p of plugins) {
        const entry = p.uiEntry;
        if (p.enabled && entry?.startsWith("/v1/plugins/")) {
          enabled.set(p.name, entry);
        }
      }
      beginPluginBatch();
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        for (const [name, prevEntry] of [...activePluginUi.current.entries()]) {
          if (enabled.get(name) !== prevEntry) {
            unregisterPlugin(name);
            activePluginUi.current.delete(name);
          }
        }
        const loads: Promise<unknown>[] = [];
        for (const [name, entry] of enabled) {
          if (activePluginUi.current.get(name) === entry) continue;
          activePluginUi.current.set(name, entry);
          const sep = entry.includes("?") ? "&" : "?";
          const moduleUrl = everLoadedEntries.current.has(entry)
            ? `${entry}${sep}reload=${++pluginLoadGen.current}`
            : entry;
          everLoadedEntries.current.add(entry);
          loads.push(
            loadModule(moduleUrl).then(
              () => {
                // Disabled while the module was still loading: undo what it just registered.
                if (!activePluginUi.current.has(name)) unregisterPlugin(name);
              },
              (err) => {
                if (activePluginUi.current.get(name) === entry) {
                  activePluginUi.current.delete(name);
                }
                console.error(`Failed to load plugin UI "${name}" (${moduleUrl}):`, err);
              },
            ),
          );
        }
        if (loads.length > 0) {
          const allSettled = Promise.allSettled(loads);
          if (timeoutMs && timeoutMs > 0) {
            await Promise.race([
              allSettled,
              new Promise<void>((resolve) => {
                timerId = setTimeout(resolve, timeoutMs);
              }),
            ]);
          } else {
            await allSettled;
          }
        }
      } finally {
        if (timerId !== undefined) clearTimeout(timerId);
        endPluginBatch();
      }
    },
    [],
  );

  const syncSidebar = useCallback(() => {
    if (sidebarInFlightRef.current) {
      sidebarPendingRef.current = true;
      return;
    }
    sidebarInFlightRef.current = true;
    const seq = ++sidebarSyncSeq.current;
    void Promise.all([
      Api.listRuns(client, { archived: false, includeCost: false }).catch(() => null),
      Api.listNeeds(client, { status: "open" }).catch(() => null),
    ])
      .then(([runsRes, needsRes]) => {
        if (seq !== sidebarSyncSeq.current) return;
        if (runsRes) setRecentRuns(selectSidebarRuns(runsRes.runs));
        if (needsRes) setOpenNeeds(needsRes.needs.length);
      })
      .finally(() => {
        sidebarInFlightRef.current = false;
        if (sidebarPendingRef.current) {
          sidebarPendingRef.current = false;
          syncSidebar();
        }
      });
  }, [client]);

  const applySidebarSnapshot = useCallback((snap: SidebarSnapshot) => {
    setOpenNeeds(snap.openNeeds);
    setRecentRuns(selectSidebarRuns(snap.runs));
  }, []);

  const handleArchiveFromNav = useCallback(
    (run: Api.RunSummary) => {
      setRecentRuns((prev) => prev.filter((item) => item.runId !== run.runId));
      void Api.setRunArchived(client, run.runId, true)
        .then(() => {
          notifyRunsChanged();
        })
        .catch(() => {
          syncSidebar();
        });
    },
    [client, syncSidebar],
  );

  useEffect(() => {
    installPluginRuntimeBridge(client);
  }, [client]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    if (sidebarHydratedGenRef.current !== bootHydratedGenRef.current) {
      sidebarHydratedGenRef.current = bootHydratedGenRef.current;
    } else if (bootHydratedGenRef.current === 0) {
      syncSidebar();
    }
    const onChanged = () => syncSidebar();
    window.addEventListener("thermite:runs-changed", onChanged);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") syncSidebar();
    }, 15_000);
    return () => {
      window.removeEventListener("thermite:runs-changed", onChanged);
      window.clearInterval(timer);
    };
  }, [auth?.authenticated, syncSidebar]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    installPluginRuntimeBridge(client);
    let cancelled = false;
    let syncSeq = 0;

    const syncPluginUi = (force = false) => {
      const seq = ++syncSeq;
      void Api.listPlugins(client, {}, force ? { force: true } : undefined)
        .then(({ plugins }) => {
          if (cancelled || seq !== syncSeq) return;
          return loadPluginUiModules(plugins, PLUGIN_BOOT_TIMEOUT_MS);
        })
        .catch((err) => {
          if (!cancelled && seq === syncSeq) console.error("Failed to list plugins:", err);
        });
    };

    if (pluginUiHydratedGenRef.current !== bootHydratedGenRef.current) {
      pluginUiHydratedGenRef.current = bootHydratedGenRef.current;
    } else if (bootHydratedGenRef.current === 0) {
      syncPluginUi(false);
    }
    const onPluginsChanged = () => syncPluginUi(true);
    window.addEventListener("thermite:plugins-changed", onPluginsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("thermite:plugins-changed", onPluginsChanged);
    };
  }, [client, auth?.authenticated, loadPluginUiModules]);

  useEffect(() => {
    applyUiSurfaceDom(readCachedUiSurface(), false);
    const existing = document.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    const plugin = existing?.dataset.themePlugin;
    if (plugin) {
      document.documentElement.setAttribute("data-theme", plugin);
    }
    return () => {
      pendingThemeLink.current?.remove();
      pendingThemeLink.current = null;
    };
  }, []);

  useEffect(() => {
    if (!auth?.authenticated) return;
    let cancelled = false;
    let syncSeq = 0;

    const syncPluginTheme = (force = false) => {
      const seq = ++syncSeq;
      void Promise.all([
        Api.getSettings("theme", client, force ? { force: true } : undefined),
        Api.listPlugins(client, {}, force ? { force: true } : undefined),
      ])
        .then(([settingsRes, pluginsRes]) => {
          if (cancelled || seq !== syncSeq) return;
          applyThemeFromSettings(settingsRes.settings.theme, pluginsRes.plugins);
        })
        .catch(() => {
          // Keep existing stylesheet intact on transient network failure.
        });
    };

    const onThemeChanged = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          plugin?: string | null;
          cssEntry?: string | null;
          surface?: UiSurfaceStyle;
          avatar?: Partial<AvatarLook> | null;
        }>
      ).detail;
      if (!detail) {
        syncPluginTheme(true);
        return;
      }
      let handled = false;
      if (detail.surface !== undefined) {
        applyUiSurfaceDom(normalizeUiSurface(detail.surface), true);
        handled = true;
      }
      if (Object.hasOwn(detail, "avatar")) {
        setThermyAvatarLook(detail.avatar ?? null);
        handled = true;
      }
      if (Object.hasOwn(detail, "plugin")) {
        if (detail.plugin === null) {
          applyPluginTheme(null);
          handled = true;
        } else if (typeof detail.plugin === "string" && isSafePluginCssHref(detail.cssEntry)) {
          applyPluginTheme({ plugin: detail.plugin, cssEntry: detail.cssEntry });
          handled = true;
        } else {
          syncPluginTheme(true);
          return;
        }
      }
      if (!handled) {
        syncPluginTheme(true);
      }
    };

    const onPluginsChanged = () => syncPluginTheme(true);

    if (pluginThemeHydratedGenRef.current !== bootHydratedGenRef.current) {
      pluginThemeHydratedGenRef.current = bootHydratedGenRef.current;
    } else if (bootHydratedGenRef.current === 0) {
      syncPluginTheme(false);
    }
    window.addEventListener("thermite:theme-changed", onThemeChanged);
    window.addEventListener("thermite:plugins-changed", onPluginsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("thermite:theme-changed", onThemeChanged);
      window.removeEventListener("thermite:plugins-changed", onPluginsChanged);
    };
  }, [client, auth?.authenticated, applyPluginTheme, applyThemeFromSettings]);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme-switching", "");
    root.classList.toggle("dark", theme.isDark);
    root.classList.toggle("light", !theme.isDark);
    void root.offsetHeight;
    root.removeAttribute("data-theme-switching");
    if (theme.mode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) =>
      setTheme((p) => (p.mode === "system" ? { mode: "system", isDark: e.matches } : p));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme.mode, theme.isDark]);

  useEffect(() => {
    const onModeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ mode?: ColorMode }>).detail;
      if (detail?.mode === "system" || detail?.mode === "light" || detail?.mode === "dark") {
        const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
        const nextDark = detail.mode === "dark" || (detail.mode === "system" && prefersDark);
        try {
          window.localStorage.setItem(THEME_KEY, detail.mode);
          window.localStorage.removeItem(LEGACY_PORTAL_THEME_KEY);
        } catch {
          // ignore storage errors
        }
        setTheme({ mode: detail.mode, isDark: nextDark });
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === THEME_KEY || ev.key === null) {
        setTheme(readTheme());
      }
      if (ev.key === THEME_SURFACE_CACHE_KEY || ev.key === LEGACY_UI_STYLE_KEY || ev.key === null) {
        applyUiSurfaceDom(readCachedUiSurface(), false);
      }
      if (ev.key === THEME_PLUGIN_CACHE_KEY) {
        applyPluginTheme(readThemePluginCache(ev.newValue), false);
      }
    };
    window.addEventListener("thermite:theme-mode-changed", onModeEvent);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("thermite:theme-mode-changed", onModeEvent);
      window.removeEventListener("storage", onStorage);
    };
  }, [applyPluginTheme]);

  useEffect(() => {
    const sync = () => {
      const next = parseHash(window.location.hash);
      void prefetchRouteChunk(next);
      startTransition(() => setRoute(next));
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (!bootReady || !auth?.authenticated) return;
    const warm = () => {
      void loadRunView();
      void loadCampaignsView();
      void loadExplorerView();
      void loadKnowledgeView();
      void loadSetupView();
    };
    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      }
    ).requestIdleCallback;
    const cic = (
      window as Window & {
        cancelIdleCallback?: (id: number) => void;
      }
    ).cancelIdleCallback;
    if (typeof ric === "function") {
      const id = ric(warm, { timeout: 2_000 });
      return () => cic?.(id);
    }
    const timer = window.setTimeout(warm, 1_200);
    return () => window.clearTimeout(timer);
  }, [bootReady, auth?.authenticated]);

  const cornerSuppression = useMemo(
    () => resolveCornerSuppression(route, homeSlots, pluginTabs, guidedCampaignSlots),
    [route, homeSlots, pluginTabs, guidedCampaignSlots],
  );

  useEffect(() => {
    if (cornerSuppression.suppressed && cornerOpen) setCornerOpen(false);
  }, [cornerSuppression.suppressed, cornerOpen]);

  useEffect(() => {
    if (cornerSlots.length === 0) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === "j") {
        ev.preventDefault();
        if (cornerSuppression.suppressed) {
          if (cornerSuppression.composerSelector) {
            const box = document.querySelector<HTMLElement>(cornerSuppression.composerSelector);
            box?.focus();
          }
          return;
        }
        setCornerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cornerSlots.length, cornerSuppression.suppressed, cornerSuppression.composerSelector]);

  const navigate = useCallback((hash: string) => {
    window.location.hash = hash;
    const next = parseHash(hash);
    void prefetchRouteChunk(next);
    startTransition(() => setRoute(next));
  }, []);

  const loadSession = useCallback(
    async (fromAuth = false) => {
      setBootErr("");
      try {
        const status = await Api.getAuthStatus();
        if (!status.authenticated) {
          await loadOnboarding().catch(() => {});
          setAuth(status);
          setAuthMe(null);
          setOnboarding({});
          setOpenNeeds(0);
          setRecentRuns([]);
          setPluginsReady(true);
          setBootReady(true);
          return;
        }
        installPluginRuntimeBridge(client);
        const initialRoute = parseHash(window.location.hash);
        const initialRouteChunkPromise = Promise.resolve(prefetchRouteChunk(initialRoute)).catch(
          () => {},
        );
        const pluginsPromise = Api.listPlugins(
          client,
          {},
          fromAuth ? { force: true } : undefined,
        ).catch(() => ({ plugins: [] as Api.PluginSummary[] }));
        const pluginModulesPromise = pluginsPromise.then(({ plugins }) =>
          loadPluginUiModules(plugins, PLUGIN_BOOT_TIMEOUT_MS),
        );
        const [meRes, setRes, themeRes, pluginsRes, needsRes, runsRes, providersRes] =
          await Promise.all([
            Api.getAuthMe().catch(() => null),
            Api.getSettings("onboarding", client, fromAuth ? { force: true } : undefined).catch(
              () => ({ settings: {} as Record<string, unknown> }),
            ),
            Api.getSettings("theme", client, fromAuth ? { force: true } : undefined).catch(() => ({
              settings: {} as Record<string, unknown>,
            })),
            pluginsPromise,
            Api.listNeeds(client, { status: "open" }, fromAuth ? { force: true } : undefined).catch(
              () => ({ needs: [] as Api.NeedSummary[] }),
            ),
            Api.listRuns(
              client,
              { archived: false, includeCost: false },
              fromAuth ? { force: true } : undefined,
            ).catch(() => ({ runs: [] as Api.RunSummary[] })),
            Api.listProviders(fromAuth ? { force: true } : undefined, client).catch(() => ({
              providers: [] as Api.ProviderRecord[],
            })),
            pluginModulesPromise,
            initialRouteChunkPromise,
            preloadBrandMark().catch(() => {}),
          ]);
        applyThemeFromSettings(themeRes.settings.theme, pluginsRes.plugins);
        const ob = (setRes.settings.onboarding ?? {}) as Api.OnboardingState;
        const nextRoute = resolvePostAuthRoute({
          auth: status,
          onboarding: ob,
          runsCount: runsRes.runs.length,
          providersCount: providersRes.providers.length,
          fromAuth,
          currentHash: window.location.hash,
        });
        if (nextRoute) {
          window.location.hash = nextRoute;
          const parsedNext = parseHash(nextRoute);
          await Promise.resolve(prefetchRouteChunk(parsedNext)).catch(() => {});
          setRoute(parsedNext);
        }
        bootHydratedGenRef.current = ++sessionGenRef.current;
        setAuth(status);
        setAuthMe(meRes);
        setOnboarding(ob);
        setOpenNeeds(needsRes.needs.length);
        setRecentRuns(selectSidebarRuns(runsRes.runs));
        setPluginsReady(true);
        setBootReady(true);
      } catch (e) {
        setBootErr(Api.errMsg(e));
      }
    },
    [client, loadPluginUiModules, applyThemeFromSettings],
  );

  useEffect(() => void loadSession(false), [loadSession]);

  const setColorMode = useCallback((nextMode: ColorMode) => {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const nextDark = nextMode === "dark" || (nextMode === "system" && prefersDark);
    try {
      window.localStorage.setItem(THEME_KEY, nextMode);
      window.localStorage.removeItem(LEGACY_PORTAL_THEME_KEY);
    } catch {
      // Storage unavailable; apply in-memory only.
    }
    setTheme({ mode: nextMode, isDark: nextDark });
  }, []);

  const signOut = () =>
    void Api.logoutOwner()
      .catch(() => {})
      .then(() => loadSession(false))
      .then(() => navigate("#/onboarding"));
  const handleProfileUpdated = useCallback((profile: Api.OwnerProfile) => {
    setAuth((prev) => {
      if (!prev) return prev;
      const { displayName: _prevDisplayName, ...rest } = prev;
      return {
        ...rest,
        username: profile.username,
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        avatarUrl: profile.avatarUrl,
      };
    });
  }, []);

  const activeRunIdentity = useSyncExternalStore(
    subscribeUiView,
    () => {
      const r = getUiView().run;
      return r ? `${r.runId}\0${r.campaignId ?? ""}\0${r.campaignName ?? ""}` : "";
    },
    () => "",
  );

  const baseRouteContext: PluginRouteContext = useMemo(
    () =>
      buildPluginRouteContext({
        route,
        hash: typeof window !== "undefined" ? window.location.hash || "#/" : "#/",
        recentRuns,
        pluginTabs,
      }),
    [pluginTabs, recentRuns, route],
  );

  useEffect(() => {
    publishRouteView(toUiRouteSnapshot(baseRouteContext));
  }, [baseRouteContext]);

  const routeContext: PluginRouteContext = useMemo(() => {
    if (!activeRunIdentity || route.kind !== "run") return baseRouteContext;
    const [liveRunId, liveCampaignId, liveCampaignName] = activeRunIdentity.split("\0");
    if (liveRunId !== route.runId) return baseRouteContext;
    return buildPluginRouteContext({
      route,
      hash: baseRouteContext.hash,
      recentRuns,
      pluginTabs,
      activeRun: {
        runId: liveRunId,
        ...(liveCampaignId ? { campaignId: liveCampaignId } : {}),
        ...(liveCampaignName ? { campaignName: liveCampaignName } : {}),
      },
    });
  }, [activeRunIdentity, baseRouteContext, pluginTabs, recentRuns, route]);

  if (bootErr)
    return (
      <M.Alone>
        <M.Failure said={bootErr} again={() => void loadSession(false)} />
      </M.Alone>
    );
  if (!bootReady || !auth)
    return (
      <div className="thermite-splash" role="status" aria-label="Loading Thermite">
        <Mark size={40} still />
        <span className="thermite-splash-label">Thermite</span>
      </div>
    );
  if (!auth.authenticated || route.kind === "onboarding") {
    return (
      <Suspense
        fallback={
          <div className="thermite-splash" role="status" aria-label="Loading Thermite">
            <Mark size={40} still />
            <span className="thermite-splash-label">Thermite</span>
          </div>
        }
      >
        <Onboarding
          auth={auth}
          onboarding={onboarding}
          client={client}
          onAuthenticated={() => loadSession(true)}
          onOnboardingChange={setOnboarding}
          onComplete={navigate}
        />
      </Suspense>
    );
  }

  const visiblePluginTabs = pluginTabs.filter(isPluginTabVisibleInNav);
  const sortByNavOrder = (tabs: readonly PluginTabSpec[]) =>
    [...tabs].sort((a, b) => (a.navOrder ?? 100) - (b.navOrder ?? 100));
  const primaryPluginTabs = sortByNavOrder(
    visiblePluginTabs.filter((t) => t.navSection === "primary"),
  );
  const beforeExplorerPluginTabs = sortByNavOrder(
    visiblePluginTabs.filter((t) => t.navSection === "before-explorer"),
  );
  const secondaryPluginTabs = sortByNavOrder(
    visiblePluginTabs.filter(
      (t) => t.navSection !== "primary" && t.navSection !== "before-explorer",
    ),
  );
  const hidesHomeNeedsBadge = visiblePluginTabs.some((t) => t.hidesHomeNeedsBadge === true);

  return (
    <M.Frame
      name="Thermite"
      brand={<Mark />}
      home="#/home"
      nav={
        <>
          <M.NavLine
            href="#/home"
            icon={HomeIcon}
            label="Home"
            chosen={route.kind === "home"}
            end={!hidesHomeNeedsBadge && openNeeds > 0 ? <M.Count>{openNeeds}</M.Count> : undefined}
          />
          {primaryPluginTabs.map((t) => (
            <PluginNavLine
              key={`p-${t.id}`}
              tab={t}
              chosen={route.kind === "plugin" && route.pluginId === t.id}
            />
          ))}
          <M.NavLine
            href="#/compute"
            icon={CpuIcon}
            label="Compute"
            chosen={route.kind === "compute" || route.kind === "machine"}
          />
          <M.NavLine
            href="#/knowledge"
            icon={BookOpenIcon}
            label="Knowledge"
            chosen={route.kind === "knowledge"}
          />
          {beforeExplorerPluginTabs.map((t) => (
            <PluginNavLine
              key={`p-${t.id}`}
              tab={t}
              chosen={route.kind === "plugin" && route.pluginId === t.id}
            />
          ))}
          <M.NavLine
            href="#/explorer"
            icon={ActivityIcon}
            label="Explorer"
            chosen={route.kind === "explorer"}
          />
          <M.NavDivider />
          <M.NavLine
            href="#/campaigns"
            icon={FlaskConicalIcon}
            label="Campaigns"
            chosen={route.kind === "campaigns"}
            beside={{
              href: "#/campaigns/new",
              icon: PlusIcon,
              label: "New campaign",
              title: "New campaign",
            }}
          />
          {recentRuns.length > 0 && (
            <M.NavList>
              {recentRuns.map((r) => {
                const canArchive = authMe
                  ? !authMe.grant || canGrantEditRun(authMe.grant, r.runId, r.campaignId)
                  : false;
                return (
                  <M.NavItem
                    key={r.runId}
                    href={`#/runs/${encodeURIComponent(r.runId)}`}
                    tone={r.openNeedsCount ? "needs" : Api.runTone(r.status)}
                    label={r.campaignName || r.runId}
                    word={formatRunSidebarWord(r)}
                    chosen={route.kind === "run" && route.runId === r.runId}
                    contextMenu={
                      canArchive ? (
                        <P.ContextMenuContent
                          data-testid={`nav-run-context-menu-${r.runId}`}
                          className="min-w-[168px] rounded-md border border-edge px-0 py-1 ring-0"
                        >
                          <P.ContextMenuItem
                            data-testid={`nav-archive-run-${r.runId}`}
                            onSelect={() => handleArchiveFromNav(r)}
                            className="h-8 gap-2 rounded-none px-3 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
                          >
                            <ArchiveIcon aria-hidden="true" />
                            <span>Archive</span>
                          </P.ContextMenuItem>
                        </P.ContextMenuContent>
                      ) : undefined
                    }
                  />
                );
              })}
            </M.NavList>
          )}
          {secondaryPluginTabs.length > 0 && (
            <>
              <M.NavDivider />
              {secondaryPluginTabs.map((t) => (
                <PluginNavLine
                  key={`p-${t.id}`}
                  tab={t}
                  chosen={route.kind === "plugin" && route.pluginId === t.id}
                />
              ))}
            </>
          )}
        </>
      }
      foot={
        <>
          <M.NavLine
            href="#/setup"
            icon={SettingsIcon}
            label="Setup"
            chosen={route.kind === "setup"}
          />
          <M.NavLine out icon={BookMarkedIcon} label="Docs & API" href="/docs" />
          <M.NavAccount
            name={auth.displayName || auth.username || auth.principalId || "Owner"}
            avatarUrl={auth.avatarUrl}
            href="#/profile"
            chosen={route.kind === "profile"}
            version="v1.0"
            onSignOut={signOut}
          />
        </>
      }
    >
      <Suspense
        fallback={
          <div className="flex min-h-0 flex-1 flex-col gap-3 p-6">
            <P.Skeleton className="h-8 w-56" />
            <P.Skeleton className="h-28 w-full" />
            <P.Skeleton className="h-44 w-full" />
          </div>
        }
      >
        {route.kind === "home" && (
          <HomeView
            client={client}
            grant={authMe?.grant ?? null}
            onNavigate={navigate}
            onNeedsCount={setOpenNeeds}
            onSidebarSync={applySidebarSnapshot}
          />
        )}
        {route.kind === "compute" && <ComputeView client={client} onNavigate={navigate} />}
        {route.kind === "machine" && (
          <MachineDetailView
            key={route.machineId}
            machineId={route.machineId}
            client={client}
            onNavigate={navigate}
          />
        )}
        {route.kind === "knowledge" && <KnowledgeView client={client} />}
        {route.kind === "explorer" && (
          <ExplorerView
            client={client}
            initialRunId={route.runId}
            initialQuery={route.query}
            grant={authMe?.grant ?? null}
            onNavigate={navigate}
          />
        )}
        {route.kind === "campaigns" && (
          <CampaignsView
            client={client}
            grant={authMe?.grant ?? null}
            onNavigate={navigate}
            isNew={route.isNew}
            routeQuery={route.query}
            onOpenCorner={cornerSlots.length > 0 ? () => setCornerOpen(true) : undefined}
          />
        )}
        {route.kind === "run" && (
          <RunView
            runId={route.runId}
            client={client}
            grant={authMe?.grant ?? null}
            initialConfigSection={route.configSection}
            initialAttemptId={route.attemptId}
            initialTab={route.tab}
            onNavigate={navigate}
            onRunsChanged={syncSidebar}
          />
        )}
        {route.kind === "profile" && (
          <ProfileView auth={auth} onProfileUpdated={handleProfileUpdated} onSignOut={signOut} />
        )}
        {route.kind === "setup" && (
          <SetupView
            key={route.section ?? "setup"}
            client={client}
            colorMode={theme.mode}
            onColorModeChange={setColorMode}
          />
        )}
        {route.kind === "plugin" && (
          <PluginTabHost
            tab={pluginTabs.find((t) => t.id === route.pluginId)}
            client={client}
            navigate={navigate}
            query={route.query}
            grant={authMe?.grant ?? null}
            pluginsReady={pluginsReady}
          />
        )}
      </Suspense>
      {!cornerSuppression.suppressed &&
        cornerSlots.length > 0 &&
        cornerSlots.map((spec) => (
          <PluginErrorBoundary key={spec.id} pluginName={spec.pluginName}>
            {spec.render({
              client,
              pluginId: spec.id,
              navigate,
              grant: authMe?.grant ?? null,
              routeContext,
              cornerOpen,
              onCornerOpenChange: setCornerOpen,
            })}
          </PluginErrorBoundary>
        ))}
    </M.Frame>
  );
}
