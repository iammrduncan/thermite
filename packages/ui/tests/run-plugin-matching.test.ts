import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

function makeRun(runId: string, extensions?: Api.RunDetail["extensions"]): Api.RunDetail {
  return {
    runId,
    campaignId: `cmp_${runId}`,
    mode: "hill_climb",
    status: "running",
    live: false,
    config: {},
    directives: [],
    createdAt: "2026-12-10T00:00:00Z",
    ...(extensions ? { extensions } : {}),
  };
}

function makeRunCtx(run: Api.RunDetail): PluginBridgeMod.PluginRunSlotContext {
  return {
    run,
    attempts: [],
    openNeeds: [],
    onSelectAttempt: () => {},
    onRefresh: () => {},
  };
}

describe("Enabler 4: per-run plugin slot matching (matches) and composition (renderDefault)", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let runViewMod: typeof RunViewMod;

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
  });

  after(async () => {
    await vite?.close();
  });

  it("matches selects plugin on run.summary.main, passes renderDefault, and leaves non-matching runs on built-in core summary", () => {
    const matchingRun = makeRun("run_matched", { "custom-ext": { enabled: true } });
    const nonMatchingRun = makeRun("run_plain");
    const disabledExtRun = makeRun("run_disabled", { "custom-ext": { enabled: false } });

    const seenRenderDefault: boolean[] = [];
    const disposePlugin = pluginBridgeMod.registerSlot({
      id: "custom-ext-summary",
      pluginName: "custom-ext",
      slot: "run.summary.main",
      campaignMode: "hill_climb",
      order: 50,
      matches: (ctx) => ctx.run.extensions?.["custom-ext"]?.enabled === true,
      render: (ctx) => {
        seenRenderDefault.push(typeof ctx.renderDefault === "function");
        return createElement(
          "div",
          { "data-testid": "custom-ext-summary-wrapper" },
          createElement("div", { "data-testid": "custom-ext-panel" }, "Custom Extension View"),
          ctx.renderDefault
            ? createElement("div", { "data-testid": "composed-default" }, ctx.renderDefault())
            : null,
        );
      },
    });
    const disposeThrowing = pluginBridgeMod.registerSlot({
      id: "throwing-summary-matcher",
      pluginName: "broken-ext",
      slot: "run.summary.main",
      campaignMode: "hill_climb",
      order: 10,
      matches: () => {
        throw new Error("matcher crash");
      },
      render: () => createElement("div", { "data-testid": "should-never-render" }, "Broken"),
    });

    try {
      // 1. Matching run renders plugin slot AND composes built-in core summary via renderDefault()
      const matchedHtml = renderToStaticMarkup(
        createElement(runViewMod.RunSummaryMainSlot, {
          client: MOCK_CLIENT,
          runContext: makeRunCtx(matchingRun),
        }),
      );
      assert.ok(matchedHtml.includes('data-testid="custom-ext-summary-wrapper"'));
      assert.ok(matchedHtml.includes('data-testid="custom-ext-panel"'));
      assert.ok(matchedHtml.includes('data-testid="composed-default"'));
      assert.ok(!matchedHtml.includes('data-testid="should-never-render"'));
      assert.deepEqual(seenRenderDefault, [true]);

      // 2. Non-matching run without extensions stays on built-in core summary untouched
      const plainHtml = renderToStaticMarkup(
        createElement(runViewMod.RunSummaryMainSlot, {
          client: MOCK_CLIENT,
          runContext: makeRunCtx(nonMatchingRun),
        }),
      );
      assert.ok(!plainHtml.includes('data-testid="custom-ext-summary-wrapper"'));
      assert.ok(!plainHtml.includes('data-testid="should-never-render"'));
      assert.ok(plainHtml.length > 0, "built-in core summary must still render");

      // 3. Run with extension explicitly disabled also stays on built-in core summary
      const disabledHtml = renderToStaticMarkup(
        createElement(runViewMod.RunSummaryMainSlot, {
          client: MOCK_CLIENT,
          runContext: makeRunCtx(disabledExtRun),
        }),
      );
      assert.ok(!disabledHtml.includes('data-testid="custom-ext-summary-wrapper"'));
      assert.ok(disabledHtml.length > 0);
    } finally {
      disposePlugin();
      disposeThrowing();
    }
  });

  it("filters run.header.action strictly by matches and renders 0 DOM on non-matching runs or throwing matchers", () => {
    const matchingRun = makeRun("run_hdr_matched", { "custom-ext": { enabled: true } });
    const plainRun = makeRun("run_hdr_plain");

    const disposeAction = pluginBridgeMod.registerSlot({
      id: "custom-ext-header-btn",
      pluginName: "custom-ext",
      slot: "run.header.action",
      order: 20,
      matches: (ctx) => ctx.run.extensions?.["custom-ext"]?.enabled === true,
      render: (ctx) =>
        createElement(
          "button",
          { type: "button", "data-testid": "custom-ext-action" },
          `Inspect ${ctx.runId ?? ""}`,
        ),
    });
    const disposeThrowing = pluginBridgeMod.registerSlot({
      id: "throwing-header-matcher",
      pluginName: "broken-ext",
      slot: "run.header.action",
      order: 5,
      matches: () => {
        throw new Error("boom");
      },
      render: () =>
        createElement("button", { type: "button", "data-testid": "broken-action" }, "Boom"),
    });

    try {
      const matchedHtml = renderToStaticMarkup(
        createElement(runViewMod.RunHeaderActionMenuItems, {
          client: MOCK_CLIENT,
          runId: matchingRun.runId,
          runContext: makeRunCtx(matchingRun),
        }),
      );
      assert.ok(matchedHtml.includes('data-testid="custom-ext-action"'));
      assert.ok(!matchedHtml.includes('data-testid="broken-action"'));

      const plainHtml = renderToStaticMarkup(
        createElement(runViewMod.RunHeaderActionMenuItems, {
          client: MOCK_CLIENT,
          runId: plainRun.runId,
          runContext: makeRunCtx(plainRun),
        }),
      );
      assert.equal(plainHtml, "");
    } finally {
      disposeAction();
      disposeThrowing();
    }
  });
});
