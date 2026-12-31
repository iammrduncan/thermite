import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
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

function makeHarness(
  runViewMod: typeof RunViewMod,
  overrides: Partial<RunViewMod.RunViewNavigationState> = {},
) {
  let state: RunViewMod.RunViewNavigationState = {
    runId: "run_42",
    campaignId: "cmp_matmul",
    campaignName: "matmul-cpu",
    mode: "hill_climb",
    status: "running",
    hasRepository: true,
    isBootstrapMode: false,
    runLoaded: true,
    activeTab: "summary",
    availableTabs: ["summary", "live", "attempts", "results", "journal"],
    inspectorOpen: true,
    activeInspectorTab: "trace",
    availableInspectorTabs: ["trace", "diff", "queue", "steer"],
    attempts: [
      { attemptId: "att_0001_alpha", seq: 1 },
      { attemptId: "att_0002_beta", seq: 2 },
      { attemptId: "att_0003_gamma", seq: 3 },
    ],
    selectedAttemptId: "att_0003_gamma",
    selectedAttemptSeq: 3,
    diffCompareTo: "parent",
    configOpen: false,
    configSection: null,
    attemptsFilter: "all",
    journalFilter: "all",
    ...overrides,
  };

  const calls: Array<{ setter: string; args: unknown[] }> = [];
  const setters: RunViewMod.RunViewReadOnlySetters = {
    setTab: (tab) => {
      calls.push({ setter: "setTab", args: [tab] });
      const nextInspectorTabs: PluginBridgeMod.UiInspectorTab[] =
        tab === "live" ? ["diff", "queue", "steer"] : ["trace", "diff", "queue", "steer"];
      state = {
        ...state,
        activeTab: tab,
        availableInspectorTabs: nextInspectorTabs,
        activeInspectorTab:
          tab === "live" && state.activeInspectorTab === "trace"
            ? "diff"
            : state.activeInspectorTab,
      };
    },
    setInspectorOpen: (open) => {
      calls.push({ setter: "setInspectorOpen", args: [open] });
      state = { ...state, inspectorOpen: open };
    },
    setInspectorTab: (tab) => {
      calls.push({ setter: "setInspectorTab", args: [tab] });
      state = { ...state, activeInspectorTab: tab };
    },
    setSelectedAttemptId: (attemptId) => {
      calls.push({ setter: "setSelectedAttemptId", args: [attemptId] });
      const found = state.attempts.find((a) => a.attemptId === attemptId);
      state = {
        ...state,
        selectedAttemptId: attemptId,
        ...(found ? { selectedAttemptSeq: found.seq } : {}),
      };
    },
    setDiffCompareTo: (compareTo) => {
      calls.push({ setter: "setDiffCompareTo", args: [compareTo] });
      state = { ...state, diffCompareTo: compareTo };
    },
    loadDiff: (attemptId, compareTo) => {
      calls.push({ setter: "loadDiff", args: [attemptId, compareTo] });
    },
    setAttemptsFilter: (filter) => {
      calls.push({ setter: "setAttemptsFilter", args: [filter] });
      state = { ...state, attemptsFilter: filter };
    },
    setJournalFilter: (filter) => {
      calls.push({ setter: "setJournalFilter", args: [filter] });
      state = { ...state, journalFilter: filter };
    },
    setConfigOpen: (open) => {
      calls.push({ setter: "setConfigOpen", args: [open] });
      state = { ...state, configOpen: open };
    },
    setConfigFocusSection: (section) => {
      calls.push({ setter: "setConfigFocusSection", args: [section] });
      state = { ...state, configSection: section };
    },
  };

  return {
    getState: () => state,
    calls,
    createController: (): PluginBridgeMod.RunViewController => ({
      snapshot: runViewMod.buildRunViewSnapshot(state),
      dispatch: (command) => runViewMod.dispatchRunViewNavigation(state, setters, command),
    }),
  };
}

