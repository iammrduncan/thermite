import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AppMod from "../src/App.tsx";
import type * as Api from "../src/app/api.ts";
import type * as CampaignFieldsMod from "../src/app/CampaignFields.tsx";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as ExplorerMod from "../src/app/ExplorerView.tsx";
import type * as HomeMod from "../src/app/HomeView.tsx";
import type * as KnowledgeMod from "../src/app/KnowledgeView.tsx";
import type * as ProfileMod from "../src/app/ProfileView.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";
import type * as ScenariosMod from "../src/mockup/scenarios.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = {
  call: async () => ({}),
  callPlugin: async () => ({}),
} as unknown as ThermiteClient;

function readSrc(rel: string): string {
  return readFileSync(resolve(UI_ROOT, rel), "utf8");
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

describe("ui-feedback-20261220 Batch 2 ui-views: Appearance, Avatar Studio, Floating Panes & P0/P1/P2 Audit Fixes", () => {
  let vite: ViteDevServer;
  let appMod: typeof AppMod;
  let setupMod: typeof SetupMod;
  let computeMod: typeof ComputeMod;
  let explorerMod: typeof ExplorerMod;
  let campaignsMod: typeof CampaignsMod;
  let campaignFieldsMod: typeof CampaignFieldsMod;
  let knowledgeMod: typeof KnowledgeMod;
  let homeMod: typeof HomeMod;
  let profileMod: typeof ProfileMod;
  let scenariosMod: typeof ScenariosMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    explorerMod = (await vite.ssrLoadModule("/src/app/ExplorerView.tsx")) as typeof ExplorerMod;
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
    campaignFieldsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignFields.tsx",
    )) as typeof CampaignFieldsMod;
    knowledgeMod = (await vite.ssrLoadModule("/src/app/KnowledgeView.tsx")) as typeof KnowledgeMod;
    homeMod = (await vite.ssrLoadModule("/src/app/HomeView.tsx")) as typeof HomeMod;
    profileMod = (await vite.ssrLoadModule("/src/app/ProfileView.tsx")) as typeof ProfileMod;
    scenariosMod = (await vite.ssrLoadModule("/src/mockup/scenarios.ts")) as typeof ScenariosMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("App.tsx routes CLI-bootstrapped returning owners with existing runs or providers to #/home instead of #/onboarding", () => {
    const resolveRoute = (
      appMod as typeof AppMod & {
        resolvePostAuthRoute?: (params: {
          auth: Pick<Api.AuthStatus, "hasOwner" | "authenticated" | "noAuthLoopback">;
          onboarding: Api.OnboardingState;
          runsCount: number;
          providersCount: number;
          fromAuth: boolean;
          currentHash: string;
        }) => "#/home" | "#/onboarding" | null;
      }
    ).resolvePostAuthRoute;

    assert.equal(typeof resolveRoute, "function", "resolvePostAuthRoute must be exported");

    // Returning CLI-bootstrapped owner (onboarding.completed unset) with existing runs -> #/home
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: {},
        runsCount: 2,
        providersCount: 0,
        fromAuth: true,
        currentHash: "#/onboarding",
      }),
      "#/home",
    );

    // Returning owner (onboarding.completed unset) with existing providers -> #/home (and stays on initial load)
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: {},
        runsCount: 0,
        providersCount: 1,
        fromAuth: true,
        currentHash: "#/onboarding",
      }),
      "#/home",
    );
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: {},
        runsCount: 0,
        providersCount: 1,
        fromAuth: false,
        currentHash: "",
      }),
      null,
    );

    // Brand-new owner right after Step 1 (no runs, no providers, completed unset) -> #/onboarding Step 2
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: {},
        runsCount: 0,
        providersCount: 0,
        fromAuth: true,
        currentHash: "#/onboarding",
      }),
      "#/onboarding",
    );

    // Explicit completed: false always routes to #/onboarding
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: { completed: false },
        runsCount: 1,
        providersCount: 1,
        fromAuth: true,
        currentHash: "#/onboarding",
      }),
      "#/onboarding",
    );

    // Explicit completed: true routes to #/home
    assert.equal(
      resolveRoute?.({
        auth: { hasOwner: true, authenticated: true, noAuthLoopback: false },
        onboarding: { completed: true },
        runsCount: 0,
        providersCount: 0,
        fromAuth: true,
        currentHash: "#/onboarding",
      }),
      "#/home",
    );
  });

  it("App.tsx and PortalApp.tsx hydrate data-ui-style (default cozy), cache thermite-theme-surface, and sync Thermy avatar", () => {
    const normalizeSurface = (
      appMod as typeof AppMod & {
        normalizeUiSurface?: (raw: unknown) => "cozy" | "glass" | "crisp";
        applyUiSurfaceDom?: (surface: "cozy" | "glass" | "crisp", mirrorCache?: boolean) => void;
        THEME_SURFACE_CACHE_KEY?: string;
      }
    ).normalizeUiSurface;
    const applySurface = (
      appMod as typeof AppMod & {
        applyUiSurfaceDom?: (surface: "cozy" | "glass" | "crisp", mirrorCache?: boolean) => void;
      }
    ).applyUiSurfaceDom;
    assert.equal(typeof normalizeSurface, "function", "normalizeUiSurface must be exported");
    assert.equal(typeof applySurface, "function", "applyUiSurfaceDom must be exported");
    assert.equal(normalizeSurface?.(undefined), "cozy");
    assert.equal(normalizeSurface?.("bogus"), "cozy");
    assert.equal(normalizeSurface?.("glass"), "glass");
    assert.equal(normalizeSurface?.("crisp"), "crisp");
    assert.equal(normalizeSurface?.("cozy"), "cozy");

    // Verify applyUiSurfaceDom updates documentElement.dataset.uiStyle and caches thermite-theme-surface
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const storage = createMemoryStorage();
    const dataset: Record<string, string> = {};
    const attrs = new Set<string>();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        dataset,
        offsetHeight: 0,
        setAttribute: (k: string) => attrs.add(k),
        removeAttribute: (k: string) => attrs.delete(k),
      },
    };
    try {
      applySurface?.("glass", true);
      assert.equal(dataset.uiStyle, "glass");
      assert.equal(storage.getItem("thermite-theme-surface"), "glass");
      assert.equal(attrs.has("data-theme-switching"), false);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }

    const appSrc = readSrc("src/App.tsx");
    assert.match(appSrc, /thermite-theme-surface/);
    assert.match(appSrc, /dataset\.uiStyle/);
    assert.match(appSrc, /setThermyAvatarLook/);

    const portalSrc = readSrc("src/portal/PortalApp.tsx");
    assert.match(portalSrc, /thermite-theme-surface/);
    assert.match(portalSrc, /dataset\.uiStyle/);
    assert.match(portalSrc, /data-mg-surface="canvas"/);
  });

  it("SetupView Appearance renders 2-axis Surface Style (Cozy/Glass/Crisp), Warm Orange default swatches, and live Magnesium LookEditor", () => {
    const AppearanceTab = setupMod.AppearanceTab;
    assert.equal(typeof AppearanceTab, "function", "AppearanceTab must be exported from SetupView");

    const html = renderToStaticMarkup(
      createElement(AppearanceTab, {
        client: MOCK_CLIENT,
        colorMode: "light",
        onColorModeChange: () => {},
        onOpenPlugins: () => {},
        setErr: () => {},
        setNote: () => {},
      }),
    );

    // 2-axis Surface Style selector (Cozy default, Glass, Crisp)
    assert.match(html, /data-testid="surface-style-picker"/);
    assert.match(html, /data-testid="surface-option-cozy"[^>]*aria-pressed="true"/);
    assert.match(html, /data-testid="surface-option-glass"/);
    assert.match(html, /data-testid="surface-option-crisp"/);
    assert.match(html, />Cozy</);
    assert.match(html, />Glass</);
    assert.match(html, />Crisp</);

    // Live Magnesium Avatar Studio (<LookEditor />) with 6 tabs and Reset control
    assert.match(html, /data-testid="magnesium-avatar-studio"/);
    assert.match(html, /Surprise me/);
    for (const tabLabel of ["Shape", "Color", "Feeling", "Head", "Face", "Body"]) {
      assert.ok(html.includes(tabLabel), `Expected LookEditor tab "${tabLabel}"`);
    }

    assert.equal(setupMod.readActiveThemeSurface({}), "cozy");
    assert.equal(setupMod.readActiveThemeSurface({ theme: { surface: "glass" } }), "glass");
    assert.equal(setupMod.readActiveThemeSurface({ theme: { surface: "crisp" } }), "crisp");
    assert.equal(setupMod.readActiveThemeAvatar({}), null);
    assert.equal(
      setupMod.readActiveThemeAvatar({ theme: { avatar: { shape: "cat", color: "cobalt" } } })
        ?.shape,
      "cat",
    );

    // A theme that runs browser JavaScript says so on its card; a CSS-only one does not.
    assert.equal(setupMod.formatThemeTraits({ label: "Slate" }), "Light & Dark");
    assert.equal(
      setupMod.formatThemeTraits({ label: "Black Glass", modes: ["dark"], gpuEffect: true }),
      "Dark only · Canvas / GPU effect",
    );

    // SSR render check: AppearanceTab renders "Canvas / GPU effect" only on gpuEffect: true cards (installed + available)
    const populatedHtml = renderToStaticMarkup(
      createElement(AppearanceTab, {
        client: MOCK_CLIENT,
        colorMode: "dark",
        onColorModeChange: () => {},
        onOpenPlugins: () => {},
        setErr: () => {},
        setNote: () => {},
        initialData: {
          rawTheme: { plugin: "theme-canvas-gpu", surface: "glass" },
          activePlugin: "theme-canvas-gpu",
          activeSurface: "glass",
          activeAvatar: null,
          plugins: [
            {
              name: "theme-canvas-gpu",
              version: "1.0.0",
              description: "Dark WebGL2 theme.",
              enabled: true,
              cssEntry: "/v1/plugins/theme-canvas-gpu/theme.css?v=111111111111",
              uiEntry: "/v1/plugins/theme-canvas-gpu/ui.js",
              theme: {
                label: "Canvas Glow",
                modes: ["dark"],
                gpuEffect: true,
                swatches: { bg: "#05070a", fg: "#f4f6fb", accent: "#60a5fa" },
              },
            },
            {
              name: "theme-slate",
              version: "1.0.0",
              description: "CSS-only slate palette.",
              enabled: true,
              cssEntry: "/v1/plugins/theme-slate/theme.css?v=222222222222",
              theme: {
                label: "Slate",
                modes: ["light", "dark"],
                swatches: { bg: "#f8fafc", fg: "#0f172a", accent: "#4338ca" },
              },
            },
          ],
          available: [
            {
              name: "theme-available-gpu",
              version: "1.0.0",
              description: "Available GPU shader theme.",
              source: "theme-available-gpu",
              theme: {
                label: "Aurora Shader",
                modes: ["light", "dark"],
                gpuEffect: true,
                swatches: { bg: "#090d16", fg: "#eef2ff", accent: "#38bdf8" },
              },
            },
            {
              name: "theme-cobalt",
              version: "1.0.0",
              description: "Bundled CSS-only Cobalt theme.",
              source: "theme-cobalt",
              theme: {
                label: "Cobalt",
                modes: ["light", "dark"],
                gpuEffect: false,
                swatches: { bg: "#f5f8fc", fg: "#0b192c", accent: "#0c5db9" },
              },
            },
          ],
        },
      }),
    );

    const installedGpuIdx = populatedHtml.indexOf("Canvas Glow");
    const installedCssIdx = populatedHtml.indexOf("theme-slate");
    const availableGpuIdx = populatedHtml.indexOf("Aurora Shader");
    const availableCssIdx = populatedHtml.indexOf("Cobalt");
    assert.ok(installedGpuIdx >= 0 && installedCssIdx > installedGpuIdx);
    assert.ok(availableGpuIdx > installedCssIdx && availableCssIdx > availableGpuIdx);

    const installedGpuSlice = populatedHtml.slice(installedGpuIdx, installedCssIdx);
    const installedCssSlice = populatedHtml.slice(installedCssIdx, availableGpuIdx);
    const availableGpuSlice = populatedHtml.slice(availableGpuIdx, availableCssIdx);
    const availableCssSlice = populatedHtml.slice(availableCssIdx);

    assert.match(installedGpuSlice, /Dark only · Canvas \/ GPU effect/);
    assert.doesNotMatch(installedCssSlice, /Canvas \/ GPU effect/);
    assert.match(installedCssSlice, /Light &amp; Dark/);
    assert.match(
      availableGpuSlice,
      /<span class="min-w-0 break-words text-\[11px\] leading-snug text-quiet">Light &amp; Dark · Canvas \/ GPU effect<\/span>/,
    );
    assert.doesNotMatch(availableGpuSlice, /<span[^>]*whitespace-nowrap[^>]*>Light &amp; Dark/);
    assert.doesNotMatch(availableCssSlice, /Canvas \/ GPU effect/);
    assert.match(availableCssSlice, /Light &amp; Dark/);

    // Source verification: Warm Orange swatches preserved, settings.update merges theme, LookEditor + setThermyAvatarLook wired
    const setupSrc = readSrc("src/app/SetupView.tsx");
    assert.doesNotMatch(setupSrc, /whitespace-nowrap[^>]*>\s*\{formatThemeTraits/);
    assert.match(setupSrc, /#b83c0a/);
    assert.match(setupSrc, /#f0712a/);
    assert.match(setupSrc, /from "@iammrduncan\/magnesium\/avatars"/);
    assert.match(setupSrc, /setThermyAvatarLook/);
    assert.match(setupSrc, /thermite-theme-surface/);
    assert.match(setupSrc, /Reset to Blue Flame/);
    assert.match(setupSrc, /tab === "plugins" \|\| tab === "appearance" \? "wide"/);
  });

  it("ComputeView fixes P0 honest --wall host label, floating pane wrapper, Col 3 min-w-0, and >= 24px icon targets", () => {
    const computeSrc = readSrc("src/app/ComputeView.tsx");
    assert.doesNotMatch(computeSrc, /host \(OS-level isolation\)/);
    assert.match(computeSrc, /host \(unsandboxed — app-level only\)/);
    assert.match(computeSrc, /data-testid="compute-machine-table"\s+data-mg-surface="pane"/);
    assert.match(computeSrc, /data-testid="compute-runner-updates-wrap"/);
    assert.match(
      computeSrc,
      /\{\/\* Col 3: Wall & runtime \*\/\}\s*<div className="col-span-2 flex min-w-0/,
    );
    // P1: WallStatusPopover and platform help buttons raised to >= 24px (size-6)
    assert.doesNotMatch(computeSrc, /data-row-action="wall"[\s\S]{0,320}className="size-5\b/);
    assert.doesNotMatch(
      computeSrc,
      /aria-label="About target host platform options"[\s\S]{0,160}className="size-5\b/,
    );
    assert.match(computeSrc, /data-row-action="wall"[\s\S]{0,320}className="size-6\b/);
    assert.match(
      computeSrc,
      /aria-label="About target host platform options"[\s\S]{0,160}className="size-6\b/,
    );
    assert.ok(computeMod.ComputeView);
  });

  it("ExplorerView auto-collapses Facets below 1440px when Inspector opens, uses @container @[580px], floating panes, and >= 24px icon buttons", () => {
    const shouldCollapse = (
      explorerMod as typeof ExplorerMod & {
        shouldAutoCollapseExplorerFacets?: (
          viewportWidth: number,
          inspectorOpen: boolean,
        ) => boolean;
      }
    ).shouldAutoCollapseExplorerFacets;
    assert.equal(
      typeof shouldCollapse,
      "function",
      "shouldAutoCollapseExplorerFacets must be exported",
    );
    assert.equal(shouldCollapse?.(1280, true), true);
    assert.equal(shouldCollapse?.(1024, true), true);
    assert.equal(shouldCollapse?.(1440, true), false);
    assert.equal(shouldCollapse?.(1280, false), false);

    const explorerSrc = readSrc("src/app/ExplorerView.tsx");
    assert.match(explorerSrc, /data-testid="explorer-query-bar"/);
    assert.match(explorerSrc, /data-testid="explorer-histogram-bar"/);
    assert.match(explorerSrc, /data-testid="explorer-facets-pane"/);
    assert.match(
      explorerSrc,
      /data-testid="explorer-stream-pane"[\s\S]{0,80}data-mg-surface="pane"/,
    );
    assert.match(
      explorerSrc,
      /data-testid="explorer-inspector-tabs"[\s\S]{0,120}overflow-y-hidden/,
    );
    assert.match(explorerSrc, /className="@container flex min-w-0 flex-1 flex-col/);
    // M3 single-layout rendering: desktop table OR mobile cards (never both in DOM simultaneously)
    assert.match(explorerSrc, /data-testid="explorer-stream-table"/);
    assert.match(explorerSrc, /isWide \? \(/);
    assert.doesNotMatch(explorerSrc, /className="hidden @\[580px\]:block"/);
    // P1: zero size-4 / size-5 icon buttons in ExplorerView
    assert.doesNotMatch(explorerSrc, /inline-flex size-[45]\b/);
  });

  it("CampaignsView, CampaignFields & BootstrapView raise YAML split to xl:, convert grids to @container @[540px], remove SparklesIcon, and pass blockedRunIds", () => {
    const campaignsSrc = readSrc("src/app/CampaignsView.tsx");
    const fieldsSrc = readSrc("src/app/CampaignFields.tsx");
    const bootstrapSrc = readSrc("src/app/BootstrapView.tsx");

    // P1: Zero SparklesIcon anywhere
    assert.doesNotMatch(campaignsSrc, /\bSparklesIcon\b/);
    assert.doesNotMatch(fieldsSrc, /\bSparklesIcon\b/);
    assert.doesNotMatch(bootstrapSrc, /\bSparklesIcon\b/);

    // P0: Sticky YAML split raised from lg: to xl:, form cards marked @container
    assert.doesNotMatch(campaignsSrc, /lg:grid-cols-\[minmax\(0,1fr\)_360px\]/);
    assert.match(campaignsSrc, /xl:grid-cols-\[minmax\(0,1fr\)_360px\]/);
    assert.match(
      campaignsSrc,
      /@container flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5/,
    );
    assert.doesNotMatch(bootstrapSrc, /lg:grid-cols-\[minmax\(0,1fr\)_380px\]/);
    assert.match(bootstrapSrc, /xl:grid-cols-\[minmax\(0,1fr\)_380px\]/);
    assert.match(
      bootstrapSrc,
      /@container flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5/,
    );

    // P0: Inner editor grids converted from viewport sm:grid-cols- to @[540px]:grid-cols-
    assert.match(campaignsSrc, /@\[540px\]:grid-cols-\[84px_minmax\(0,1fr\)_116px_124px_28px\]/);
    assert.match(campaignsSrc, /@\[540px\]:grid-cols-\[minmax\(0,1fr\)_92px_116px\]/);
    assert.match(
      fieldsSrc,
      /@\[540px\]:grid-cols-\[minmax\(0,1\.2fr\)_110px_80px_minmax\(0,1fr\)_28px\]/,
    );
    assert.match(fieldsSrc, /@\[540px\]:grid-cols-\[150px_minmax\(0,1fr\)_auto\]/);
    assert.match(fieldsSrc, /@\[540px\]:grid-cols-\[minmax\(0,1fr\)_96px_110px\]/);
    assert.match(
      fieldsSrc,
      /@\[540px\]:grid-cols-\[minmax\(0,1fr\)_minmax\(0,1fr\)_minmax\(0,0\.85fr\)_auto_auto_28px\]/,
    );

    // P2: CampaignsIndexView fetches open needs and passes blockedRunIds to RunList
    assert.match(campaignsSrc, /computeBlockedRunIds/);
    assert.match(campaignsSrc, /blockedRunIds=\{blockedRunIds\}/);

    // SSR smoke check on GoalListEditor container classes
    const goalEditorHtml = renderToStaticMarkup(
      createElement(campaignFieldsMod.GoalListEditor, {
        idPrefix: "audit-g",
        items: [
          {
            key: "k1",
            id: "g1",
            run: "pytest",
            metric: "",
            op: "",
            value: "",
            review: false,
            kind: "deterministic",
          },
        ],
        onChange: () => {},
      }),
    );
    assert.match(goalEditorHtml, /@\[540px\]:grid-cols-\[150px_minmax\(0,1fr\)_auto\]/);
    assert.ok(campaignsMod.CampaignsView);
  });

  it("KnowledgeView docks tree at lg:block with kb-tree-pane and raises chevron buttons to >= 24px", () => {
    const kbSrc = readSrc("src/app/KnowledgeView.tsx");
    assert.match(kbSrc, /data-testid="kb-toolbar"/);
    assert.match(kbSrc, /data-testid="kb-tree-pane"/);
    assert.match(
      kbSrc,
      /data-testid="kb-tree-pane"[\s\S]{0,160}hidden w-\[280px\] flex-none overflow-y-auto border-r bg-sidebar\/40 p-3 lg:block/,
    );
    assert.match(kbSrc, /data-testid="kb-mobile-tree-btn"[\s\S]{0,120}className="lg:hidden"/);
    assert.doesNotMatch(kbSrc, /inline-flex size-5\b/);

    const kbHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KnowledgeView, { client: MOCK_CLIENT }),
    );
    assert.match(kbHtml, /data-testid="kb-tree-pane"/);
  });

  it("HomeView persists readiness-callout dismissal in localStorage and removes duplicate WorkbenchBar counts", () => {
    const readDismissed = homeMod.readHomeReadinessDismissed;
    const writeDismissed = homeMod.writeHomeReadinessDismissed;
    const storageKey = homeMod.HOME_READINESS_DISMISSED_KEY;

    assert.equal(typeof storageKey, "string", "HOME_READINESS_DISMISSED_KEY must be exported");
    assert.equal(typeof readDismissed, "function");
    assert.equal(typeof writeDismissed, "function");

    const prevWindow = (globalThis as { window?: unknown }).window;
    const storage = createMemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    try {
      assert.equal(readDismissed(), false);
      writeDismissed(true);
      assert.equal(storage.getItem(storageKey), "1");
      assert.equal(readDismissed(), true);
      writeDismissed(false);
      assert.equal(readDismissed(), false);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }

    const homeSrc = readSrc("src/app/HomeView.tsx");
    assert.doesNotMatch(homeSrc, /\{active\} active[\s\S]{0,200}\{onlineCount\}/);
    assert.equal((homeSrc.match(/look="main"/g) ?? []).length, 1);
  });

  it("ProfileView deduplicates repeated help text and enforces a single look='main' CTA on the profile page", () => {
    const profileSrc = readSrc("src/app/ProfileView.tsx");
    assert.doesNotMatch(
      profileSrc,
      /<p className="text-xs text-quiet">Used when signing in\.<\/p>/,
    );
    assert.doesNotMatch(
      profileSrc,
      /<p className="text-xs text-quiet">At least 8 characters\.<\/p>/,
    );

    // Password form submit is no longer a second competing look="main" button
    assert.doesNotMatch(profileSrc, /look="main"[^>]*>\s*\{pwBusy/);
    const profileBranch = profileSrc.slice(profileSrc.indexOf("{profile && ("));
    assert.equal(
      (profileBranch.match(/look="main"/g) ?? []).length,
      1,
      "Loaded ProfileView must declare strictly 1 look='main' CTA",
    );
    assert.match(profileBranch, /look="main"[\s\S]{0,240}Save profile/);

    const profileHtml = renderToStaticMarkup(
      createElement(profileMod.ProfileView, {
        auth: {
          hasOwner: true,
          authenticated: true,
          noAuthLoopback: false,
          username: "owner",
          displayName: "Lab Operator",
          avatarUrl: null,
        },
        onProfileUpdated: () => {},
        onSignOut: () => {},
      }),
    );
    assert.match(profileHtml, /Lab Operator/);
  });

  it("Mockup scenarios include theme-cobalt and default surface='cozy'", () => {
    const state = scenariosMod.createMockState("active-lab");
    assert.equal((state.settings.theme as { surface?: string }).surface, "cozy");
    const cobalt = state.availablePlugins.find((p) => p.name === "theme-cobalt");
    assert.ok(cobalt, "availablePlugins must include theme-cobalt");
    assert.equal(cobalt?.theme?.label, "Cobalt");
  });

  it("Normalizes drifted h-7.5 toolbar/control heights across owned views and keeps Magnesium guardrails clean", () => {
    const ownedViews = [
      "src/App.tsx",
      "src/portal/PortalApp.tsx",
      "src/app/SetupView.tsx",
      "src/app/ExplorerView.tsx",
      "src/app/ComputeView.tsx",
      "src/app/CampaignsView.tsx",
      "src/app/CampaignFields.tsx",
      "src/app/BootstrapView.tsx",
      "src/app/KnowledgeView.tsx",
      "src/app/HomeView.tsx",
      "src/app/ProfileView.tsx",
    ];
    for (const rel of ownedViews) {
      const src = readSrc(rel);
      assert.doesNotMatch(src, /\bh-7\.5\b/, `${rel} should normalize drifted h-7.5 to h-8`);
      assert.doesNotMatch(src, /<select\b/, `${rel} must not use raw <select>`);
      assert.doesNotMatch(
        src,
        /<input[^>]*type=["']checkbox["']/,
        `${rel} must not use raw checkbox inputs`,
      );
      assert.doesNotMatch(
        src,
        /\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
        `${rel} must use Magnesium semantic tokens instead of raw Tailwind palette classes`,
      );
    }
  });
});
