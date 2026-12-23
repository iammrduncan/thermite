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
          pluginCalls.push({ method, path, body: parsedInput, actionName });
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
              return {
                sessions: [
                  {
                    id: "sess_1",
                    title: "Morning check",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    current: true,
                    turnCount: defaultTurns.length,
                  },
                ],
                next: null,
              };
            case "thermy.session_get":
              return {
                session: {
                  id: "sess_1",
                  title: "Morning check",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  current: true,
                  turns: defaultTurns,
                },
              };
            case "thermy.send":
              return { sessionId: "sess_1", messageId: "msg_1", handled: true };
            case "thermy.stop":
              return { stopped: true, sessionId: "sess_1" };
            case "thermy.new_session":
              return { sessionId: "sess_2", title: "Fresh chat" };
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
            case "thermy.inbox_reply":
              return { itemId: "need_1", sessionId: "sess_1", messageId: "msg_2" };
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

    // 3. Validate H4: providers.models fetches once per providerId and caches
    const modelsCallCountBefore = coreCalls.filter((c) => c.action === "providers.models").length;
    const cachedModels = await store.loadProviderModels("prov_anthropic");
    assert.deepEqual(cachedModels, ["claude-sonnet-4-6", "claude-haiku-4-5-live"]);
    assert.equal(
      coreCalls.filter((c) => c.action === "providers.models").length,
      modelsCallCountBefore,
      "second loadProviderModels for same providerId must hit cache",
    );
    const openaiModels = await store.loadProviderModels("prov_openai");
    assert.deepEqual(openaiModels, ["gpt-5.4", "gpt-5.4-mini"]);
    assert.equal(
      coreCalls.filter((c) => c.action === "providers.models").length,
      modelsCallCountBefore + 1,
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
    const dispose = ThermyUiClient.registerThermyUi(rt);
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
              kind: "plugin",
              pluginId: "thermy",
              hash: "#/plugins/thermy",
              label: "Thermy",
            },
          }),
        ),
      );
      assert.match(
        cornerHtml,
        /data-testid="thermy-corner-popover"/,
        "L11: Corner surface delegates suppression generically to App.tsx",
      );
      assert.match(cornerHtml, /data-mg-surface="popover"/);
      assert.match(cornerHtml, /var\(--elev-dialog\)/);
      assert.match(cornerHtml, /title="Close \(Ctrl\+J\)"/);

      // Closed corner button adapts shortcut hint to viewer platform (Windows/Linux -> Ctrl+J, macOS -> ⌘J)
      const closedCornerHtml = renderToStaticMarkup(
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
});
