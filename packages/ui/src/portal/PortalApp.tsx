import { Loading, type Tab, Tabs, Wrong } from "@iammrduncan/magnesium/parts";
import { Button } from "@iammrduncan/magnesium/primitives";
import { ArrowLeftIcon, ExternalLinkIcon, MenuIcon, MoonIcon, SunIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Mark } from "../brand/index.ts";
import { ApiReference } from "./ApiReference.tsx";
import { AuthBar } from "./AuthBar.tsx";
import { DocsView } from "./DocsView.tsx";
import { buildDocHash, DEFAULT_DOC_SLUG, getDocBySlug } from "./docs-catalog.ts";
import { resolvePortalApiItemKey } from "./docs-helpers.ts";
import { type McpCallResult, type McpListResult, McpMatrix } from "./McpMatrix.tsx";
import {
  type ApiCatalog,
  type AuthMode,
  allCatalogItems,
  apiUrl,
  applySeedIds,
  buildAuthHeaders,
  buildRequestSpec,
  type DevDemoPayload,
  harvestIds,
  type IdentityState,
  type InternalRoleKey,
  initialTryInputs,
  type PolicyProfileKey,
  type PortalItem,
  type PortalView,
  resolveActiveToken,
  type TryResponse,
} from "./types.ts";

const THEME_STORAGE_KEY = "thermite-theme";
const LEGACY_PORTAL_THEME_KEY = "thermite-portal-theme";
const THEME_PLUGIN_CACHE_KEY = "thermite-theme-plugin";
const THEME_SURFACE_CACHE_KEY = "thermite-theme-surface";
const LEGACY_UI_STYLE_KEY = "thermite-ui-style";
const THEME_LINK_ID = "thermite-theme-css";

type UiSurfaceStyle = "cozy" | "glass" | "crisp";
type ActiveThemePlugin = { plugin: string; cssEntry: string };

function readCachedUiSurface(): UiSurfaceStyle {
  if (typeof window === "undefined") return "cozy";
  try {
    const raw =
      window.localStorage.getItem(THEME_SURFACE_CACHE_KEY) ||
      window.localStorage.getItem(LEGACY_UI_STYLE_KEY);
    return raw === "crisp" || raw === "glass" || raw === "cozy" ? raw : "cozy";
  } catch {
    return "cozy";
  }
}

function applyUiSurfaceDom(surface: UiSurfaceStyle) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.uiStyle === surface) return;
  root.setAttribute("data-theme-switching", "");
  root.dataset.uiStyle = surface;
  void root.offsetHeight;
  root.removeAttribute("data-theme-switching");
}