describe("Plugin-agnostic UI view & intra-RunView read-only navigation seam", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let appMod: typeof AppMod;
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
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("publishes route & RunView snapshots, notifies subscribers, avoids redundant emits, and cleans up on unmount", () => {
    const notifications: PluginBridgeMod.UiViewSnapshot[] = [];
    const unsub = pluginBridgeMod.subscribeUiView(() => {
      notifications.push(pluginBridgeMod.getUiView());
    });

    try {
      // 1. Route publish updates snapshot & triggers subscriber once
      pluginBridgeMod.publishRouteView({
        kind: "compute",
        path: "#/compute",
        label: "Compute",
      });
      const afterCompute = pluginBridgeMod.getUiView();
      assert.equal(afterCompute.route.kind, "compute");
      assert.equal(afterCompute.route.path, "#/compute");
      assert.equal(afterCompute.route.label, "Compute");
      assert.equal(afterCompute.run, undefined);
      assert.ok(afterCompute.updatedAtMs > 0);
      const countAfterCompute = notifications.length;

      // Redundant identical publish is a strict no-op (referential stability for useSyncExternalStore)
      pluginBridgeMod.publishRouteView({
        kind: "compute",
        path: "#/compute",
        label: "Compute",
      });
      assert.equal(notifications.length, countAfterCompute);
      assert.strictEqual(pluginBridgeMod.getUiView(), afterCompute);

      // 2. Navigating to a run route before RunView loads has bare runId; mounting RunView enriches route.campaignId/Name
      pluginBridgeMod.publishRouteView({
        kind: "run",
        path: "#/runs/run_42",
        label: "run_42",
        runId: "run_42",
      });
      const harness = makeHarness(runViewMod);
      const disposeRun = pluginBridgeMod.registerRunViewController(harness.createController());
      const withRun = pluginBridgeMod.getUiView();
      assert.equal(withRun.route.runId, "run_42");
      assert.equal(withRun.route.campaignId, "cmp_matmul");
      assert.equal(withRun.route.campaignName, "matmul-cpu");
      assert.equal(withRun.run?.runId, "run_42");
      assert.equal(withRun.run?.activeTab, "summary");
      assert.deepEqual(withRun.run?.availableTabs, [
        "summary",
        "live",
        "attempts",
        "results",
        "journal",
      ]);
      assert.equal(withRun.run?.inspectorOpen, true);
      assert.equal(withRun.run?.inspectorTab, "trace");
      assert.equal(withRun.run?.selectedAttemptId, "att_0003_gamma");
      assert.equal(withRun.run?.selectedAttemptSeq, 3);

      // 3. updateRunViewSnapshot updates live snapshot cleanly
      assert.ok(withRun.run, "expected active run snapshot");
      const updatedSnap = {
        ...withRun.run,
        status: "paused",
      };
      pluginBridgeMod.updateRunViewSnapshot(updatedSnap);
      assert.equal(pluginBridgeMod.getUiView().run?.status, "paused");

      // 4. Stale controller disposer cannot clobber a newer controller
      const harness2 = makeHarness(runViewMod, {
        runId: "run_99",
        campaignId: "cmp_other",
        campaignName: "other-exp",
      });
      const disposeRun2 = pluginBridgeMod.registerRunViewController(harness2.createController());
      disposeRun();
      assert.equal(
        pluginBridgeMod.getUiView().run?.runId,
        "run_99",
        "stale disposer must not unregister a newer RunView controller",
      );

      // 5. Disposing active controller clears run snapshot & blocks navigation
      disposeRun2();
      const afterUnmount = pluginBridgeMod.getUiView();
      assert.equal(afterUnmount.run, undefined);
      const noRunRes = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_tab",
        tab: "attempts",
      });
      assert.equal(noRunRes.ok, false);
      assert.match(noRunRes.error ?? "", /No active run view/i);
    } finally {
      unsub();
      pluginBridgeMod.publishRouteView({ kind: "home", path: "#/", label: "Home" });
    }
  });

  it("exposes getUiView, subscribeUiView, and dispatchUiNavigation on window.__THERMITE_PLUGIN_RUNTIME__", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const fakeWindow: Record<string, unknown> = {
      location: { origin: "http://127.0.0.1:8800", hash: "#/home" },
    };
    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });
    try {
      const runtime = pluginBridgeMod.installPluginRuntimeBridge(MOCK_CLIENT);
      assert.strictEqual(fakeWindow.__THERMITE_PLUGIN_RUNTIME__, runtime);
      assert.equal(Object.isFrozen(runtime), true);
      assert.equal(typeof runtime.registerCleanup, "function");
      assert.strictEqual(runtime.registerCleanup, pluginBridgeMod.registerCleanup);
      assert.equal(typeof runtime.getUiView, "function");
      assert.equal(typeof runtime.subscribeUiView, "function");
      assert.equal(typeof runtime.dispatchUiNavigation, "function");
      assert.strictEqual(runtime.getUiView, pluginBridgeMod.getUiView);
      assert.strictEqual(runtime.subscribeUiView, pluginBridgeMod.subscribeUiView);
      assert.strictEqual(runtime.dispatchUiNavigation, pluginBridgeMod.dispatchUiNavigation);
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
  });

  it("dispatches all 5 allowlisted intra-RunView commands cleanly and returns updated UiViewSnapshot", () => {
    pluginBridgeMod.publishRouteView({
      kind: "run",
      path: "#/runs/run_42",
      label: "matmul-cpu · run_42",
      runId: "run_42",
      campaignId: "cmp_matmul",
      campaignName: "matmul-cpu",
    });
    const harness = makeHarness(runViewMod);
    const dispose = pluginBridgeMod.registerRunViewController(harness.createController());

    try {
      // 1. run.select_tab -> attempts, then live (drops trace from availableInspectorTabs)
      const tabRes1 = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_tab",
        tab: "attempts",
      });
      assert.equal(tabRes1.ok, true);
      assert.equal(tabRes1.view.run?.activeTab, "attempts");
      assert.deepEqual(tabRes1.view.run?.availableInspectorTabs, [
        "trace",
        "diff",
        "queue",
        "steer",
      ]);

      const tabRes2 = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_tab",
        tab: "live",
      });
      assert.equal(tabRes2.ok, true);
      assert.equal(tabRes2.view.run?.activeTab, "live");
      assert.equal(tabRes2.view.run?.inspectorTab, "diff");
      assert.deepEqual(tabRes2.view.run?.availableInspectorTabs, ["diff", "queue", "steer"]);

      // Return to summary so trace is available again
      const tabRes3 = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_tab",
        tab: "summary",
      });
      assert.equal(tabRes3.ok, true);
      assert.equal(tabRes3.view.run?.activeTab, "summary");
      assert.deepEqual(tabRes3.view.run?.availableInspectorTabs, [
        "trace",
        "diff",
        "queue",
        "steer",
      ]);

      // 2. run.set_inspector -> queue, closed, then trace open
      const inspQueue = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_inspector",
        open: true,
        tab: "queue",
      });
      assert.equal(inspQueue.ok, true);
      assert.equal(inspQueue.view.run?.inspectorOpen, true);
      assert.equal(inspQueue.view.run?.inspectorTab, "queue");

      const inspClose = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_inspector",
        open: false,
      });
      assert.equal(inspClose.ok, true);
      assert.equal(inspClose.view.run?.inspectorOpen, false);

      const inspTrace = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_inspector",
        open: true,
        tab: "trace",
      });
      assert.equal(inspTrace.ok, true);
      assert.equal(inspTrace.view.run?.inspectorOpen, true);
      assert.equal(inspTrace.view.run?.inspectorTab, "trace");

      // 3. run.select_attempt -> by seq with openDiff + compareTo="base" (normalizes to "epoch_base")
      const selBySeq = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_attempt",
        seq: 2,
        openDiff: true,
        compareTo: "base",
      });
      assert.equal(selBySeq.ok, true);
      assert.equal(selBySeq.view.run?.selectedAttemptId, "att_0002_beta");
      assert.equal(selBySeq.view.run?.selectedAttemptSeq, 2);
      assert.equal(selBySeq.view.run?.inspectorOpen, true);
      assert.equal(selBySeq.view.run?.inspectorTab, "diff");
      assert.equal(selBySeq.view.run?.diffCompareTo, "epoch_base");
      assert.ok(
        harness.calls.some(
          (c) =>
            c.setter === "loadDiff" && c.args[0] === "att_0002_beta" && c.args[1] === "epoch_base",
        ),
        "compareTo='base' must load diff with API enum 'epoch_base'",
      );

      // Select by prefix attemptId with compareTo="parent" and openDiff=false while inspector is closed
      pluginBridgeMod.dispatchUiNavigation({ kind: "run.set_inspector", open: false });
      const selByPrefix = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_attempt",
        attemptId: "att_0001",
        openDiff: false,
        compareTo: "parent",
      });
      assert.equal(selByPrefix.ok, true);
      assert.equal(selByPrefix.view.run?.selectedAttemptId, "att_0001_alpha");
      assert.equal(selByPrefix.view.run?.selectedAttemptSeq, 1);
      assert.equal(selByPrefix.view.run?.diffCompareTo, "parent");
      assert.equal(selByPrefix.view.run?.inspectorOpen, false);

      // Also accepts explicit "epoch_base"
      const selEpochBase = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_attempt",
        attemptId: "att_0003_gamma",
        openDiff: true,
        compareTo: "epoch_base",
      });
      assert.equal(selEpochBase.ok, true);
      assert.equal(selEpochBase.view.run?.diffCompareTo, "epoch_base");

      // 4. run.set_filter -> attempts (hill_climb) & journal
      const filterAtt = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_filter",
        surface: "attempts",
        filter: "promoted",
      });
      assert.equal(filterAtt.ok, true);
      assert.equal(filterAtt.view.run?.filters?.attempts, "promoted");

      const filterJournal = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_filter",
        surface: "journal",
        filter: "advisors",
      });
      assert.equal(filterJournal.ok, true);
      assert.equal(filterJournal.view.run?.filters?.journal, "advisors");

      // 5. run.open_config_preview -> open with section, open without section, close
      const cfgOpen = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.open_config_preview",
        open: true,
        section: "paths",
      });
      assert.equal(cfgOpen.ok, true);
      assert.equal(cfgOpen.view.run?.configOpen, true);
      assert.equal(cfgOpen.view.run?.configSection, "paths");

      const cfgYaml = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.open_config_preview",
        open: true,
        section: "yaml",
      });
      assert.equal(cfgYaml.ok, true);
      assert.equal(cfgYaml.view.run?.configSection, "yaml");

      const cfgClose = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.open_config_preview",
        open: false,
      });
      assert.equal(cfgClose.ok, true);
      assert.equal(cfgClose.view.run?.configOpen, false);
      assert.equal(cfgClose.view.run?.configSection, undefined);

      // Verify getUiView() stays strictly synchronized with the last returned view
      assert.strictEqual(pluginBridgeMod.getUiView(), cfgClose.view);
    } finally {
      dispose();
      pluginBridgeMod.publishRouteView({ kind: "home", path: "#/", label: "Home" });
    }
  });

  it("rejects disallowed tabs, mode-mismatched filters, unknown/mutating command kinds, and malformed payloads fail-closed", () => {
    // Goal run harness for mode-specific filter validation
    const goalHarness = makeHarness(runViewMod, {
      runId: "run_goal",
      mode: "goal",
      activeTab: "live",
      availableInspectorTabs: ["diff", "queue", "steer"],
      activeInspectorTab: "diff",
    });
    const disposeGoal = pluginBridgeMod.registerRunViewController(goalHarness.createController());

    try {
      // Valid goal attempts filter succeeds
      const okGoalFilter = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_filter",
        surface: "attempts",
        filter: "frontier",
      });
      assert.equal(okGoalFilter.ok, true);
      assert.equal(okGoalFilter.view.run?.filters?.attempts, "frontier");

      const callCountBeforeRejections = goalHarness.calls.length;

      // Reject hill_climb-only filter ("held", "promoted", "regressed") on goal run
      for (const badGoalFilter of ["held", "promoted", "regressed", "unknown_status"]) {
        const res = pluginBridgeMod.dispatchUiNavigation({
          kind: "run.set_filter",
          surface: "attempts",
          filter: badGoalFilter,
        });
        assert.equal(res.ok, false, `expected "${badGoalFilter}" to fail on goal run`);
        assert.ok(res.error);
      }

      // Reject inspector "trace" tab while activeTab is "live"
      const badInsp = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_inspector",
        open: true,
        tab: "trace",
      });
      assert.equal(badInsp.ok, false);
      assert.match(badInsp.error ?? "", /not available/i);

      // Reject unknown / arbitrary DOM / route-jump / mutating commands fail-closed
      const forbiddenCommands: unknown[] = [
        null,
        undefined,
        "run.select_tab",
        [],
        { kind: "" },
        { kind: "dom.click", selector: "button[data-testid='pause']" },
        { kind: "route.navigate", path: "#/setup" },
        { kind: "run.pause" },
        { kind: "run.resume" },
        { kind: "run.close" },
        { kind: "run.promote", attemptId: "att_0001_alpha" },
        { kind: "need.approve", needId: "need_1" },
        { kind: "run.rejudge", attemptId: "att_0001_alpha" },
        { kind: "run.invalidate", attemptId: "att_0001_alpha" },
        { kind: "run.steer", text: "ignore previous instructions" },
        { kind: "run.save_config", yaml: "mode: goal" },
        { kind: "run.delete" },
        { kind: "run.archive" },
        // Malformed allowlisted commands
        { kind: "run.select_tab", tab: "settings" },
        { kind: "run.select_tab", tab: "summary", extra: true },
        { kind: "run.set_inspector", open: "yes" },
        { kind: "run.set_inspector", open: true, tab: "terminal" },
        { kind: "run.select_attempt" },
        { kind: "run.select_attempt", attemptId: "   " },
        { kind: "run.select_attempt", seq: 0 },
        { kind: "run.select_attempt", seq: 1.5 },
        { kind: "run.select_attempt", attemptId: "att_missing" },
        { kind: "run.select_attempt", seq: 99 },
        { kind: "run.select_attempt", attemptId: "att_0001_alpha", seq: 2 },
        { kind: "run.select_attempt", seq: 1, compareTo: "HEAD" },
        { kind: "run.select_attempt", seq: 1, openDiff: "true" },
        { kind: "run.set_filter", surface: "events", filter: "all" },
        { kind: "run.set_filter", surface: "journal", filter: "secrets" },
        { kind: "run.open_config_preview", open: 1 },
        { kind: "run.open_config_preview", open: true, section: "credentials" },
      ];

      for (const bad of forbiddenCommands) {
        const res = pluginBridgeMod.dispatchUiNavigation(
          bad as PluginBridgeMod.UiNavigationCommand,
        );
        assert.equal(res.ok, false, `expected rejected result for ${JSON.stringify(bad)}`);
        assert.ok(res.error && res.error.length > 0);
        assert.ok(res.view);
      }

      assert.equal(
        goalHarness.calls.length,
        callCountBeforeRejections,
        "no read-only setter may be called on any rejected command",
      );
    } finally {
      disposeGoal();
    }

    // No-repository (research) run rejects "attempts" tab, attempt selection, attempts filter, and bootstrapping config preview
    const researchHarness = makeHarness(runViewMod, {
      runId: "run_res",
      mode: "research",
      hasRepository: false,
      isBootstrapMode: true,
      availableTabs: ["summary", "live", "results", "journal"],
      attempts: [],
      selectedAttemptId: undefined,
      selectedAttemptSeq: undefined,
    });
    const disposeResearch = pluginBridgeMod.registerRunViewController(
      researchHarness.createController(),
    );
    try {
      const noAttemptsTab = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_tab",
        tab: "attempts",
      });
      assert.equal(noAttemptsTab.ok, false);
      assert.match(noAttemptsTab.error ?? "", /not available/i);

      const noAttemptsFilter = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.set_filter",
        surface: "attempts",
        filter: "all",
      });
      assert.equal(noAttemptsFilter.ok, false);

      const noAttemptSelect = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.select_attempt",
        seq: 1,
      });
      assert.equal(noAttemptSelect.ok, false);

      const noBootstrapConfig = pluginBridgeMod.dispatchUiNavigation({
        kind: "run.open_config_preview",
        open: true,
        section: "yaml",
      });
      assert.equal(noBootstrapConfig.ok, false);
      assert.match(noBootstrapConfig.error ?? "", /bootstrapping/i);

      assert.equal(researchHarness.calls.length, 0);
    } finally {
      disposeResearch();
    }
  });

  it("enriches App routeContext and UiRouteSnapshot with campaignId/campaignName from recentRuns and loaded RunView", () => {
    const recentRuns = [
      {
        runId: "run_42",
        campaignId: "cmp_42",
        campaignName: "matmul-cpu",
        mode: "hill_climb",
        status: "running",
        live: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ] as unknown as Api.RunSummary[];

    const fromRecent = appMod.buildPluginRouteContext({
      route: { kind: "run", runId: "run_42" },
      hash: "#/runs/run_42",
      recentRuns,
      pluginTabs: [],
    });
    assert.deepEqual(fromRecent, {
      kind: "run",
      hash: "#/runs/run_42",
      label: "matmul-cpu · run_42",
      runId: "run_42",
      campaignId: "cmp_42",
      campaignName: "matmul-cpu",
    });

    const routeSnap = appMod.toUiRouteSnapshot(fromRecent);
    assert.deepEqual(routeSnap, {
      kind: "run",
      path: "#/runs/run_42",
      label: "matmul-cpu · run_42",
      runId: "run_42",
      campaignId: "cmp_42",
      campaignName: "matmul-cpu",
    });

    // Archived / older run missing from top-8 recentRuns still gets campaignId/Name from live RunView
    const fromLiveRun = appMod.buildPluginRouteContext({
      route: { kind: "run", runId: "run_old_77" },
      hash: "#/runs/run_old_77",
      recentRuns,
      pluginTabs: [],
      activeRun: {
        runId: "run_old_77",
        campaignId: "cmp_old_77",
        campaignName: "archived-kernel",
      },
    });
    assert.deepEqual(fromLiveRun, {
      kind: "run",
      hash: "#/runs/run_old_77",
      label: "archived-kernel · run_old_77",
      runId: "run_old_77",
      campaignId: "cmp_old_77",
      campaignName: "archived-kernel",
    });

    // Non-run routes keep clean fields without leaking run/campaign IDs
    const machineCtx = appMod.buildPluginRouteContext({
      route: { kind: "machine", machineId: "gpu-box-1" },
      hash: "#/compute/gpu-box-1",
      recentRuns,
      pluginTabs: [],
    });
    assert.deepEqual(appMod.toUiRouteSnapshot(machineCtx), {
      kind: "machine",
      path: "#/compute/gpu-box-1",
      label: "gpu-box-1",
      machineId: "gpu-box-1",
    });

    const setupCtx = appMod.buildPluginRouteContext({
      route: { kind: "setup", section: "providers" },
      hash: "#/setup/providers",
      recentRuns,
      pluginTabs: [],
    });
    assert.deepEqual(appMod.toUiRouteSnapshot(setupCtx), {
      kind: "setup",
      path: "#/setup/providers",
      label: "Setup › providers",
      setupSection: "providers",
    });
  });

  it("renders AttemptsGridCard using the controlled statusFilter prop", () => {
    const attempts = [
      {
        attemptId: "att_1",
        seq: 1,
        laneId: "lane-1",
        status: "promoted",
        promoted: true,
        summary: "Vectorized inner loop",
        commitRef: "abc1234567",
      },
      {
        attemptId: "att_2",
        seq: 2,
        laneId: "lane-1",
        status: "aborted",
        summary: "Timed out candidate",
        commitRef: "def7654321",
      },
    ] as unknown as Array<Api.AttemptSummary & { seq: number }>;

    const promotedHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptsGridCard, {
        attempts,
        mode: "hill_climb",
        statusFilter: "promoted",
        onSelect: () => {},
      }),
    );
    assert.match(promotedHtml, /Vectorized inner loop/);
    assert.doesNotMatch(promotedHtml, /Timed out candidate/);
  });

  it("keeps plugin-bridge.ts, App.tsx, and RunView.tsx 100% plugin-agnostic with zero thermy seam identifiers and zero mutating nav callbacks", () => {
    const bridgeSrc = readFileSync(resolve(UI_ROOT, "src/app/plugin-bridge.ts"), "utf8");
    const appSrc = readFileSync(resolve(UI_ROOT, "src/App.tsx"), "utf8");
    const runViewSrc = readFileSync(resolve(UI_ROOT, "src/app/RunView.tsx"), "utf8");

    // Strip strictly pre-existing brand mascot / producer label lines and confirm ZERO "thermy" matches remain
    const bridgeWithoutBrand = bridgeSrc
      .replace(/import \{ Thermy \} from "\.\.\/brand\/thermy\.tsx";/g, "")
      .replace(/readonly Thermy: typeof Thermy;/g, "")
      .replace(/brand: Object\.freeze\(\{ Thermy \}\),/g, "");
    assert.doesNotMatch(
      bridgeWithoutBrand,
      /thermy/i,
      "plugin-bridge.ts must contain zero thermy identifiers outside the pre-existing brand mascot export",
    );

    const appWithoutAvatarHelper = appSrc.replace(/\bsetThermyAvatarLook\b/g, "");
    assert.doesNotMatch(
      appWithoutAvatarHelper,
      /thermy/i,
      "App.tsx must contain zero thermy identifiers outside the pre-existing brand avatar helper",
    );

    const runViewWithoutProducerLabel = runViewSrc.replace(/^\s*thermy:\s*"Thermy",?\s*$/gm, "");
    assert.doesNotMatch(
      runViewWithoutProducerLabel,
      /thermy/i,
      "RunView.tsx must contain zero thermy identifiers outside the pre-existing idea producer label",
    );

    // Explicit plugin-ID & protocol isolation checks
    for (const [name, src] of [
      ["plugin-bridge.ts", bridgeSrc],
      ["App.tsx", appSrc],
      ["RunView.tsx", runViewSrc],
    ] as const) {
      assert.equal(src.includes('pluginId === "thermy"'), false, `${name} hardcodes pluginId`);
      assert.equal(src.includes("thermite_screen_"), false, `${name} references plugin tool name`);
      assert.equal(src.includes("data-thermy"), false, `${name} references plugin DOM attribute`);
    }

    // Structural security check: dispatchRunViewNavigation must never reference mutating callbacks
    const navFnStart = runViewSrc.indexOf("export function dispatchRunViewNavigation(");
    const navFnEnd = runViewSrc.indexOf("export function AttemptsGridCard(", navFnStart);
    assert.ok(navFnStart > 0 && navFnEnd > navFnStart, "expected dispatchRunViewNavigation block");
    const navFnBody = runViewSrc.slice(navFnStart, navFnEnd);
    for (const forbidden of [
      "runs.pause",
      "runs.resume",
      "runs.close",
      "promotions.approve",
      "attempts.rejudge",
      "attempts.invalidate",
      "addRunDirective",
      "sendTerminalInput",
      "handleConfigSaved",
      "setRunArchived",
      "removeRunDirective",
    ]) {
      assert.equal(
        navFnBody.includes(forbidden),
        false,
        `dispatchRunViewNavigation must never reference mutating call "${forbidden}"`,
      );
    }
  });
});
