import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AppMod from "../src/App.tsx";
import type * as HomeViewMod from "../src/app/HomeView.tsx";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

describe("Core UI additive seams for home.main, shell.corner, and plugin bridge", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let homeViewMod: typeof HomeViewMod;
  let appMod: typeof AppMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    pluginBridgeMod = (await vite.ssrLoadModule(
      "/src/app/plugin-bridge.ts",
    )) as typeof PluginBridgeMod;
    homeViewMod = (await vite.ssrLoadModule("/src/app/HomeView.tsx")) as typeof HomeViewMod;
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("exposes home.main as the 13th slot and falls back verbatim to built-in HomeView when unregistered or via renderDefault()", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 13);
    assert.ok(PLUGIN_UI_SLOTS.includes("home.main"));
    assert.equal(pluginBridgeMod.PLUGIN_UI_SLOTS.length, 13);
    assert.equal(pluginBridgeMod.getSlots("home.main").length, 0);

    // 1. Unregistered home.main renders the built-in HomeView workbench
    const defaultHtml = renderToStaticMarkup(
      createElement(homeViewMod.HomeView, { client: MOCK_CLIENT }),
    );
    assert.match(defaultHtml, /Home/);
    assert.match(defaultHtml, /New campaign/);

    // 2. Registered home.main receives homeContext, grant, navigate, and renderDefault()
    const received: PluginBridgeMod.PluginSlotContext[] = [];
    const navigated: string[] = [];
    const dispose = pluginBridgeMod.registerSlot({
      id: "custom-home-slot",
      pluginName: "sample-home-plugin",
      slot: "home.main",
      order: 10,
      suppressesCorner: true,
      composerSelector: '[data-sample-composer="inline"]',
      render: (ctx) => {
        received.push(ctx);
        return createElement(
          "section",
          { "data-testid": "custom-home-surface" },
          createElement("h1", null, "Custom Morning Desk"),
          ctx.renderDefault?.(),
        );
      },
    });

    try {
      const customHtml = renderToStaticMarkup(
        createElement(homeViewMod.HomeView, {
          client: MOCK_CLIENT,
          grant: null,
          onNavigate: (h) => navigated.push(h),
        }),
      );
      assert.match(customHtml, /data-testid="custom-home-surface"/);
      assert.match(customHtml, /Custom Morning Desk/);
      assert.match(customHtml, /New campaign/, "renderDefault() must render built-in HomeView");
      assert.equal(received.length, 1);
      assert.ok(received[0]?.homeContext);
      assert.equal(received[0]?.pluginId, "custom-home-slot");
      received[0]?.navigate?.("#/campaigns");
      assert.deepEqual(navigated, ["#/campaigns"]);
    } finally {
      dispose();
    }

    assert.equal(pluginBridgeMod.getSlots("home.main").length, 0);
  });

  it("renders fallback inside PluginErrorBoundary when a home.main plugin crashes", () => {
    const boundary = new pluginBridgeMod.PluginErrorBoundary({
      pluginName: "broken-home",
      fallback: createElement("div", { "data-testid": "default-home-fallback" }, "Built-in Home"),
      children: createElement("div", null, "Plugin content"),
    });
    boundary.state = { error: "boom" };
    const fallbackHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
    assert.match(fallbackHtml, /data-testid="plugin-error-fallback"/);
    assert.match(fallbackHtml, /Plugin &quot;broken-home&quot; crashed \(boom\)/);
    assert.match(fallbackHtml, /data-testid="default-home-fallback"/);
    assert.match(fallbackHtml, /Built-in Home/);
  });

  it("resolves shell.corner suppression strictly from generic slot/tab flags (100% plugin-agnostic)", () => {
    const genericHomeSlot: PluginBridgeMod.PluginSlotSpec = {
      id: "any-home",
      pluginName: "any-plugin",
      slot: "home.main",
      suppressesCorner: true,
      composerSelector: '[data-inline-composer="home"]',
      render: () => null,
    };
    const nonSuppressingHomeSlot: PluginBridgeMod.PluginSlotSpec = {
      id: "plain-home",
      pluginName: "plain-plugin",
      slot: "home.main",
      render: () => null,
    };
    const suppressingTab: PluginBridgeMod.PluginTabSpec = {
      id: "chat-tab",
      label: "Chat",
      pluginName: "any-plugin",
      navSection: "primary",
      suppressesCorner: true,
      hidesHomeNeedsBadge: true,
      composerSelector: '[data-inline-composer="tab"]',
      render: () => null,
    };
    const normalTab: PluginBridgeMod.PluginTabSpec = {
      id: "dashboards",
      label: "Dashboards",
      pluginName: "dashboards",
      render: () => null,
    };

    // Unregistered home.main does NOT suppress shell.corner
    assert.deepEqual(appMod.resolveCornerSuppression({ kind: "home" }, [], [suppressingTab]), {
      suppressed: false,
    });

    // home.main without suppressesCorner does NOT suppress shell.corner
    assert.deepEqual(
      appMod.resolveCornerSuppression({ kind: "home" }, [nonSuppressingHomeSlot], [suppressingTab]),
      { suppressed: false },
    );

    // home.main with suppressesCorner suppresses shell.corner and returns composerSelector
    assert.deepEqual(
      appMod.resolveCornerSuppression({ kind: "home" }, [genericHomeSlot], [suppressingTab]),
      { suppressed: true, composerSelector: '[data-inline-composer="home"]' },
    );

    // Plugin tab with suppressesCorner suppresses shell.corner
    assert.deepEqual(
      appMod.resolveCornerSuppression(
        { kind: "plugin", pluginId: "chat-tab" },
        [genericHomeSlot],
        [suppressingTab, normalTab],
      ),
      { suppressed: true, composerSelector: '[data-inline-composer="tab"]' },
    );

    // Normal plugin tab and other core routes do NOT suppress shell.corner
    assert.deepEqual(
      appMod.resolveCornerSuppression(
        { kind: "plugin", pluginId: "dashboards" },
        [genericHomeSlot],
        [suppressingTab, normalTab],
      ),
      { suppressed: false },
    );
    assert.deepEqual(
      appMod.resolveCornerSuppression({ kind: "compute" }, [genericHomeSlot], [suppressingTab]),
      { suppressed: false },
    );
  });

  it("keeps App.tsx and HomeView.tsx free of hardcoded plugin IDs and exposes loadChat on plugin bridge", () => {
    const appSrc = readFileSync(resolve(UI_ROOT, "src/App.tsx"), "utf8");
    const homeSrc = readFileSync(resolve(UI_ROOT, "src/app/HomeView.tsx"), "utf8");

    assert.equal(appSrc.includes('pluginId === "thermy"'), false);
    assert.equal(appSrc.includes('pluginId === "inbox"'), false);
    assert.equal(appSrc.includes('t.id === "inbox"'), false);
    assert.equal(appSrc.includes("data-thermy-composer"), false);
    assert.equal(homeSrc.includes("thermy"), false);
    assert.equal(homeSrc.includes("inbox"), false);

    assert.equal(typeof pluginBridgeMod.loadChat, "function");
  });
});