function isSafePluginCssHref(href: unknown): href is string {
  return (
    typeof href === "string" &&
    href.startsWith("/v1/plugins/") &&
    !href.includes("//") &&
    !/(?:^|\/)\.\.(?:\/|$)/.test(href)
  );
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

type PortalRoute =
  | { readonly view: "docs"; readonly docSlug: string; readonly anchor?: string }
  | { readonly view: "api"; readonly itemKey?: string }
  | { readonly view: "mcp" };

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parsePortalHash(raw: string): PortalRoute {
  const stripped = raw.replace(/^#\/?/, "");
  if (!stripped || stripped === "docs" || stripped === "docs/") {
    return { view: "docs", docSlug: DEFAULT_DOC_SLUG };
  }
  if (stripped.startsWith("docs/")) {
    const rest = stripped.slice(5);
    const hashIdx = rest.indexOf("#");
    const slugPart = (hashIdx >= 0 ? rest.slice(0, hashIdx) : rest).replace(/\/+$/, "");
    const anchor = hashIdx >= 0 ? safeDecode(rest.slice(hashIdx + 1)) : undefined;
    const decodedSlug = safeDecode(slugPart);
    const lowerSlug = decodedSlug.toLowerCase();
    if (lowerSlug === "api-mcp-cli" || lowerSlug === "pkg-cli") {
      return anchor ? { view: "api", itemKey: anchor } : { view: "api" };
    }
    const valid = getDocBySlug(decodedSlug);
    const docSlug = valid ? valid.slug : DEFAULT_DOC_SLUG;
    return anchor ? { view: "docs", docSlug, anchor } : { view: "docs", docSlug };
  }
  if (stripped === "api" || stripped === "api/") {
    return { view: "api" };
  }
  if (stripped.startsWith("api/")) {
    const itemKey = safeDecode(stripped.slice(4).replace(/\/+$/, ""));
    return itemKey ? { view: "api", itemKey } : { view: "api" };
  }
  if (stripped === "mcp" || stripped === "mcp/") {
    return { view: "mcp" };
  }
  return { view: "docs", docSlug: DEFAULT_DOC_SLUG };
}

function setLocationHash(nextHash: string) {
  if (typeof window === "undefined") return;
  if (window.location.hash !== nextHash) {
    window.location.hash = nextHash;
  }
}

function readInitialTheme(): { mode: "system" | "light" | "dark"; isDark: boolean } {
  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (typeof window === "undefined") return { mode: "system", isDark: false };
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!saved) {
      const legacy = window.localStorage.getItem(LEGACY_PORTAL_THEME_KEY);
      if (legacy === "light" || legacy === "dark") {
        saved = legacy;
        window.localStorage.setItem(THEME_STORAGE_KEY, legacy);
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

function applyThemeClasses(isDark: boolean) {
  const root = document.documentElement;
  root.setAttribute("data-theme-switching", "");
  root.classList.toggle("dark", isDark);
  root.classList.toggle("light", !isDark);
  void root.offsetHeight;
  root.removeAttribute("data-theme-switching");
}

export function PortalApp() {
  const initialRoute = useMemo(
    () => parsePortalHash(typeof window !== "undefined" ? window.location.hash : ""),
    [],
  );

  const [theme, setTheme] = useState(readInitialTheme);
  const [catalog, setCatalog] = useState<ApiCatalog | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [devDemo, setDevDemo] = useState<DevDemoPayload | null>(null);
  const [liveIds, setLiveIds] = useState<Record<string, string>>({});

  const [view, setView] = useState<PortalView>(initialRoute.view);
  const [docSlug, setDocSlug] = useState<string>(
    initialRoute.view === "docs" ? initialRoute.docSlug : DEFAULT_DOC_SLUG,
  );
  const [pendingAnchor, setPendingAnchor] = useState<{
    readonly slug: string;
    readonly anchor: string;
  } | null>(
    initialRoute.view === "docs" && initialRoute.anchor
      ? { slug: initialRoute.docSlug, anchor: initialRoute.anchor }
      : null,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [authMode, setAuthMode] = useState<AuthMode>("unauth");
  const [customToken, setCustomToken] = useState("");
  const [internalRole, setInternalRole] = useState<"" | InternalRoleKey>("");
  const [identity, setIdentity] = useState<IdentityState>({
    state: "idle",
    summary: "Not verified",
  });

  const [selectedKey, setSelectedKey] = useState<string>(
    initialRoute.view === "api" && initialRoute.itemKey ? initialRoute.itemKey : "action:runs.list",
  );
  const [paramVals, setParamVals] = useState<Record<string, string>>({});
  const [queryVals, setQueryVals] = useState<Record<string, string>>({});
  const [bodyText, setBodyText] = useState("{}");
  const [sending, setSending] = useState(false);
  const [tryResponse, setTryResponse] = useState<TryResponse | null>(null);

  const [mcpTool, setMcpTool] = useState<string>("");
  const [mcpCallArgs, setMcpCallArgs] = useState("{}");
  const [mcpListBusy, setMcpListBusy] = useState(false);
  const [mcpCallBusy, setMcpCallBusy] = useState(false);
  const [mcpListResult, setMcpListResult] = useState<McpListResult | null>(null);
  const [mcpCallResult, setMcpCallResult] = useState<McpCallResult | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  const liveIdsRef = useRef(liveIds);
  liveIdsRef.current = liveIds;
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  const docSlugRef = useRef(docSlug);
  docSlugRef.current = docSlug;
  const themeSwapSeq = useRef(0);
  const pendingThemeLink = useRef<HTMLLinkElement | null>(null);

  const applyPluginTheme = useCallback((next: ActiveThemePlugin | null) => {
    const swapSeq = ++themeSwapSeq.current;
    pendingThemeLink.current?.remove();
    pendingThemeLink.current = null;

    if (!next || !isSafePluginCssHref(next.cssEntry)) {
      clearPluginThemeDom();
      return;
    }

    const current = document.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    if (current && current.getAttribute("href") === next.cssEntry) {
      current.dataset.themePlugin = next.plugin;
      document.documentElement.setAttribute("data-theme", next.plugin);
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
    };

    nextLink.onerror = () => {
      if (swapSeq !== themeSwapSeq.current) {
        nextLink.remove();
        return;
      }
      pendingThemeLink.current = null;
      nextLink.remove();
      clearPluginThemeDom();
    };

    document.head.appendChild(nextLink);
  }, []);

  // Measure sticky top chrome height dynamically so desktop sidebars never clip or overhang.
  useEffect(() => {
    const chromeEl = chromeRef.current;
    const rootEl = rootRef.current;
    if (!chromeEl || !rootEl) return;
    const syncHeight = () => {
      rootEl.style.setProperty("--portal-chrome-h", `${chromeEl.offsetHeight}px`);
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(chromeEl);
    return () => observer.disconnect();
  }, []);

  // Sync server-injected theme plugin attribute, surface style, and live cross-tab theme updates.
  useEffect(() => {
    applyUiSurfaceDom(readCachedUiSurface());
    const existing = document.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    const plugin = existing?.dataset.themePlugin;
    if (plugin) {
      document.documentElement.setAttribute("data-theme", plugin);
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        setTheme(readInitialTheme());
      }
      if (
        event.key === THEME_SURFACE_CACHE_KEY ||
        event.key === LEGACY_UI_STYLE_KEY ||
        event.key === null
      ) {
        applyUiSurfaceDom(readCachedUiSurface());
      }
      if (event.key === THEME_PLUGIN_CACHE_KEY) {
        applyPluginTheme(readThemePluginCache(event.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      pendingThemeLink.current?.remove();
      pendingThemeLink.current = null;
    };
  }, [applyPluginTheme]);

  // Apply light/dark classes and listen for OS theme changes when in system mode.
  useEffect(() => {
    applyThemeClasses(theme.isDark);
    if (theme.mode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      setTheme((prev) =>
        prev.mode === "system" ? { mode: "system", isDark: event.matches } : prev,
      );
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme.mode, theme.isDark]);

  function toggleTheme() {
    const nextDark = !theme.isDark;
    const nextMode = nextDark ? "dark" : "light";
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, nextMode);
      window.localStorage.removeItem(LEGACY_PORTAL_THEME_KEY);
    } catch {
      // Storage unavailable; apply in-memory only.
    }
    setTheme({ mode: nextMode, isDark: nextDark });
  }

  const activeToken = useMemo(
    () => resolveActiveToken(authMode, customToken, devDemo),
    [authMode, customToken, devDemo],
  );

  const items = useMemo(() => allCatalogItems(catalog), [catalog]);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const selectedItem: PortalItem | null = useMemo(() => {
    if (items.length === 0) return null;
    const resolvedKey = resolvePortalApiItemKey(items, selectedKey);
    return (
      (resolvedKey ? items.find((item) => item.key === resolvedKey) : null) ?? items[0] ?? null
    );
  }, [items, selectedKey]);

  const applySelectedItemInputs = useCallback(
    (key: string, catalogItems: readonly PortalItem[]) => {
      const resolvedKey = resolvePortalApiItemKey(catalogItems, key) ?? key;
      const nextItem = catalogItems.find((item) => item.key === resolvedKey) ?? null;
      if (!nextItem) return;
      const inputs = initialTryInputs(nextItem, liveIdsRef.current);
      setParamVals(inputs.paramVals);
      setQueryVals(inputs.queryVals);
      setBodyText(inputs.bodyText);
      setTryResponse(null);
    },
    [],
  );

  // Keep view, active doc, and selected API endpoint synchronized with browser hash navigation.
  useEffect(() => {
    const onHashChange = () => {
      const route = parsePortalHash(window.location.hash);
      setDrawerOpen(false);
      setView(route.view);
      if (route.view === "docs") {
        const slugChanged = route.docSlug !== docSlugRef.current;
        setDocSlug(route.docSlug);
        if (route.anchor) {
          setPendingAnchor({ slug: route.docSlug, anchor: route.anchor });
        } else {
          setPendingAnchor(null);
          if (slugChanged) window.scrollTo({ top: 0 });
        }
      } else if (route.view === "api" && route.itemKey) {
        const resolvedKey =
          resolvePortalApiItemKey(itemsRef.current, route.itemKey) ?? route.itemKey;
        if (resolvedKey !== selectedKeyRef.current) {
          setSelectedKey(resolvedKey);
          applySelectedItemInputs(resolvedKey, itemsRef.current);
        }
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [applySelectedItemInputs]);

  // Scroll to anchored heading after navigating to a doc page with a hash fragment.
  useEffect(() => {
    if (view !== "docs" || !pendingAnchor || pendingAnchor.slug !== docSlug) return;
    const targetId = pendingAnchor.anchor;
    const raf = window.requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" });
      setPendingAnchor(null);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [view, docSlug, pendingAnchor]);

  const verifyIdentityWith = useCallback(
    async (mode: AuthMode, token: string, role: "" | InternalRoleKey) => {
      setIdentity({ state: "checking", summary: "Checking /v1/auth/me..." });
      try {
        const res = await fetch(apiUrl("/v1/auth/me"), {
          method: "GET",
          credentials: "same-origin",
          headers: buildAuthHeaders(mode, token, role),
        });
        const data = (await res.json().catch(() => ({}))) as {
          grant?: { label?: string; principalKind?: string; capabilities?: unknown[] };
          error?: { message?: string };
        };
        if (res.ok && data.grant) {
          const caps = Array.isArray(data.grant.capabilities) ? data.grant.capabilities : [];
          const capLabel = caps.includes("*") ? "all capabilities" : `${caps.length} capabilities`;
          const label =
            data.grant.label ||
            (data.grant.principalKind === "owner_session" ? "Owner session" : "Authenticated");
          setIdentity({
            state: "ok",
            label,
            summary: capLabel,
          });
        } else {
          setIdentity({
            state: "error",
            summary: `${res.status} · ${data.error?.message ?? "Unauthorized"}`,
          });
        }
      } catch (err) {
        setIdentity({
          state: "error",
          summary: err instanceof Error ? err.message : "Network error",
        });
      }
    },
    [],
  );

  const fillMcpToolArgs = useCallback(
    (cat: ApiCatalog | null, toolName: string, ids: Record<string, string>) => {
      if (!cat) return;
      const action = cat.actions.find((a) => a.mcp.tool === toolName);
      if (!action) return;
      const populated = applySeedIds(structuredClone(action.exampleInput ?? {}), ids);
      setMcpCallArgs(JSON.stringify(populated, null, 2));
    },
    [],
  );

  const bootPortal = useCallback(async () => {
    setLoadError(null);
    try {
      const [catRes, devRes] = await Promise.all([
        fetch(apiUrl("/v1/catalog.json")),
        fetch(apiUrl("/v1/dev/demo-tokens")).catch(() => null),
      ]);
      if (!catRes.ok) {
        setLoadError(`Could not load API catalog (HTTP ${catRes.status}).`);
        return;
      }
      const cat = (await catRes.json()) as ApiCatalog;
      setCatalog(cat);

      let demo: DevDemoPayload | null = null;
      let initialMode: AuthMode = "unauth";
      let initialIds: Record<string, string> = {};
      if (devRes?.ok) {
        const parsed = (await devRes.json().catch(() => null)) as DevDemoPayload | null;
        if (parsed?.tokens) {
          demo = parsed;
          initialMode = "owner";
          initialIds = parsed.seedIds ? { ...parsed.seedIds } : {};
        }
      }

      setDevDemo(demo);
      setLiveIds(initialIds);
      liveIdsRef.current = initialIds;
      setAuthMode(initialMode);

      const all = allCatalogItems(cat);
      const requestedKey = resolvePortalApiItemKey(all, selectedKeyRef.current);
      const initialItem =
        (requestedKey ? all.find((x) => x.key === requestedKey) : null) ??
        all.find((x) => x.key === "action:runs.list") ??
        all[0] ??
        null;
      if (initialItem) {
        setSelectedKey(initialItem.key);
        const inputs = initialTryInputs(initialItem, initialIds);
        setParamVals(inputs.paramVals);
        setQueryVals(inputs.queryVals);
        setBodyText(inputs.bodyText);
      }

      const firstTool = cat.actions[0]?.mcp.tool ?? "";
      setMcpTool(firstTool);
      fillMcpToolArgs(cat, firstTool, initialIds);

      const initialToken = resolveActiveToken(initialMode, "", demo);
      if (initialToken) {
        void verifyIdentityWith(initialMode, initialToken, "");
      } else {
        setIdentity({ state: "idle", summary: "Not signed in" });
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Unable to reach Thermite Control server.");
    }
  }, [fillMcpToolArgs, verifyIdentityWith]);

  useEffect(() => {
    void bootPortal();
  }, [bootPortal]);

  function handleSelectView(nextView: PortalView) {
    setView(nextView);
    setDrawerOpen(false);
    if (nextView === "docs") {
      setLocationHash(buildDocHash(docSlug));
    } else if (nextView === "api") {
      setLocationHash("#/api");
    } else {
      setLocationHash("#/mcp");
    }
  }

  function handleSelectDoc(slug: string, anchor?: string) {
    const validSlug = getDocBySlug(slug)?.slug ?? DEFAULT_DOC_SLUG;
    const sameDoc = view === "docs" && validSlug === docSlug;
    setView("docs");
    setDocSlug(validSlug);
    setDrawerOpen(false);
    setLocationHash(buildDocHash(validSlug, anchor));
    if (anchor) {
      if (sameDoc) {
        document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        setPendingAnchor({ slug: validSlug, anchor });
      }
    } else {
      setPendingAnchor(null);
      window.scrollTo({ top: 0 });
    }
  }

  function handleScrollAnchor(anchor: string) {
    setLocationHash(buildDocHash(docSlug, anchor));
    document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function handleSelectItem(key: string) {
    setSelectedKey(key);
    applySelectedItemInputs(key, items);
    setLocationHash(`#/api/${key}`);
  }

  function handleOpenApi(target?: string) {
    setView("api");
    setDrawerOpen(false);
    if (target) {
      const matchedKey = resolvePortalApiItemKey(itemsRef.current, target);
      if (matchedKey) {
        handleSelectItem(matchedKey);
        return;
      }
      setSelectedKey(target);
      setLocationHash(`#/api/${target}`);
      return;
    }
    setLocationHash("#/api");
  }

  function handleResetInputs() {
    const inputs = initialTryInputs(selectedItem, liveIdsRef.current);
    setParamVals(inputs.paramVals);
    setQueryVals(inputs.queryVals);
    setBodyText(inputs.bodyText);
    setTryResponse(null);
  }

  function handleSelectAuthMode(mode: AuthMode) {
    setAuthMode(mode);
    setMcpListResult(null);
    const nextToken = resolveActiveToken(mode, customToken, devDemo);
    if (mode === "unauth") {
      setIdentity({ state: "idle", summary: "Unauthenticated" });
      return;
    }
    if (mode === "custom" && !nextToken) {
      setIdentity({ state: "idle", summary: "Enter a Bearer token" });
      return;
    }
    void verifyIdentityWith(mode, nextToken, internalRole);
  }

  function handleChangeCustomToken(value: string) {
    setCustomToken(value);
    const hasDev = Boolean(devDemo?.tokens);
    const nextMode: AuthMode = hasDev ? "custom" : value.trim() ? "custom" : "unauth";
    setAuthMode(nextMode);
    setMcpListResult(null);
    if (!value.trim()) {
      setIdentity({
        state: "idle",
        summary: hasDev ? "Enter a Bearer token" : "Unauthenticated",
      });
    }
  }

  function handleCookieSessionChange(signedIn: boolean) {
    const nextMode: AuthMode = signedIn ? "cookie" : devDemo?.tokens ? "owner" : "unauth";
    setAuthMode(nextMode);
    setMcpListResult(null);
    const nextToken = resolveActiveToken(nextMode, customToken, devDemo);
    void verifyIdentityWith(nextMode, nextToken, internalRole);
  }

  async function handleSendTryRequest() {
    if (!selectedItem) return;
    const spec = buildRequestSpec(selectedItem, paramVals, queryVals, bodyText);
    if (spec.jsonError) return;
    setSending(true);
    const t0 = performance.now();
    try {
      const headers = buildAuthHeaders(
        authMode,
        activeToken,
        internalRole,
        spec.isQuery ? {} : { "content-type": "application/json" },
      );
      const res = await fetch(apiUrl(spec.fullRelPath), {
        method: spec.method,
        credentials: "same-origin",
        headers,
        ...(!spec.isQuery ? { body: JSON.stringify(spec.parsedBody) } : {}),
      });
      const ms = Math.round(performance.now() - t0);
      const raw = await res.text();
      let pretty = raw;
      try {
        const parsed = JSON.parse(raw) as unknown;
        pretty = JSON.stringify(parsed, null, 2);
        setLiveIds((prev) => harvestIds(parsed, prev));
      } catch {
        // Non-JSON response body
      }
      const headerLines: string[] = [];
      res.headers.forEach((value, key) => {
        headerLines.push(`${key}: ${value}`);
      });
      setTryResponse({
        status: res.status,
        statusText: res.statusText || "",
        ms,
        headersText: headerLines.join("\n"),
        bodyText: pretty || "(empty body)",
      });
    } catch (err) {
      setTryResponse({
        status: 0,
        statusText: "Network error",
        ms: Math.round(performance.now() - t0),
        headersText: "",
        bodyText: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSending(false);
    }
  }

  const runMcpListWith = useCallback(
    async (
      method: "tools/list" | "initialize",
      mode: AuthMode,
      token: string,
      role: "" | InternalRoleKey,
    ) => {
      setMcpListBusy(true);
      const t0 = performance.now();
      try {
        const res = await fetch(apiUrl("/mcp"), {
          method: "POST",
          credentials: "same-origin",
          headers: buildAuthHeaders(mode, token, role, { "content-type": "application/json" }),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
        });
        const ms = Math.round(performance.now() - t0);
        const data = (await res.json().catch(() => ({}))) as {
          result?: { tools?: Array<{ name: string }> };
          error?: { code?: number };
        };
        const ok = res.status === 200 && !data.error;
        const tools =
          method === "tools/list" && Array.isArray(data.result?.tools)
            ? data.result.tools.map((t) => t.name)
            : [];
        setMcpListResult({
          status: res.status,
          ms,
          ok,
          method,
          toolNames: tools,
          errorCode: data.error?.code,
          outputText: JSON.stringify(data, null, 2),
        });
      } catch (err) {
        setMcpListResult({
          status: 0,
          ms: Math.round(performance.now() - t0),
          ok: false,
          method,
          toolNames: [],
          outputText: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setMcpListBusy(false);
      }
    },
    [],
  );

  async function handleRunMcpCall() {
    let parsedArgs: unknown;
    try {
      parsedArgs = mcpCallArgs.trim() ? JSON.parse(mcpCallArgs) : {};
    } catch (err) {
      setMcpCallResult({
        status: 0,
        ms: 0,
        ok: false,
        toolName: mcpTool,
        outputText: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    setMcpCallBusy(true);
    const t0 = performance.now();
    try {
      const res = await fetch(apiUrl("/mcp"), {
        method: "POST",
        credentials: "same-origin",
        headers: buildAuthHeaders(authMode, activeToken, internalRole, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: mcpTool, arguments: parsedArgs },
        }),
      });
      const ms = Math.round(performance.now() - t0);
      const data = (await res.json().catch(() => ({}))) as {
        result?: { content?: Array<{ text?: string }> };
        error?: { code?: number };
      };
      const ok = res.status === 200 && !data.error;
      const envelopeText = JSON.stringify(data, null, 2);
      let outputText = envelopeText;
      const textContent = data.result?.content?.[0]?.text;
      if (ok && typeof textContent === "string") {
        try {
          const parsedToolOut = JSON.parse(textContent) as unknown;
          setLiveIds((prev) => harvestIds(parsedToolOut, prev));
          outputText = JSON.stringify(parsedToolOut, null, 2);
        } catch {
          outputText = textContent;
        }
      }
      setMcpCallResult({
        status: res.status,
        ms,
        ok,
        toolName: mcpTool,
        errorCode: data.error?.code,
        outputText,
        envelopeText: ok && outputText !== envelopeText ? envelopeText : undefined,
      });
    } catch (err) {
      setMcpCallResult({
        status: 0,
        ms: Math.round(performance.now() - t0),
        ok: false,
        toolName: mcpTool,
        outputText: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setMcpCallBusy(false);
    }
  }

  function handleSelectMcpTool(toolName: string) {
    setMcpTool(toolName);
    fillMcpToolArgs(catalog, toolName, liveIdsRef.current);
  }

  function handleOpenInMcp(toolName: string) {
    handleSelectMcpTool(toolName);
    handleSelectView("mcp");
  }

  function handleSwitchProfileAndList(profile: PolicyProfileKey) {
    if (!devDemo?.tokens) return;
    setAuthMode(profile);
    const nextToken = resolveActiveToken(profile, customToken, devDemo);
    void verifyIdentityWith(profile, nextToken, internalRole);
    void runMcpListWith("tools/list", profile, nextToken, internalRole);
  }

  const totalEndpoints = catalog
    ? catalog.summary.totalActions + catalog.summary.nonMcpEndpoints
    : 0;
  const mcpSummaryLabel = catalog
    ? `${catalog.summary.mcpExposedCount}/${catalog.summary.totalActions}`
    : "";
  const viewTabs: readonly Tab[] = [
    {
      id: "docs",
      label: "Docs",
    },
    {
      id: "api",
      label: catalog ? `API Reference (${totalEndpoints})` : "API Reference",
    },
    {
      id: "mcp",
      label: catalog ? `MCP Tools & Coverage (${mcpSummaryLabel})` : "MCP Tools & Coverage",
    },
  ];

  const showMobileDrawerButton = view === "docs" || view === "api";

  return (
    <div ref={rootRef} data-mg-surface="canvas" className="min-h-dvh bg-background text-foreground">
      {/* Unified desktop sticky top chrome; on mobile only the compact header stays sticky */}
      <div ref={chromeRef} className="bg-background lg:sticky lg:top-0 lg:z-40">
        <header className="sticky top-0 z-40 border-b border-border bg-background lg:static">
          <div className="mx-auto flex min-h-11 max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-1 sm:px-4 lg:min-h-12">
            <div className="flex min-w-0 items-center gap-2.5">
              {showMobileDrawerButton && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="lg:hidden"
                  aria-label={view === "docs" ? "Open documentation menu" : "Open endpoints menu"}
                  onClick={() => setDrawerOpen(true)}
                >
                  <MenuIcon className="size-3.5" aria-hidden="true" />
                  <span>{view === "docs" ? "Docs" : "Endpoints"}</span>
                </Button>
              )}

              <a
                href={buildDocHash(DEFAULT_DOC_SLUG)}
                onClick={(e) => {
                  e.preventDefault();
                  handleSelectDoc(DEFAULT_DOC_SLUG);
                }}
                className="flex items-center gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Mark className="size-6 sm:size-7" />
                <span className="text-sm font-semibold tracking-tight text-foreground">
                  Thermite
                </span>
                <span className="hidden border-l border-border pl-2 text-xs text-quiet sm:inline">
                  Docs &amp; API
                </span>
                {catalog && (
                  <span className="hidden font-mono text-[11px] text-quiet md:inline">
                    v{catalog.version}
                  </span>
                )}
              </a>
            </div>

            <div className="portal-header-tabs order-3 w-full border-t border-border md:order-2 md:w-auto md:border-t-0">
              <Tabs
                label="Portal sections"
                tabs={viewTabs}
                chosen={view}
                onChoose={(id) => handleSelectView(id as PortalView)}
              />
            </div>

            <div className="order-2 flex items-center gap-1.5 md:order-3">
              <a
                href={apiUrl("/")}
                className="hidden h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-soft transition-colors hover:bg-chosen hover:text-foreground sm:inline-flex"
              >
                <ArrowLeftIcon className="size-3 text-quiet" aria-hidden="true" />
                <span>Back to app</span>
              </a>
              <a
                href={apiUrl("/v1/openapi.json")}
                target="_blank"
                rel="noopener noreferrer"
                className="hidden h-7 items-center gap-1 rounded-md px-2 text-xs text-soft transition-colors hover:bg-chosen hover:text-foreground lg:inline-flex"
              >
                OpenAPI 3.1
                <ExternalLinkIcon className="size-3 text-quiet" aria-hidden="true" />
              </a>
              <a
                href={apiUrl("/v1/catalog.json")}
                target="_blank"
                rel="noopener noreferrer"
                className="hidden h-7 items-center gap-1 rounded-md px-2 text-xs text-soft transition-colors hover:bg-chosen hover:text-foreground xl:inline-flex"
              >
                Catalog JSON
                <ExternalLinkIcon className="size-3 text-quiet" aria-hidden="true" />
              </a>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={theme.isDark ? "Switch to light theme" : "Switch to dark theme"}
                onClick={toggleTheme}
              >
                {theme.isDark ? (
                  <>
                    <SunIcon className="size-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Light</span>
                  </>
                ) : (
                  <>
                    <MoonIcon className="size-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Dark</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        </header>

        {(view === "api" || view === "mcp") && (
          <AuthBar
            devDemo={devDemo}
            byProfile={catalog?.summary.byProfile}
            authMode={authMode}
            customToken={customToken}
            identity={identity}
            onSelectAuthMode={handleSelectAuthMode}
            onChangeCustomToken={handleChangeCustomToken}
            onVerifyIdentity={() => void verifyIdentityWith(authMode, activeToken, internalRole)}
            onCookieSessionChange={handleCookieSessionChange}
          />
        )}
      </div>

      <main className="min-w-0">
        {view === "docs" ? (
          <DocsView
            activeSlug={docSlug}
            apiItems={items}
            apiEndpointCount={totalEndpoints}
            mcpSummaryLabel={mcpSummaryLabel}
            drawerOpen={drawerOpen}
            onDrawerOpenChange={setDrawerOpen}
            onSelectDoc={handleSelectDoc}
            onOpenApi={handleOpenApi}
            onOpenMcp={() => handleSelectView("mcp")}
            onScrollAnchor={handleScrollAnchor}
          />
        ) : loadError ? (
          <div className="mx-auto max-w-2xl px-6 py-10">
            <Wrong said={loadError}>
              <Button type="button" variant="outline" size="sm" onClick={() => void bootPortal()}>
                Retry
              </Button>
            </Wrong>
          </div>
        ) : !catalog ? (
          <div className="mx-auto max-w-2xl px-6 py-10">
            <Loading what="Loading live catalog from Control..." />
          </div>
        ) : view === "api" ? (
          <ApiReference
            items={items}
            groups={catalog.groups}
            selectedItem={selectedItem}
            authMode={authMode}
            activeToken={activeToken}
            internalRole={internalRole}
            paramVals={paramVals}
            queryVals={queryVals}
            bodyText={bodyText}
            sending={sending}
            response={tryResponse}
            drawerOpen={drawerOpen}
            onDrawerOpenChange={setDrawerOpen}
            onSelectItem={handleSelectItem}
            onOpenInMcp={handleOpenInMcp}
            onChangeParam={(key, val) => setParamVals((prev) => ({ ...prev, [key]: val }))}
            onChangeQuery={(key, val) => setQueryVals((prev) => ({ ...prev, [key]: val }))}
            onChangeBody={setBodyText}
            onResetInputs={handleResetInputs}
            onChangeInternalRole={(role) => setInternalRole(role)}
            onSend={() => void handleSendTryRequest()}
          />
        ) : (
          <McpMatrix
            catalog={catalog}
            hasDevTokens={Boolean(devDemo?.tokens)}
            authMode={authMode}
            activeToken={activeToken}
            selectedTool={mcpTool}
            callArgsText={mcpCallArgs}
            listBusy={mcpListBusy}
            callBusy={mcpCallBusy}
            listResult={mcpListResult}
            callResult={mcpCallResult}
            onSelectTool={handleSelectMcpTool}
            onChangeCallArgs={setMcpCallArgs}
            onResetCallArgs={() => fillMcpToolArgs(catalog, mcpTool, liveIdsRef.current)}
            onRunList={(method) => void runMcpListWith(method, authMode, activeToken, internalRole)}
            onRunCall={() => void handleRunMcpCall()}
            onSwitchProfileAndList={handleSwitchProfileAndList}
            onJumpToApiAction={(name) => {
              const key = `action:${name}`;
              setView("api");
              handleSelectItem(key);
            }}
            onJumpToSpecialRoute={(id) => {
              const key = `special:${id}`;
              setView("api");
              handleSelectItem(key);
            }}
          />
        )}
      </main>

      {/* Compact footer keeps app return link and machine specs reachable below desktop width */}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-sidebar px-4 py-3 text-xs text-quiet xl:hidden">
        <a
          href={apiUrl("/")}
          className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
        >
          <ArrowLeftIcon className="size-3" aria-hidden="true" />
          <span>Back to app</span>
        </a>
        <div className="flex items-center gap-3">
          <a
            href={apiUrl("/v1/openapi.json")}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
          >
            OpenAPI 3.1
            <ExternalLinkIcon className="size-3" aria-hidden="true" />
          </a>
          <a
            href={apiUrl("/v1/catalog.json")}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
          >
            Catalog JSON
            <ExternalLinkIcon className="size-3" aria-hidden="true" />
          </a>
        </div>
      </footer>
    </div>
  );
}
