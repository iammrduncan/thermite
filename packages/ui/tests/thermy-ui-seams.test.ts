import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { CORE_ACTIONS_BY_NAME, type CoreActionName, getCoreAction } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import React, { createElement } from "react";
import ReactDOM from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { THERMY_PLUGIN_ACTIONS } from "../../control/src/plugins/thermy/src/actions.ts";
import * as ThermyUiClient from "../../control/src/plugins/thermy/ui/client.mjs";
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

  it("exposes home.main and campaign.guided in PLUGIN_UI_SLOTS and falls back verbatim to built-in HomeView when unregistered or via renderDefault()", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 14);
    assert.ok(PLUGIN_UI_SLOTS.includes("home.main"));
    assert.ok(PLUGIN_UI_SLOTS.includes("campaign.guided"));
    assert.equal(pluginBridgeMod.PLUGIN_UI_SLOTS.length, 14);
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

    // Compute nav item must not render an inline machine-count badge
    assert.doesNotMatch(
      appSrc,
      /label="Compute"[\s\S]{0,160}end=/,
      "Compute sidebar nav item should omit machine count badge",
    );

    assert.equal(typeof pluginBridgeMod.loadChat, "function");
  });

  it("renders Magnesium Frame with a desktop sidebar collapse toggle and collapses to an icon rail", async () => {
    const magnesium = (await vite.ssrLoadModule(
      "@iammrduncan/magnesium",
    )) as typeof import("@iammrduncan/magnesium");
    const icons = await import("lucide-react");

    const buildTree = (defaultOpen: boolean) =>
      createElement(
        magnesium.Frame,
        {
          name: "Thermite",
          home: "#/home",
          defaultOpen,
          nav: createElement(
            React.Fragment,
            null,
            createElement(magnesium.NavLine, {
              href: "#/home",
              icon: icons.HomeIcon,
              label: "Home",
              chosen: true,
            }),
            createElement(magnesium.NavLine, {
              href: "#/compute",
              icon: icons.CpuIcon,
              label: "Compute",
            }),
            createElement(
              magnesium.NavList,
              null,
              createElement(magnesium.NavItem, {
                href: "#/runs/run_1",
                tone: "working",
                label: "demo-campaign",
              }),
            ),
          ),
          foot: createElement(magnesium.NavAccount, {
            name: "Operator",
            version: "v1.0",
            href: "#/profile",
            onSignOut: () => {},
          }),
        },
        createElement("div", null, "Screen body"),
      );

    const expandedHtml = renderToStaticMarkup(buildTree(true));
    assert.match(expandedHtml, /data-testid="sidebar-collapse-toggle"/);
    assert.match(expandedHtml, /aria-label="Collapse sidebar"/);
    assert.match(expandedHtml, /aria-expanded="true"/);
    assert.match(expandedHtml, /data-state="expanded"/);
    assert.match(expandedHtml, /demo-campaign/);

    const collapsedHtml = renderToStaticMarkup(buildTree(false));
    assert.match(collapsedHtml, /data-testid="sidebar-collapse-toggle"/);
    assert.match(collapsedHtml, /aria-label="Expand sidebar"/);
    assert.match(collapsedHtml, /aria-expanded="false"/);
    assert.match(collapsedHtml, /data-state="collapsed"/);
    assert.match(collapsedHtml, /data-collapsible="icon"/);
    assert.match(collapsedHtml, /aria-label="Compute"/);
    assert.doesNotMatch(
      collapsedHtml,
      /demo-campaign/,
      "Nested NavList items should hide while desktop sidebar is collapsed to icon rail",
    );

    // Platform-adaptive modifier shortcut formatting (Windows/Linux -> Ctrl+, Apple -> ⌘)
    assert.equal(magnesium.isApplePlatform({ platform: "Win32" }), false);
    assert.equal(magnesium.isApplePlatform({ userAgentData: { platform: "Windows" } }), false);
    assert.equal(magnesium.isApplePlatform({ platform: "Linux x86_64" }), false);
    assert.equal(magnesium.isApplePlatform({ platform: "MacIntel" }), true);
    assert.equal(magnesium.isApplePlatform({ userAgentData: { platform: "macOS" } }), true);
    assert.equal(
      magnesium.isApplePlatform({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)" }),
      true,
    );
    assert.equal(magnesium.formatModShortcut("b", false), "Ctrl+B");
    assert.equal(magnesium.formatModShortcut("b", true), "⌘B");
    assert.equal(magnesium.formatModShortcut("Enter", false), "Ctrl+Enter");
    assert.equal(magnesium.formatModShortcut("Enter", true), "⌘Enter");
  });
});

interface RecordedPluginCall {
  method: string;
  path: string;
  body: unknown;
  rawBody: unknown;
  actionName: string;
}

interface RecordedCoreCall {
  action: string;
  input: unknown;
}

