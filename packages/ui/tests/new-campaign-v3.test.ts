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
import type * as CampaignsViewMod from "../src/app/CampaignsView.tsx";
import type * as CampaignDraftMod from "../src/app/campaign-draft.ts";
import type * as TemplateModalMod from "../src/app/NewCampaignTemplateModal.tsx";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunConfigErrorsMod from "../src/app/run-config-errors.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

describe("New Campaign v3: two-step workflow, campaign.guided slot, and honest manual defaults", () => {
  let vite: ViteDevServer;
  let appMod: typeof AppMod;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let campaignsMod: typeof CampaignsViewMod;
  let modalMod: typeof TemplateModalMod;
  let draftMod: typeof CampaignDraftMod;
  let runConfigErrorsMod: typeof RunConfigErrorsMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    pluginBridgeMod = (await vite.ssrLoadModule(
      "/src/app/plugin-bridge.ts",
    )) as typeof PluginBridgeMod;
    campaignsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignsView.tsx",
    )) as typeof CampaignsViewMod;
    modalMod = (await vite.ssrLoadModule(
      "/src/app/NewCampaignTemplateModal.tsx",
    )) as typeof TemplateModalMod;
    draftMod = (await vite.ssrLoadModule("/src/app/campaign-draft.ts")) as typeof CampaignDraftMod;
    runConfigErrorsMod = (await vite.ssrLoadModule(
      "/src/app/run-config-errors.ts",
    )) as typeof RunConfigErrorsMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("exposes campaign.guided as the 14th PLUGIN_UI_SLOTS entry and parses new-campaign route queries cleanly", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 14);
    assert.ok(PLUGIN_UI_SLOTS.includes("campaign.guided"));
    assert.deepEqual([...pluginBridgeMod.PLUGIN_UI_SLOTS], [...PLUGIN_UI_SLOTS]);
    assert.equal(pluginBridgeMod.getSlots("campaign.guided").length, 0);

    assert.deepEqual(appMod.parseHash("#/campaigns/new"), { kind: "campaigns", isNew: true });
    assert.deepEqual(
      appMod.parseHash(
        "#/campaigns/new?path=guided&prompt=Optimize+GEMM&repo=https%3A%2F%2Fexample.com%2Frepo",
      ),
      {
        kind: "campaigns",
        isNew: true,
        query: "path=guided&prompt=Optimize+GEMM&repo=https%3A%2F%2Fexample.com%2Frepo",
      },
    );

    assert.deepEqual(
      campaignsMod.parseNewCampaignQuery(
        "path=guided&prompt=Port+FP8+kernel&repo=https%3A%2F%2Fgithub.com%2Fexample%2Ffp8",
      ),
      {
        path: "guided",
        modal: null,
        templateId: "",
        draftId: "",
        prompt: "Port FP8 kernel",
        repoUrl: "https://github.com/example/fp8",
        parentRunId: "",
        parentHandoffRef: "",
        focus: "",
        raw: false,
        advanced: false,
      },
    );
    assert.deepEqual(
      campaignsMod.parseNewCampaignQuery(
        "path=template-guided&template=cuda-fp8-gemm&repoUrl=https://example.com/a",
      ),
      {
        path: "template-guided",
        modal: null,
        templateId: "cuda-fp8-gemm",
        draftId: "",
        prompt: "",
        repoUrl: "https://example.com/a",
        parentRunId: "",
        parentHandoffRef: "",
        focus: "",
        raw: false,
        advanced: false,
      },
    );
    assert.deepEqual(campaignsMod.parseNewCampaignQuery("path=manual&raw=1"), {
      path: "manual",
      modal: null,
      templateId: "",
      draftId: "",
      prompt: "",
      repoUrl: "",
      parentRunId: "",
      parentHandoffRef: "",
      focus: "",
      raw: true,
      advanced: false,
    });
    assert.deepEqual(campaignsMod.parseNewCampaignQuery("modal=template-guided"), {
      path: null,
      modal: "template-guided",
      templateId: "",
      draftId: "",
      prompt: "",
      repoUrl: "",
      parentRunId: "",
      parentHandoffRef: "",
      focus: "",
      raw: false,
      advanced: false,
    });
    assert.deepEqual(campaignsMod.parseNewCampaignQuery("path=unknown&modal=bogus&advanced=1"), {
      path: null,
      modal: null,
      templateId: "",
      draftId: "",
      prompt: "",
      repoUrl: "",
      parentRunId: "",
      parentHandoffRef: "",
      focus: "",
      raw: false,
      advanced: true,
    });
    assert.deepEqual(campaignsMod.parseNewCampaignQuery("draft=draft_cpu_01&focus=compute"), {
      path: null,
      modal: null,
      templateId: "",
      draftId: "draft_cpu_01",
      prompt: "",
      repoUrl: "",
      parentRunId: "",
      parentHandoffRef: "",
      focus: "compute",
      raw: false,
      advanced: false,
    });
    assert.deepEqual(
      campaignsMod.parseNewCampaignQuery(
        "path=guided&parentRunId=run_res_01&parentHandoffRef=handoff%2Fcampaign-output.v1.json",
      ),
      {
        path: "guided",
        modal: null,
        templateId: "",
        draftId: "",
        prompt: "",
        repoUrl: "",
        parentRunId: "run_res_01",
        parentHandoffRef: "handoff/campaign-output.v1.json",
        focus: "",
        raw: false,
        advanced: false,
      },
    );
  });

  it("renders Step 1 three-path picker when campaign.guided is registered and surfaces not-ready status notes", () => {
    const dispose = pluginBridgeMod.registerSlot({
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided",
      label: "LabHelper",
      iconNode: createElement("span", { "data-testid": "assistant-icon" }, "*"),
      ready: true,
      suppressesCorner: true,
      composerSelector: '[data-assistant-composer="guided"]',
      render: () => createElement("div", { "data-testid": "assistant-pane" }, "Guided pane"),
    });

    try {
      const html = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
        }),
      );
      assert.match(html, /data-testid="new-campaign-step-1"/);
      assert.match(html, /Step 1 of 2 · Choose setup path/);
      assert.match(html, /data-testid="new-campaign-path-guided"/);
      assert.match(html, /data-testid="new-campaign-path-template-guided"/);
      assert.match(html, /data-testid="new-campaign-path-manual"/);
      assert.match(html, /LabHelper guided setup/);
      assert.match(html, /Template \+ LabHelper setup/);
      assert.match(html, /Template · full manual setup/);
      assert.match(html, /data-testid="assistant-icon"/);
      assert.match(html, /Start with LabHelper/);
      assert.doesNotMatch(html, /data-testid="campaigns-create-view"/);

      // Re-registering same slot id with ready=false reactively updates Step 1 cards
      pluginBridgeMod.registerSlot({
        id: "assistant-guided",
        pluginName: "sample-assistant",
        slot: "campaign.guided",
        label: "LabHelper",
        ready: false,
        statusNote: "Connect a provider in Setup › Providers",
        suppressesCorner: true,
        render: () => createElement("div", null, "No provider"),
      });
      assert.equal(pluginBridgeMod.getSlots("campaign.guided").length, 1);

      const noKeyHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
        }),
      );
      assert.match(noKeyHtml, /Connect a provider in Setup › Providers/);
    } finally {
      dispose();
    }
    assert.equal(pluginBridgeMod.getSlots("campaign.guided").length, 0);
  });

  it("renders Start blank above Starter templates with path-aware labels and Paste raw YAML action", () => {
    const manualHtml = renderToStaticMarkup(
      createElement(modalMod.CampaignTemplateGallery, {
        client: MOCK_CLIENT,
        layout: "inline",
        heading: "Pick a template or start blank",
        subheading: "Opens directly in the full manual editor.",
        actionLabel: "Configure manually",
        blankActionLabel: "Start blank",
        showRawYamlAction: true,
        onStartRawYaml: () => {},
        onStartBlank: () => {},
        onSelectTemplate: () => {},
      }),
    );

    assert.match(manualHtml, /data-testid="start-raw-yaml-btn"/);
    assert.match(manualHtml, /Paste raw YAML/);
    assert.match(manualHtml, /data-testid="start-blank-hill_climb"/);
    assert.match(manualHtml, /data-testid="start-blank-goal"/);
    assert.match(manualHtml, /data-testid="start-blank-research"/);

    const startBlankPos = manualHtml.indexOf("Start blank</h3>");
    const starterTemplatesPos = manualHtml.indexOf("Starter templates</h3>");
    assert.ok(startBlankPos > 0 && starterTemplatesPos > 0, "expected both section headings");
    assert.ok(
      startBlankPos < starterTemplatesPos,
      "Start blank must appear above Starter templates",
    );

    const guidedHtml = renderToStaticMarkup(
      createElement(modalMod.CampaignTemplateGallery, {
        client: MOCK_CLIENT,
        layout: "dialog",
        actionLabel: "Customize with LabHelper",
        blankActionLabel: "Start blank with LabHelper",
        showRawYamlAction: false,
        onStartBlank: () => {},
        onSelectTemplate: () => {},
      }),
    );
    assert.match(guidedHtml, /Start blank with LabHelper/);
    assert.doesNotMatch(guidedHtml, /data-testid="start-raw-yaml-btn"/);
  });

  it("mounts Step 2A and Step 2B Split Studio, suppresses shell.corner, and handles PluginErrorBoundary fallback", () => {
    const receivedContexts: PluginBridgeMod.PluginGuidedCampaignContext[] = [];
    const guidedSlotSpec: PluginBridgeMod.PluginSlotSpec = {
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided",
      label: "LabHelper",
      suppressesCorner: true,
      composerSelector: '[data-assistant-composer="guided"]',
      render: (ctx) => {
        if (ctx.guidedCampaignContext) receivedContexts.push(ctx.guidedCampaignContext);
        return createElement(
          "section",
          { "data-testid": "assistant-studio-pane" },
          `Entry: ${ctx.guidedCampaignContext?.entry} · Repo: ${ctx.guidedCampaignContext?.draftRepoUrl}`,
        );
      },
    };
    const dispose = pluginBridgeMod.registerSlot(guidedSlotSpec);

    try {
      // Step 2A: ?path=guided&prompt=...&repo=...
      const step2AHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
          routeQuery:
            "path=guided&prompt=Benchmark+CUDA+GEMM&repo=https%3A%2F%2Fgithub.com%2Fexample%2Fcuda-gemm",
        }),
      );
      assert.match(step2AHtml, /data-testid="campaigns-guided-studio"/);
      assert.match(step2AHtml, /data-testid="assistant-studio-pane"/);
      assert.match(step2AHtml, /data-testid="guided-live-draft-pane"/);
      assert.match(step2AHtml, /data-testid="guided-launch-campaign-btn"/);
      assert.match(step2AHtml, /data-testid="campaigns-open-manual-btn"/);
      assert.match(step2AHtml, /data-testid="campaigns-back-to-paths-btn"/);
      assert.doesNotMatch(step2AHtml, /data-testid="campaigns-change-template-btn"/);
      assert.equal(receivedContexts.length, 1);
      assert.equal(receivedContexts[0]?.entry, "guided");
      assert.equal(receivedContexts[0]?.initialPrompt, "Benchmark CUDA GEMM");
      assert.equal(receivedContexts[0]?.draftRepoUrl, "https://github.com/example/cuda-gemm");
      assert.equal(typeof receivedContexts[0]?.onApplyDraftPatch, "function");
      assert.equal(typeof receivedContexts[0]?.onOpenManual, "function");
      assert.equal(typeof receivedContexts[0]?.onBackToPaths, "function");

      // Step 2B: ?path=template-guided
      const step2BHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
          routeQuery: "path=template-guided",
        }),
      );
      assert.match(step2BHtml, /data-testid="campaigns-guided-studio"/);
      assert.match(step2BHtml, /data-testid="campaigns-change-template-btn"/);
      assert.match(step2BHtml, />Template…</);
      assert.doesNotMatch(step2BHtml, />Change template…</);
      assert.match(step2BHtml, /data-testid="guided-mobile-switcher"/);
      assert.match(step2BHtml, />Chat</);
      assert.match(step2BHtml, />Draft</);
      assert.equal(receivedContexts[1]?.entry, "template_guided");

      // Step 2B deep link with ?template=...&prompt=... withholds initialPrompt while template hydrates
      renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
          routeQuery: "path=template-guided&template=cuda-fp8-gemm&prompt=Adapt+to+my+repo",
        }),
      );
      assert.equal(receivedContexts[2]?.entry, "template_guided");
      assert.equal(receivedContexts[2]?.template, null);
      assert.equal(
        receivedContexts[2]?.initialPrompt,
        undefined,
        "initialPrompt must be withheld until requested ?template= finishes loading",
      );

      // resolveCornerSuppression suppresses shell.corner strictly on Step 2A/2B
      assert.deepEqual(
        appMod.resolveCornerSuppression(
          { kind: "campaigns", isNew: true, query: "path=guided" },
          [],
          [],
          [guidedSlotSpec],
        ),
        { suppressed: true, composerSelector: '[data-assistant-composer="guided"]' },
      );
      assert.deepEqual(
        appMod.resolveCornerSuppression(
          { kind: "campaigns", isNew: true, query: "path=template-guided&template=cuda-fp8-gemm" },
          [],
          [],
          [guidedSlotSpec],
        ),
        { suppressed: true, composerSelector: '[data-assistant-composer="guided"]' },
      );
      assert.deepEqual(
        appMod.resolveCornerSuppression(
          { kind: "campaigns", isNew: true },
          [],
          [],
          [guidedSlotSpec],
        ),
        { suppressed: false },
      );
      assert.deepEqual(
        appMod.resolveCornerSuppression(
          { kind: "campaigns", isNew: true, query: "path=manual" },
          [],
          [],
          [guidedSlotSpec],
        ),
        { suppressed: false },
      );
      assert.deepEqual(
        appMod.resolveCornerSuppression(
          { kind: "campaigns", isNew: true, query: "path=guided" },
          [],
          [],
          [],
        ),
        { suppressed: false },
      );
    } finally {
      dispose();
    }

    // PluginErrorBoundary crash inside campaign.guided renders Continue in manual editor fallback
    const boundary = new pluginBridgeMod.PluginErrorBoundary({
      pluginName: "broken-guided",
      fallback: createElement(
        "button",
        { type: "button", "data-testid": "continue-manual-fallback" },
        "Continue in manual editor",
      ),
      children: createElement("div", null, "Slot body"),
    });
    boundary.state = { error: "render boom" };
    const fallbackHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
    assert.match(fallbackHtml, /data-testid="plugin-error-fallback"/);
    assert.match(fallbackHtml, /Continue in manual editor/);
  });

  it("applies guided draft patches cleanly (block guards, mode switches, pools, and complex sections)", () => {
    const cpuYaml = [
      "name: matmul-simd-opt",
      "mode: hill_climb",
      "device: cpu",
      "repo: https://github.com/example/matmul-cpu",
      "editable_paths:",
      "  - src/matmul.c",
      "build: cc -O3 src/matmul.c -o build/matmul",
      "run: ./build/matmul --bench --json",
      "score:",
      "  metric: time_ms",
      "  direction: min",
      "guards:",
      "  - metric: max_abs_err",
      '    op: "<="',
      "    value: 0.00001",
    ].join("\n");

    const applied = draftMod.applyGuidedDraftPatch(draftMod.INITIAL_DRAFT, {
      yaml: cpuYaml,
      summary: "Drafted CPU hill-climb",
    });
    assert.equal(applied.draft.name, "matmul-simd-opt");
    assert.equal(applied.draft.mode, "hill_climb");
    assert.equal(applied.draft.device, "cpu");
    assert.equal(applied.draft.repoUrl, "https://github.com/example/matmul-cpu");
    assert.equal(applied.draft.run, "./build/matmul --bench --json");
    assert.equal(applied.draft.guards.length, 1);
    assert.equal(applied.draft.guards[0]?.metric, "max_abs_err");
    assert.equal(applied.draft.guards[0]?.op, "<=");
    assert.equal(applied.draft.guards[0]?.value, "0.00001");
    assert.equal(applied.draft.runtime.bootstrap, false);
    assert.equal(applied.useRawYaml, false);

    // Switching to research clears stale non-research repo unless explicitly present in YAML/patch
    const researchYaml = [
      "name: kv-cache-survey",
      "mode: research",
      "objective: Compare KV cache quantization approaches.",
    ].join("\n");
    const researchApplied = draftMod.applyGuidedDraftPatch(applied.draft, { yaml: researchYaml });
    assert.equal(researchApplied.draft.mode, "research");
    assert.equal(researchApplied.draft.repoUrl, "");
    assert.equal(researchApplied.useRawYaml, false);

    // Complex cases/limits YAML preserves raw YAML mode
    const complexApplied = draftMod.applyGuidedDraftPatch(draftMod.INITIAL_DRAFT, {
      yaml: "name: limit-test\nmode: hill_climb\ndevice: cpu\nrun: ./bench\nlimits:\n  maxFailedAttempts: 5\n",
    });
    assert.equal(complexApplied.useRawYaml, true);
  });

  it("keeps Step 2C Manual honest (bootstrap=false), renders calm missing-command hint, and wires Ask <guidedName> to onOpenCorner", () => {
    assert.equal(draftMod.INITIAL_RUNTIME_DRAFT.bootstrap, false);
    assert.equal(draftMod.willDraftBootstrap(draftMod.INITIAL_DRAFT), false);

    const dispose = pluginBridgeMod.registerSlot({
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided",
      label: "LabHelper",
      suppressesCorner: true,
      render: () => null,
    });

    try {
      const manualWithCornerHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
          routeQuery: "path=manual",
          onOpenCorner: () => {},
        }),
      );
      assert.match(manualWithCornerHtml, /data-testid="campaigns-create-view"/);
      assert.match(manualWithCornerHtml, /Launch campaign/);
      assert.doesNotMatch(manualWithCornerHtml, /Build setup with Teacher/);
      assert.match(manualWithCornerHtml, /data-testid="campaigns-ask-guided-btn"/);
      assert.match(manualWithCornerHtml, /Ask LabHelper/);
      assert.match(manualWithCornerHtml, /data-testid="campaigns-back-to-paths-btn"/);
      assert.match(manualWithCornerHtml, /data-testid="manual-missing-commands-hint"/);
      assert.match(manualWithCornerHtml, /Ask LabHelper above for help/);

      // ?advanced=1 bypasses Step 1 directly into Step 2C with Advanced fold open
      const advHtml = renderToStaticMarkup(
        createElement(campaignsMod.CampaignsView, {
          client: MOCK_CLIENT,
          onNavigate: () => {},
          isNew: true,
          routeQuery: "advanced=1",
        }),
      );
      assert.match(advHtml, /data-testid="campaigns-create-view"/);
      assert.match(advHtml, /data-testid="fold-advanced" open=""/);
      assert.doesNotMatch(advHtml, /data-testid="new-campaign-step-1"/);
      assert.doesNotMatch(advHtml, /data-testid="campaigns-ask-guided-btn"/);

      // Pending Clone as new run in sessionStorage bypasses Step 1 directly into Step 2C
      const prevWindow = (globalThis as { window?: unknown }).window;
      const store = new Map<string, string>([
        [
          runConfigErrorsMod.CLONE_DRAFT_STORAGE_KEY,
          JSON.stringify({ name: "cloned-run", yaml: "name: cloned-run\nmode: hill_climb\n" }),
        ],
      ]);
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { hash: "#/campaigns/new" },
          sessionStorage: {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => void store.set(k, v),
            removeItem: (k: string) => void store.delete(k),
          },
        },
        configurable: true,
        writable: true,
      });
      try {
        const cloneHtml = renderToStaticMarkup(
          createElement(campaignsMod.CampaignsView, {
            client: MOCK_CLIENT,
            onNavigate: () => {},
            isNew: true,
          }),
        );
        assert.match(cloneHtml, /data-testid="campaigns-create-view"/);
        assert.doesNotMatch(cloneHtml, /data-testid="new-campaign-step-1"/);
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
    } finally {
      dispose();
    }

    // Without campaign.guided or shell.corner (--no-thermy), Step 1 and assistant buttons disappear cleanly
    const noAssistantHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignsView, {
        client: MOCK_CLIENT,
        onNavigate: () => {},
        isNew: true,
      }),
    );
    assert.match(noAssistantHtml, /data-testid="campaigns-create-view"/);
    assert.match(noAssistantHtml, /Launch campaign/);
    assert.match(noAssistantHtml, /data-testid="manual-missing-commands-hint"/);
    assert.match(noAssistantHtml, /enable runtime bootstrap in Advanced/);
    assert.doesNotMatch(noAssistantHtml, /data-testid="new-campaign-step-1"/);
    assert.doesNotMatch(noAssistantHtml, /data-testid="campaigns-back-to-paths-btn"/);
    assert.doesNotMatch(noAssistantHtml, /data-testid="campaigns-ask-guided-btn"/);
  });

  it("publishes and clears campaignSetup snapshots in UiViewSnapshot cleanly", () => {
    pluginBridgeMod.publishCampaignSetupView({
      step: "guided",
      entry: "template_guided",
      templateId: "cuda-fp8-gemm",
      templateName: "FP8 CUDA GEMM",
      draftName: "cuda-fp8-gemm",
      draftMode: "goal",
      draftDevice: "cuda",
      dryRunStatus: "Verified",
      dryRunValid: true,
    });
    const withSetup = pluginBridgeMod.getUiView();
    assert.equal(withSetup.campaignSetup?.step, "guided");
    assert.equal(withSetup.campaignSetup?.templateId, "cuda-fp8-gemm");
    assert.equal(withSetup.campaignSetup?.dryRunValid, true);

    pluginBridgeMod.publishCampaignSetupView(undefined);
    assert.equal(pluginBridgeMod.getUiView().campaignSetup, undefined);
  });

  it("keeps buildTemplateLoadKey consistent across modal selection, Edit manually handoff, and deep-link loading, and guards cloned drafts", () => {
    assert.equal(
      campaignsMod.buildTemplateLoadKey("manual", "matmul-cpu"),
      campaignsMod.buildTemplateLoadKey("manual", "matmul-cpu", ""),
    );
    assert.equal(campaignsMod.buildTemplateLoadKey("manual", "matmul-cpu"), "manual:matmul-cpu:");
    assert.equal(
      campaignsMod.buildTemplateLoadKey("template-guided", "cuda-fp8-gemm"),
      "template-guided:cuda-fp8-gemm:",
    );

    const campaignsSrc = readFileSync(resolve(UI_ROOT, "src/app/CampaignsView.tsx"), "utf8");
    // Every appliedQueryTemplateRef assignment (other than empty reset) must use buildTemplateLoadKey
    const refWrites = [
      ...campaignsSrc.matchAll(/appliedQueryTemplateRef\.current\s*=(?!=)\s*([^;]+);/g),
    ]
      .map((m) => m[1]?.trim() ?? "")
      .filter((rhs) => rhs !== '""' && rhs !== "loadKey");
    assert.ok(refWrites.length >= 3, "expected at least 3 template ref write sites");
    for (const rhs of refWrites) {
      assert.match(
        rhs,
        /^buildTemplateLoadKey\(/,
        `appliedQueryTemplateRef must use buildTemplateLoadKey(...) (got: ${rhs})`,
      );
    }
    assert.match(
      campaignsSrc,
      /hasPendingCloneDraft\(\)\s*\|\|\s*hydratedCloneRef\.current/,
      "late plugin registration must not bounce a hydrated clone back to Step 1",
    );
  });

  it("keeps all New Campaign v3 Core UI modules 100% free of hardcoded thermy identifiers", () => {
    const campaignsSrc = readFileSync(resolve(UI_ROOT, "src/app/CampaignsView.tsx"), "utf8");
    const modalSrc = readFileSync(resolve(UI_ROOT, "src/app/NewCampaignTemplateModal.tsx"), "utf8");
    const draftSrc = readFileSync(resolve(UI_ROOT, "src/app/campaign-draft.ts"), "utf8");
    const appSrc = readFileSync(resolve(UI_ROOT, "src/App.tsx"), "utf8").replace(
      /\bsetThermyAvatarLook\b/g,
      "",
    );
    const bridgeSrc = readFileSync(resolve(UI_ROOT, "src/app/plugin-bridge.ts"), "utf8")
      .replace(/import \{ Thermy \} from "\.\.\/brand\/thermy\.tsx";/g, "")
      .replace(/readonly Thermy: typeof Thermy;/g, "")
      .replace(/brand: Object\.freeze\(\{ Thermy \}\),/g, "");

    for (const [label, src] of [
      ["CampaignsView.tsx", campaignsSrc],
      ["NewCampaignTemplateModal.tsx", modalSrc],
      ["campaign-draft.ts", draftSrc],
      ["App.tsx", appSrc],
      ["plugin-bridge.ts", bridgeSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /thermy/i,
        `${label} must contain zero hardcoded thermy identifiers`,
      );
    }
  });
});
