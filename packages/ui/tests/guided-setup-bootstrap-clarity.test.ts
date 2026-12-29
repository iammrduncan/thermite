import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as BootstrapViewMod from "../src/app/BootstrapView.tsx";
import type * as BootstrapHelpersMod from "../src/app/bootstrap-helpers.ts";
import type * as CampaignsViewMod from "../src/app/CampaignsView.tsx";
import type * as CampaignDraftMod from "../src/app/campaign-draft.ts";
import type * as CampaignDraftsMod from "../src/app/campaign-drafts.ts";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunConfigErrorsMod from "../src/app/run-config-errors.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

function withMockSessionStorage<T>(
  initial: Record<string, string>,
  fn: (store: Map<string, string>) => T,
): T {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const store = new Map<string, string>(Object.entries(initial));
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
    return fn(store);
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
}

describe("Guided setup clarity, base_ref round-trip, setup recovery & lineage persistence (W1/W3/W4)", () => {
  let vite: ViteDevServer;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let campaignsMod: typeof CampaignsViewMod;
  let bootstrapViewMod: typeof BootstrapViewMod;
  let bootstrapHelpersMod: typeof BootstrapHelpersMod;
  let draftMod: typeof CampaignDraftMod;
  let draftsMod: typeof CampaignDraftsMod;
  let runConfigErrorsMod: typeof RunConfigErrorsMod;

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
    campaignsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignsView.tsx",
    )) as typeof CampaignsViewMod;
    bootstrapViewMod = (await vite.ssrLoadModule(
      "/src/app/BootstrapView.tsx",
    )) as typeof BootstrapViewMod;
    bootstrapHelpersMod = (await vite.ssrLoadModule(
      "/src/app/bootstrap-helpers.ts",
    )) as typeof BootstrapHelpersMod;
    draftMod = (await vite.ssrLoadModule("/src/app/campaign-draft.ts")) as typeof CampaignDraftMod;
    draftsMod = (await vite.ssrLoadModule(
      "/src/app/campaign-drafts.ts",
    )) as typeof CampaignDraftsMod;
    runConfigErrorsMod = (await vite.ssrLoadModule(
      "/src/app/run-config-errors.ts",
    )) as typeof RunConfigErrorsMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("explainYamlBootstrap classifies bootstrap, 0-goal, 0-run, ready, research, and raw YAML fallback accurately", () => {
    // 1. runtime.bootstrap: true on otherwise concrete Goal -> incomplete + willBootstrap
    const rtBoot = draftMod.explainYamlBootstrap(
      [
        "name: rt-boot",
        "mode: goal",
        "device: cuda",
        "runtime:",
        "  bootstrap: true",
        "goals:",
        '  - { id: test, run: "ctest" }',
      ].join("\n"),
    );
    assert.equal(rtBoot.willBootstrap, true);
    assert.equal(rtBoot.setupIncomplete, true);
    assert.equal(rtBoot.statusLabel, "Setup incomplete");
    assert.deepEqual(rtBoot.reasons, ["runtime.bootstrap: true is set"]);
    assert.match(rtBoot.setupBlockers[0] ?? "", /runtime\.bootstrap: true/);

    // 2. 0-goal Goal WITH objective -> willBootstrap + Needs goals
    const zeroGoalWithObj = draftMod.explainYamlBootstrap(
      "name: fp8-goal\nmode: goal\ndevice: cuda\nobjective: Port FP8 GEMM kernel cleanly.\n",
    );
    assert.equal(zeroGoalWithObj.willBootstrap, true);
    assert.equal(zeroGoalWithObj.setupIncomplete, true);
    assert.equal(zeroGoalWithObj.statusLabel, "Needs goals");
    assert.equal(zeroGoalWithObj.reasons.length, 1);
    assert.match(zeroGoalWithObj.reasons[0] ?? "", /no "goals" milestones/);
    assert.match(zeroGoalWithObj.setupBlockers[0] ?? "", /goal milestone/);

    // 3. 0-goal Goal WITHOUT objective -> NOT Teacher bootstrap, STILL setupIncomplete (Needs goals)
    const zeroGoalNoObj = draftMod.explainYamlBootstrap(
      "name: fp8-goal\nmode: goal\ndevice: cpu\n",
    );
    assert.equal(zeroGoalNoObj.willBootstrap, false);
    assert.deepEqual(zeroGoalNoObj.reasons, []);
    assert.equal(zeroGoalNoObj.setupIncomplete, true);
    assert.equal(zeroGoalNoObj.statusLabel, "Needs goals");

    // 4. 0-run Hill-Climb WITH & WITHOUT objective
    const zeroRunWithObj = draftMod.explainYamlBootstrap(
      "name: matmul\nmode: hill_climb\ndevice: cpu\nobjective: Minimize latency.\n",
    );
    assert.equal(zeroRunWithObj.willBootstrap, true);
    assert.equal(zeroRunWithObj.setupIncomplete, true);
    assert.equal(zeroRunWithObj.statusLabel, "Needs run command");
    assert.match(zeroRunWithObj.reasons[0] ?? "", /no "run" command/);

    const zeroRunNoObj = draftMod.explainYamlBootstrap(
      "name: matmul\nmode: hill_climb\ndevice: cpu\n",
    );
    assert.equal(zeroRunNoObj.willBootstrap, false);
    assert.equal(zeroRunNoObj.setupIncomplete, true);
    assert.equal(zeroRunNoObj.statusLabel, "Needs run command");

    // 5. Concrete ready Goal & concrete ready Hill-Climb -> ready
    const readyGoal = draftMod.explainYamlBootstrap(
      'name: ready-g\nmode: goal\ndevice: cpu\ngoals:\n  - { id: unit, run: "ctest" }\n',
    );
    assert.equal(readyGoal.willBootstrap, false);
    assert.equal(readyGoal.setupIncomplete, false);
    assert.equal(readyGoal.statusLabel, "");
    assert.deepEqual(readyGoal.setupBlockers, []);

    const readyHc = draftMod.explainYamlBootstrap(
      'name: ready-hc\nmode: hill_climb\ndevice: cpu\nrun: "./bench"\nscore: { metric: time_ms, direction: min }\n',
    );
    assert.equal(readyHc.willBootstrap, false);
    assert.equal(readyHc.setupIncomplete, false);
    assert.equal(readyHc.statusLabel, "");

    // 6. Research mode -> never bootstrap or incomplete
    const research = draftMod.explainYamlBootstrap(
      "name: kv-survey\nmode: research\nobjective: Compare KV cache quantization.\n",
    );
    assert.equal(research.willBootstrap, false);
    assert.equal(research.setupIncomplete, false);
    assert.equal(research.statusLabel, "");

    // 7. Raw YAML overrides a contradictory fallbackDraft, while unparseable YAML falls back cleanly
    const readyDraft = {
      ...draftMod.INITIAL_DRAFT,
      mode: "goal" as const,
      name: "ready-draft",
      goals: [
        {
          key: "g1",
          id: "unit",
          run: "ctest",
          metric: "",
          op: "" as const,
          value: "",
          review: false,
        },
      ],
    };
    const rawBootstrapOverridesDraft = draftMod.explainYamlBootstrap(
      "name: raw-override\nmode: goal\ndevice: cpu\nobjective: Infer goals\nruntime:\n  bootstrap: true\n",
      readyDraft,
    );
    assert.equal(rawBootstrapOverridesDraft.willBootstrap, true);
    assert.equal(rawBootstrapOverridesDraft.setupIncomplete, true);
    assert.equal(rawBootstrapOverridesDraft.statusLabel, "Needs goals");

    const fallbackBootDraft = {
      ...draftMod.INITIAL_DRAFT,
      mode: "hill_climb" as const,
      name: "broken-yaml",
      objective: "Optimize kernel",
      run: "",
    };
    const unparseableFallback = draftMod.explainYamlBootstrap(":::invalid", fallbackBootDraft);
    assert.equal(unparseableFallback.willBootstrap, true);
    assert.equal(unparseableFallback.setupIncomplete, true);
    assert.equal(unparseableFallback.statusLabel, "Needs run command");

    const emptyNoFallback = draftMod.explainYamlBootstrap("");
    assert.equal(emptyNoFallback.willBootstrap, false);
    assert.equal(emptyNoFallback.setupIncomplete, false);
  });

  it("campaign-draft.ts round-trips base_ref / baseRef and multiline objective: | without truncating to '|'", () => {
    const multilineYaml = [
      "name: fp8-port",
      "mode: goal",
      "device: cuda",
      "repo: https://github.com/example/fp8-kernels",
      "base_ref: 0123456abcdef",
      "objective: |",
      "  Port the FP8 GEMM kernel from CUTLASS 3.5.",
      "  Preserve max_rel_err <= 1e-3 across all shapes.",
      "goals:",
      '  - { id: unit, run: "ctest --output-on-failure" }',
    ].join("\n");

    const parsed = draftMod.parseYamlToStructured(multilineYaml, draftMod.INITIAL_DRAFT);
    assert.equal(parsed.baseRef, "0123456abcdef");
    assert.notEqual(parsed.objective.trim(), "|", "multiline objective must never truncate to '|'");
    assert.match(parsed.objective, /Port the FP8 GEMM kernel from CUTLASS 3\.5\./);
    assert.match(parsed.objective, /Preserve max_rel_err <= 1e-3 across all shapes\./);

    const rebuilt = draftMod.buildStructuredYaml(parsed);
    assert.match(rebuilt, /^base_ref: 0123456abcdef$/m);
    const reparsed = draftMod.parseYamlToStructured(rebuilt, draftMod.INITIAL_DRAFT);
    assert.equal(reparsed.baseRef, "0123456abcdef");
    assert.equal(reparsed.objective.trim(), parsed.objective.trim());

    // camelCase baseRef also parses, and parsing YAML without base_ref clears stale fallback baseRef
    const camelParsed = draftMod.parseYamlToStructured(
      "name: c\nmode: goal\nbaseRef: v1.2.3-rc1\n",
      draftMod.INITIAL_DRAFT,
    );
    assert.equal(camelParsed.baseRef, "v1.2.3-rc1");
    const cleared = draftMod.parseYamlToStructured("name: c\nmode: goal\n", camelParsed);
    assert.equal(cleared.baseRef, "");
  });

  it("CampaignsView blocks incomplete drafts with campaign.guided ('LabHelper'), preserves legacy Teacher flow without it, and persists lineage", () => {
    const zeroGoalYaml = [
      "name: fp8-goal-draft",
      "mode: goal",
      "device: cuda",
      "repo: https://github.com/example/fp8",
      "base_ref: deadbeef",
      "objective: Port FP8 GEMM kernels cleanly.",
    ].join("\n");
    const bootRuntimeYaml = [
      "name: boot-rt-draft",
      "mode: goal",
      "device: cuda",
      "runtime:",
      "  bootstrap: true",
      "goals:",
      '  - { id: unit, run: "ctest" }',
    ].join("\n");

    const zeroGoalDraft = draftMod.parseYamlToStructured(zeroGoalYaml, draftMod.INITIAL_DRAFT);
    const bootRuntimeDraft = draftMod.parseYamlToStructured(
      bootRuntimeYaml,
      draftMod.INITIAL_DRAFT,
    );

    // Gate evaluation with computeReady=true proves blocking when guidedAvailable=true vs enabled when false
    const guidedZeroGate = campaignsMod.evaluateCampaignLaunchGate({
      activeYaml: zeroGoalYaml,
      draft: zeroGoalDraft,
      guidedAvailable: true,
      computeReady: true,
      repoAuthInvalid: false,
      busy: false,
    });
    assert.equal(guidedZeroGate.blockedForAssistantSetup, true);
    assert.equal(guidedZeroGate.canCreate, false);
    assert.equal(guidedZeroGate.legacyTeacherBootstrap, false);

    const guidedBootGate = campaignsMod.evaluateCampaignLaunchGate({
      activeYaml: bootRuntimeYaml,
      draft: bootRuntimeDraft,
      guidedAvailable: true,
      computeReady: true,
      repoAuthInvalid: false,
      busy: false,
    });
    assert.equal(guidedBootGate.blockedForAssistantSetup, true);
    assert.equal(guidedBootGate.canCreate, false);

    const noGuidedZeroGate = campaignsMod.evaluateCampaignLaunchGate({
      activeYaml: zeroGoalYaml,
      draft: zeroGoalDraft,
      guidedAvailable: false,
      computeReady: true,
      repoAuthInvalid: false,
      busy: false,
    });
    assert.equal(noGuidedZeroGate.blockedForAssistantSetup, false);
    assert.equal(noGuidedZeroGate.legacyTeacherBootstrap, true);
    assert.equal(noGuidedZeroGate.canCreate, true);

    const dispose = pluginBridgeMod.registerSlot({
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided",
      label: "LabHelper",
      ready: true,
      suppressesCorner: true,
      render: () => createElement("div", { "data-testid": "labhelper-pane" }, "LabHelper"),
    });

    try {
      // Guided Studio with 0-goal draft + parentRunId/parentHandoffRef lineage
      const guidedHtml = withMockSessionStorage(
        {
          [runConfigErrorsMod.CLONE_DRAFT_STORAGE_KEY]: JSON.stringify({
            name: "fp8-goal-draft",
            yaml: zeroGoalYaml,
            preferredStep: "guided",
          }),
        },
        () =>
          renderToStaticMarkup(
            createElement(campaignsMod.CampaignsView, {
              client: MOCK_CLIENT,
              onNavigate: () => {},
              isNew: true,
              routeQuery:
                "path=guided&parentRunId=run_research_42&parentHandoffRef=handoff%2Fcampaign-output.v1.json",
            }),
          ),
      );
      assert.match(guidedHtml, /data-testid="campaigns-guided-studio"/);
      assert.match(guidedHtml, /Needs goals/);
      assert.match(guidedHtml, /data-testid="guided-setup-incomplete-notice"/);
      assert.match(guidedHtml, /data-testid="btn-ask-guided-finish-setup"/);
      assert.match(guidedHtml, /Ask LabHelper to finish setup/);
      assert.match(
        guidedHtml,
        /<button[^>]*disabled=""[^>]*data-testid="guided-launch-campaign-btn"|<button[^>]*data-testid="guided-launch-campaign-btn"[^>]*disabled=""/,
      );
      assert.match(guidedHtml, /Chained from run/);
      assert.match(guidedHtml, /run_research_42 · handoff\/campaign-output\.v1\.json/);
      assert.doesNotMatch(guidedHtml, /Build setup with Teacher/);
      assert.doesNotMatch(guidedHtml, /Teacher bootstrap/);

      // Manual mode with campaign.guided: hides check-runtime-bootstrap, assistant-first empty-goal hint, zero Teacher copy
      const manualWithGuidedHtml = withMockSessionStorage(
        {
          [runConfigErrorsMod.CLONE_DRAFT_STORAGE_KEY]: JSON.stringify({
            name: "fp8-goal-draft",
            yaml: zeroGoalYaml,
            preferredStep: "manual",
          }),
        },
        () =>
          renderToStaticMarkup(
            createElement(campaignsMod.CampaignsView, {
              client: MOCK_CLIENT,
              onNavigate: () => {},
              isNew: true,
              routeQuery: "path=manual&advanced=1",
            }),
          ),
      );
      assert.match(manualWithGuidedHtml, /data-testid="manual-setup-incomplete-notice"/);
      assert.match(manualWithGuidedHtml, /data-testid="btn-manual-finish-with-guided"/);
      assert.match(manualWithGuidedHtml, /Finish setup with LabHelper/);
      assert.match(
        manualWithGuidedHtml,
        /<button[^>]*disabled=""[^>]*data-testid="manual-launch-campaign-btn"|<button[^>]*data-testid="manual-launch-campaign-btn"[^>]*disabled=""/,
      );
      assert.match(manualWithGuidedHtml, /Launch campaign/);
      assert.match(manualWithGuidedHtml, /finish setup with LabHelper/);
      assert.doesNotMatch(manualWithGuidedHtml, /data-testid="check-runtime-bootstrap"/);
      assert.doesNotMatch(manualWithGuidedHtml, /Build setup with Teacher/);
      assert.doesNotMatch(manualWithGuidedHtml, /Teacher bootstrap/);
      assert.doesNotMatch(manualWithGuidedHtml, /data-testid="manual-bootstrap-notice"/);
    } finally {
      dispose();
    }

    // Without campaign.guided (--no-thermy): Manual preserves Build setup with Teacher & check-runtime-bootstrap toggle
    const manualNoGuidedHtml = withMockSessionStorage(
      {
        [runConfigErrorsMod.CLONE_DRAFT_STORAGE_KEY]: JSON.stringify({
          name: "fp8-goal-draft",
          yaml: zeroGoalYaml,
          preferredStep: "manual",
        }),
      },
      () =>
        renderToStaticMarkup(
          createElement(campaignsMod.CampaignsView, {
            client: MOCK_CLIENT,
            onNavigate: () => {},
            isNew: true,
            routeQuery: "path=manual&advanced=1",
          }),
        ),
    );
    assert.match(manualNoGuidedHtml, /data-testid="manual-bootstrap-notice"/);
    assert.match(manualNoGuidedHtml, /Launches via Teacher Bootstrap/);
    assert.match(manualNoGuidedHtml, /Build setup with Teacher/);
    assert.match(manualNoGuidedHtml, /data-testid="check-runtime-bootstrap"/);
    assert.doesNotMatch(manualNoGuidedHtml, /data-testid="manual-setup-incomplete-notice"/);

    // W4 lineage persistence: buildCampaignDraftSaveInput -> structuredState -> parseDraftStructuredState
    const saveInput = campaignsMod.buildCampaignDraftSaveInput({
      draft: { name: "fp8-goal-draft", mode: "goal", device: "cuda" },
      effectiveRepoUrl: "https://github.com/example/fp8",
      activeYaml: zeroGoalYaml,
      rawYamlMode: false,
      allocation: {},
      modelConfig: {},
      gitAuthChoice: "auto",
      step: "guided",
      guidedEntry: "guided",
      guidedSessionId: "sess_1",
      guidedScopeId: "scope_1",
      parentRunId: "  run_research_42  ",
      parentHandoffRef: "  handoff/campaign-output.v1.json  ",
      dryRun: null,
      lastPatchSummary: "Drafted from research handoff",
    });
    const parsedState = draftsMod.parseDraftStructuredState(saveInput.structuredState);
    assert.equal(parsedState.parentRunId, "run_research_42");
    assert.equal(parsedState.parentHandoffRef, "handoff/campaign-output.v1.json");

    // Blank lineage values are omitted cleanly
    const blankSaveInput = campaignsMod.buildCampaignDraftSaveInput({
      draft: { name: "plain", mode: "goal", device: "cpu" },
      effectiveRepoUrl: "",
      activeYaml: "name: plain\nmode: goal\n",
      rawYamlMode: false,
      allocation: {},
      modelConfig: {},
      gitAuthChoice: "auto",
      step: "manual",
      guidedEntry: "guided",
      guidedSessionId: "",
      guidedScopeId: "",
      parentRunId: "   ",
      parentHandoffRef: "",
      dryRun: null,
      lastPatchSummary: "",
    });
    const blankParsedState = draftsMod.parseDraftStructuredState(blankSaveInput.structuredState);
    assert.equal(blankParsedState.parentRunId, undefined);
    assert.equal(blankParsedState.parentHandoffRef, undefined);
  });

  it("campaignYamlToFallbackProposal strips runtime.bootstrap & guidance while preserving base_ref, objective, editable_paths, and goals", () => {
    const startYaml = [
      "name: fp8-fallback",
      "mode: goal",
      "device: cuda",
      "repo: https://github.com/example/fp8",
      "base_ref: 9a8b7c6d",
      "objective: |",
      "  Port FP8 kernel cleanly.",
      "  Keep max_rel_err <= 1e-3.",
      "runtime:",
      "  bootstrap: true",
      "  guidance: Use CUDA 12.4 and Ninja",
      "  image: ghcr.io/example/cuda:12.4",
      "editable_paths:",
      "  - kernels/**",
      "  - include/**",
      "goals:",
      '  - { id: unit, run: "ctest --output-on-failure" }',
    ].join("\n");

    const prop = bootstrapHelpersMod.campaignYamlToFallbackProposal(startYaml, "goal");
    assert.ok(prop);
    assert.equal(prop.runtime?.image, "ghcr.io/example/cuda:12.4");
    assert.equal((prop.runtime as Record<string, unknown> | undefined)?.bootstrap, undefined);
    assert.equal((prop.runtime as Record<string, unknown> | undefined)?.guidance, undefined);
    assert.deepEqual(prop.editablePaths, ["kernels/**", "include/**"]);
    assert.equal(prop.goals?.length, 1);
    assert.equal(prop.goals?.[0]?.id, "unit");
    assert.doesNotMatch(prop.yaml, /\bbootstrap\s*:\s*true\b/);
    assert.doesNotMatch(prop.yaml, /Use CUDA 12\.4 and Ninja/);
    assert.match(prop.yaml, /^base_ref: 9a8b7c6d$/m);
    assert.match(prop.yaml, /Port FP8 kernel cleanly\./);
    assert.match(prop.yaml, /Keep max_rel_err <= 1e-3\./);
    assert.match(prop.yaml, /image: ghcr\.io\/example\/cuda:12\.4/);
    assert.match(prop.yaml, /editable_paths: \[kernels\/\*\*, include\/\*\*\]/);

    // When runtime ONLY contained bootstrap + guidance, bootstrap/guidance are stripped and proposalToDraft stays clean
    const bootOnlyYaml = [
      "name: boot-only",
      "mode: goal",
      "device: cpu",
      "base_ref: abc1234",
      "objective: Build tests.",
      "runtime:",
      "  bootstrap: true",
      "  guidance: Install pytest",
    ].join("\n");
    const bootOnlyProp = bootstrapHelpersMod.campaignYamlToFallbackProposal(bootOnlyYaml, "goal");
    assert.ok(bootOnlyProp);
    assert.equal(
      (bootOnlyProp.runtime as Record<string, unknown> | undefined)?.bootstrap,
      undefined,
    );
    assert.equal(
      (bootOnlyProp.runtime as Record<string, unknown> | undefined)?.guidance,
      undefined,
    );
    assert.doesNotMatch(bootOnlyProp.yaml, /\bbootstrap\s*:/);
    assert.doesNotMatch(bootOnlyProp.yaml, /Install pytest/);
    assert.match(bootOnlyProp.yaml, /^base_ref: abc1234$/m);
    const cleanDraft = bootstrapHelpersMod.proposalToDraft(bootOnlyProp, "goal");
    assert.equal(cleanDraft.runtime.bootstrap, false);
    assert.equal(cleanDraft.runtime.guidance, "");
  });

  it("reduceBootstrapStream reads libfx inputPreview, outputPreview, and isError: true accurately", () => {
    const entries: ApiMod.LiveMessage[] = [
      {
        id: 1,
        subject: "t.live.r1.bootstrap",
        data: {
          type: "tool_start",
          callId: "c1",
          name: "read_file",
          inputPreview: '{"path":"CMakeLists.txt"}',
        },
        at: "2026-12-29T09:00:00Z",
      },
      {
        id: 2,
        subject: "t.live.r1.bootstrap",
        data: {
          type: "tool_end",
          callId: "c1",
          name: "read_file",
          isError: false,
          durationMs: 42,
          outputPreview: "cmake_minimum_required(VERSION 3.24)",
        },
        at: "2026-12-29T09:00:01Z",
      },
      {
        id: 3,
        subject: "t.live.r1.bootstrap",
        data: {
          type: "tool_start",
          callId: "c2",
          name: "read_file",
          inputPreview: '{"path":"missing.txt"}',
        },
        at: "2026-12-29T09:00:02Z",
      },
      {
        id: 4,
        subject: "t.live.r1.bootstrap",
        data: {
          type: "tool_end",
          callId: "c2",
          name: "read_file",
          isError: true,
          durationMs: 11,
          outputPreview: "ENOENT: no such file or directory",
        },
        at: "2026-12-29T09:00:03Z",
      },
    ];

    const stream = bootstrapViewMod.reduceBootstrapStream(entries);
    assert.equal(stream.tools.length, 2);
    assert.equal(stream.tools[0]?.argsPreview, '{"path":"CMakeLists.txt"}');
    assert.equal(stream.tools[0]?.status, "ok");
    assert.equal(stream.tools[0]?.durationMs, 42);
    assert.match(stream.tools[0]?.body ?? "", /cmake_minimum_required/);

    assert.equal(stream.tools[1]?.argsPreview, '{"path":"missing.txt"}');
    assert.equal(
      stream.tools[1]?.status,
      "error",
      "libfx isError: true must mark the tool call as 'error', never 'ok'",
    );
    assert.match(stream.tools[1]?.body ?? "", /ENOENT: no such file or directory/);
  });

  it("BootstrapView failed state promotes Fix setup with LabHelper (zero Teacher copy) and preserves legacy Teacher recovery when --no-thermy", () => {
    const failedRun = {
      runId: "run_boot_fail_1",
      campaignId: "cmp_1",
      campaignName: "fp8-port",
      mode: "goal",
      status: "awaiting_confirmation",
      createdAt: "2026-12-29T08:00:00Z",
      bootstrap: {
        status: "failed",
        error: "Setup finished without emitting a campaign proposal.",
        repoUrl: "https://github.com/example/fp8",
        objective: "Port FP8 kernel cleanly.",
      },
      modeRequirements: {
        devicePolicy: "required",
        wallPolicy: "required",
        supportsRuntimeConfig: true,
        supportsBootstrapRuntime: true,
      },
    } as unknown as ApiMod.RunDetail;

    const baseProps = {
      run: failedRun,
      client: MOCK_CLIENT,
      providers: [],
      onRefresh: () => {},
      onOpenModelPicker: () => {},
      onCancelRun: () => {},
    };

    // With campaign.guided registered as "LabHelper"
    const dispose = pluginBridgeMod.registerSlot({
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided",
      label: "LabHelper",
      ready: true,
      render: () => null,
    });
    try {
      const guidedFailedHtml = renderToStaticMarkup(
        createElement(bootstrapViewMod.BootstrapView, baseProps),
      );
      assert.match(guidedFailedHtml, /Campaign setup did not complete/);
      assert.match(guidedFailedHtml, /Fix setup with LabHelper/);
      assert.match(guidedFailedHtml, /data-testid="btn-bootstrap-header-fix-with-guided"/);
      assert.match(guidedFailedHtml, /data-testid="btn-bootstrap-fix-with-guided"/);
      assert.match(guidedFailedHtml, /data-testid="bootstrap-failed-output"/);
      assert.match(guidedFailedHtml, /Setup output &amp; inspection log/);
      assert.doesNotMatch(guidedFailedHtml, /Ask Teacher to revise/);
      assert.doesNotMatch(guidedFailedHtml, /Switch model/);
      assert.doesNotMatch(
        guidedFailedHtml,
        /\bTeacher\b/,
        "Failed BootstrapView with campaign.guided must not render stray Teacher copy",
      );
    } finally {
      dispose();
    }

    // Without campaign.guided (--no-thermy)
    const noGuidedFailedHtml = renderToStaticMarkup(
      createElement(bootstrapViewMod.BootstrapView, baseProps),
    );
    assert.match(noGuidedFailedHtml, /Teacher bootstrap did not produce a setup/);
    assert.match(noGuidedFailedHtml, /Switch model/);
    assert.match(noGuidedFailedHtml, /Ask Teacher to revise/);
    assert.match(noGuidedFailedHtml, /data-testid="btn-bootstrap-revise"/);
    assert.match(noGuidedFailedHtml, /Teacher output &amp; inspection log/);
    assert.doesNotMatch(noGuidedFailedHtml, /data-testid="btn-bootstrap-fix-with-guided"/);
    assert.doesNotMatch(noGuidedFailedHtml, /data-testid="btn-bootstrap-header-fix-with-guided"/);
  });

  it("CloneCampaignPayload preserves preferredStep & initialPrompt and owned UI files contain zero thermy identifiers or SparklesIcon", () => {
    withMockSessionStorage({}, () => {
      runConfigErrorsMod.saveCloneCampaignDraft({
        yaml: "name: fp8-port\nmode: goal\n",
        name: "fp8-port",
        repoUrl: "https://github.com/example/fp8",
        sourceRunId: "run_boot_fail_1",
        preferredStep: "guided",
        initialPrompt: "Fix setup failure and add concrete goals[].",
      });

      const peeked = runConfigErrorsMod.peekCloneCampaignDraft();
      assert.equal(peeked?.preferredStep, "guided");
      assert.equal(peeked?.initialPrompt, "Fix setup failure and add concrete goals[].");

      const consumed = runConfigErrorsMod.consumeCloneCampaignDraft();
      assert.equal(consumed?.preferredStep, "guided");
      assert.equal(consumed?.initialPrompt, "Fix setup failure and add concrete goals[].");
      assert.equal(consumed?.sourceRunId, "run_boot_fail_1");
      assert.equal(runConfigErrorsMod.consumeCloneCampaignDraft(), null);

      // Invalid preferredStep and whitespace-only initialPrompt are ignored cleanly
      runConfigErrorsMod.saveCloneCampaignDraft({
        yaml: "name: x\nmode: goal\n",
        preferredStep: "bogus" as unknown as "guided",
        initialPrompt: "   ",
      });
      const sanitized = runConfigErrorsMod.consumeCloneCampaignDraft();
      assert.equal(sanitized?.preferredStep, undefined);
      assert.equal(sanitized?.initialPrompt, undefined);
    });

    const ownedFiles = [
      "src/app/BootstrapView.tsx",
      "src/app/CampaignsView.tsx",
      "src/app/bootstrap-helpers.ts",
      "src/app/campaign-draft.ts",
      "src/app/campaign-drafts.ts",
      "src/app/run-config-errors.ts",
    ];
    for (const rel of ownedFiles) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /thermy/i, `${rel} must contain zero hardcoded thermy identifiers`);
      assert.doesNotMatch(src, /\bSparklesIcon\b/, `${rel} must not use SparklesIcon`);
    }
  });
});