function matchRouteParams(pattern: string, actualPath: string): Record<string, string> | null {
  const pParts = pattern.split("/");
  const aParts = actualPath.split("/");
  if (pParts.length !== aParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i += 1) {
    const p = pParts[i] ?? "";
    const a = aParts[i] ?? "";
    if (p.startsWith(":")) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}

function validateThermyPluginRequest(
  method: string,
  path: string,
  body: unknown,
): { actionName: string; parsedInput: unknown } {
  if (method === "POST" && path === "/v1/plugins/thermy/library/upload") {
    assert.ok(body && typeof body === "object", "library upload requires JSON object body");
    const rec = body as Record<string, unknown>;
    assert.equal(typeof rec.name, "string");
    assert.ok(String(rec.name).length > 0);
    assert.equal(typeof rec.contentType, "string");
    assert.equal(typeof rec.contentBase64, "string");
    return { actionName: "thermy.library_upload", parsedInput: body };
  }

  if (method === "POST" && path === "/v1/plugins/thermy/ui/context") {
    assert.ok(body && typeof body === "object", "ui/context requires JSON object body");
    const rec = body as Record<string, unknown>;
    assert.equal(typeof rec.clientId, "string");
    assert.ok(String(rec.clientId).length > 0);
    assert.ok(rec.view && typeof rec.view === "object");
    if (rec.visibleSummary !== undefined) {
      assert.equal(typeof rec.visibleSummary, "string");
    }
    return { actionName: "thermy.ui_context", parsedInput: body };
  }

  if (method === "POST" && path === "/v1/plugins/thermy/ui/command-result") {
    assert.ok(body && typeof body === "object", "ui/command-result requires JSON object body");
    const rec = body as Record<string, unknown>;
    assert.equal(typeof rec.commandId, "string");
    assert.ok(String(rec.commandId).length > 0);
    assert.equal(typeof rec.ok, "boolean");
    if (rec.clientId !== undefined) assert.equal(typeof rec.clientId, "string");
    if (rec.error !== undefined) assert.equal(typeof rec.error, "string");
    if (rec.view !== undefined) assert.ok(rec.view && typeof rec.view === "object");
    if (rec.visibleSummary !== undefined) assert.equal(typeof rec.visibleSummary, "string");
    return { actionName: "thermy.ui_command_result", parsedInput: body };
  }

  const pageGetParams =
    method === "GET" ? matchRouteParams("/v1/plugins/thermy/pages/:id", path) : null;
  if (pageGetParams) {
    return {
      actionName: "thermy.pages_get",
      parsedInput: { ...pageGetParams, ...(body as object) },
    };
  }
  const pageDataParams =
    method === "GET" ? matchRouteParams("/v1/plugins/thermy/pages/:id/data", path) : null;
  if (pageDataParams) {
    return {
      actionName: "thermy.pages_data",
      parsedInput: { ...pageDataParams, ...(body as object) },
    };
  }
  for (const [suffix, actionName] of [
    ["allow", "thermy.pages_allow"],
    ["tick", "thermy.pages_tick"],
    ["restore", "thermy.pages_restore"],
    ["saved", "thermy.pages_saved"],
    ["say", "thermy.pages_say"],
  ] as const) {
    const p =
      method === "POST" ? matchRouteParams(`/v1/plugins/thermy/pages/:id/${suffix}`, path) : null;
    if (p) {
      return { actionName, parsedInput: { ...p, ...(body as object) } };
    }
  }

  for (const def of Object.values(THERMY_PLUGIN_ACTIONS)) {
    if (def.http.method !== method) continue;
    const params = matchRouteParams(def.http.path, path);
    if (!params) continue;
    const combined: Record<string, unknown> = {
      ...(body && typeof body === "object" ? (body as Record<string, unknown>) : {}),
      ...params,
    };
    const parsedInput = def.input.parse(combined);
    return { actionName: def.name, parsedInput };
  }

  throw new Error(`Unrecognized Thermy plugin request: ${method} ${path}`);
}

function validateCoreRequest(action: string, input: unknown): unknown {
  const def = CORE_ACTIONS_BY_NAME.get(action as CoreActionName);
  assert.ok(def, `Expected registered CORE_ACTIONS entry for "${action}"`);
  return def.input.parse(input ?? {});
}

describe("Thermy UI client.mjs real Zod contract & Magnesium surface tests", () => {
  let vite: ViteDevServer;
  let mgParts: Record<string, unknown>;
  let mgPrimitives: Record<string, unknown>;
  let mgChat: Record<string, unknown>;
  let thermyBrand: unknown;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    mgParts = (await vite.ssrLoadModule("@iammrduncan/magnesium/parts")) as Record<string, unknown>;
    mgPrimitives = (await vite.ssrLoadModule("@iammrduncan/magnesium/primitives")) as Record<
      string,
      unknown
    >;
    mgChat = (await vite.ssrLoadModule("@iammrduncan/magnesium/chat")) as Record<string, unknown>;
    const brandMod = (await vite.ssrLoadModule("/src/brand/thermy.tsx")) as { Thermy: unknown };
    thermyBrand = brandMod.Thermy;
  });

  after(async () => {
    await vite?.close();
  });

  function makeMockRuntime(opts?: {
    statusOverride?: Record<string, unknown>;
    permissionsOverride?: Record<string, unknown>;
    configOverride?: Record<string, unknown>;
    providersOverride?: Array<Record<string, unknown>>;
    providerModelsOverride?: Record<string, Array<{ id: string; name?: string }>>;
    inboxOverride?: Array<Record<string, unknown>>;
    turnsOverride?: Array<Record<string, unknown>>;
    sessionsListHandler?: (
      rawBody: Record<string, unknown> | undefined,
    ) => Array<Record<string, unknown>>;
    sessionGetHandler?: (sessionId: string) => Record<string, unknown> | null;
    sendHandler?: (
      rawBody: Record<string, unknown> | undefined,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    inboxReplyHandler?: (
      itemId: string,
      rawBody: Record<string, unknown> | undefined,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    newSessionHandler?: (
      rawBody: Record<string, unknown> | undefined,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    getUiView?: () => PluginBridgeMod.UiViewSnapshot;
    subscribeUiView?: (listener: () => void) => () => void;
    dispatchUiNavigation?: (
      cmd: PluginBridgeMod.UiNavigationCommand,
    ) => PluginBridgeMod.UiNavigationResult;
  }) {
    const pluginCalls: RecordedPluginCall[] = [];
    const coreCalls: RecordedCoreCall[] = [];
    const tabs = new Map<string, PluginBridgeMod.PluginTabSpec>();
    const slots = new Map<string, PluginBridgeMod.PluginSlotSpec>();

    const defaultProviders = opts?.providersOverride ?? [
      {
        id: "prov_anthropic",
        kind: "anthropic",
        name: "Anthropic",
        authKind: "api_key",
        apiShape: "anthropic",
        baseUrl: null,
        enabled: true,
        hasSecret: true,
        isDefault: true,
        defaultModel: "claude-sonnet-4-6",
        modelIds: ["claude-sonnet-4-6", "claude-opus-4-6"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "prov_openai",
        kind: "openai",
        name: "OpenAI",
        authKind: "api_key",
        apiShape: "openai",
        baseUrl: null,
        enabled: true,
        hasSecret: true,
        isDefault: false,
        defaultModel: "gpt-5.4",
        modelIds: ["gpt-5.4", "gpt-5.4-mini"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const providerModels = opts?.providerModelsOverride ?? {
      prov_anthropic: [
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { id: "claude-haiku-4-5-live", name: "Claude Haiku 4.5" },
      ],
      prov_openai: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
    };

    const defaultInbox = opts?.inboxOverride ?? [
      {
        id: "need_1",
        needId: "need_1",
        runId: "run_42",
        campaignName: "matmul-cpu",
        kindLabel: "Approval",
        subject: "Approve promotion candidate",
        preview: "Candidate beat baseline by 12%",
        body: "Candidate beat baseline by 12% across 5 repeats.",
        footnote: "matmul-cpu · run_42",
        createdAt: "2026-01-01T00:00:00.000Z",
        unread: true,
        starred: false,
        archived: false,
        status: "open",
        actions: [
          { resolution: "approve", label: "Approve", primary: true },
          { resolution: "reject", label: "Reject" },
        ],
      },
    ];

    const defaultTurns = opts?.turnsOverride ?? [
      {
        id: "turn_1",
        userText: "Check run status",
        files: ["notes.txt", { id: "lib_2", name: "bench.csv", type: "text/csv" }],
        steps: [
          { type: "reasoning", text: "Inspecting run_42 metrics first." },
          {
            type: "tool",
            id: "call_1",
            name: "thermite_runs_get",
            input: { runId: "run_42" },
            inputPreview: '{"runId":"run_42"}',
            output: '{"status":"running"}',
            done: true,
            durationMs: 42,
          },
        ],
        reply: "Run `run_42` is active.",
        done: true,
      },
    ];

    const rt = {
      React,
      ReactDOM,
      magnesium: {
        parts: mgParts,
        primitives: mgPrimitives,
        loadChat: async () => mgChat,
      },
      brand: { Thermy: thermyBrand },
      navigate: () => {},
      ...(opts?.getUiView ? { getUiView: opts.getUiView } : {}),
      ...(opts?.subscribeUiView ? { subscribeUiView: opts.subscribeUiView } : {}),
      ...(opts?.dispatchUiNavigation ? { dispatchUiNavigation: opts.dispatchUiNavigation } : {}),
      registerTab(spec: PluginBridgeMod.PluginTabSpec) {
        tabs.set(spec.id, spec);
        return () => tabs.delete(spec.id);
      },
      registerSlot(spec: PluginBridgeMod.PluginSlotSpec) {
        slots.set(spec.id, spec);
        return () => slots.delete(spec.id);
      },
      client: {
        async call(action: string, input?: unknown) {
          const parsed = validateCoreRequest(action, input);
          coreCalls.push({ action, input: parsed });
          if (action === "providers.list") {
            return { providers: defaultProviders };
          }
          if (action === "providers.models") {
            const pid = (parsed as { providerId: string }).providerId;
            return {
              providerId: pid,
              models: providerModels[pid] ?? [],
              source: "live",
            };
          }
          if (action === "needs.resolve") {
            const p = parsed as { needId: string; resolution: string };
            return {
              needId: p.needId,
              resolution: p.resolution,
              resolvedAt: "2026-01-01T00:00:00.000Z",
            };
          }
          return {};
        },
        async callPlugin(method: string, path: string, body?: unknown) {
          const { actionName, parsedInput } = validateThermyPluginRequest(method, path, body);
          pluginCalls.push({ method, path, body: parsedInput, rawBody: body, actionName });
          const rawObj =
            body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
          switch (actionName) {
            case "thermy.status":
              return {
                enabled: true,
                backend: "fxbot",
                ready: true,
                model: "claude-sonnet-4-6",
                providerId: "prov_anthropic",
                effort: "default",
                permissionMode: "ask",
                pendingAsksCount: 0,
                unreadInboxCount: defaultInbox.filter((i) => i.unread).length,
                activeSessionId: "sess_1",
                ...(opts?.statusOverride ?? {}),
              };
            case "thermy.briefing_get":
              return {
                generatedAt: "2026-01-01T00:00:00.000Z",
                headline: "Good morning",
                summary: "1 active run.",
                activeRunsCount: 1,
                openNeedsCount: defaultInbox.length,
                unreadInboxCount: defaultInbox.filter((i) => i.unread).length,
                pendingAsksCount: 0,
                highlights: [],
              };
            case "thermy.sessions_list":
              if (opts?.sessionsListHandler) {
                return { sessions: opts.sessionsListHandler(rawObj), next: null };
              }
              return {
                sessions: [
                  {
                    id: "sess_1",
                    title: "Morning check",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    current: true,
                    scopeKind: "general",
                    turnCount: defaultTurns.length,
                  },
                ],
                next: null,
              };
            case "thermy.session_get": {
              const sid = (parsedInput as { sessionId: string }).sessionId;
              if (opts?.sessionGetHandler) {
                const custom = opts.sessionGetHandler(sid);
                if (custom) return { session: custom };
              }
              return {
                session: {
                  id: sid,
                  title: "Morning check",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  current: true,
                  turns: defaultTurns,
                },
              };
            }
            case "thermy.send":
              if (opts?.sendHandler) return opts.sendHandler(rawObj);
              return {
                sessionId:
                  typeof rawObj?.sessionId === "string" && rawObj.sessionId
                    ? rawObj.sessionId
                    : "sess_1",
                messageId: "msg_1",
                handled: true,
              };
            case "thermy.stop":
              return { stopped: true, sessionId: "sess_1" };
            case "thermy.new_session":
              if (opts?.newSessionHandler) return opts.newSessionHandler(rawObj);
              return { sessionId: "sess_2", title: "Fresh chat" };
            case "thermy.ui_context":
              return { ok: true };
            case "thermy.ui_command_result":
              return { ok: true };
            case "thermy.permissions_get":
              return {
                mode: "ask",
                reviewerProvider: "prov_anthropic",
                reviewerModel: "claude-haiku-4-5-live",
                reviewerEffort: "low",
                asks: [],
                rules: [],
                ...(opts?.permissionsOverride ?? {}),
              };
            case "thermy.permissions_resolve":
              return { ok: true, askId: "ask_1", answer: "once" };
            case "thermy.permissions_set_mode":
              return { mode: "auto", ...(body as Record<string, unknown>) };
            case "thermy.permissions_rule_delete":
              return { deleted: true, ruleId: "rule_1" };
            case "thermy.config_get":
              return {
                providerId: "prov_anthropic",
                model: "claude-sonnet-4-6",
                effort: "default",
                instructions: "",
                dailySpendCapUsd: null,
                soulOverride: null,
                defaultSoul: "You are Thermy (Blue Flame), Thermite Control's embedded AI partner.",
                effectiveSoulSource: "default",
                idleCompactMinutes: 30,
                idleCompactTokens: 30000,
                ...(opts?.configOverride ?? {}),
              };
            case "thermy.config_update":
              return { ...(body as Record<string, unknown>) };
            case "thermy.inbox_list":
              return {
                items: defaultInbox,
                unreadCount: defaultInbox.filter((i) => i.unread).length,
                totalCount: defaultInbox.length,
              };
            case "thermy.inbox_update":
              return { updated: 1, ids: ["need_1"] };
            case "thermy.inbox_reply": {
              const itemId = (parsedInput as { itemId: string }).itemId;
              if (opts?.inboxReplyHandler) return opts.inboxReplyHandler(itemId, rawObj);
              return { itemId, sessionId: "sess_1", messageId: "msg_2" };
            }
            case "thermy.memories_list":
              return { memories: [] };
            case "thermy.memories_add":
              return {
                memory: {
                  id: "mem_1",
                  text: "Always prefer GPU 0",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  by: "You",
                },
              };
            case "thermy.memories_delete":
              return { deleted: true, memoryId: "mem_1" };
            case "thermy.library_list":
              return { items: [] };
            case "thermy.library_delete":
              return { deleted: true, itemId: "lib_1" };
            case "thermy.library_upload":
              return {
                item: {
                  id: "lib_1",
                  name: (body as { name: string }).name,
                  type: (body as { contentType: string }).contentType,
                  sizeBytes: 12,
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              };
            case "thermy.bot_plugins_list":
              return { plugins: [] };
            case "thermy.bot_plugins_set_enabled":
              return { pluginId: "browser", enabled: true, status: "active" };
            default:
              return {};
          }
        },
      },
    };

    return { rt, pluginCalls, coreCalls, tabs, slots };
  }

  it("validates every Thermy API & store outgoing payload against real THERMY_PLUGIN_ACTIONS and CORE_ACTIONS Zod schemas (C1, C2, H4)", async () => {
    const { rt, pluginCalls, coreCalls } = makeMockRuntime();
    const store = ThermyUiClient.createThermyStore(rt);

    // 1. Validate every thermy.* action call via real THERMY_PLUGIN_ACTIONS Zod schemas
    await store.bootstrap();
    await store.sendMessage("Analyze uploaded notes", {
      sessionId: "sess_1",
      files: [{ id: "lib_1", name: "notes.txt", type: "text/plain" }],
      routeContext: { hash: "#/runs/run_42", label: "matmul-cpu · running", runId: "run_42" },
    });
    const sendCall = pluginCalls.find((c) => c.actionName === "thermy.send");
    assert.ok(sendCall, "expected thermy.send call");
    assert.deepEqual((sendCall.body as { files?: unknown }).files, [
      { id: "lib_1", name: "notes.txt", type: "text/plain" },
    ]);

    // Verify plain string[] would be rejected by the real Zod schema (guards against C2 regression)
    assert.throws(() =>
      THERMY_PLUGIN_ACTIONS.send.input.parse({ text: "hello", files: ["notes.txt"] }),
    );

    await store.stopTurn("sess_1");
    await store.startFreshThread({ title: "New investigation" });
    await store.resolveAsk("ask_1", "once", "Approved");
    await store.setPermissionMode({
      mode: "auto",
      reviewerProvider: "prov_anthropic",
      reviewerModel: "claude-haiku-4-5-live",
      reviewerEffort: "low",
    });
    await store.deletePermissionRule("rule_1");
    await store.updateConfig({
      providerId: "prov_openai",
      model: "gpt-5.4",
      effort: "medium",
      instructions: "Keep replies brief.",
    });
    await store.updateInboxItems(["need_1"], { starred: true, unread: false });
    await store.replyInbox("need_1", "Looks good, proceed.");
    await store.addMemory("Prefer FP16 benchmarks");
    await store.deleteMemory("mem_1");
    await store.refreshLibrary();
    await store.deleteLibraryItem("lib_1");
    await store.toggleBotPlugin("browser", true);

    // 2. Validate C1: resolveInboxNeed sends runId + valid NeedResolution & fires thermite:runs-changed
    const dispatchedEvents: string[] = [];
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: {
        dispatchEvent: (ev: Event) => {
          dispatchedEvents.push(ev.type);
          return true;
        },
        setTimeout,
        clearTimeout,
      },
      configurable: true,
      writable: true,
    });
    try {
      const okDecline = await store.resolveInboxNeed(
        { needId: "need_1", runId: "run_42" },
        "reject",
        "Not enough repeats",
      );
      assert.equal(okDecline, true);
      const okDismiss = await store.resolveInboxNeed(
        { needId: "need_2", runId: "run_42" },
        "acknowledge",
      );
      assert.equal(okDismiss, true);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          value: prevWindow,
          configurable: true,
          writable: true,
        });
      }
    }

    const resolveCalls = coreCalls.filter((c) => c.action === "needs.resolve");
    assert.equal(resolveCalls.length, 2);
    assert.deepEqual(resolveCalls[0]?.input, {
      needId: "need_1",
      runId: "run_42",
      resolution: "decline",
      note: "Not enough repeats",
    });
    assert.deepEqual(resolveCalls[1]?.input, {
      needId: "need_2",
      runId: "run_42",
      resolution: "dismiss",
    });
    assert.deepEqual(dispatchedEvents, ["thermite:runs-changed", "thermite:runs-changed"]);

    // Verify invalid resolutions would be rejected by the real CORE_ACTIONS schema
    const needsResolveAction = getCoreAction("needs.resolve");
    assert.throws(() => needsResolveAction.input.parse({ needId: "need_1", resolution: "reject" }));
    assert.throws(() =>
      needsResolveAction.input.parse({ needId: "need_1", resolution: "acknowledge" }),
    );

    // Verify normalizeInboxActions never emits invalid NeedResolution values
    const normalizedActions = ThermyUiClient.normalizeInboxActions([
      { resolution: "approve", label: "Approve", primary: true },
      { resolution: "reject", label: "Reject" },
      { resolution: "acknowledge", label: "Acknowledge" },
    ]);
    assert.deepEqual(normalizedActions, [
      { resolution: "approve", label: "Approve", primary: true },
      { resolution: "decline", label: "Decline", primary: false },
      { resolution: "dismiss", label: "Dismiss", primary: false },
    ]);

    // 3. Validate H4: providers.models fetches once per providerId and caches (Decision 3A: boot no longer blocks on providers.models)
    const modelsCallCountBefore = coreCalls.filter((c) => c.action === "providers.models").length;
    const firstModels = await store.loadProviderModels("prov_anthropic");
    assert.deepEqual(firstModels, ["claude-sonnet-4-6", "claude-haiku-4-5-live"]);
    const afterFirstCount = coreCalls.filter((c) => c.action === "providers.models").length;
    assert.equal(afterFirstCount, modelsCallCountBefore + 1);
    const cachedModels = await store.loadProviderModels("prov_anthropic");
    assert.deepEqual(cachedModels, ["claude-sonnet-4-6", "claude-haiku-4-5-live"]);
    assert.equal(
      coreCalls.filter((c) => c.action === "providers.models").length,
      afterFirstCount,
      "second loadProviderModels for same providerId must hit cache",
    );
    const openaiModels = await store.loadProviderModels("prov_openai");
    assert.deepEqual(openaiModels, ["gpt-5.4", "gpt-5.4-mini"]);
    assert.equal(
      coreCalls.filter((c) => c.action === "providers.models").length,
      afterFirstCount + 1,
    );

    store.dispose();
  });

  it("normalizes thermite_ tool-name prefixes and Magnesium TraceStep unions cleanly (H3)", () => {
    const prefixed = ThermyUiClient.lookupThermyToolLabel("thermite_runs_get");
    const bare = ThermyUiClient.lookupThermyToolLabel("runs_get");
    assert.ok(prefixed);
    assert.equal(prefixed.done, "Checked run");
    assert.deepEqual(prefixed, bare);
    assert.equal(ThermyUiClient.THERMY_TOOL_LABELS.thermite_runs_get?.done, "Checked run");
    assert.equal(ThermyUiClient.THERMY_TOOL_LABELS.runs_get?.done, "Checked run");

    assert.deepEqual(ThermyUiClient.normalizeTraceStep({ type: "reasoning", text: "Thinking" }), {
      type: "reasoning",
      text: "Thinking",
    });
    assert.deepEqual(
      ThermyUiClient.normalizeTraceStep({
        type: "tool",
        id: "t1",
        name: "thermite_runs_get",
        done: true,
        input: { runId: "r1" },
        inputPreview: '{"runId":"r1"}',
        output: "ok",
        durationMs: 120,
      }),
      {
        type: "tool",
        id: "t1",
        name: "thermite_runs_get",
        done: true,
        input: { runId: "r1" },
        inputPreview: '{"runId":"r1"}',
        output: "ok",
        durationMs: 120,
      },
    );
    assert.deepEqual(
      ThermyUiClient.normalizeTraceStep({
        id: "legacy_1",
        kind: "tool",
        label: "thermite_runs_list",
        detail: "3 runs",
        status: "done",
      }),
      {
        type: "tool",
        id: "legacy_1",
        name: "thermite_runs_list",
        done: true,
        output: "3 runs",
      },
    );

    // End-to-end check against real Magnesium TraceSteps component
    const TraceSteps = mgChat.TraceSteps as React.ComponentType<{
      steps: unknown[];
      toolLabels: unknown;
    }>;
    const stepsHtml = renderToStaticMarkup(
      createElement(TraceSteps, {
        steps: [
          ThermyUiClient.normalizeTraceStep({ type: "reasoning", text: "Checking run state" }),
          ThermyUiClient.normalizeTraceStep({
            type: "tool",
            id: "c1",
            name: "thermite_runs_get",
            input: { runId: "run_99" },
            output: '{"status":"running"}',
            done: true,
            durationMs: 35,
          }),
        ],
        toolLabels: ThermyUiClient.THERMY_TOOL_LABELS,
      }),
    );
    assert.match(stepsHtml, /Checked run/, "TraceSteps must resolve thermite_runs_get label");
    assert.match(stepsHtml, /run_99/, "TraceSteps gist must extract runId");
    assert.doesNotMatch(stepsHtml, /Ran .*thermite_runs_get/);
  });

  it("renders all 5 Thermy surfaces with Magnesium Glass materiality, H4 modelIds, H5 No Model state, M8 mobile inputs, M9 ARIA rows, M10 attemptsCount, and L11 cleanup", async () => {
    const { rt, tabs, slots } = makeMockRuntime({
      permissionsOverride: {
        mode: "auto",
        reviewerProvider: "prov_anthropic",
        reviewerModel: "claude-haiku-4-5-live",
        reviewerEffort: "low",
      },
    });
    const dispose = ThermyUiClient.registerThermyUi(rt, { eagerBootstrap: true });
    try {
      // Let bootstrap() hydrate status, briefing, sessions, config, providers, models, inbox
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(tabs.has("inbox"));
      assert.ok(tabs.has("thermy"));
      assert.ok(slots.has("thermy-home"));
      assert.ok(slots.has("thermy-corner"));
      assert.ok(slots.has("thermy"));

      // 1. Morning Desk Home: pane surface, attemptsCount (M10), composer >= 16px mobile (M8)
      const homeSlot = slots.get("thermy-home");
      assert.ok(homeSlot);
      const homeHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          homeSlot.render({
            client: MOCK_CLIENT,
            pluginId: "thermy-home",
            homeContext: {
              loading: false,
              error: "",
              actionError: "",
              needs: [],
              runs: [],
              activeRuns: [
                {
                  runId: "run_42",
                  campaignId: "camp_1",
                  campaignName: "matmul-cpu",
                  mode: "hill_climb",
                  status: "running",
                  attemptsCount: 17,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                } as never,
              ],
              shownRuns: [
                {
                  runId: "run_42",
                  campaignId: "camp_1",
                  campaignName: "matmul-cpu",
                  mode: "hill_climb",
                  status: "running",
                  attemptsCount: 17,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                } as never,
              ],
              machines: [],
              providers: [],
              events: [],
              runNames: new Map(),
              waitingRunIds: new Set(),
              blockedRunIds: new Set(),
              onlineCount: 2,
              drainingCount: 0,
              offlineCount: 0,
              enabledProviders: 1,
              runningCount: 1,
              pausedCount: 0,
              totalAttempts: 17,
              totalUsage: undefined,
              readinessMissing: [],
              readinessDismissed: true,
              onDismissReadiness: () => {},
              busyNeedId: "",
              notes: {},
              openNotes: {},
              onNoteChange: () => {},
              onToggleNote: () => {},
              onResolveNeed: () => {},
              onReload: () => {},
              onRefresh: () => {},
            },
          }),
        ),
      );
      assert.match(homeHtml, /data-mg-surface="pane"/);
      assert.match(homeHtml, /17 att/, "M10: Morning Desk Home must display r.attemptsCount");
      assert.match(
        homeHtml,
        /text-base sm:text-sm/,
        "M8: FxbotComposer textarea must keep >= 16px mobile floor",
      );
      const barMatch = homeHtml.match(/<header\b[^>]*>[\s\S]*?<\/header>/);
      assert.ok(barMatch, "Morning Desk Home must render WorkbenchBar header");
      const barText = barMatch[0]
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      assert.equal(
        barText,
        "Home New campaign",
        "Morning Desk Home header must not repeat active run or machine counts",
      );

      // 2. Morning Desk Home H5: 0 enabled providers renders locked No Provider state
      const noProviderHomeHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          homeSlot.render({
            client: MOCK_CLIENT,
            pluginId: "thermy-home",
            homeContext: {
              loading: false,
              error: "",
              actionError: "",
              needs: [],
              runs: [],
              activeRuns: [],
              shownRuns: [],
              machines: [],
              providers: [],
              events: [],
              runNames: new Map(),
              waitingRunIds: new Set(),
              blockedRunIds: new Set(),
              onlineCount: 0,
              drainingCount: 0,
              offlineCount: 0,
              enabledProviders: 0,
              runningCount: 0,
              pausedCount: 0,
              totalAttempts: 0,
              totalUsage: undefined,
              readinessMissing: [],
              readinessDismissed: true,
              onDismissReadiness: () => {},
              busyNeedId: "",
              notes: {},
              openNotes: {},
              onNoteChange: () => {},
              onToggleNote: () => {},
              onResolveNeed: () => {},
              onReload: () => {},
              onRefresh: () => {},
            },
          }),
        ),
      );
      assert.match(noProviderHomeHtml, /Thermy has no provider/);
      assert.match(noProviderHomeHtml, /Open Providers/);
      assert.doesNotMatch(noProviderHomeHtml, /data-thermy-composer="inline"/);

      // 3. Inbox: pane surface, M8 search input, M9 zero nested interactive <div role="button"> + focus-within quick actions
      const inboxTab = tabs.get("inbox");
      assert.ok(inboxTab);
      const inboxHtml = renderToStaticMarkup(
        createElement("div", null, inboxTab.render({ client: MOCK_CLIENT, pluginId: "inbox" })),
      );
      assert.match(inboxHtml, /data-mg-surface="pane"/);
      assert.match(inboxHtml, /text-base sm:text-xs/);
      assert.doesNotMatch(
        inboxHtml,
        /<div[^>]*role="button"/,
        "M9: Inbox rows must not nest interactive controls inside <div role=button>",
      );
      assert.match(inboxHtml, /aria-label="Mark done"/);
      assert.match(inboxHtml, /aria-label="Mark read"/);
      assert.match(inboxHtml, /data-inbox-row-actions/);

      // 4. Workbench: pane surface, Details sidebar closed by default, H3 CollapsedTrace, C2 attachment display names
      const workbenchTab = tabs.get("thermy");
      assert.ok(workbenchTab);
      const workbenchHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          workbenchTab.render({ client: MOCK_CLIENT, pluginId: "thermy" }),
        ),
      );
      assert.match(workbenchHtml, /data-mg-surface="pane"/);
      assert.doesNotMatch(
        workbenchHtml,
        /data-mg-surface="sidebar"/,
        "Details right panel must start closed by default",
      );
      assert.match(workbenchHtml, /aria-label="Details, library and memories"/);
      assert.match(workbenchHtml, /aria-expanded="false"/);
      assert.match(workbenchHtml, /Thought and used 1 tool/);
      assert.match(workbenchHtml, /notes\.txt/);
      assert.match(workbenchHtml, /bench\.csv/);

      // 5. Corner popover: popover surface, var(--elev-dialog), no dead hardcoded suppression check
      const cornerSlot = slots.get("thermy-corner");
      assert.ok(cornerSlot);
      const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
      Object.defineProperty(globalThis, "navigator", {
        value: { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        configurable: true,
        writable: true,
      });
      let cornerHtml = "";
      let closedCornerHtml = "";
      try {
        cornerHtml = renderToStaticMarkup(
          createElement(
            "div",
            null,
            cornerSlot.render({
              client: MOCK_CLIENT,
              pluginId: "thermy-corner",
              cornerOpen: true,
              onCornerOpenChange: () => {},
              routeContext: {
                kind: "plugin",
                pluginId: "thermy",
                hash: "#/plugins/thermy",
                label: "Thermy",
              },
            }),
          ),
        );
        // Closed corner button adapts shortcut hint to viewer platform (Windows/Linux -> Ctrl+J, macOS -> ⌘J)
        closedCornerHtml = renderToStaticMarkup(
          createElement(
            "div",
            null,
            cornerSlot.render({
              client: MOCK_CLIENT,
              pluginId: "thermy-corner",
              cornerOpen: false,
              onCornerOpenChange: () => {},
              routeContext: {
                kind: "compute",
                hash: "#/compute",
                label: "Compute",
              },
            }),
          ),
        );
      } finally {
        if (prevNavigator) {
          Object.defineProperty(globalThis, "navigator", prevNavigator);
        } else {
          delete (globalThis as { navigator?: unknown }).navigator;
        }
      }
      assert.match(
        cornerHtml,
        /data-testid="thermy-corner-popover"/,
        "L11: Corner surface delegates suppression generically to App.tsx",
      );
      assert.match(cornerHtml, /data-mg-surface="popover"/);
      assert.match(cornerHtml, /var\(--elev-dialog\)/);
      assert.match(cornerHtml, /title="Close \(Ctrl\+J\)"/);

      assert.match(closedCornerHtml, /aria-label="Open Thermy \(Ctrl\+J\)"/);
      assert.match(closedCornerHtml, />Ctrl\+J<\/kbd>/);
      assert.doesNotMatch(closedCornerHtml, /⌘J/);

      assert.equal(ThermyUiClient.isApplePlatform({ platform: "Win32" }), false);
      assert.equal(
        ThermyUiClient.isApplePlatform({ userAgentData: { platform: "Windows" } }),
        false,
      );
      assert.equal(ThermyUiClient.isApplePlatform({ platform: "Linux x86_64" }), false);
      assert.equal(ThermyUiClient.isApplePlatform({ platform: "MacIntel" }), true);
      assert.equal(ThermyUiClient.isApplePlatform({ userAgentData: { platform: "macOS" } }), true);
      assert.equal(ThermyUiClient.formatModShortcut("J", false), "Ctrl+J");
      assert.equal(ThermyUiClient.formatModShortcut("J", true), "⌘J");

      // 6. Setup › Thermy: H4 modelIds + live providers.models populate both Model and Reviewer Model selects
      const setupSlot = slots.get("thermy");
      assert.ok(setupSlot);
      const setupHtml = renderToStaticMarkup(
        createElement("div", null, setupSlot.render({ client: MOCK_CLIENT, pluginId: "thermy" })),
      );
      assert.match(setupHtml, /id="thermy-model"/);
      assert.match(setupHtml, /claude-sonnet-4-6/);
      assert.match(setupHtml, /claude-opus-4-6/);
      assert.match(setupHtml, /claude-haiku-4-5-live/);
      assert.match(setupHtml, /id="thermy-reviewer-model"/);
      assert.doesNotMatch(
        setupHtml,
        />claude-haiku-4-5</,
        "H4: Reviewer model selector must not fall back to hardcoded claude-haiku-4-5",
      );
    } finally {
      dispose();
    }

    // 7. Degraded / No Model state on Thermy Workbench tab (H5)
    const degraded = makeMockRuntime({
      statusOverride: {
        ready: false,
        model: undefined,
        degradedReason: "Connect a model provider in Setup › Providers to start chatting.",
      },
    });
    const disposeDegraded = ThermyUiClient.registerThermyUi(degraded.rt);
    try {
      await new Promise((r) => setTimeout(r, 25));
      const degradedWorkbench = degraded.tabs.get("thermy");
      assert.ok(degradedWorkbench);
      const degradedHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          degradedWorkbench.render({ client: MOCK_CLIENT, pluginId: "thermy" }),
        ),
      );
      assert.match(degradedHtml, /Thermy has no provider/);
      assert.match(degradedHtml, /Open Providers/);
      assert.doesNotMatch(degradedHtml, /data-thermy-composer=/);
    } finally {
      disposeDegraded();
    }

    // 8. Static source invariants on client.mjs (H4, H6, M9, M10, L11)
    const clientSrc = readFileSync(
      resolve(UI_ROOT, "../control/src/plugins/thermy/ui/client.mjs"),
      "utf8",
    );
    assert.equal(clientSrc.includes("rgba("), false, "H6: zero hardcoded rgba() shadows");
    assert.equal(clientSrc.includes("r.attemptCount"), false, "M10: attemptCount typo removed");
    assert.doesNotMatch(
      clientSrc,
      /\b(?:activeProvider|nextPrv|provider|p)\??\.models\b/,
      "H4: client.mjs must read modelIds/defaultModel, never provider.models",
    );
    assert.match(
      clientSrc,
      /data-mg-radio-cards/,
      "H6: PermissionModeButton must guard radio cards against Glass 9999px capsule distortion",
    );
    assert.match(
      clientSrc,
      /onFocus:\s*\(\)\s*=>\s*setActiveRowId\(item\.id\)/,
      "M9: Inbox row quick actions must reveal on keyboard focus, not mouse-only hover",
    );
    assert.match(
      clientSrc,
      /thermy-right-panel-backdrop/,
      "M9: mobile ThermyRightPanel must render a dismissible backdrop",
    );
    assert.match(
      clientSrc,
      /e\.key === "Escape"/,
      "M9: mobile ThermyRightPanel must handle Escape dismissal",
    );
    assert.equal(
      clientSrc.includes('route.pluginId === "thermy"'),
      false,
      "L11: dead hardcoded corner suppression check removed from client.mjs",
    );
    assert.match(
      clientSrc,
      /withDefaultProviderPatch/,
      "H1: Setup › Thermy must include activeProviderId on single-provider config updates",
    );
    assert.match(
      clientSrc,
      /effectiveReviewerProviderId[\s\S]{0,120}reviewerProvider:\s*effectiveReviewerProviderId/,
      "M2: Setup › Thermy must send reviewerProvider alongside reviewerModel for Auto mode",
    );
    assert.match(
      clientSrc,
      /"done",\s*"error"/,
      "H2: Thermy SSE EventSource must listen to done and error events",
    );

    // Sidebar ordering: Inbox (10) -> Thermy (20) -> Notebooks (30) above Compute; Dashboards (10) above Explorer.
    const notebooksSrc = readFileSync(
      new URL("../../control/src/plugins/notebooks/ui/client.mjs", import.meta.url),
      "utf8",
    );
    const dashboardsSrc = readFileSync(
      new URL("../../control/src/plugins/dashboards/ui/client.mjs", import.meta.url),
      "utf8",
    );
    assert.match(
      clientSrc,
      /id:\s*"inbox"[\s\S]{0,200}navSection:\s*"primary"[\s\S]{0,60}navOrder:\s*10/,
    );
    assert.match(
      clientSrc,
      /id:\s*"thermy"[\s\S]{0,200}navSection:\s*"primary"[\s\S]{0,60}navOrder:\s*20/,
    );
    assert.match(
      notebooksSrc,
      /id:\s*TAB_ID[\s\S]{0,200}navSection:\s*"primary"[\s\S]{0,60}navOrder:\s*30/,
    );
    assert.match(
      dashboardsSrc,
      /id:\s*TAB_ID[\s\S]{0,200}navSection:\s*"before-explorer"[\s\S]{0,60}navOrder:\s*10/,
    );
    // Details panel starts closed by default, overlay tags data-thermy-overlay + corner surface + screen snapshot + web/screen tool labels.
    assert.match(clientSrc, /useState\(false\)/);
    assert.equal(clientSrc.includes("useState(() => vw >= 768)"), false);
    assert.match(clientSrc, /data-thermy-overlay/);
    assert.match(clientSrc, /captureActiveScreenSnapshot/);
    assert.match(clientSrc, /screen_read:\s*\{/);
    assert.match(clientSrc, /web_search:\s*\{/);

    // Magnesium Markdown wires lazy @streamdown/mermaid with Light/Dark theme support and renders Mermaid blocks cleanly.
    const markdownSrc = readFileSync(
      new URL("../../design-system/src/chat/markdown.tsx", import.meta.url),
      "utf8",
    );
    assert.match(markdownSrc, /import\("@streamdown\/mermaid"\)/);
    assert.match(markdownSrc, /lazyMermaidPlugin/);
    assert.match(markdownSrc, /useDocumentDarkMode/);
    const [{ Streamdown }, { mermaid }] = await Promise.all([
      import("streamdown"),
      import("@streamdown/mermaid"),
    ]);
    assert.equal(mermaid.name, "mermaid");
    assert.equal(mermaid.type, "diagram");
    const mdHtml = renderToStaticMarkup(
      createElement(
        Streamdown,
        { mode: "static", plugins: { mermaid } },
        "```mermaid\ngraph LR\n  A[Control] --> B[Runner]\n```",
      ),
    );
    assert.doesNotMatch(mdHtml, /Mermaid plugin not available/);
    assert.ok(mdHtml.length > 0);
  });

  it("handles per-tab clientId, ui_command SSE navigation + ACK, ui/context pushes, and session_moved SSE rebinding", async () => {
    class MockEventSource {
      static instances: MockEventSource[] = [];
      url: string;
      closed = false;
      listeners = new Map<string, Array<(ev: { data: string }) => void>>();
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        MockEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, payload: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data: JSON.stringify(payload) });
        }
      }
      close() {
        this.closed = true;
      }
    }

    let currentView: PluginBridgeMod.UiViewSnapshot = {
      route: {
        kind: "run",
        path: "#/runs/run_42",
        label: "matmul-cpu · run_42",
        runId: "run_42",
        campaignId: "cmp_matmul",
        campaignName: "matmul-cpu",
      },
      run: {
        runId: "run_42",
        campaignId: "cmp_matmul",
        campaignName: "matmul-cpu",
        mode: "hill_climb",
        status: "running",
        activeTab: "summary",
        availableTabs: ["summary", "live", "attempts", "results", "journal"],
        inspectorOpen: false,
        inspectorTab: "trace",
        availableInspectorTabs: ["trace", "diff", "queue", "steer"],
      },
      updatedAtMs: 1000,
    };
    const dispatchedCommands: PluginBridgeMod.UiNavigationCommand[] = [];
    const { rt, pluginCalls } = makeMockRuntime({
      getUiView: () => currentView,
      dispatchUiNavigation: (cmd) => {
        dispatchedCommands.push(cmd);
        if (cmd.kind === "run.select_tab") {
          currentView = {
            ...currentView,
            run: currentView.run ? { ...currentView.run, activeTab: cmd.tab } : undefined,
            updatedAtMs: 2000,
          };
          return { ok: true, view: currentView };
        }
        return { ok: false, error: "Unsupported in mock", view: currentView };
      },
      sessionGetHandler: (sid) => ({
        id: sid,
        title: sid === "sess_compacted" ? "Compacted thread" : "Morning check",
        updatedAt: "2026-01-01T00:00:00.000Z",
        current: true,
        ...(sid === "sess_compacted" ? { compactedFrom: "sess_1" } : {}),
        turns: [],
      }),
    });

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    Object.defineProperty(globalThis, "EventSource", {
      value: MockEventSource,
      configurable: true,
      writable: true,
    });

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();

      // 1. SSE connects with sessionId AND per-tab clientId
      assert.ok(store.clientId.startsWith("tab_"));
      assert.equal(MockEventSource.instances.length, 1);
      const firstEs = MockEventSource.instances[0];
      assert.ok(firstEs);
      const url = new URL(firstEs.url, "http://127.0.0.1:8800");
      assert.equal(url.pathname, "/v1/plugins/thermy/stream");
      assert.equal(url.searchParams.get("sessionId"), "sess_1");
      assert.equal(url.searchParams.get("clientId"), store.clientId);

      // 2. ui/context push posts { clientId, view } and deduplicates identical view
      const pushed1 = await store.pushUiContextNow();
      assert.equal(pushed1, true);
      const pushed2 = await store.pushUiContextNow();
      assert.equal(pushed2, false, "identical view snapshot should be deduplicated");
      const ctxCalls = pluginCalls.filter((c) => c.actionName === "thermy.ui_context");
      assert.equal(ctxCalls.length, 1);
      assert.deepEqual(ctxCalls[0]?.rawBody, { clientId: store.clientId, view: currentView });

      // 3. ui_command for another clientId is ignored
      firstEs.emit("ui_command", {
        commandId: "cmd_other_tab",
        clientId: "tab_other",
        command: { kind: "run.select_tab", tab: "attempts" },
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(dispatchedCommands.length, 0);

      // 4. ui_command for this clientId dispatches rt.dispatchUiNavigation and POSTs command-result
      firstEs.emit("ui_command", {
        commandId: "cmd_1",
        clientId: store.clientId,
        command: { kind: "run.select_tab", tab: "attempts" },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(dispatchedCommands, [{ kind: "run.select_tab", tab: "attempts" }]);
      const cmdResults = pluginCalls.filter((c) => c.actionName === "thermy.ui_command_result");
      assert.equal(cmdResults.length, 1);
      const cmdResultBody = cmdResults[0]?.rawBody as Record<string, unknown>;
      assert.equal(cmdResultBody.commandId, "cmd_1");
      assert.equal(cmdResultBody.clientId, store.clientId);
      assert.equal(cmdResultBody.ok, true);
      assert.equal(
        (cmdResultBody.view as PluginBridgeMod.UiViewSnapshot)?.run?.activeTab,
        "attempts",
      );

      // 5. session_moved SSE rebinds activeSessionId, marks compaction, reloads new session, and reconnects SSE
      firstEs.emit("session_moved", {
        fromSessionId: "sess_1",
        toSessionId: "sess_compacted",
        scopeKind: "general",
        reason: "idle_compact",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(store.getState().activeSessionId, "sess_compacted");
      assert.ok((store.getState().compactedSessionIds as Record<string, unknown>).sess_compacted);
      assert.equal(firstEs.closed, true, "previous SSE stream must close on session_moved");
      const secondEs = MockEventSource.instances[1];
      assert.ok(secondEs, "new SSE stream must connect to toSessionId");
      const url2 = new URL(secondEs.url, "http://127.0.0.1:8800");
      assert.equal(url2.searchParams.get("sessionId"), "sess_compacted");
      assert.equal(url2.searchParams.get("clientId"), store.clientId);
      assert.ok(
        pluginCalls.some(
          (c) =>
            c.actionName === "thermy.session_get" &&
            (c.body as { sessionId?: string })?.sessionId === "sess_compacted",
        ),
        "session_moved must load the new compacted session detail",
      );

      // 6. session_moved on a campaign overlaySessionId rebinds overlaySessionId without touching activeSessionId
      store.update({
        overlayScopeKind: "campaign",
        overlayScopeId: "cmp_matmul",
        overlaySessionId: "sess_camp_1",
      });
      secondEs.emit("session_moved", {
        fromSessionId: "sess_camp_1",
        toSessionId: "sess_camp_2",
        scopeKind: "campaign",
        scopeId: "cmp_matmul",
        reason: "compact",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(store.getState().overlaySessionId, "sess_camp_2");
      assert.equal(
        store.getState().activeSessionId,
        "sess_compacted",
        "campaign session_moved must not alter Workbench activeSessionId",
      );
      assert.ok((store.getState().compactedSessionIds as Record<string, unknown>).sess_camp_2);
    } finally {
      store.dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("isolates per-campaign overlaySessionId, creates 0 sessions on browse, pins during streaming, and passes slash commands + view/scope/clientId on send", async () => {
    const viewSnap: PluginBridgeMod.UiViewSnapshot = {
      route: {
        kind: "run",
        path: "#/runs/run_a",
        label: "camp-alpha · run_a",
        runId: "run_a",
        campaignId: "cmp_alpha",
        campaignName: "camp-alpha",
      },
      run: {
        runId: "run_a",
        campaignId: "cmp_alpha",
        campaignName: "camp-alpha",
        mode: "goal",
        status: "running",
        activeTab: "attempts",
        availableTabs: ["summary", "live", "attempts", "results", "journal"],
        inspectorOpen: true,
        inspectorTab: "diff",
        availableInspectorTabs: ["trace", "diff", "queue", "steer"],
        selectedAttemptId: "att_7",
      },
      updatedAtMs: 500,
    };

    const { rt, pluginCalls } = makeMockRuntime({
      getUiView: () => viewSnap,
      sessionsListHandler: (raw) => {
        if (raw?.scopeKind === "campaign" && raw.scopeId === "cmp_alpha") {
          return [
            {
              id: "sess_camp_alpha",
              title: "camp-alpha",
              updatedAt: "2026-01-01T00:00:00.000Z",
              current: true,
              scopeKind: "campaign",
              scopeId: "cmp_alpha",
              turnCount: 1,
            },
          ];
        }
        if (raw?.scopeKind === "campaign" && raw.scopeId === "cmp_beta") {
          return [];
        }
        if (raw?.scopeKind === "page" && raw.scopeId === "compute") {
          return [];
        }
        if (raw?.scopeKind === "page" && raw.scopeId === "knowledge") {
          return [
            {
              id: "sess_page_knowledge",
              title: "Knowledge",
              updatedAt: "2026-01-01T00:00:00.000Z",
              current: true,
              scopeKind: "page",
              scopeId: "knowledge",
              turnCount: 2,
            },
          ];
        }
        return [
          {
            id: "sess_1",
            title: "Morning check",
            updatedAt: "2026-01-01T00:00:00.000Z",
            current: true,
            scopeKind: "general",
            turnCount: 1,
          },
        ];
      },
      sendHandler: (raw) => {
        if (raw?.scopeKind === "campaign" && raw.scopeId === "cmp_beta" && !raw.sessionId) {
          return { sessionId: "sess_camp_beta_lazy", messageId: "msg_lazy", handled: true };
        }
        if (raw?.scopeKind === "page" && raw.scopeId === "compute" && !raw.sessionId) {
          return {
            sessionId: "sess_page_compute_lazy",
            messageId: "msg_compute_lazy",
            handled: true,
          };
        }
        if (typeof raw?.text === "string" && raw.text.startsWith("/compact")) {
          return {
            sessionId: "sess_camp_alpha_v2",
            movedFromSessionId: "sess_camp_alpha",
            messageId: "msg_compact",
            handled: true,
          };
        }
        return {
          sessionId: (raw?.sessionId as string) || "sess_1",
          messageId: "msg_ok",
          handled: true,
        };
      },
    });

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();
      assert.equal(store.getState().activeSessionId, "sess_1");

      // 1. resolveOverlayScope maps campaign vs general routes
      const scopeA = ThermyUiClient.resolveOverlayScope(
        {
          kind: "run",
          hash: "#/runs/run_a",
          label: "camp-alpha · run_a",
          runId: "run_a",
          campaignId: "cmp_alpha",
          campaignName: "camp-alpha",
        },
        viewSnap,
      );
      assert.equal(scopeA.scopeKind, "campaign");
      assert.equal(scopeA.scopeId, "cmp_alpha");
      assert.equal(scopeA.label, "camp-alpha");

      const scopeCompute = ThermyUiClient.resolveOverlayScope({
        kind: "compute",
        hash: "#/compute",
        label: "Compute",
      });
      assert.equal(scopeCompute.scopeKind, "page");
      assert.equal(scopeCompute.scopeId, "compute");
      assert.equal(scopeCompute.label, "Compute");

      const scopeMachine = ThermyUiClient.resolveOverlayScope({
        kind: "machine",
        hash: "#/compute/m_gpu1",
        label: "gpu-box-1",
        machineId: "m_gpu1",
      });
      assert.equal(scopeMachine.scopeKind, "page");
      assert.equal(scopeMachine.scopeId, "machine:m_gpu1");
      assert.equal(scopeMachine.label, "gpu-box-1");

      const scopeSetup = ThermyUiClient.resolveOverlayScope({
        kind: "setup",
        hash: "#/setup/providers",
        label: "Setup › providers",
        setupSection: "providers",
      });
      assert.equal(scopeSetup.scopeKind, "page");
      assert.equal(scopeSetup.scopeId, "setup");

      const scopeDashboards = ThermyUiClient.resolveOverlayScope({
        kind: "plugin",
        hash: "#/plugins/dashboards",
        label: "Dashboards",
        pluginId: "dashboards",
      });
      assert.equal(scopeDashboards.scopeKind, "page");
      assert.equal(scopeDashboards.scopeId, "plugin:dashboards");

      const scopeHome = ThermyUiClient.resolveOverlayScope({
        kind: "home",
        hash: "#/",
        label: "Home",
      });
      assert.equal(scopeHome.scopeKind, "general");
      assert.equal(scopeHome.scopeId, "");

      const scopeThermyWorkbench = ThermyUiClient.resolveOverlayScope({
        kind: "plugin",
        hash: "#/plugins/thermy",
        label: "Thermy",
        pluginId: "thermy",
      });
      assert.equal(scopeThermyWorkbench.scopeKind, "general");
      assert.equal(scopeThermyWorkbench.scopeId, "");

      // 1b. Opening ⌘J on Compute opens an isolated empty page:compute thread — NOT main chat sess_1!
      await store.syncOverlayScope(scopeCompute);
      assert.equal(store.getState().overlayScopeKind, "page");
      assert.equal(store.getState().overlayScopeId, "compute");
      assert.equal(store.getState().overlaySessionId, "");
      assert.equal(
        store.getState().activeSessionId,
        "sess_1",
        "Opening ⌘J on Compute must keep main chat sess_1 untouched",
      );

      await store.sendMessage("Why is gpu-box-1 offline?", {
        target: "overlay",
        scopeKind: "page",
        scopeId: "compute",
        routeContext: {
          kind: "compute",
          hash: "#/compute",
          label: "Compute",
          surface: "corner",
        },
      });
      assert.equal(store.getState().overlaySessionId, "sess_page_compute_lazy");
      assert.equal(store.getState().activeSessionId, "sess_1");
      const lastComputeSend = pluginCalls.filter((c) => c.actionName === "thermy.send").at(-1);
      assert.equal((lastComputeSend?.rawBody as Record<string, unknown>)?.scopeKind, "page");
      assert.equal((lastComputeSend?.rawBody as Record<string, unknown>)?.scopeId, "compute");
      assert.equal((lastComputeSend?.rawBody as Record<string, unknown>)?.sessionId, undefined);

      // Switching to Knowledge loads Knowledge's own dedicated page thread
      const scopeKnowledge = ThermyUiClient.resolveOverlayScope({
        kind: "knowledge",
        hash: "#/knowledge",
        label: "Knowledge",
      });
      await store.syncOverlayScope(scopeKnowledge);
      assert.equal(store.getState().overlayScopeKind, "page");
      assert.equal(store.getState().overlayScopeId, "knowledge");
      assert.equal(store.getState().overlaySessionId, "sess_page_knowledge");

      // 2. Syncing Campaign A loads overlaySessionId without touching Workbench activeSessionId
      await store.syncOverlayScope(scopeA);
      assert.equal(store.getState().overlaySessionId, "sess_camp_alpha");
      assert.equal(
        store.getState().activeSessionId,
        "sess_1",
        "Workbench activeSessionId must stay untouched",
      );

      // 3. Streaming-turn pin: while streaming on Campaign A, navigating to Campaign B pins overlaySessionId
      store.update({ streamingSessionId: "sess_camp_alpha" });
      const scopeB = ThermyUiClient.resolveOverlayScope({
        kind: "run",
        hash: "#/runs/run_b",
        label: "camp-beta · run_b",
        runId: "run_b",
        campaignId: "cmp_beta",
        campaignName: "camp-beta",
      });
      const pinRes = await store.syncOverlayScope(scopeB);
      assert.equal(pinRes.pinned, true);
      assert.equal(store.getState().overlaySessionId, "sess_camp_alpha");
      assert.equal(
        (store.getState().pendingOverlayScope as { scopeId?: string } | null)?.scopeId,
        "cmp_beta",
      );

      // 4. Applying pending switch loads Campaign B's empty virtual thread (0 new_session calls created!)
      const newSessionCountBefore = pluginCalls.filter(
        (c) => c.actionName === "thermy.new_session",
      ).length;
      store.update({ streamingSessionId: "" });
      await store.applyPendingOverlayScope();
      assert.equal(store.getState().overlaySessionId, "");
      assert.equal(store.getState().overlayScopeId, "cmp_beta");
      assert.equal(store.getState().pendingOverlayScope, null);
      assert.equal(
        pluginCalls.filter((c) => c.actionName === "thermy.new_session").length,
        newSessionCountBefore,
        "browsing an empty campaign must create 0 sessions",
      );

      // 5. First send in empty Campaign B overlay passes scopeKind/scopeId/clientId/routeContext.view and binds lazy session
      await store.sendMessage("Inspect latest diff", {
        target: "overlay",
        scopeKind: "campaign",
        scopeId: "cmp_beta",
        routeContext: {
          hash: "#/runs/run_b",
          label: "camp-beta · run_b",
          surface: "corner",
          runId: "run_b",
          campaignId: "cmp_beta",
        },
      });
      assert.equal(store.getState().overlaySessionId, "sess_camp_beta_lazy");
      assert.equal(store.getState().activeSessionId, "sess_1");
      const sendB = pluginCalls.filter((c) => c.actionName === "thermy.send").at(-1);
      const rawSendB = sendB?.rawBody as Record<string, unknown>;
      assert.equal(rawSendB.scopeKind, "campaign");
      assert.equal(rawSendB.scopeId, "cmp_beta");
      assert.equal(rawSendB.clientId, store.clientId);
      assert.deepEqual((rawSendB.routeContext as Record<string, unknown>)?.view, viewSnap);

      // 6. Slash commands (/compact, /fresh <args>, /<skill>) flow straight to thermy.send (NOT intercepted client-side)
      await store.sendMessage("/fresh start over on latency", {
        target: "overlay",
        sessionId: "sess_camp_alpha",
        scopeKind: "campaign",
        scopeId: "cmp_alpha",
      });
      await store.sendMessage("/compact keep frontier table", {
        target: "overlay",
        sessionId: "sess_camp_alpha",
        scopeKind: "campaign",
        scopeId: "cmp_alpha",
      });
      await store.sendMessage("/campaign-setup help draft goal run", {
        target: "overlay",
        sessionId: "sess_camp_alpha_v2",
        scopeKind: "campaign",
        scopeId: "cmp_alpha",
      });
      const sentTexts = pluginCalls
        .filter((c) => c.actionName === "thermy.send")
        .map((c) => (c.rawBody as { text?: string })?.text);
      assert.ok(sentTexts.includes("/fresh start over on latency"));
      assert.ok(sentTexts.includes("/compact keep frontier table"));
      assert.ok(sentTexts.includes("/campaign-setup help draft goal run"));
      assert.equal(
        pluginCalls.filter((c) => c.actionName === "thermy.new_session").length,
        newSessionCountBefore,
        "client must pass /fresh straight to thermy.send rather than dropping args via new_session",
      );
      assert.equal(store.getState().overlaySessionId, "sess_camp_alpha_v2");
      assert.ok(
        (store.getState().compactedSessionIds as Record<string, unknown>).sess_camp_alpha_v2,
      );
    } finally {
      store.dispose();
    }
  });

  it("renders Option A trimmed Setup › Thermy Soul Fold + Compaction Group (ZERO 3rd model picker), Corner Fresh thread button, and docs/screen_navigate tool labels", async () => {
    // 1. Verify new friendly tool labels work for both bare & thermite_-prefixed names in Magnesium TraceSteps
    for (const [name, expectedDone] of [
      ["docs_search", "Searched Thermite docs"],
      ["thermite_docs_search", "Searched Thermite docs"],
      ["docs_read", "Read Thermite docs"],
      ["thermite_docs_read", "Read Thermite docs"],
      ["screen_navigate", "Switched view"],
      ["thermite_screen_navigate", "Switched view"],
    ] as const) {
      const label = ThermyUiClient.lookupThermyToolLabel(name);
      assert.ok(label, `expected tool label for ${name}`);
      assert.equal(label.done, expectedDone);
      assert.equal(ThermyUiClient.THERMY_TOOL_LABELS[name]?.done, expectedDone);
    }

    const TraceSteps = mgChat.TraceSteps as React.ComponentType<{
      steps: unknown[];
      toolLabels: unknown;
    }>;
    const navStepsHtml = renderToStaticMarkup(
      createElement(TraceSteps, {
        steps: [
          ThermyUiClient.normalizeTraceStep({
            type: "tool",
            id: "c_docs",
            name: "thermite_docs_search",
            input: { query: "Tier 3 judge epoch" },
            output: '{"hits":[]}',
            done: true,
          }),
          ThermyUiClient.normalizeTraceStep({
            type: "tool",
            id: "c_nav",
            name: "thermite_screen_navigate",
            input: { kind: "run.select_tab", tab: "attempts" },
            output: '{"ok":true}',
            done: true,
          }),
        ],
        toolLabels: ThermyUiClient.THERMY_TOOL_LABELS,
      }),
    );
    assert.match(navStepsHtml, /Searched Thermite docs/);
    assert.match(navStepsHtml, /Switched view/);

    // 2. Render Corner popover + Setup › Thermy › General (Option A trimmed) with default & customized Soul
    const defaultCase = makeMockRuntime({
      configOverride: {
        soulOverride: null,
        defaultSoul: "Default Thermy Soul text",
        effectiveSoulSource: "default",
        idleCompactMinutes: 30,
        idleCompactTokens: 30000,
      },
    });
    const disposeDefault = ThermyUiClient.registerThermyUi(defaultCase.rt, {
      eagerBootstrap: true,
    });
    try {
      await new Promise((r) => setTimeout(r, 25));

      // Corner header includes quiet "Start fresh thread" icon button
      const cornerSlot = defaultCase.slots.get("thermy-corner");
      assert.ok(cornerSlot);
      const cornerHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          cornerSlot.render({
            client: MOCK_CLIENT,
            pluginId: "thermy-corner",
            cornerOpen: true,
            onCornerOpenChange: () => {},
            routeContext: {
              kind: "run",
              hash: "#/runs/run_42",
              label: "matmul-cpu · run_42",
              runId: "run_42",
              campaignId: "cmp_matmul",
              campaignName: "matmul-cpu",
            },
          }),
        ),
      );
      assert.match(cornerHtml, /data-testid="thermy-corner-fresh-thread"/);
      assert.match(cornerHtml, /aria-label="Start fresh thread"/);
      assert.match(cornerHtml, /matmul-cpu/);

      // Setup › Thermy › General renders collapsed Soul <M.Fold> + Compaction Idle timeout & Min tokens ONLY
      const setupSlot = defaultCase.slots.get("thermy");
      assert.ok(setupSlot);
      const setupHtml = renderToStaticMarkup(
        createElement("div", null, setupSlot.render({ client: MOCK_CLIENT, pluginId: "thermy" })),
      );
      assert.match(setupHtml, /<details[^>]*>[\s\S]*Thermy Soul/);
      assert.doesNotMatch(
        setupHtml,
        /<details[^>]*\bopen\b[^>]*>[\s\S]*Thermy Soul/,
        "Thermy Soul <M.Fold> must start collapsed by default",
      );
      assert.match(setupHtml, /id="thermy-soul-override"/);
      assert.match(setupHtml, /Default Thermy Soul text/);
      assert.match(setupHtml, /Reset to default/);
      assert.match(setupHtml, /data-testid="thermy-compaction-group"/);
      assert.match(setupHtml, /Idle timeout \(min\)/);
      assert.match(setupHtml, /id="thermy-idle-compact-minutes"/);
      assert.match(setupHtml, /Min tokens/);
      assert.match(setupHtml, /id="thermy-idle-compact-tokens"/);
      // Gate 5 Decision #1: ZERO 3rd provider/model picker in Compaction UI!
      assert.doesNotMatch(
        setupHtml,
        /compactProvider|compactModel|Compaction model|Compaction provider/i,
        "Gate 5 Decision #1: Compaction UI must NOT render a 3rd provider/model picker",
      );
    } finally {
      disposeDefault();
    }

    // 3. Custom Soul override & external_plugin badges render quietly in Setup › Thermy › General
    for (const [source, expectedBadge] of [
      ["override", "Custom override"],
      ["external_plugin", "External plugin"],
    ] as const) {
      const customCase = makeMockRuntime({
        configOverride: {
          soulOverride: source === "override" ? "Be terse and numeric." : null,
          defaultSoul: "Default Thermy Soul text",
          effectiveSoulSource: source,
          idleCompactMinutes: 45,
          idleCompactTokens: 25000,
        },
      });
      const disposeCustom = ThermyUiClient.registerThermyUi(customCase.rt, {
        eagerBootstrap: true,
      });
      try {
        await new Promise((r) => setTimeout(r, 25));
        const setupSlot = customCase.slots.get("thermy");
        assert.ok(setupSlot);
        const html = renderToStaticMarkup(
          createElement("div", null, setupSlot.render({ client: MOCK_CLIENT, pluginId: "thermy" })),
        );
        assert.match(html, new RegExp(expectedBadge));
        assert.match(html, /value="45"/);
        assert.match(html, /value="25000"/);
      } finally {
        disposeCustom();
      }
    }

    // 4. Static invariants on client.mjs for new features
    const clientSrc = readFileSync(
      resolve(UI_ROOT, "../control/src/plugins/thermy/ui/client.mjs"),
      "utf8",
    );
    assert.match(clientSrc, /"session_moved"/);
    assert.match(clientSrc, /"ui_command"/);
    assert.match(clientSrc, /dispatchUiNavigation/);
    assert.match(clientSrc, /subscribeUiView/);
    assert.match(clientSrc, /\/v1\/plugins\/thermy\/ui\/context/);
    assert.match(clientSrc, /\/v1\/plugins\/thermy\/ui\/command-result/);
    assert.match(clientSrc, /overlaySessionId/);
    assert.match(clientSrc, /pendingOverlayScope/);
    assert.match(clientSrc, /"\/compact"/);
    assert.match(clientSrc, /"\/fresh"/);
    assert.match(clientSrc, /"\/clear"/);
    assert.match(clientSrc, /"\/new"/);
    assert.match(clientSrc, /"\/stop"/);
    assert.match(clientSrc, /ArrowDown/);
    assert.match(clientSrc, /ArrowUp/);
    assert.doesNotMatch(
      clientSrc,
      /compactProvider|compactModel/,
      "Decision #1: compactProvider/compactModel stay API/CLI-only, never rendered in client.mjs",
    );
    assert.doesNotMatch(
      clientSrc,
      /Minimum estimated tokens before idle compaction triggers\. Default 30000; set 0 to disable/,
      "Min tokens must match fxbot-sdk 1000..1000000 (never claim 0 disables)",
    );
  });

  it("handles resolveAsk overlay reload, async fxbot streamingSessionId retention, cold run:<id> matching, clean /clear & /fresh notices, and Home slash commands", async () => {
    const loadedSessionIds: string[] = [];
    let asyncRaceSessionTurns: Array<Record<string, unknown>> = [];

    const { rt, pluginCalls } = makeMockRuntime({
      sessionsListHandler: (rawBody) => {
        const scopeKind = (rawBody as { scopeKind?: string } | undefined)?.scopeKind;
        if (scopeKind === "campaign") {
          return [
            {
              id: "sess_canon_camp",
              title: "Canonical Camp",
              updatedAt: "2026-12-23T00:00:00Z",
              current: true,
              scopeKind: "campaign",
              scopeId: "cmp_canonical_1",
              runId: "run_deep_1",
              turnCount: 2,
            },
          ];
        }
        return [];
      },
      sessionGetHandler: (sid) => {
        loadedSessionIds.push(sid);
        return {
          id: sid,
          title: "Session",
          updatedAt: "2026-12-23T00:00:00Z",
          current: true,
          turns: sid === "sess_async_fxbot" ? asyncRaceSessionTurns : [],
        };
      },
      sendHandler: (rawBody) => {
        const text = String((rawBody as { text?: string } | undefined)?.text ?? "");
        if (text.startsWith("/clear")) {
          return {
            sessionId: "sess_cleared_2",
            messageId: "msg_clr",
            handled: true,
            movedFromSessionId: "sess_1",
          };
        }
        return { sessionId: "sess_async_fxbot", messageId: "msg_async_1" };
      },
    });

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      // 1. Cold deep-link with scopeId = "run:run_deep_1" matches canonicalized session via runId
      const coldScope = ThermyUiClient.resolveOverlayScope({
        kind: "run",
        hash: "#/runs/run_deep_1",
        label: "run_deep_1",
        runId: "run_deep_1",
      });
      assert.equal(coldScope.scopeId, "run:run_deep_1");
      await store.syncOverlayScope(coldScope);
      assert.equal(
        store.getState().overlaySessionId,
        "sess_canon_camp",
        "cold deep-link must match canonicalized campaign session via runId",
      );

      // 2. Async fxbot send where GET /sessions/:id races ahead of turn_start (turns: [])
      // MUST preserve streamingSessionId AND optimistic turn instead of clearing Stop / overlay pin
      asyncRaceSessionTurns = [];
      await store.sendMessage("Analyze frontier variance", { target: "workbench" });
      assert.equal(
        store.getState().streamingSessionId,
        "sess_async_fxbot",
        "streamingSessionId must remain set when loadSession races ahead of async fxbot turn_start",
      );
      const asyncDetail = (
        store.getState().sessionDetails as Record<string, { turns?: Array<{ id: string }> }>
      ).sess_async_fxbot;
      assert.ok(
        asyncDetail?.turns?.some((t) => t.id === "msg_async_1"),
        "optimistic turn must be preserved when loadSession returns [] before turn_start",
      );

      // 3. resolveAsk reloads BOTH activeSessionId and overlaySessionId (and ask.sessionId)
      loadedSessionIds.length = 0;
      store.update({
        activeSessionId: "sess_wb_active",
        overlaySessionId: "sess_overlay_active",
        permissions: {
          mode: "ask",
          asks: [
            {
              id: "ask_ov_1",
              sessionId: "sess_overlay_active",
              tool: "thermite_runs_pause",
              input: {},
              state: "open",
            },
          ],
          rules: [],
        },
      });
      await store.resolveAsk("ask_ov_1", "once");
      assert.ok(loadedSessionIds.includes("sess_wb_active"));
      assert.ok(
        loadedSessionIds.includes("sess_overlay_active"),
        "resolveAsk must reload overlaySessionId too",
      );

      // 4. Clean /clear must NOT stamp compactedSessionIds
      await store.sendMessage("/clear", { target: "workbench", sessionId: "sess_1" });
      const compactedMap = store.getState().compactedSessionIds as Record<string, unknown>;
      assert.equal(
        compactedMap.sess_cleared_2,
        undefined,
        "/clear must not mark session as compacted",
      );
      assert.ok(
        pluginCalls.some(
          (c) =>
            c.actionName === "thermy.send" && (c.rawBody as { text?: string })?.text === "/clear",
        ),
      );
    } finally {
      store.dispose();
    }
  });

  it("intercepts internal /pages/<id> & library:<id> links, extracts saved page cards, and loads pages in-app", async () => {
    // 1. parseThermyInternalLink covers relative, hash, library:, same-origin, and internal routes while rejecting external/unsafe links
    assert.deepEqual(ThermyUiClient.parseThermyInternalLink("/pages/abc123def456"), {
      kind: "page",
      id: "abc123def456",
    });
    assert.deepEqual(ThermyUiClient.parseThermyInternalLink("/pages/abc123def456?version=2"), {
      kind: "page",
      id: "abc123def456",
      version: 2,
    });
    assert.deepEqual(ThermyUiClient.parseThermyInternalLink("#/pages/abc123def456"), {
      kind: "page",
      id: "abc123def456",
    });
    assert.deepEqual(ThermyUiClient.parseThermyInternalLink("library:abc123def456"), {
      kind: "page",
      id: "abc123def456",
    });
    assert.deepEqual(
      ThermyUiClient.parseThermyInternalLink(
        "https://lab.example.com/pages/abc123def456?v=3",
        "https://lab.example.com",
      ),
      { kind: "page", id: "abc123def456", version: 3 },
    );
    assert.equal(
      ThermyUiClient.parseThermyInternalLink(
        "https://evil.example.com/pages/abc123def456",
        "https://lab.example.com",
      ),
      null,
    );
    assert.deepEqual(ThermyUiClient.parseThermyInternalLink("/runs/run_42?tab=results"), {
      kind: "route",
      hash: "#/runs/run_42?tab=results",
    });
    assert.equal(ThermyUiClient.parseThermyInternalLink("https://example.com"), null);
    assert.equal(ThermyUiClient.parseThermyInternalLink("//evil.example/pages/abc"), null);
    assert.equal(ThermyUiClient.parseThermyInternalLink("/api/pages/abc"), null);
    assert.equal(ThermyUiClient.parseThermyInternalLink("javascript:alert(1)"), null);

    // 2. normalizeThermyMarkdownLinks rewrites library images & page links outside code blocks only
    const normalized = ThermyUiClient.normalizeThermyMarkdownLinks(
      [
        "See [Report](library:abc123def456) and ![Plot](library:img999).",
        "Also [Same Host](https://lab.example.com/pages/xyz789) and [Run](#/runs/run_1).",
        "```md",
        "[Code](library:untouched123)",
        "```",
        "Inline `[Raw](library:untouched456)` stays verbatim.",
      ].join("\n"),
      "https://lab.example.com",
    );
    assert.match(normalized, /\[Report\]\(\/pages\/abc123def456\)/);
    assert.match(normalized, /!\[Plot\]\(\/v1\/plugins\/thermy\/library\/img999\)/);
    assert.match(normalized, /\[Same Host\]\(\/pages\/xyz789\)/);
    assert.match(normalized, /\[Run\]\(\/runs\/run_1\)/);
    assert.match(normalized, /\[Code\]\(library:untouched123\)/);
    assert.match(normalized, /`\[Raw\]\(library:untouched456\)`/);

    // 3. extractSavedPagesFromSteps parses pages_write / pages_edit / pages_html and dedupes to newest version
    const extracted = ThermyUiClient.extractSavedPagesFromSteps([
      {
        type: "tool",
        id: "t1",
        name: "pages_write",
        done: true,
        output:
          'Saved "V100 \\"Flash\\" Analysis" as library:pg111222333, version 1. The owner sees a card here that opens it.',
      },
      {
        type: "tool",
        id: "t2",
        name: "pages_edit",
        done: true,
        output:
          'Saved "V100 \\"Flash\\" Analysis" as library:pg111222333, version 2. The owner sees a card here.',
      },
      {
        type: "tool",
        id: "t3",
        name: "pages_html",
        done: true,
        output: 'Saved "Live Chart" as library:ht999888777, version 1. The owner sees a card here.',
      },
      {
        type: "tool",
        id: "t4",
        name: "pages_write",
        done: true,
        error: true,
        output: 'Saved "Broken" as library:bad000, version 1.',
      },
    ]);
    assert.deepEqual(extracted, [
      { id: "pg111222333", title: 'V100 "Flash" Analysis', version: 2, isHtml: false },
      { id: "ht999888777", title: "Live Chart", version: 1, isHtml: true },
    ]);

    // 4. findMarkdownTaskLines ignores fenced code blocks
    assert.deepEqual(
      ThermyUiClient.findMarkdownTaskLines(
        "# Tasks\n- [ ] One\n```\n- [ ] Not a task\n```\n1. [x] Two\n",
      ),
      [1, 5],
    );
    assert.equal(
      ThermyUiClient.isLikelyPageLibraryItem({ name: "report.md", type: "text/markdown" }),
      true,
    );
    assert.equal(
      ThermyUiClient.isLikelyPageLibraryItem({ name: "plot.png", type: "image/png" }),
      false,
    );

    // 5. Real Magnesium Markdown + Workbench rendering: internal /pages/<id> renders as <a href="/pages/...">
    //    (NOT Streamdown's external-link <button>) AND turns with pages_write render clickable Page Cards.
    const pluginCalls: RecordedPluginCall[] = [];
    const tabs: Array<{ id: string; render: (ctx: unknown) => React.ReactElement }> = [];
    const rt = {
      React,
      ReactDOM,
      magnesium: {
        parts: mgParts,
        primitives: mgPrimitives,
        loadChat: async () => mgChat,
      },
      brand: { Thermy: thermyBrand },
      client: {
        call: async () => ({ providers: [] }),
        callPlugin: async (method: string, path: string, body?: unknown) => {
          const checked = validateThermyPluginRequest(method, path, body);
          pluginCalls.push({
            method,
            path,
            body: checked.parsedInput,
            rawBody: body,
            actionName: checked.actionName,
          });
          if (checked.actionName === "thermy.pages_get") {
            const id = (checked.parsedInput as { id: string }).id;
            return {
              page: {
                id,
                title: "Benchmark Findings",
                type: id === "ht999888777" ? "text/html" : "text/markdown",
                text: id === "ht999888777" ? "<h1>Chart</h1>" : "# Findings\n\n- [ ] Check p95",
                n: 2,
                at: "2026-12-24T05:00:00.000Z",
                versions: [
                  { n: 2, title: "Benchmark Findings", at: "2026-12-24T05:00:00.000Z" },
                  { n: 1, title: "Benchmark Findings", at: "2026-12-24T04:00:00.000Z" },
                ],
                source: "pages",
              },
            };
          }
          if (checked.actionName === "thermy.pages_data") {
            return { data: null, at: null, waiting: true };
          }
          if (checked.actionName === "thermy.pages_allow") return { ok: true };
          if (checked.actionName === "thermy.pages_tick") return { n: 3 };
          if (checked.actionName === "thermy.pages_restore") return { ok: true };
          if (checked.actionName === "thermy.pages_say") return { ok: true };
          return {};
        },
      },
      registerTab: (spec: { id: string; render: (ctx: unknown) => React.ReactElement }) => {
        tabs.push(spec);
        return () => {};
      },
      registerSlot: () => () => {},
    };

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      const mdPage = (await store.openPage("pg111222333")) as { id: string; title: string };
      assert.equal(mdPage.id, "pg111222333");
      assert.equal(store.getState().openPageId, "pg111222333");
      assert.equal(store.getState().pageLoading, false);

      await store.tickPageTask("pg111222333", { n: 2, line: 2, done: true });
      await store.restorePageVersion("pg111222333", 1);

      await store.openPage("ht999888777");
      assert.equal(store.getState().pageDataWaiting, true);
      await store.allowPageData("ht999888777", 2);
      await store.sayFromPage("ht999888777", "Summarize this chart");

      store.closePage();
      assert.equal(store.getState().openPageId, "");
      assert.equal(store.getState().pageDetail, null);
      assert.ok(pluginCalls.some((c) => c.actionName === "thermy.pages_get"));
      assert.ok(pluginCalls.some((c) => c.actionName === "thermy.pages_tick"));
      assert.ok(pluginCalls.some((c) => c.actionName === "thermy.pages_restore"));
      assert.ok(pluginCalls.some((c) => c.actionName === "thermy.pages_allow"));
      assert.ok(pluginCalls.some((c) => c.actionName === "thermy.pages_say"));
    } finally {
      store.dispose();
    }

    // Verify MarkdownLink renders internal /pages/<id> as <a href="/pages/..."> when rendered via chatMod.Markdown
    const Markdown = mgChat.Markdown as React.ComponentType<Record<string, unknown>>;
    const renderedLinkHtml = renderToStaticMarkup(
      createElement(
        Markdown,
        { mode: "static", onInternalLink: () => {} },
        ThermyUiClient.normalizeThermyMarkdownLinks(
          "Read [Benchmark Findings](/pages/pg111222333)",
        ),
      ),
    );
    assert.match(renderedLinkHtml, /<a href="\/pages\/pg111222333"[^>]*>Benchmark Findings<\/a>/);
    assert.doesNotMatch(renderedLinkHtml, /<button[^>]*>Benchmark Findings<\/button>/);

    // Verify Workbench renders BOTH the inline Page Card AND internal <a href="/pages/..."> link for a turn that wrote a page
    const wbCase = makeMockRuntime({
      sessionGetHandler: (sid: string) => ({
        id: sid,
        title: "Page Session",
        updatedAt: "2026-12-24T05:00:00.000Z",
        current: true,
        turns: [
          {
            id: "turn_page_1",
            userText: "Write up a benchmark report",
            steps: [
              {
                type: "tool",
                id: "tool_pg_1",
                name: "pages_write",
                done: true,
                output:
                  'Saved "Benchmark Findings" as library:pg111222333, version 2. The owner sees a card here that opens it.',
              },
            ],
            reply: "I wrote [Benchmark Findings](/pages/pg111222333) covering the p95 regression.",
            done: true,
          },
        ],
      }),
    });
    const unregister = ThermyUiClient.registerThermyUi(wbCase.rt, { eagerBootstrap: true });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const wbTab = wbCase.tabs.get("thermy");
      assert.ok(wbTab);
      const wbHtml = renderToStaticMarkup(
        wbTab.render({ client: MOCK_CLIENT, pluginId: "thermy", navigate: () => {} }),
      );
      assert.match(wbHtml, /data-testid="thermy-page-card"/);
      assert.match(wbHtml, /data-page-id="pg111222333"/);
      assert.match(wbHtml, /Benchmark Findings/);
      assert.match(wbHtml, /Page · v2/);
    } finally {
      unregister();
    }
  });

  it("streams Inbox inline replies live over SSE, survives stale GET /sessions/:id races, wires Stop, and rebinds inbox session_moved", async () => {
    class MockInboxEventSource {
      static instances: MockInboxEventSource[] = [];
      url: string;
      closed = false;
      listeners = new Map<string, Array<(ev: { data: string }) => void>>();
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        MockInboxEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, payload: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data: JSON.stringify(payload) });
        }
      }
      close() {
        this.closed = true;
      }
    }

    const inboxItems = [
      {
        id: "need_audit_1",
        needId: "need_audit_1",
        runId: "run_42",
        campaignName: "matmul-cpu",
        kindLabel: "Audit hold",
        subject: "Auditor flagged numerical mismatch on att_9",
        preview: "Auditor flagged numerical mismatch",
        body: "Auditor flagged numerical mismatch on att_9.",
        footnote: "matmul-cpu · run_42",
        createdAt: "2026-01-01T00:00:00.000Z",
        unread: true,
        starred: false,
        archived: false,
        status: "open",
        actions: [
          { resolution: "approve", label: "Approve", primary: true },
          { resolution: "decline", label: "Decline" },
        ],
      },
    ];

    const { rt } = makeMockRuntime({
      inboxOverride: inboxItems,
      inboxReplyHandler: (itemId) => {
        (inboxItems[0] as Record<string, unknown>).sessionId = "sess_inbox_1";
        (inboxItems[0] as Record<string, unknown>).unread = false;
        return { itemId, sessionId: "sess_inbox_1", messageId: "msg_inbox_1" };
      },
      sessionGetHandler: (sid) => {
        if (sid === "sess_inbox_1") {
          // Simulate async fxbot turn still pending when GET /sessions/:id returns
          return {
            id: "sess_inbox_1",
            title: "Inbox: Audit hold · matmul-cpu",
            updatedAt: "2026-01-01T00:01:00.000Z",
            current: true,
            inboxItemId: "need_audit_1",
            scopeKind: "inbox",
            scopeId: "need_audit_1",
            turns: [
              {
                id: "msg_inbox_1",
                userText: "What are my options?",
                reply: "",
                done: false,
              },
            ],
          };
        }
        if (sid === "sess_inbox_2") {
          return {
            id: "sess_inbox_2",
            title: "Inbox: Audit hold · matmul-cpu",
            updatedAt: "2026-01-01T00:02:00.000Z",
            current: true,
            inboxItemId: "need_audit_1",
            scopeKind: "inbox",
            scopeId: "need_audit_1",
            compactedFrom: "sess_inbox_1",
            turns: [],
          };
        }
        return null;
      },
    });

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    Object.defineProperty(globalThis, "EventSource", {
      value: MockInboxEventSource,
      configurable: true,
      writable: true,
    });

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();
      // Bootstrap connects SSE to the Workbench activeSessionId ("sess_1")
      assert.equal(MockInboxEventSource.instances.length, 1);
      const wbUrl = new URL(MockInboxEventSource.instances[0]!.url, "http://127.0.0.1:8800");
      assert.equal(wbUrl.searchParams.get("sessionId"), "sess_1");

      // 1. Replying inline in Inbox MUST reconnect SSE to the Inbox session and stay streaming
      const replyRes = (await store.replyInbox("need_audit_1", "What are my options?")) as {
        sessionId?: string;
      } | null;
      assert.equal(replyRes?.sessionId, "sess_inbox_1");
      assert.equal(MockInboxEventSource.instances[0]!.closed, true);
      assert.equal(MockInboxEventSource.instances.length, 2);
      const inboxEs = MockInboxEventSource.instances[1]!;
      const inboxUrl = new URL(inboxEs.url, "http://127.0.0.1:8800");
      assert.equal(
        inboxUrl.searchParams.get("sessionId"),
        "sess_inbox_1",
        "replyInbox must subscribe SSE directly to the Inbox session",
      );
      assert.equal(store.getState().streamingSessionId, "sess_inbox_1");
      assert.equal(store.getState().activeSessionId, "sess_1");

      const getInboxDetail = () =>
        (
          store.getState().sessionDetails as Record<
            string,
            { turns?: Array<{ reply?: string; done?: boolean }> }
          >
        ).sess_inbox_1;

      // 2. Live SSE delta + done updates Inbox thread directly without clicking "Open in Thermy"
      inboxEs.emit("delta", {
        sessionId: "sess_inbox_1",
        turnId: "msg_inbox_1",
        delta: "Option 1: Approve. ",
      });
      inboxEs.emit("delta", {
        sessionId: "sess_inbox_1",
        turnId: "msg_inbox_1",
        delta: "Option 2: Decline.",
      });
      assert.equal(getInboxDetail()?.turns?.[0]?.reply, "Option 1: Approve. Option 2: Decline.");
      assert.equal(getInboxDetail()?.turns?.[0]?.done, false);

      inboxEs.emit("done", { sessionId: "sess_inbox_1", turnId: "msg_inbox_1" });
      assert.equal(getInboxDetail()?.turns?.[0]?.done, true);
      assert.equal(store.getState().streamingSessionId, "");

      // 3. Stale GET /sessions/:id returning done:false must NEVER clobber a completed SSE turn
      await store.loadSession("sess_inbox_1");
      assert.equal(getInboxDetail()?.turns?.[0]?.done, true);
      assert.equal(getInboxDetail()?.turns?.[0]?.reply, "Option 1: Approve. Option 2: Decline.");

      // 4. session_moved on an Inbox thread updates inbox item sessionId and reconnects SSE
      inboxEs.emit("session_moved", {
        fromSessionId: "sess_inbox_1",
        toSessionId: "sess_inbox_2",
        scopeKind: "inbox",
        scopeId: "need_audit_1",
        reason: "compact",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(inboxEs.closed, true);
      const inboxState = store.getState().inbox as Array<{ id: string; sessionId?: string }>;
      assert.equal(inboxState.find((i) => i.id === "need_audit_1")?.sessionId, "sess_inbox_2");
      assert.equal(
        store.getState().activeSessionId,
        "sess_1",
        "inbox session_moved must not alter Workbench activeSessionId",
      );
      const movedEs = MockInboxEventSource.instances[2];
      assert.ok(movedEs, "inbox session_moved must reconnect SSE to the new Inbox session");
      const movedUrl = new URL(movedEs.url, "http://127.0.0.1:8800");
      assert.equal(movedUrl.searchParams.get("sessionId"), "sess_inbox_2");

      // 5. Verify Inbox screen source wires store.connectStream and streaming/onStop on FxbotComposer
      const clientSrc = readFileSync(
        resolve(import.meta.dirname, "../../control/src/plugins/thermy/ui/client.mjs"),
        "utf8",
      );
      assert.match(clientSrc, /store\.connectStream\(selected\.sessionId\)/);
      assert.match(clientSrc, /composerKind:\s*"inbox",\s*\n\s*streaming:\s*isInboxStreaming/);
    } finally {
      store.dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("keeps one bubble per sent message when the SSE turn arrives before thermy.send resolves or the session reloads", async () => {
    type Turn = {
      id: string;
      userText?: string;
      files?: string[];
      reply?: string;
      done?: boolean;
      error?: string;
    };
    class MockTurnEventSource {
      static last: MockTurnEventSource | null = null;
      listeners = new Map<string, Array<(ev: { data: string }) => void>>();
      onerror: (() => void) | null = null;
      constructor() {
        MockTurnEventSource.last = this;
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      close() {}
    }
    const emit = (type: string, payload: unknown) => {
      for (const fn of MockTurnEventSource.last?.listeners.get(type) ?? []) {
        fn({ data: JSON.stringify(payload) });
      }
    };
    const emitTurn = (id: string, userText: string, sessionId = "sess_1") =>
      emit("turn", {
        sessionId,
        turn: { id, userText, steps: [], reply: "", done: false },
      });

    // Each send/reply stays in flight until the test accepts or rejects it, like a slow Control.
    const sends: Array<{
      accept: (res: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }> = [];
    const inboxReplies: Array<{
      accept: (res: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }> = [];
    // What the transcript shows when the post-send reload starts, before mergeLoadedTurns() runs.
    let atReload: Turn[] = [];
    const { rt } = makeMockRuntime({
      inboxOverride: [
        {
          id: "need_inbox_1",
          kind: "need",
          campaignName: "matmul-cpu",
          runId: "run_42",
          sessionId: "sess_inbox_old",
          status: "open",
          unread: true,
          archived: false,
          title: "Hold on attempt",
          summary: "Needs review",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      sendHandler: () =>
        new Promise<Record<string, unknown>>((accept, reject) => {
          sends.push({ accept, reject });
        }),
      inboxReplyHandler: () =>
        new Promise<Record<string, unknown>>((accept, reject) => {
          inboxReplies.push({ accept, reject });
        }),
      sessionGetHandler: (sid) => {
        atReload = turnsOf(sid);
        return { id: sid, title: "Chat", updatedAt: "2026-01-01T00:00:00.000Z", turns: atReload };
      },
    });

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    Object.defineProperty(globalThis, "EventSource", {
      value: MockTurnEventSource,
      configurable: true,
      writable: true,
    });
    const store = ThermyUiClient.createThermyStore(rt);
    const turnsOf = (sid: string) =>
      (store.getState().sessionDetails as Record<string, { turns?: Turn[] }>)[sid]?.turns ?? [];
    const shown = () => turnsOf("sess_1").map((t) => `${t.id}:${t.userText}`);
    const send = async (text: string, opts?: Record<string, unknown>) => {
      const result = store.sendMessage(text, { sessionId: "sess_1", target: "overlay", ...opts });
      await Promise.resolve();
      const inFlight = sends.at(-1);
      assert.ok(inFlight, "expected thermy.send call");
      return { result, ...inFlight };
    };
    try {
      await store.bootstrap(); // connects SSE to the active session, "sess_1"

      // 1. SSE turn before the send response: the server turn takes the optimistic turn's place,
      // keeps the fields only the client has, and a repeated event changes nothing.
      const first = await send("How is the run?", { files: [{ id: "lib_1", name: "notes.txt" }] });
      emitTurn("msg_1", "How is the run?");
      emitTurn("msg_1", "How is the run?");
      assert.deepEqual(shown(), ["msg_1:How is the run?"]);
      assert.deepEqual(turnsOf("sess_1")[0]?.files, ["notes.txt"]);
      first.accept({ sessionId: "sess_1", messageId: "msg_1" });
      await first.result;
      assert.deepEqual(
        atReload.map((t) => t.id),
        ["msg_1"],
      );

      // 2. A turn whose text does not match (another tab, or text the server rewrote) never takes
      // the place of an unconfirmed message; the send response settles it by messageId.
      const second = await send("Pause it");
      emitTurn("msg_other", "Sent from another tab");
      assert.equal(shown().length, 3);
      assert.ok(
        turnsOf("sess_1").some((t) => t.id.startsWith("opt_") && t.userText === "Pause it"),
      );
      second.accept({ sessionId: "sess_1", messageId: "msg_2" });
      await second.result;
      assert.deepEqual(
        atReload.map((t) => t.id),
        ["msg_1", "msg_2", "msg_other"],
      );

      // 3. Two identical messages in flight (even in the same ms) get distinct optimistic IDs and
      // are ambiguous by text: both stay until their own responses name the turn each one became.
      const third = await send("Again");
      const fourth = await send("Again");
      emitTurn("msg_4", "Again");
      assert.equal(turnsOf("sess_1").filter((t) => t.id.startsWith("opt_")).length, 2);
      fourth.accept({ sessionId: "sess_1", messageId: "msg_4" });
      third.accept({ sessionId: "sess_1", messageId: "msg_3" });
      await Promise.all([third.result, fourth.result]);
      assert.deepEqual(
        turnsOf("sess_1")
          .filter((t) => t.userText === "Again")
          .map((t) => t.id)
          .sort(),
        ["msg_3", "msg_4"],
      );

      // 4. A delta can create the server turn without its text: the response adds the text back.
      const fifth = await send("Summarize");
      emit("delta", { sessionId: "sess_1", turnId: "msg_5", delta: "Sure" });
      fifth.accept({ sessionId: "sess_1", messageId: "msg_5" });
      await fifth.result;
      const summarized = atReload.filter((t) => t.id === "msg_5" || t.id.startsWith("opt_"));
      assert.equal(summarized.length, 1);
      assert.equal(summarized[0]?.userText, "Summarize");
      assert.equal(summarized[0]?.reply, "Sure");

      // 5. The server continues in another session: no optimistic turn stays behind in the old one.
      const sixth = await send("Continue");
      sixth.accept({
        sessionId: "sess_2",
        messageId: "msg_6",
        movedFromSessionId: "sess_1",
      });
      await sixth.result;
      assert.deepEqual(
        atReload.map((t) => `${t.id}:${t.userText}`),
        ["msg_6:Continue"],
      );
      assert.ok(!turnsOf("sess_1").some((t) => t.id.startsWith("opt_")));

      // 6. A new chat has no session id yet: its message moves from the pending chat to the session.
      const seventh = await send("Start here", { sessionId: "" });
      assert.equal(turnsOf("__overlay_pending__").length, 1);
      seventh.accept({ sessionId: "sess_3", messageId: "msg_7" });
      await seventh.result;
      assert.deepEqual(
        atReload.map((t) => `${t.id}:${t.userText}`),
        ["msg_7:Start here"],
      );
      assert.equal(turnsOf("__overlay_pending__").length, 0);

      // 7. A failed send keeps the user's message visible with done: true + error (no stuck
      // Thinking…), and retrying the exact same text matches the new pending turn cleanly.
      const eighth = await send("Not delivered");
      eighth.reject(new Error("offline"));
      await eighth.result;
      const failedTurn = turnsOf("sess_1").find((t) => t.userText === "Not delivered");
      assert.ok(failedTurn);
      assert.equal(failedTurn?.done, true);
      assert.equal(failedTurn?.error, "offline");

      const retry = await send("Not delivered");
      emitTurn("msg_retry", "Not delivered");
      assert.equal(
        turnsOf("sess_1").filter((t) => t.userText === "Not delivered" && !t.done).length,
        1,
      );
      assert.ok(turnsOf("sess_1").some((t) => t.id === "msg_retry" && !t.done));
      retry.accept({ sessionId: "sess_1", messageId: "msg_retry" });
      await retry.result;
      assert.equal(
        atReload.filter((t) => t.id === "msg_retry" || (t.id.startsWith("opt_") && !t.done)).length,
        1,
      );

      // 8. A server-handled non-context slash/skill command removes its optimistic turn right away.
      const handledCmd = await send("/help");
      assert.ok(turnsOf("sess_1").some((t) => t.id.startsWith("opt_") && t.userText === "/help"));
      handledCmd.accept({ sessionId: "sess_1", handled: true });
      await handledCmd.result;
      assert.ok(!atReload.some((t) => t.id.startsWith("opt_") && t.userText === "/help"));

      // 9. replyInbox() shares the same reconciliation: a delta arriving before the response keeps
      // userText/files, and moving to a new session leaves no optimistic turn on the old session.
      const inboxReplyP = store.replyInbox("need_inbox_1", "Approve with caveat", [
        { id: "lib_2", name: "proof.txt" },
      ]);
      await Promise.resolve();
      const inFlightInbox = inboxReplies.at(-1);
      assert.ok(inFlightInbox, "expected thermy.inbox_reply call");
      emit("delta", { sessionId: "sess_inbox_new", turnId: "msg_inbox_9", delta: "Noted" });
      inFlightInbox.accept({
        itemId: "need_inbox_1",
        sessionId: "sess_inbox_new",
        messageId: "msg_inbox_9",
      });
      await inboxReplyP;
      assert.ok(!turnsOf("sess_inbox_old").some((t) => t.id.startsWith("opt_")));
      const settledInbox = atReload.filter(
        (t) => t.id === "msg_inbox_9" || t.id.startsWith("opt_"),
      );
      assert.equal(settledInbox.length, 1);
      assert.equal(settledInbox[0]?.userText, "Approve with caveat");
      assert.deepEqual(settledInbox[0]?.files, ["proof.txt"]);
      assert.equal(settledInbox[0]?.reply, "Noted");
    } finally {
      store.dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("extractClipboardFiles, normalizeUploadFile, and isImageAttachment handle pasted images and filenames cleanly", () => {
    const mod = ThermyUiClient as Record<string, unknown>;
    const extractClipboardFiles = mod.extractClipboardFiles as (cd: unknown) => {
      files: File[];
      shouldPreventDefault: boolean;
    };
    const normalizeUploadFile = mod.normalizeUploadFile as (
      file: { name?: string; type?: string },
      opts?: { source?: string; nowMs?: number; existingNames?: Iterable<string> },
    ) => { name: string; contentType: string };
    const isImageAttachment = mod.isImageAttachment as (file: unknown) => boolean;

    assert.equal(typeof extractClipboardFiles, "function");
    assert.equal(typeof normalizeUploadFile, "function");
    assert.equal(typeof isImageAttachment, "function");

    const png1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", {
      type: "image/png",
    });
    const png2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "chart.png", {
      type: "image/png",
    });

    // 1. Screenshot paste in clipboardData.items (with duplicate in .files) extracts once and prevents default
    const shotPaste = extractClipboardFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => png1 }],
      files: [png1],
      getData: () => "",
    });
    assert.equal(shotPaste.files.length, 1);
    assert.equal(shotPaste.files[0], png1);
    assert.equal(shotPaste.shouldPreventDefault, true);

    // 2. Finder copy sets text/plain equal to the filename — prevents pasting the literal filename text
    const finderPaste = extractClipboardFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => png2 }],
      files: [png2],
      getData: (t: string) => (t === "text/plain" ? "chart.png" : ""),
    });
    assert.equal(finderPaste.files.length, 1);
    assert.equal(finderPaste.shouldPreventDefault, true);

    // 3. Rich paste with distinct prose + image keeps text paste while also attaching the image
    const richPaste = extractClipboardFiles({
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => png2 },
      ],
      files: [],
      getData: (t: string) => (t === "text/plain" ? "See this benchmark graph:" : ""),
    });
    assert.equal(richPaste.files.length, 1);
    assert.equal(richPaste.shouldPreventDefault, false);

    // 4. Fallback to clipboardData.files when items is missing/empty
    const filesOnly = extractClipboardFiles({
      items: [],
      files: [png1],
      getData: () => "",
    });
    assert.equal(filesOnly.files.length, 1);
    assert.equal(filesOnly.shouldPreventDefault, true);

    // 5. Generic or empty pasted clipboard image names get distinct, safe timestamped names
    const fixedNow = Date.UTC(2026, 11, 27, 21, 5, 42);
    const norm1 = normalizeUploadFile(
      { name: "image.png", type: "image/png" },
      { source: "paste", nowMs: fixedNow, existingNames: [] },
    );
    assert.equal(norm1.name, "pasted-image-20261227-210542.png");
    assert.equal(norm1.contentType, "image/png");

    const norm2 = normalizeUploadFile(
      { name: "", type: "IMAGE/JPG" },
      { source: "paste", nowMs: fixedNow, existingNames: [norm1.name] },
    );
    assert.equal(norm2.name, "pasted-image-20261227-210542.jpg");
    assert.equal(norm2.contentType, "image/jpeg");

    const normCollision = normalizeUploadFile(
      { name: "image.png", type: "image/png" },
      { source: "paste", nowMs: fixedNow, existingNames: [norm1.name] },
    );
    assert.equal(normCollision.name, "pasted-image-20261227-210542-2.png");

    // 6. Real named files keep their name (sanitized against slashes) and infer image MIME when blank
    const normNamed = normalizeUploadFile(
      { name: "dir/loss-curve.webp", type: "" },
      { source: "paste", nowMs: fixedNow },
    );
    assert.equal(normNamed.name, "loss-curve.webp");
    assert.equal(normNamed.contentType, "image/webp");

    // 7. Image attachment detection by MIME type or filename extension
    assert.equal(isImageAttachment({ name: "a.png", type: "image/png" }), true);
    assert.equal(isImageAttachment("screenshot.webp"), true);
    assert.equal(isImageAttachment({ name: "notes.txt", type: "text/plain" }), false);
  });

  it("enables image paste and file attachments across all five Thermy chat surfaces including campaign corner overlay and Inbox", async () => {
    const { rt, tabs, slots, pluginCalls } = makeMockRuntime({
      inboxOverride: [
        {
          id: "need_img_1",
          needId: "need_img_1",
          runId: "run_1",
          campaignName: "matmul-cpu",
          kind: "audit_hold",
          kindLabel: "Audit hold",
          subject: "Review screenshot",
          body: "Check candidate output",
          status: "open",
          unread: true,
          starred: false,
          archived: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          actions: [{ resolution: "approve", label: "Approve", primary: true }],
        },
      ],
    });
    const dispose = ThermyUiClient.registerThermyUi(rt, { eagerBootstrap: true });
    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await new Promise((r) => setTimeout(r, 20));
      await store.bootstrap();

      // 1. Campaign Corner Overlay (inline Thermy on a campaign) renders attach button & file input
      const cornerSlot = slots.get("thermy-corner");
      assert.ok(cornerSlot);
      const cornerHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          cornerSlot.render({
            client: MOCK_CLIENT,
            pluginId: "thermy-corner",
            cornerOpen: true,
            onCornerOpenChange: () => {},
            routeContext: {
              kind: "run",
              runId: "run_1",
              campaignId: "camp_1",
              hash: "#/runs/run_1",
              label: "matmul-cpu · Run",
            },
          }),
        ),
      );
      assert.match(cornerHtml, /data-thermy-composer="corner"/);
      assert.match(
        cornerHtml,
        /aria-label="Attach file"/,
        "Campaign Corner Overlay Thermy must expose file/image attachments",
      );
      assert.match(cornerHtml, /type="file"[^>]*multiple/);

      // 2. Workbench renders attach button & multiple file input
      const workbenchTab = tabs.get("thermy");
      assert.ok(workbenchTab);
      const workbenchHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          workbenchTab.render({ client: MOCK_CLIENT, pluginId: "thermy" }),
        ),
      );
      assert.match(workbenchHtml, /data-thermy-composer="inline"/);
      assert.match(workbenchHtml, /aria-label="Attach file"/);
      assert.match(workbenchHtml, /type="file"[^>]*multiple/);

      // 3. Guided Campaign Setup renders attach button & multiple file input
      const guidedSlot = slots.get("thermy-campaign-guided");
      assert.ok(guidedSlot);
      const guidedHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          guidedSlot.render({
            client: MOCK_CLIENT,
            pluginId: "thermy-campaign-guided",
            guidedCampaignContext: {
              entry: "guided",
              template: null,
              blankMode: null,
              draftName: "demo",
              draftMode: "hill_climb",
              draftDevice: "cpu",
              draftRepoUrl: "",
              draftGitCredentialChoice: "auto",
              draftYaml: "",
              dryRun: null,
              gitCredentials: [],
              draftId: null,
              guidedSessionId: null,
              guidedScopeId: null,
              initialPrompt: null,
              lastPatchSummary: null,
              onChangeRepoUrl: () => {},
              onChangeGitCredentialChoice: () => {},
              onApplyDraftPatch: () => {},
              onBindGuidedSession: () => {},
              onOpenManual: () => {},
              onBackToPaths: () => {},
            } as never,
          }),
        ),
      );
      assert.match(guidedHtml, /data-thermy-composer="campaign-setup"/);
      assert.match(guidedHtml, /aria-label="Attach file"/);
      assert.match(guidedHtml, /type="file"[^>]*multiple/);

      // 4. store.replyInbox forwards image attachments and supports image-only replies
      const replyFn = store.replyInbox as (
        itemId: string,
        rawText: string,
        rawFiles?: unknown[],
      ) => Promise<unknown>;
      await replyFn("need_img_1", "", [
        { id: "lib_img_1", name: "pasted-image-20261227-210542.png", type: "image/png" },
      ]);
      const inboxCall = pluginCalls.find((c) => c.actionName === "thermy.inbox_reply");
      assert.ok(inboxCall, "replyInbox with image-only attachment must send thermy.inbox_reply");
      const rawBody = inboxCall.rawBody as {
        text?: string;
        files?: Array<{ id?: string; name?: string; type?: string }>;
      };
      assert.equal(rawBody.text, "Attached pasted-image-20261227-210542.png");
      assert.deepEqual(rawBody.files, [
        { id: "lib_img_1", name: "pasted-image-20261227-210542.png", type: "image/png" },
      ]);

      // 5. Verify FxbotComposer wires onPaste/onDrop and Inbox composer wires showAttach + files
      const clientSrc = readFileSync(
        resolve(import.meta.dirname, "../../control/src/plugins/thermy/ui/client.mjs"),
        "utf8",
      );
      assert.match(clientSrc, /onPaste:\s*handlePaste/);
      assert.match(clientSrc, /onDrop:\s*handleDrop/);
      assert.match(
        clientSrc,
        /composerKind:\s*"inbox",\s*\n\s*streaming:\s*isInboxStreaming,\s*\n\s*showAttach:\s*true/,
      );
      assert.match(
        clientSrc,
        /onSend:\s*\(text,\s*files\)\s*=>\s*void store\.replyInbox\(selected\.id,\s*text,\s*files\)/,
      );
    } finally {
      store.dispose();
      dispose();
    }
  });

  it("navigates from Morning Desk immediately with optimistic __workbench_pending__ thread before newSession resolves and resists refreshSessions races", async () => {
    const openedEventSourceUrls: string[] = [];
    class MockPendingEventSource {
      listeners = new Map<string, Array<(ev: { data: string }) => void>>();
      url: string;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        openedEventSourceUrls.push(url);
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      close() {}
    }

    let resolveNewSession!: (res: Record<string, unknown>) => void;
    let rejectNewSession!: (err: Error) => void;
    let newSessionCount = 0;
    const sendWaiters: Array<{
      body: Record<string, unknown> | undefined;
      resolve: (res: Record<string, unknown>) => void;
    }> = [];
    const sessionGetIds: string[] = [];

    const { rt, tabs } = makeMockRuntime({
      newSessionHandler: () => {
        newSessionCount += 1;
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          resolveNewSession = resolve;
          rejectNewSession = reject;
        });
      },
      sendHandler: (rawBody) =>
        new Promise<Record<string, unknown>>((resolve) => {
          sendWaiters.push({ body: rawBody, resolve });
        }),
      sessionGetHandler: (sid) => {
        sessionGetIds.push(sid);
        return {
          id: sid,
          title: sid === "sess_fresh_99" ? "Check P100 status" : "Morning check",
          updatedAt: "2026-01-01T00:00:00.000Z",
          current: true,
          turns:
            sid === "sess_fresh_99"
              ? [{ id: "msg_fresh_99", userText: "Check P100 status", reply: "", done: false }]
              : [
                  {
                    id: "turn_old_1",
                    userText: "Old thread prompt",
                    reply: "Old reply",
                    done: true,
                  },
                ],
        };
      },
    });

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    Object.defineProperty(globalThis, "EventSource", {
      value: MockPendingEventSource,
      configurable: true,
      writable: true,
    });

    const dispose = ThermyUiClient.registerThermyUi(rt, { eagerBootstrap: false });
    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();
      assert.equal(store.getState().activeSessionId, "sess_1");
      sessionGetIds.length = 0;
      openedEventSourceUrls.length = 0;

      // 1. Trigger Morning Desk fresh send — must become optimistic IMMEDIATELY before newSession resolves
      const sendP = store.sendMessage("Check P100 status", {
        target: "workbench",
        startFresh: true,
        routeContext: {
          hash: "#/home",
          label: "Home · Morning Desk",
          surface: "home",
        },
      });

      assert.equal(
        store.getState().activeSessionId,
        "__workbench_pending__",
        "startFresh must switch activeSessionId to __workbench_pending__ synchronously",
      );
      assert.equal(store.getState().streamingSessionId, "__workbench_pending__");
      const pendingDetail = (
        store.getState().sessionDetails as Record<
          string,
          { turns?: Array<{ userText?: string; done?: boolean }> }
        >
      ).__workbench_pending__;
      assert.equal(pendingDetail?.turns?.length, 1);
      assert.equal(pendingDetail?.turns?.[0]?.userText, "Check P100 status");
      assert.equal(newSessionCount, 1);
      assert.equal(sendWaiters.length, 0, "thermy.send waits for newSession id");

      // 2. Concurrent refreshSessions() & loadSession() while newSession is in flight must NOT clobber __workbench_pending__
      await store.refreshSessions();
      assert.equal(
        store.getState().activeSessionId,
        "__workbench_pending__",
        "refreshSessions must preserve __workbench_pending__ while newSession is in flight",
      );
      const nullLoaded = await store.loadSession("__workbench_pending__");
      assert.equal(nullLoaded, null);
      assert.equal(
        sessionGetIds.includes("__workbench_pending__"),
        false,
        "loadSession must never request sentinel sessionId from Control",
      );
      store.connectStream("__workbench_pending__");
      assert.equal(
        openedEventSourceUrls.some((u) => u.includes("__workbench_pending__")),
        false,
        "connectStream must never subscribe SSE to sentinel sessionId",
      );

      // 3. Resolve newSession -> thermy.send receives fresh sessionId -> resolves cleanly to real session
      resolveNewSession({ sessionId: "sess_fresh_99", title: "New conversation" });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sendWaiters.length, 1);
      assert.equal(sendWaiters[0]?.body?.sessionId, "sess_fresh_99");
      sendWaiters[0]?.resolve({ sessionId: "sess_fresh_99", messageId: "msg_fresh_99" });
      await sendP;

      assert.equal(store.getState().activeSessionId, "sess_fresh_99");
      assert.equal(
        (store.getState().sessionDetails as Record<string, unknown>).__workbench_pending__,
        undefined,
      );
      const realTurns = (
        store.getState().sessionDetails as Record<
          string,
          { turns?: Array<{ id?: string; userText?: string }> }
        >
      ).sess_fresh_99?.turns;
      assert.equal(realTurns?.length, 1);
      assert.equal(realTurns?.[0]?.id, "msg_fresh_99");
      assert.equal(realTurns?.[0]?.userText, "Check P100 status");

      // 4. Failure path: if newSession rejects, clean up __workbench_pending__, restore activeSessionId & surface error
      const failP = store.sendMessage("Will fail", {
        target: "workbench",
        startFresh: true,
        routeContext: { hash: "#/home", surface: "home" },
      });
      assert.equal(store.getState().activeSessionId, "__workbench_pending__");
      rejectNewSession(new Error("Control restarting"));
      await failP;
      assert.equal(store.getState().activeSessionId, "sess_fresh_99");
      assert.equal(store.getState().streamingSessionId, "");
      assert.match(String(store.getState().sendingError), /Control restarting/);
      assert.equal(
        (store.getState().sessionDetails as Record<string, unknown>).__workbench_pending__,
        undefined,
      );

      // 5. Verify liftToThermyWithPrompt in client.mjs navigates immediately without awaiting startFreshThread()
      const clientSrc = readFileSync(
        resolve(import.meta.dirname, "../../control/src/plugins/thermy/ui/client.mjs"),
        "utf8",
      );
      const liftStart = clientSrc.indexOf("const liftToThermyWithPrompt =");
      assert.ok(liftStart > 0);
      const liftBlock = clientSrc.slice(liftStart, liftStart + 900);
      assert.equal(
        liftBlock.includes("await store.startFreshThread"),
        false,
        "liftToThermyWithPrompt must NOT block navigation on await store.startFreshThread()",
      );
      assert.match(liftBlock, /startFresh:\s*true/);
      assert.ok(tabs.has("thermy"));
    } finally {
      store.dispose();
      dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("interleaves reasoning, tool runs, and intermediate assistant text in fxbot Reply order with live working trace state", async () => {
    // 1. Pure block grouping helper matches fxbot's Reply: consecutive reasoning/tool steps fold together, text sits inline between runs.
    const grouped = ThermyUiClient.buildThermyReplyBlocks({
      parts: [
        { type: "reasoning", id: "r0", text: "Checking run first." },
        { type: "tool", id: "c1", name: "thermite_runs_get", done: true, output: "{}" },
        { type: "text", id: "t0", text: "Run paused on Goal 2. Checking logs next." },
        { type: "reasoning", id: "r1", text: "Reading verifier stderr." },
        { type: "tool", id: "c2", name: "thermite_logs_query", done: false },
      ],
      reply: "Run paused on Goal 2. Checking logs next.",
      done: false,
    });
    assert.equal(grouped.length, 3);
    assert.equal(grouped[0]?.kind, "steps");
    assert.equal(grouped[0]?.kind === "steps" ? grouped[0].steps.length : 0, 2);
    assert.deepEqual(grouped[1], {
      kind: "text",
      text: "Run paused on Goal 2. Checking logs next.",
    });
    assert.equal(grouped[2]?.kind, "steps");
    assert.equal(grouped[2]?.kind === "steps" ? grouped[2].steps.length : 0, 2);

    // Fallback for legacy turns without parts preserves steps + reply cleanly.
    const legacy = ThermyUiClient.buildThermyReplyBlocks({
      steps: [{ type: "reasoning", text: "Old thought" }],
      reply: "Old reply",
      done: true,
    });
    assert.equal(legacy.length, 2);
    assert.equal(legacy[0]?.kind, "steps");
    assert.deepEqual(legacy[1], { kind: "text", text: "Old reply" });

    // 2. Live SSE stream (step -> delta -> step -> delta) builds interleaved parts and \n\n-spaced reply,
    //    and renders fxbot-style live "Thermy is working…" on the trailing step run while earlier steps & inline text show cleanly.
    const esListeners = new Map<string, Array<(ev: { data: string }) => void>>();
    class MockInterleavedEventSource {
      constructor(_url: string) {}
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        esListeners.set(type, [...(esListeners.get(type) ?? []), fn]);
      }
      close() {}
    }
    const emitSse = (type: string, payload: Record<string, unknown>) => {
      const data = JSON.stringify(payload);
      for (const fn of esListeners.get(type) ?? []) fn({ data });
    };

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    Object.defineProperty(globalThis, "EventSource", {
      value: MockInterleavedEventSource,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    const { rt, tabs } = makeMockRuntime({
      sessionGetHandler: (sid) => ({
        id: sid,
        title: "Interleaved run",
        updatedAt: "2026-01-01T00:00:00.000Z",
        current: true,
        turns: [
          {
            id: "turn_stream_1",
            userText: "Why did Goal 2 fail?",
            steps: [
              { type: "reasoning", id: "r0", text: "Checking run first." },
              { type: "tool", id: "c1", name: "thermite_runs_get", done: true, output: "{}" },
              { type: "reasoning", id: "r1", text: "Reading verifier stderr." },
              { type: "tool", id: "c2", name: "thermite_logs_query", done: false },
            ],
            parts: [
              { type: "reasoning", id: "r0", text: "Checking run first." },
              { type: "tool", id: "c1", name: "thermite_runs_get", done: true, output: "{}" },
              { type: "text", id: "t0", text: "Run paused on Goal 2. Checking logs next." },
              { type: "reasoning", id: "r1", text: "Reading verifier stderr." },
              { type: "tool", id: "c2", name: "thermite_logs_query", done: false },
            ],
            reply: "Run paused on Goal 2. Checking logs next.",
            done: false,
          },
        ],
      }),
    });

    const dispose = ThermyUiClient.registerThermyUi(rt, { eagerBootstrap: true });
    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();
      await new Promise((r) => setTimeout(r, 25));
      store.connectStream("sess_1");

      // Stream interleaved turn via SSE into store
      emitSse("turn", {
        sessionId: "sess_1",
        turn: {
          id: "turn_live_2",
          userText: "Inspect",
          steps: [],
          parts: [],
          reply: "",
          done: false,
        },
      });
      emitSse("step", {
        sessionId: "sess_1",
        turnId: "turn_live_2",
        step: { type: "reasoning", id: "turn_live_2:reasoning:0", text: "Step one thought." },
      });
      emitSse("step", {
        sessionId: "sess_1",
        turnId: "turn_live_2",
        step: { type: "tool", id: "call_1", name: "thermite_runs_get", done: true, output: "{}" },
      });
      emitSse("delta", { sessionId: "sess_1", turnId: "turn_live_2", delta: "First update. " });
      emitSse("delta", { sessionId: "sess_1", turnId: "turn_live_2", delta: "Digging deeper." });
      emitSse("step", {
        sessionId: "sess_1",
        turnId: "turn_live_2",
        step: { type: "reasoning", id: "turn_live_2:reasoning:1", text: "Step two thought." },
      });
      emitSse("delta", { sessionId: "sess_1", turnId: "turn_live_2", delta: "Final verdict." });

      const liveTurn = (
        store.getState().sessionDetails as Record<
          string,
          {
            turns?: Array<{
              id: string;
              reply?: string;
              parts?: Array<{ type: string; text?: string }>;
            }>;
          }
        >
      ).sess_1?.turns?.find((t) => t.id === "turn_live_2");
      assert.ok(liveTurn);
      assert.deepEqual(
        liveTurn.parts?.map((p) => p.type),
        ["reasoning", "tool", "text", "reasoning", "text"],
      );
      assert.equal(liveTurn.reply, "First update. Digging deeper.\n\nFinal verdict.");

      // Render Workbench with streaming turn: earlier block is completed ("Thought and used 1 tool"),
      // intermediate text renders inline between blocks, trailing active step block shows "Thermy is working…"
      const workbenchTab = tabs.get("thermy");
      assert.ok(workbenchTab);
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          workbenchTab.render({ client: MOCK_CLIENT, pluginId: "thermy" }),
        ),
      );
      const idxFirstTrace = html.indexOf("Thought and used 1 tool");
      const idxInlineText = html.indexOf("Run paused on Goal 2. Checking logs next.");
      const idxWorkingTrace = html.indexOf("Thermy is working…");
      assert.ok(idxFirstTrace >= 0, "earlier step block must render completed summary");
      assert.ok(
        idxInlineText > idxFirstTrace,
        "intermediate text must render inline after first step block",
      );
      assert.ok(
        idxWorkingTrace > idxInlineText,
        "active trailing step block must render Thermy is working… after intermediate text",
      );
      assert.match(html, /Thermy is working… · Querying run logs/);

      // Live SSE turn also renders interleaved blocks in order: step run -> intermediate text -> thought -> final text
      const idxSseFirst = html.indexOf("First update. Digging deeper.");
      const idxSseThought = html.indexOf("Thought · 1 step", idxSseFirst);
      const idxSseFinal = html.indexOf("Final verdict.", idxSseThought);
      assert.ok(idxSseFirst > idxWorkingTrace);
      assert.ok(idxSseThought > idxSseFirst);
      assert.ok(idxSseFinal > idxSseThought);

      // Verify Magnesium TraceSteps receives working: true for active reasoning/tool steps
      const TraceStepsComp = mgChat.TraceSteps as React.ComponentType<{
        steps: unknown[];
        working?: boolean;
        toolLabels: unknown;
      }>;
      const activeTraceHtml = renderToStaticMarkup(
        createElement(TraceStepsComp, {
          steps: grouped[2]?.kind === "steps" ? grouped[2].steps : [],
          working: true,
          toolLabels: ThermyUiClient.THERMY_TOOL_LABELS,
        }),
      );
      assert.match(activeTraceHtml, /data-status="running"/);
      assert.match(activeTraceHtml, /animate-spin/);
      assert.match(activeTraceHtml, /Querying run logs/);
    } finally {
      store.dispose();
      dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
      if (prevRaf === undefined) {
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      } else {
        Object.defineProperty(globalThis, "requestAnimationFrame", {
          value: prevRaf,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("reconciles stuck streaming turns on SSE ready/reconnect/visibilitychange, adopts optimistic turns on step/done, and builds draftId setup URLs", async () => {
    // 1. buildCampaignSetupHash forwards draftId directly
    assert.equal(
      ThermyUiClient.buildCampaignSetupHash({ path: "guided", draftId: "draft_efc0bf33449929de" }),
      "#/campaigns/new?path=guided&draft=draft_efc0bf33449929de",
    );

    // 2. SSE reconnect ("error" -> "ready"), visibilitychange unhide, and early step/done before send() settles
    const esInstances: Array<{
      url: string;
      listeners: Map<string, Array<(ev: { data: string }) => void>>;
      onerror?: () => void;
    }> = [];
    class MockReconnectEventSource {
      url: string;
      listeners = new Map<string, Array<(ev: { data: string }) => void>>();
      onerror?: () => void;
      constructor(url: string) {
        this.url = url;
        esInstances.push(this);
      }
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      close() {}
    }
    const emitToLatest = (type: string, payload: Record<string, unknown>) => {
      const es = esInstances[esInstances.length - 1];
      if (!es) return;
      const data = JSON.stringify(payload);
      for (const fn of es.listeners.get(type) ?? []) fn({ data });
    };

    let serverDone = false;
    let sessionGetCount = 0;
    let resolveSend!: (res: Record<string, unknown>) => void;
    const { rt } = makeMockRuntime({
      sendHandler: () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveSend = resolve;
        }),
      sessionGetHandler: (sid) => {
        sessionGetCount += 1;
        return {
          id: sid,
          title: "Recovery test",
          updatedAt: "2026-12-30T08:00:00.000Z",
          current: true,
          turns: serverDone
            ? [
                {
                  id: "msg_stuck_1",
                  userText: "Check status",
                  steps: [{ type: "reasoning", id: "r0", text: "Checked." }],
                  parts: [
                    { type: "reasoning", id: "r0", text: "Checked." },
                    { type: "text", id: "t0", text: "All good." },
                  ],
                  reply: "All good.",
                  done: true,
                },
              ]
            : [
                {
                  id: "msg_stuck_1",
                  userText: "Check status",
                  steps: [],
                  parts: [],
                  reply: "",
                  done: false,
                },
              ],
        };
      },
    });

    const prevES = (globalThis as { EventSource?: unknown }).EventSource;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const docListeners = new Map<string, Array<() => void>>();
    const mockDoc = {
      hidden: false,
      addEventListener(type: string, fn: () => void) {
        docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.set(
          type,
          (docListeners.get(type) ?? []).filter((f) => f !== fn),
        );
      },
    };
    Object.defineProperty(globalThis, "EventSource", {
      value: MockReconnectEventSource,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: mockDoc,
      configurable: true,
      writable: true,
    });

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      await store.bootstrap();
      store.connectStream("sess_1");

      // 2a. Start a turn while serverDone=false -> turn is streaming
      const sendP = store.sendMessage("Check status", { target: "workbench" });

      // Step arrives BEFORE send() resolves (turn still has optimistic id opt_*) -> must NOT be dropped!
      emitToLatest("step", {
        sessionId: "sess_1",
        turnId: "msg_stuck_1",
        step: { type: "reasoning", id: "r0", text: "Early thought before send resolved." },
      });
      const turnsMidSend = (
        store.getState().sessionDetails as Record<
          string,
          { turns?: Array<{ id: string; steps?: Array<{ text?: string }>; done?: boolean }> }
        >
      ).sess_1?.turns;
      const adopted = turnsMidSend?.find((t) => t.id === "msg_stuck_1");
      assert.ok(adopted, "step arriving before send() resolves must adopt optimistic turn");
      assert.equal(adopted?.steps?.[0]?.text, "Early thought before send resolved.");

      resolveSend({ sessionId: "sess_1", messageId: "msg_stuck_1" });
      await sendP;
      assert.equal(store.getState().streamingSessionId, "sess_1");

      // 2b. Simulate turn finishing on server while SSE missed it, then visibilitychange returns to tab
      serverDone = true;
      const countBeforeVisible = sessionGetCount;
      mockDoc.hidden = false;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(
        sessionGetCount > countBeforeVisible,
        "visibilitychange return while streaming must call loadSession to catch missed turn completion",
      );
      const settledTurns = (
        store.getState().sessionDetails as Record<
          string,
          { turns?: Array<{ id: string; reply?: string; done?: boolean }> }
        >
      ).sess_1?.turns;
      const finished = settledTurns?.find((t) => t.id === "msg_stuck_1");
      assert.equal(finished?.done, true);
      assert.equal(finished?.reply, "All good.");
      assert.equal(
        store.getState().streamingSessionId,
        "",
        "loadSession completing a pending turn must clear streamingSessionId",
      );

      // 2c. Simulate SSE error + reconnect "ready" triggering loadSession catch-up
      const countBeforeReady = sessionGetCount;
      esInstances[esInstances.length - 1]?.onerror?.();
      store.connectStream("sess_1");
      emitToLatest("ready", { sessionId: "sess_1" });
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(
        sessionGetCount > countBeforeReady,
        "SSE ready after reconnect must trigger loadSession catch-up",
      );

      // 2d. Early delta arriving before send() resolves must adopt the single optimistic turn (no duplicate opt_* bubble)
      store.update({
        sessionDetails: {
          ...(store.getState().sessionDetails as Record<string, unknown>),
          sess_1: {
            id: "sess_1",
            title: "Stuck turn test",
            updatedAt: "2026-12-30T08:00:00.000Z",
            current: true,
            turns: [{ id: "opt_early_delta", userText: "Hello", done: false }],
          },
        },
      });
      emitToLatest("delta", {
        sessionId: "sess_1",
        turnId: "msg_early_delta",
        delta: "Hi there!",
      });
      await new Promise((r) => setTimeout(r, 35));
      const earlyDeltaTurns =
        (
          store.getState().sessionDetails as Record<
            string,
            { turns?: Array<{ id: string; reply?: string; userText?: string }> }
          >
        ).sess_1?.turns ?? [];
      assert.equal(earlyDeltaTurns.length, 1);
      assert.equal(earlyDeltaTurns[0]?.id, "msg_early_delta");
      assert.equal(earlyDeltaTurns[0]?.userText, "Hello");
      assert.equal(earlyDeltaTurns[0]?.reply, "Hi there!");
    } finally {
      store.dispose();
      if (prevES === undefined) {
        delete (globalThis as { EventSource?: unknown }).EventSource;
      } else {
        Object.defineProperty(globalThis, "EventSource", {
          value: prevES,
          configurable: true,
          writable: true,
        });
      }
      if (prevDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          value: prevDoc,
          configurable: true,
          writable: true,
        });
      }
    }
  });
});
