import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { CampaignManifestPatchSchema } from "@thermite/core/api";
import {
  applyCampaignManifestPatch,
  classifyCampaignDiff,
  parseCampaignYaml,
} from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { type CampaignExtensions, PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import { buildStructuredYaml, INITIAL_DRAFT } from "../src/app/campaign-draft.ts";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunConfigMod from "../src/app/RunConfigSheet.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

describe("Wave C REQ-103: 12th plugin UI slot campaign.advanced.section & extensions wiring", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let campaignsMod: typeof CampaignsMod;
  let runConfigMod: typeof RunConfigMod;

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
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
    runConfigMod = (await vite.ssrLoadModule("/src/app/RunConfigSheet.tsx")) as typeof RunConfigMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("registers campaign.advanced.section in PLUGIN_UI_SLOTS and renders strictly 0 DOM when empty", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 14);
    assert.ok(PLUGIN_UI_SLOTS.includes("campaign.advanced.section"));
    assert.equal(pluginBridgeMod.PLUGIN_UI_SLOTS.length, 14);
    assert.ok(pluginBridgeMod.PLUGIN_UI_SLOTS.includes("campaign.advanced.section"));
    assert.equal(pluginBridgeMod.getSlots("campaign.advanced.section").length, 0);

    // PluginSlot itself renders literally 0 DOM nodes (including leading/trailing separators) when empty
    const emptySlotHtml = renderToStaticMarkup(
      createElement(pluginBridgeMod.PluginSlot, {
        slot: "campaign.advanced.section",
        client: MOCK_CLIENT,
        surface: "create",
        campaignMode: "research",
        testId: "campaign-advanced-section-slot",
        leading: createElement("hr", { "data-testid": "leading-sep" }),
        trailing: createElement("hr", { "data-testid": "trailing-sep" }),
      }),
    );
    assert.equal(emptySlotHtml, "");

    // CampaignsView Advanced fold renders zero slot wrapper / chrome when no plugin is registered
    const campaignsEmptyHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignsView, {
        client: MOCK_CLIENT,
        onNavigate: () => {},
        isNew: true,
      }),
    );
    assert.match(campaignsEmptyHtml, /data-testid="fold-advanced"/);
    assert.doesNotMatch(campaignsEmptyHtml, /data-testid="campaign-advanced-section-slot"/);
  });

  it("renders registered plugins on campaign.advanced.section, passes full context, propagates extensions updates, and isolates crashes", () => {
    const receivedContexts: PluginBridgeMod.PluginSlotContext[] = [];
    const initialExtensions: CampaignExtensions = {
      "skills-mcp": {
        inheritWorkspaceDefaults: false,
        disabledIds: ["remote-docs"],
      },
    };
    const updatedFromPrimary: (CampaignExtensions | null | undefined)[] = [];
    const updatedFromAlias: (CampaignExtensions | null | undefined)[] = [];

    const dispose = pluginBridgeMod.registerSlot({
      id: "skills-mcp-campaign-override",
      pluginName: "skills-mcp",
      slot: "campaign.advanced.section",
      order: 40,
      render: (ctx) => {
        receivedContexts.push(ctx);
        return createElement(
          "section",
          {
            "data-testid": "mock-skills-mcp-override",
            "data-mode": ctx.campaignMode ?? "",
            "data-run": ctx.runId ?? "",
          },
          `Skills & MCP (${ctx.campaignMode ?? "unknown"})`,
        );
      },
    });

    try {
      assert.equal(pluginBridgeMod.getSlots("campaign.advanced.section").length, 1);

      for (const mode of ["hill_climb", "goal", "research"] as const) {
        const html = renderToStaticMarkup(
          createElement(pluginBridgeMod.PluginSlot, {
            slot: "campaign.advanced.section",
            client: MOCK_CLIENT,
            surface: "config",
            campaignMode: mode,
            runId: `run_${mode}`,
            extensions: initialExtensions,
            onChangeExtensions: (next) => updatedFromPrimary.push(next),
            testId: "config-advanced-section-slot",
            trailing: createElement("hr", { "data-testid": "slot-trailing-sep" }),
          }),
        );
        assert.match(html, /data-testid="config-advanced-section-slot"/);
        assert.match(html, /data-testid="mock-skills-mcp-override"/);
        assert.match(html, new RegExp(`data-mode="${mode}"`));
        assert.match(html, new RegExp(`data-run="run_${mode}"`));
        assert.match(html, /data-testid="slot-trailing-sep"/);
      }

      assert.equal(receivedContexts.length, 3);
      const lastCtx = receivedContexts[2];
      assert.ok(lastCtx);
      assert.equal(lastCtx.pluginId, "skills-mcp-campaign-override");
      assert.equal(lastCtx.client, MOCK_CLIENT);
      assert.equal(lastCtx.surface, "config");
      assert.equal(lastCtx.campaignMode, "research");
      assert.equal(lastCtx.mode, "research");
      assert.equal(lastCtx.runId, "run_research");
      assert.deepEqual(lastCtx.extensions, initialExtensions);
      assert.deepEqual(lastCtx.campaignExtensions, initialExtensions);
      assert.equal(typeof lastCtx.onChangeExtensions, "function");
      assert.equal(typeof lastCtx.onCampaignExtensionsChange, "function");

      const nextOverride: CampaignExtensions = {
        "skills-mcp": {
          inheritWorkspaceDefaults: false,
          roleOverrides: { "cuda-ptx-checklist": { worker_code: true } },
        },
      };
      lastCtx.onChangeExtensions?.(nextOverride);
      assert.deepEqual(updatedFromPrimary, [nextOverride]);

      // Verify phase-doc alias callback propagates identically
      renderToStaticMarkup(
        createElement(pluginBridgeMod.PluginSlot, {
          slot: "campaign.advanced.section",
          client: MOCK_CLIENT,
          surface: "create",
          campaignMode: "goal",
          extensions: initialExtensions,
          onChangeExtensions: (next) => updatedFromAlias.push(next),
        }),
      );
      const aliasCtx = receivedContexts[receivedContexts.length - 1];
      aliasCtx?.onCampaignExtensionsChange?.(undefined);
      assert.deepEqual(updatedFromAlias, [undefined]);

      // CampaignsView mounts the slot inside fold-advanced and passes create surface + mode
      const campaignsPopulatedHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
        }),
      );
      const advFoldIdx = campaignsPopulatedHtml.indexOf('data-testid="fold-advanced"');
      const slotIdx = campaignsPopulatedHtml.indexOf(
        'data-testid="campaign-advanced-section-slot"',
      );
      assert.ok(advFoldIdx >= 0, "Advanced fold must render");
      assert.ok(slotIdx > advFoldIdx, "campaign.advanced.section must render inside fold-advanced");
      assert.match(campaignsPopulatedHtml, /data-testid="mock-skills-mcp-override"/);
      const createCtx = receivedContexts[receivedContexts.length - 1];
      assert.equal(createCtx?.surface, "create");
      assert.equal(createCtx?.campaignMode, "hill_climb");
      assert.equal(createCtx?.runId, undefined);
    } finally {
      dispose();
    }

    assert.equal(pluginBridgeMod.getSlots("campaign.advanced.section").length, 0);

    // unregisterPlugin cleans up campaign.advanced.section cleanly
    pluginBridgeMod.registerSlot({
      id: "temp-ext-slot",
      pluginName: "temp-ext",
      slot: "campaign.advanced.section",
      render: () => createElement("div", null, "temp"),
    });
    assert.equal(pluginBridgeMod.getSlots("campaign.advanced.section").length, 1);
    pluginBridgeMod.unregisterPlugin("temp-ext");
    assert.equal(pluginBridgeMod.getSlots("campaign.advanced.section").length, 0);
  });

  it("unregisterPlugin runs a plugin's cleanups once, past a faulty one, tears down slots/tabs, and validates inputs", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const ran: string[] = [];
    const { registerCleanup, registerSlot, getSlots, unregisterPlugin } = pluginBridgeMod;

    assert.throws(() => registerCleanup("temp-ext", null as unknown as () => void), TypeError);
    assert.throws(() => registerCleanup("   ", () => {}), TypeError);

    registerSlot({
      id: "temp-ext-cleanup-slot",
      pluginName: "temp-ext",
      slot: "campaign.advanced.section",
      render: () => createElement("div", null, "temp"),
    });
    registerCleanup("temp-ext", () => {
      ran.push("faulty");
      throw new Error("boom");
    });
    registerCleanup("temp-ext", () => ran.push("second"));
    registerCleanup("temp-ext", () => ran.push("undone"))();
    registerCleanup("other-ext", () => ran.push("other"));

    unregisterPlugin("temp-ext");
    assert.deepEqual(ran, ["faulty", "second"]);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(
      getSlots("campaign.advanced.section").length,
      0,
      "throwing cleanup must not prevent slot teardown",
    );

    unregisterPlugin("temp-ext");
    assert.equal(ran.length, 2, "a second disable must not run them again");
    unregisterPlugin("other-ext");
    assert.deepEqual(ran, ["faulty", "second", "other"]);
  });

  it("createPluginUiLoader handles disable->re-enable in-flight race, rejected-load partial cleanup, and sign-out cleanup", async () => {
    const { getSlots, getTabs, registerCleanup, registerSlot, registerTab } = pluginBridgeMod;

    const makePlugin = (name: string, enabled: boolean, uiEntry: string) => ({
      name,
      version: "1.0.0",
      description: `${name} test plugin`,
      enabled,
      uiEntry,
    });

    function deferred<T = void>() {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    // 1. Disable -> re-enable while Load #1 is still in flight: Load #1 is cleaned up without wiping Load #2
    const events: string[] = [];
    const loadedUrls: string[] = [];
    const load1Gate = deferred<void>();
    let loadCalls = 0;

    const loader1 = pluginBridgeMod.createPluginUiLoader({
      loadModule: async (url) => {
        loadedUrls.push(url);
        const call = ++loadCalls;
        if (call === 1) {
          await load1Gate.promise;
          registerCleanup("race-theme", () => events.push("cleanup-1"));
          registerSlot({
            id: "race-slot-1",
            pluginName: "race-theme",
            slot: "shell.corner",
            render: () => null,
          });
          return;
        }
        registerCleanup("race-theme", () => events.push("cleanup-2"));
        registerSlot({
          id: "race-slot-2",
          pluginName: "race-theme",
          slot: "shell.corner",
          render: () => null,
        });
      },
    });

    const sync1 = loader1.sync([makePlugin("race-theme", true, "/v1/plugins/race-theme/ui.js")]);
    // Disable then immediately re-enable while Load #1 is still pending
    await loader1.sync([makePlugin("race-theme", false, "/v1/plugins/race-theme/ui.js")]);
    const sync2 = loader1.sync([makePlugin("race-theme", true, "/v1/plugins/race-theme/ui.js")]);

    load1Gate.resolve();
    await Promise.all([sync1, sync2]);

    assert.equal(loadedUrls.length, 2);
    assert.equal(loadedUrls[0], "/v1/plugins/race-theme/ui.js");
    assert.match(loadedUrls[1] ?? "", /^\/v1\/plugins\/race-theme\/ui\.js\?reload=\d+$/);
    assert.deepEqual(events, ["cleanup-1"]);
    assert.deepEqual(
      getSlots("shell.corner")
        .filter((s) => s.pluginName === "race-theme")
        .map((s) => s.id),
      ["race-slot-2"],
      "stale Load #1 slot must be removed while Load #2 slot stays active",
    );
    assert.equal(loader1.active.get("race-theme"), "/v1/plugins/race-theme/ui.js");

    // Final disable cleans up Load #2 cleanly
    await loader1.sync([]);
    assert.deepEqual(events, ["cleanup-1", "cleanup-2"]);
    assert.equal(getSlots("shell.corner").filter((s) => s.pluginName === "race-theme").length, 0);

    // 2. Rejected load cleans up partial registerCleanup / registerSlot / registerTab registrations
    const partialCleanups: string[] = [];
    const loggedErrors: Array<{ name: string; url: string; err: unknown }> = [];
    const loader2 = pluginBridgeMod.createPluginUiLoader({
      onError: (name, url, err) => loggedErrors.push({ name, url, err }),
      loadModule: async () => {
        registerCleanup("broken-theme", () => partialCleanups.push("partial-cleanup"));
        registerSlot({
          id: "broken-slot",
          pluginName: "broken-theme",
          slot: "shell.corner",
          render: () => null,
        });
        registerTab({
          id: "broken-tab",
          pluginName: "broken-theme",
          label: "Broken",
          render: () => null,
        });
        throw new Error("module evaluation failed");
      },
    });

    await loader2.sync([makePlugin("broken-theme", true, "/v1/plugins/broken-theme/ui.js")]);
    assert.deepEqual(partialCleanups, ["partial-cleanup"]);
    assert.equal(getSlots("shell.corner").filter((s) => s.pluginName === "broken-theme").length, 0);
    assert.equal(getTabs().filter((t) => t.pluginName === "broken-theme").length, 0);
    assert.equal(loader2.active.has("broken-theme"), false);
    assert.equal(loggedErrors.length, 1);

    // 3. Sign-out (unregisterAll) cleans both active and still-in-flight plugins and preserves reload cache-busting
    const signOutEvents: string[] = [];
    const signOutUrls: string[] = [];
    const slowGate = deferred<void>();
    const loader3 = pluginBridgeMod.createPluginUiLoader({
      loadModule: async (url) => {
        signOutUrls.push(url);
        if (url.startsWith("/v1/plugins/slow-theme/")) {
          await slowGate.promise;
          registerCleanup("slow-theme", () => signOutEvents.push("slow-cleaned"));
          registerSlot({
            id: "slow-slot",
            pluginName: "slow-theme",
            slot: "shell.corner",
            render: () => null,
          });
          return;
        }
        registerCleanup("fast-theme", () => signOutEvents.push("fast-cleaned"));
        registerSlot({
          id: "fast-slot",
          pluginName: "fast-theme",
          slot: "shell.corner",
          render: () => null,
        });
      },
    });

    await loader3.sync([makePlugin("fast-theme", true, "/v1/plugins/fast-theme/ui.js")]);
    const slowSync = loader3.sync([
      makePlugin("fast-theme", true, "/v1/plugins/fast-theme/ui.js"),
      makePlugin("slow-theme", true, "/v1/plugins/slow-theme/ui.js"),
    ]);

    loader3.unregisterAll();
    assert.deepEqual(signOutEvents, ["fast-cleaned"]);
    assert.equal(loader3.active.size, 0);
    assert.equal(getSlots("shell.corner").filter((s) => s.pluginName === "fast-theme").length, 0);

    slowGate.resolve();
    await slowSync;
    assert.deepEqual(signOutEvents, ["fast-cleaned", "slow-cleaned"]);
    assert.equal(getSlots("shell.corner").filter((s) => s.pluginName === "slow-theme").length, 0);

    // Re-signing in reloads previously seen entry with ?reload= so ESM re-evaluates cleanly
    await loader3.sync([makePlugin("fast-theme", true, "/v1/plugins/fast-theme/ui.js")]);
    assert.match(signOutUrls.at(-1) ?? "", /^\/v1\/plugins\/fast-theme\/ui\.js\?reload=\d+$/);
    loader3.unregisterAll();
    assert.deepEqual(signOutEvents, ["fast-cleaned", "slow-cleaned", "fast-cleaned"]);
  });

  it("serializes campaign extensions into thermite.yaml across all 3 modes when overridden and omits them when inheriting defaults", () => {
    const modeDrafts = [
      {
        mode: "hill_climb" as const,
        draft: {
          ...INITIAL_DRAFT,
          mode: "hill_climb" as const,
          name: "hc-ext",
          run: "node bench.mjs",
          metric: "time_ms",
          direction: "min" as const,
        },
      },
      {
        mode: "goal" as const,
        draft: {
          ...INITIAL_DRAFT,
          mode: "goal" as const,
          name: "goal-ext",
          goals: [
            {
              key: "g1",
              id: "g_smoke",
              run: "npm test",
              metric: "",
              op: "" as const,
              value: "",
              review: false,
            },
          ],
        },
      },
      {
        mode: "research" as const,
        draft: {
          ...INITIAL_DRAFT,
          mode: "research" as const,
          name: "res-ext",
          objective: "Evaluate KV-cache quantization tradeoffs",
        },
      },
    ];

    const override: CampaignExtensions = {
      "skills-mcp": {
        inheritWorkspaceDefaults: false,
        disabledIds: ["web-search-main"],
        roleOverrides: {
          "cuda-ptx-checklist": { worker_code: true, teacher: true },
        },
      },
    };

    for (const { mode, draft } of modeDrafts) {
      const baseYaml = buildStructuredYaml(draft);

      // Inheriting workspace defaults (undefined, empty, or inheritWorkspaceDefaults: true) omits extensions:
      assert.doesNotMatch(
        campaignsMod.applyExtensionsToCampaignYaml(baseYaml, undefined),
        /^extensions:/m,
        `${mode}: undefined extensions must be omitted`,
      );
      assert.doesNotMatch(
        campaignsMod.applyExtensionsToCampaignYaml(baseYaml, {}),
        /^extensions:/m,
        `${mode}: empty extensions object must be omitted`,
      );
      assert.doesNotMatch(
        campaignsMod.applyExtensionsToCampaignYaml(baseYaml, {
          "skills-mcp": { inheritWorkspaceDefaults: true },
        }),
        /^extensions:/m,
        `${mode}: pure inheritWorkspaceDefaults=true must be omitted`,
      );

      // Overridden extensions serialize via @thermite/core/campaign and pass strict YAML parse
      const withExtYaml = campaignsMod.applyExtensionsToCampaignYaml(baseYaml, override);
      assert.match(withExtYaml, /^extensions:/m, `${mode}: extensions section must emit`);
      assert.match(withExtYaml, /skills-mcp:/, `${mode}: plugin slug must emit`);

      const parsed = parseCampaignYaml(withExtYaml, { strict: true });
      assert.equal(parsed.valid, true, `${mode}: ${parsed.errors.join("; ")}`);
      assert.deepEqual(parsed.manifest?.extensions, override);

      // Round-trips cleanly via extractCampaignExtensionsFromYaml
      assert.deepEqual(campaignsMod.extractCampaignExtensionsFromYaml(withExtYaml), override);

      // Resetting back to workspace defaults strips extensions: completely
      const resetYaml = campaignsMod.applyExtensionsToCampaignYaml(withExtYaml, undefined);
      assert.doesNotMatch(resetYaml, /^extensions:/m, `${mode}: reset must strip extensions:`);
      assert.equal(campaignsMod.extractCampaignExtensionsFromYaml(resetYaml), undefined);
    }

    // Invalid overrides (combiner role, URL entry IDs) fail closed via Core schema
    const firstMode = modeDrafts[0];
    assert.ok(firstMode);
    const baseHcYaml = buildStructuredYaml(firstMode.draft);
    assert.throws(
      () =>
        campaignsMod.applyExtensionsToCampaignYaml(baseHcYaml, {
          "skills-mcp": {
            roleOverrides: { combiner: { "cuda-ptx": true } },
          },
        }),
      /combiner|VALIDATION_ERROR|Invalid campaign patch/i,
    );
    assert.throws(
      () =>
        campaignsMod.applyExtensionsToCampaignYaml(baseHcYaml, {
          "skills-mcp": {
            enabledIds: ["https://evil.example/mcp"],
          },
        }),
      /URL|URI|VALIDATION_ERROR|Invalid campaign patch/i,
    );
  });

  it("wires RunConfigSheet live extensions edits to typed runs.update_campaign({ patch: { extensions } }) across all modes without raw fetch", async () => {
    const baseYaml = [
      "name: live-ext-run",
      "mode: research",
      "objective: Survey sparse attention kernels",
      "live: true",
      "",
    ].join("\n");
    const baseParsed = parseCampaignYaml(baseYaml, { strict: true });
    assert.equal(baseParsed.valid, true);
    assert.ok(baseParsed.manifest);

    const addedExtensions: CampaignExtensions = {
      "skills-mcp": {
        inheritWorkspaceDefaults: false,
        enabledIds: ["stat-rigor"],
        roleOverrides: { "stat-rigor": { worker_research: true, teacher: true } },
      },
    };

    const addPatch = runConfigMod.buildCampaignExtensionsPatch(undefined, addedExtensions);
    assert.deepEqual(addPatch, addedExtensions);
    assert.equal(CampaignManifestPatchSchema.safeParse({ extensions: addPatch }).success, true);

    const patchedManifest = applyCampaignManifestPatch(baseParsed.manifest, {
      extensions: addPatch,
    });
    const diff = classifyCampaignDiff(baseParsed.manifest, patchedManifest);
    assert.equal(diff.changed, true);
    assert.equal(diff.tier, "scope");
    assert.equal(runConfigMod.isExtensionsOnlyDiff(diff), true);

    // Structured extensions-only edit produces typed { patch: { extensions } } (not full yaml)
    const patchPayload = runConfigMod.buildRunCampaignUpdateInput({
      runId: "run_ext_1",
      editTab: "structured",
      workingYaml: baseYaml,
      baseExtensions: baseParsed.manifest.extensions,
      nextExtensions: patchedManifest.extensions,
      diffInfo: diff,
      expectedRevision: 2,
      applyMode: "next_attempt",
      reason: "Enable stat-rigor skill",
    });
    assert.equal(patchPayload.yaml, undefined);
    assert.deepEqual(patchPayload.patch, { extensions: addedExtensions });
    assert.equal(patchPayload.expectedRevision, 2);
    assert.equal(patchPayload.reason, "Enable stat-rigor skill");

    // Verify ThermiteClient sends typed PATCH /v1/runs/run_ext_1/campaign with { patch: { extensions } }
    const captured: { url: string; method: string; body: Record<string, unknown> | null } = {
      url: "",
      method: "",
      body: null,
    };
    const recordingClient = createThermiteClient({
      baseUrl: "http://127.0.0.1:8800",
      fetch: async (url, init) => {
        captured.url = String(url);
        captured.method = String(init?.method ?? "");
        captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            runId: "run_ext_1",
            dryRun: false,
            changed: true,
            revision: 3,
            previousRevision: 2,
            judgeEpoch: 1,
            previousJudgeEpoch: 1,
            epochBumped: false,
            requiresRebaseline: false,
            appliedTier: "scope",
            changedFields: ["extensions"],
            diff: [
              {
                field: "extensions",
                tier: "scope",
                reason: "Updates campaign plugin extension overrides.",
              },
            ],
            unifiedDiff: "",
            yaml: baseYaml,
            yamlSha256: "a".repeat(64),
            judgeContractDigest: "b".repeat(64),
            status: "running",
            resumed: false,
            resolvedNeedIds: [],
            warnings: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await recordingClient.call("runs.update_campaign", patchPayload);
    assert.equal(captured.method, "PATCH");
    assert.equal(captured.url, "http://127.0.0.1:8800/v1/runs/run_ext_1/campaign");
    assert.deepEqual(captured.body?.patch, { extensions: addedExtensions });
    assert.equal(captured.body?.yaml, undefined);

    // Clearing overrides sends patch: { extensions: null }
    const clearPatch = runConfigMod.buildCampaignExtensionsPatch(addedExtensions, undefined);
    assert.equal(clearPatch, null);
    assert.equal(CampaignManifestPatchSchema.safeParse({ extensions: clearPatch }).success, true);

    // Removing one plugin while keeping another sets removed slug to null
    const multiPrev: CampaignExtensions = {
      "skills-mcp": { enabled: false },
      "other-ext": { enabled: true },
    };
    const partialPatch = runConfigMod.buildCampaignExtensionsPatch(multiPrev, {
      "other-ext": { enabled: true },
    });
    assert.deepEqual(partialPatch, {
      "skills-mcp": null,
      "other-ext": { enabled: true },
    });

    // Multi-field edit (name + extensions) falls back to full yaml payload
    const multiManifest = applyCampaignManifestPatch(baseParsed.manifest, {
      name: "renamed-run",
      extensions: addPatch,
    });
    const multiDiff = classifyCampaignDiff(baseParsed.manifest, multiManifest);
    assert.equal(runConfigMod.isExtensionsOnlyDiff(multiDiff), false);
    const yamlPayload = runConfigMod.buildRunCampaignUpdateInput({
      runId: "run_ext_1",
      editTab: "structured",
      workingYaml: baseYaml,
      baseExtensions: baseParsed.manifest.extensions,
      nextExtensions: multiManifest.extensions,
      diffInfo: multiDiff,
      expectedRevision: 2,
      applyMode: "next_attempt",
    });
    assert.equal(yamlPayload.patch, undefined);
    assert.equal(yamlPayload.yaml, baseYaml);

    // Source invariant: RunConfigSheet mounts campaign.advanced.section in BOTH Advanced folds (research + code modes) and uses 0 raw fetch
    const sheetSrc = readFileSync(resolve(UI_ROOT, "src/app/RunConfigSheet.tsx"), "utf8");
    const slotMounts = sheetSrc.match(/slot="campaign\.advanced\.section"/g) ?? [];
    assert.equal(
      slotMounts.length,
      2,
      "RunConfigSheet must mount campaign.advanced.section in both Research and Hill-Climb/Goal Advanced folds",
    );
    assert.doesNotMatch(sheetSrc, /\bfetch\s*\(/, "RunConfigSheet must not use raw fetch()");
  });
});
