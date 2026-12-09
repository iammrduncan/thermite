import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { createThermiteClient } from "@thermite/core/client";
import { PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AppMod from "../src/App.tsx";
import type * as Api from "../src/app/api.ts";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

const VIEWER_GRANT: Api.CorePolicyGrant = {
  id: "gr_viewer_notebooks_test",
  label: "Read-only viewer",
  principalKind: "operator_token",
  capabilities: ["runs:read", "machines:read", "kb:read", "notebooks:read"],
  grantedBy: "owner_1",
};

const SAMPLE_RUN: Api.RunDetail = {
  runId: "run_goal_cuda",
  campaignId: "cmp_goal_cuda",
  mode: "goal",
  status: "running",
  live: true,
  config: {},
  directives: [],
  createdAt: "2026-12-09T00:00:00Z",
};

describe("Core notebooks plugin Stage 1 UI seams (run.header.action + PluginTabContext.grant + safelist)", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let runViewMod: typeof RunViewMod;
  let appMod: typeof AppMod;
  let magnesiumParts: Record<string, unknown>;
  let magnesiumPrimitives: Record<string, unknown>;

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
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    magnesiumParts = (await vite.ssrLoadModule("@iammrduncan/magnesium/parts")) as Record<
      string,
      unknown
    >;
    magnesiumPrimitives = (await vite.ssrLoadModule("@iammrduncan/magnesium/primitives")) as Record<
      string,
      unknown
    >;
  });

  after(async () => {
    await vite?.close();
  });

  it("mounts run.header.action in RunView overflow menus with 0 DOM when unregistered and forwards run context, grant, and navigate", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 12);
    assert.ok(PLUGIN_UI_SLOTS.includes("run.header.action"));
    assert.equal(pluginBridgeMod.getSlots("run.header.action").length, 0);

    const runContext: PluginBridgeMod.PluginRunSlotContext = {
      run: SAMPLE_RUN,
      attempts: [],
      openNeeds: [],
      onSelectAttempt: () => {},
      onRefresh: () => {},
    };

    // Unregistered slot renders strictly 0 DOM nodes
    const emptyHtml = renderToStaticMarkup(
      createElement(runViewMod.RunHeaderActionMenuItems, {
        client: MOCK_CLIENT,
        runId: SAMPLE_RUN.runId,
        runContext,
        grant: VIEWER_GRANT,
      }),
    );
    assert.equal(emptyHtml, "");

    // Missing runContext also renders strictly 0 DOM nodes even when registered
    const received: PluginBridgeMod.PluginSlotContext[] = [];
    const navigated: string[] = [];
    const disposeSecond = pluginBridgeMod.registerSlot({
      id: "notebooks-open-run",
      pluginName: "notebooks",
      slot: "run.header.action",
      order: 30,
      render: (ctx) => {
        received.push(ctx);
        return createElement(
          "button",
          {
            type: "button",
            "data-testid": "menu-item-open-in-notebooks",
            "data-run-id": ctx.runId ?? "",
          },
          "Open in Notebooks",
        );
      },
    });
    const disposeFirst = pluginBridgeMod.registerSlot({
      id: "alpha-header-action",
      pluginName: "alpha-plugin",
      slot: "run.header.action",
      order: 10,
      render: (ctx) => {
        received.push(ctx);
        return createElement(
          "button",
          { type: "button", "data-testid": "menu-item-alpha" },
          `Alpha (${ctx.runContext?.run.mode ?? ""})`,
        );
      },
    });

    try {
      const noRunHtml = renderToStaticMarkup(
        createElement(runViewMod.RunHeaderActionMenuItems, {
          client: MOCK_CLIENT,
          runId: SAMPLE_RUN.runId,
          runContext: undefined,
          grant: VIEWER_GRANT,
        }),
      );
      assert.equal(noRunHtml, "");
      assert.equal(received.length, 0);

      const populatedHtml = renderToStaticMarkup(
        createElement(runViewMod.RunHeaderActionMenuItems, {
          client: MOCK_CLIENT,
          runId: SAMPLE_RUN.runId,
          runContext,
          grant: VIEWER_GRANT,
          onNavigate: (hash) => navigated.push(hash),
        }),
      );
      const alphaIdx = populatedHtml.indexOf('data-testid="menu-item-alpha"');
      const nbIdx = populatedHtml.indexOf('data-testid="menu-item-open-in-notebooks"');
      assert.ok(alphaIdx >= 0, "lower-order slot must render");
      assert.ok(nbIdx > alphaIdx, "slots must render in ascending order");
      assert.match(populatedHtml, /data-run-id="run_goal_cuda"/);
      assert.match(populatedHtml, /Open in Notebooks/);

      const nbCtx = received.find((c) => c.pluginId === "notebooks-open-run");
      assert.ok(nbCtx);
      assert.equal(nbCtx.client, MOCK_CLIENT);
      assert.equal(nbCtx.runId, "run_goal_cuda");
      assert.equal(nbCtx.runContext, runContext);
      assert.deepEqual(nbCtx.grant, VIEWER_GRANT);
      nbCtx.navigate?.("#/plugins/notebooks?run=run_goal_cuda&new=1");
      assert.deepEqual(navigated, ["#/plugins/notebooks?run=run_goal_cuda&new=1"]);
    } finally {
      disposeFirst();
      disposeSecond();
    }

    assert.equal(pluginBridgeMod.getSlots("run.header.action").length, 0);

    // Verify both desktop runOverflowMenu and mobileLiveOverflowMenu mount headerActionMenuItems
    const runViewSrc = readFileSync(resolve(UI_ROOT, "src/app/RunView.tsx"), "utf8");
    const overflowMounts = runViewSrc.match(/\{headerActionMenuItems\}/g) ?? [];
    assert.equal(
      overflowMounts.length,
      2,
      "RunView must mount headerActionMenuItems in both desktop and mobile overflow menus",
    );
  });

  it("forwards optional PolicyGrant through PluginTabHost and keeps workbench layout overflow-hidden", () => {
    const seen: PluginBridgeMod.PluginTabContext[] = [];
    const workbenchTab: PluginBridgeMod.PluginTabSpec = {
      id: "notebooks",
      label: "Notebooks",
      pluginName: "notebooks",
      layout: "workbench",
      showInNav: true,
      render: (ctx) => {
        seen.push(ctx);
        const readOnly = Boolean(
          ctx.grant &&
            !ctx.grant.capabilities.includes("*") &&
            !ctx.grant.capabilities.includes("notebooks:write") &&
            !ctx.grant.capabilities.includes("notebooks:execute"),
        );
        return createElement(
          "div",
          {
            "data-testid": "mock-notebooks-workbench",
            "data-readonly": String(readOnly),
            "data-query": ctx.query ?? "",
          },
          readOnly ? "Read-only" : "Editable",
        );
      },
    };

    const workbenchHtml = renderToStaticMarkup(
      createElement(appMod.PluginTabHost, {
        tab: workbenchTab,
        client: MOCK_CLIENT,
        navigate: () => {},
        query: "run=run_goal_cuda&new=1",
        grant: VIEWER_GRANT,
      }),
    );
    assert.match(workbenchHtml, /data-testid="plugin-workbench-notebooks"/);
    assert.match(workbenchHtml, /overflow-hidden/);
    assert.doesNotMatch(workbenchHtml, /overflow-y-auto/);
    assert.match(workbenchHtml, /data-readonly="true"/);
    assert.match(workbenchHtml, /data-query="run=run_goal_cuda&amp;new=1"/);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.grant, VIEWER_GRANT);
    assert.equal(seen[0]?.pluginId, "notebooks");

    // Omitted grant normalizes to null on PluginTabContext
    const screenTab: PluginBridgeMod.PluginTabSpec = {
      id: "sample-screen",
      label: "Sample Screen",
      pluginName: "sample-plugin",
      layout: "screen",
      render: (ctx) => {
        seen.push(ctx);
        return createElement("div", { "data-testid": "sample-screen-body" }, "Screen body");
      },
    };
    const screenHtml = renderToStaticMarkup(
      createElement(appMod.PluginTabHost, {
        tab: screenTab,
        client: MOCK_CLIENT,
        navigate: () => {},
      }),
    );
    assert.match(screenHtml, /data-testid="sample-screen-body"/);
    assert.equal(seen[1]?.grant, null);
    assert.equal(seen[1]?.query, undefined);

    // Unregistered tab falls back cleanly
    const missingHtml = renderToStaticMarkup(
      createElement(appMod.PluginTabHost, {
        tab: undefined,
        client: MOCK_CLIENT,
        navigate: () => {},
      }),
    );
    assert.match(missingHtml, /No UI plugin tab is registered under this route\./);
  });

  it("safelists Notebooks workbench utilities in packages/ui/src/index.css without forbidden left-border classes", () => {
    const indexCss = readFileSync(resolve(UI_ROOT, "src/index.css"), "utf8");
    for (const cls of [
      "lg:flex",
      "lg:hidden",
      "w-[240px]",
      "max-w-[960px]",
      "shadow-[inset_2px_0_0_var(--brand-accent)]",
      "bg-wrong-tint/40",
      "bg-sidebar/60",
      "bg-surface-header/60",
    ]) {
      assert.ok(indexCss.includes(cls), `index.css @source inline must include "${cls}"`);
    }
    assert.doesNotMatch(
      indexCss,
      /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent|idle|input|edge)\b/,
    );
  });

  it("loads notebooks ui/client.mjs with zero bare imports, registers all 3 slots, and renders cleanly", async () => {
    const clientMjsPath = resolve(UI_ROOT, "../control/src/plugins/notebooks/ui/client.mjs");
    const src = readFileSync(clientMjsPath, "utf8");
    // Must be zero-bare-import browser ESM (no static or dynamic import statements)
    assert.doesNotMatch(src, /^\s*import\s+/m);
    assert.ok(
      src.includes("/v1/plugins/notebooks/jupyter-api/notebooks/"),
      "iframe src must mount under /v1/plugins/notebooks/jupyter-api/notebooks/ so Notebook 7 router resolves cleanly",
    );
    assert.doesNotMatch(
      src,
      /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent|idle|input|edge)\b/,
    );

    const mod = (await import(pathToFileURL(clientMjsPath).href)) as {
      registerNotebooksUi: (rt: unknown) => () => void;
      resolveDisplayKernelSpec: (
        sessionKernelSpec: string | undefined,
        targetKernelSpec: string | null | undefined,
        machineId: string | undefined,
        deviceId: string | undefined,
      ) => string;
    };
    assert.equal(typeof mod.registerNotebooksUi, "function");
    assert.equal(
      mod.resolveDisplayKernelSpec("python3", "thermite-gpu-box-1-cuda0", "gpu-box-1", "cuda:0"),
      "thermite-gpu-box-1-cuda0",
      "Connect VS Code must display synthesized thermite-* kernelspec instead of runner-side python3",
    );
    assert.equal(
      mod.resolveDisplayKernelSpec("python3", null, "gpu-node-a100", "cuda:0"),
      "thermite-gpu-node-a100-cuda0",
    );
    assert.equal(
      mod.resolveDisplayKernelSpec(
        "thermite-mac-studio-1-metal0",
        "thermite-gpu-box-1-cuda0",
        "gpu-box-1",
        "cuda:0",
      ),
      "thermite-mac-studio-1-metal0",
    );

    const dispose = mod.registerNotebooksUi({
      React,
      magnesium: { parts: magnesiumParts, primitives: magnesiumPrimitives },
      client: MOCK_CLIENT,
      registerTab: pluginBridgeMod.registerTab,
      registerSlot: pluginBridgeMod.registerSlot,
      unregisterPlugin: pluginBridgeMod.unregisterPlugin,
    });

    try {
      const tab = pluginBridgeMod.getTabs().find((t) => t.id === "notebooks");
      assert.ok(tab, "notebooks nav.item tab must be registered");
      assert.equal(tab.layout, "workbench");
      assert.equal(tab.showInNav, true);
      assert.equal(tab.pluginName, "notebooks");

      const machineSlot = pluginBridgeMod
        .getSlots("compute.machine.detail")
        .find((s) => s.id === "notebooks-machine-kernels");
      assert.ok(machineSlot, "compute.machine.detail slot must be registered");

      const runSlot = pluginBridgeMod
        .getSlots("run.header.action")
        .find((s) => s.id === "notebooks-open-run");
      assert.ok(runSlot, "run.header.action slot must be registered");

      // Render workbench through PluginTabHost (initial loading shell)
      const wbHtml = renderToStaticMarkup(
        createElement(appMod.PluginTabHost, {
          tab,
          client: MOCK_CLIENT,
          navigate: () => {},
          grant: VIEWER_GRANT,
        }),
      );
      assert.match(wbHtml, /data-testid="plugin-workbench-notebooks"/);
      assert.match(wbHtml, /Loading notebooks/);

      // Render compute.machine.detail slot
      const machineHtml = renderToStaticMarkup(
        createElement(pluginBridgeMod.PluginSlot, {
          slot: "compute.machine.detail",
          client: MOCK_CLIENT,
          machine: {
            machineId: "gpu-box-1",
            name: "gpu-box-1",
            status: "online",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: true,
            degraded: false,
            infraCrashStreak: 0,
            activeJobs: [],
            devices: [],
          },
        }),
      );
      assert.match(machineHtml, /data-testid="machine-detail-notebook-kernels"/);
      assert.match(machineHtml, /Active notebook kernels/);
    } finally {
      dispose();
    }

    assert.equal(
      pluginBridgeMod.getTabs().some((t) => t.id === "notebooks"),
      false,
    );
    assert.equal(pluginBridgeMod.getSlots("run.header.action").length, 0);
    assert.equal(pluginBridgeMod.getSlots("compute.machine.detail").length, 0);
  });
});
