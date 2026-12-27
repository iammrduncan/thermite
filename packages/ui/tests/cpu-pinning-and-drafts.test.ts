import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import type { CpuTopology } from "@thermite/core/machine";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import * as ThermyUiClient from "../../control/src/plugins/thermy/ui/client.mjs";
import type * as AppMod from "../src/App.tsx";
import type * as ApiMod from "../src/app/api.ts";
import type * as CampaignsViewMod from "../src/app/CampaignsView.tsx";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as CampaignDraftMod from "../src/app/campaign-draft.ts";
import type * as CampaignDraftsMod from "../src/app/campaign-drafts.ts";
import type * as CpuTopologyMod from "../src/app/cpu-topology.ts";
import type * as PickerMod from "../src/app/ResourceAllocationPicker.tsx";
import type * as RunConfigErrorsMod from "../src/app/run-config-errors.ts";
import { createMockControlHandler } from "../src/mockup/mock-control.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeHybridTopology(opts?: {
  cpusetEnforceable?: boolean;
  cpusetMethod?: "cgroup_cpuset" | "taskset" | "none";
  cpusetDetail?: string;
}): CpuTopology {
  const enforceable = opts?.cpusetEnforceable ?? true;
  return {
    physicalCores: 20,
    logicalCpus: 28,
    smtEnabled: true,
    hybrid: true,
    numaNodes: 1,
    cpusetEnforceable: enforceable,
    cpusetMethod: opts?.cpusetMethod ?? (enforceable ? "cgroup_cpuset" : "none"),
    ...(opts?.cpusetDetail ? { cpusetDetail: opts.cpusetDetail } : {}),
    groups: [
      {
        kind: "p_core",
        label: "P-cores",
        physicalCores: 8,
        logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        primaryLogicalCpus: [0, 2, 4, 6, 8, 10, 12, 14],
        smtSiblings: [
          [0, 1],
          [2, 3],
          [4, 5],
          [6, 7],
          [8, 9],
          [10, 11],
          [12, 13],
          [14, 15],
        ],
      },
      {
        kind: "e_core",
        label: "E-cores",
        physicalCores: 12,
        logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
        primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
      },
    ],
  };
}

function makeHybridCpuMachine(opts?: {
  machineId?: string;
  name?: string;
  cpusetEnforceable?: boolean;
  cpusetDetail?: string;
}): ApiMod.MachineSummary {
  return {
    machineId: opts?.machineId ?? "mach_cpu_hybrid",
    name: opts?.name ?? "cpu-bench-01",
    status: "online",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Hybrid x86-64 Processor (28 cores)",
        cpuCores: 28,
        memoryBytes: 32 * 1024 ** 3,
        capabilities: ["cpu", "x64"],
        cpuTopology: makeHybridTopology({
          cpusetEnforceable: opts?.cpusetEnforceable,
          cpusetDetail: opts?.cpusetDetail,
        }),
      },
    ],
    activeJobs: [],
    artifacts: [],
  };
}

describe("M4 UI — Multi-pool CPU pinning, 3A/1A/4A/2A contracts, YAML round-trip & resumable drafts", () => {
  let vite: ViteDevServer;
  let appMod: typeof AppMod;
  let pickerMod: typeof PickerMod;
  let cpuTopoMod: typeof CpuTopologyMod;
  let computeMod: typeof ComputeMod;
  let draftMod: typeof CampaignDraftMod;
  let draftsMod: typeof CampaignDraftsMod;
  let campaignsMod: typeof CampaignsViewMod;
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
    pickerMod = (await vite.ssrLoadModule(
      "/src/app/ResourceAllocationPicker.tsx",
    )) as typeof PickerMod;
    cpuTopoMod = (await vite.ssrLoadModule("/src/app/cpu-topology.ts")) as typeof CpuTopologyMod;
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    draftMod = (await vite.ssrLoadModule("/src/app/campaign-draft.ts")) as typeof CampaignDraftMod;
    draftsMod = (await vite.ssrLoadModule(
      "/src/app/campaign-drafts.ts",
    )) as typeof CampaignDraftsMod;
    campaignsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignsView.tsx",
    )) as typeof CampaignsViewMod;
    runConfigErrorsMod = (await vite.ssrLoadModule(
      "/src/app/run-config-errors.ts",
    )) as typeof RunConfigErrorsMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("allocates disjoint multi-pool CPU slices and defaults new pinned pools to one_thread_per_core (Decision 3A)", () => {
    const machine = makeHybridCpuMachine();
    const topo = cpuTopoMod.getMachineCpuTopology(machine);
    assert.ok(topo);

    const existingWorker: ApiMod.ResourcePoolEntry = {
      poolId: "worker-mach_cpu_hybrid",
      role: "worker",
      machineId: machine.machineId,
      gpuShare: 0,
      cpuCores: 4,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
      cpuSet: "0,2,4,6",
    };

    // Adding a second pool picks role "judge", P-cores, one_thread_per_core (3A), and disjoint CPUs (8,10)
    const addedJudge = pickerMod.buildNewCpuPoolEntry({
      machineId: machine.machineId,
      existingPools: [existingWorker],
      topo,
      workerLanes: 2,
    });
    assert.equal(addedJudge.role, "judge");
    assert.equal(addedJudge.cpuCoreClass, "p_core");
    assert.equal(addedJudge.cpuSmtPolicy, "one_thread_per_core");
    assert.equal(addedJudge.cpuSet, "8,10");
    assert.equal(addedJudge.cpuCores, 2);

    // Slot math accounts for pinned CPU cores across Worker (4 cores / 2 = 2 slots) and Judge (2 cores / 2 = 1 slot)
    const slotMath = pickerMod.summarizePoolsSlotMath({
      pools: [existingWorker, addedJudge],
      machines: [machine],
      demand: { cpuCores: 2, gpuShare: 0 },
      devicePool: "cpu",
    });
    assert.equal(slotMath.workerPinnedCpus, 4);
    assert.equal(slotMath.judgePinnedCpus, 2);
    assert.equal(slotMath.workerSlots, 2);
    assert.equal(slotMath.judgeSlots, 1);

    // SSR render of ResourceAllocationPicker auto-opens Fold for explicit CPU pools and shows 1 thr/core selected
    const html = renderToStaticMarkup(
      createElement(pickerMod.ResourceAllocationPicker, {
        multiMachine: true,
        mode: "hill_climb",
        targetDevice: "cpu",
        machines: [machine],
        runs: [],
        value: { pools: [existingWorker, addedJudge] },
        pools: [existingWorker, addedJudge],
        parallelism: {
          workerLanes: 2,
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2 },
        },
        onChange: () => {},
      }),
    );
    assert.match(html, /8 P-cores \+ 12 E-cores · 28 threads/);
    assert.match(html, /data-testid="cpu-pin-cap-badge-mach_cpu_hybrid"[^>]*>cgroup cpuset</);
    assert.match(html, /data-testid="cpu-pool-row-worker-mach_cpu_hybrid"/);
    assert.match(html, /data-testid="cpu-pool-row-judge-mach_cpu_hybrid"/);
    assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>1 thr\/core</);
    assert.match(html, /role="radio"[^>]*aria-checked="false"[^>]*>Allow SMT</);
    assert.match(html, /4 pinned CPU cores · 2 lanes/);
    assert.match(html, /2 pinned CPU cores · Clean-room verifiers/);
    assert.match(html, /<details open="" class="group border-y">/);
    assert.doesNotMatch(html, /data-testid="cpu-pinning-error-callout"/);
    assert.doesNotMatch(html, /data-testid="cpu-pinning-warning-callout"/);
  });

  it("enforces Decision 1A (hybrid unpinned warning vs overlapping cpuSet hard error) and Decision 4A (unenforceable fail-closed)", () => {
    const hybrid = makeHybridCpuMachine();

    // 1A Warning: unpinned Hill-Climb on hybrid CPU
    const unpinnedHtml = renderToStaticMarkup(
      createElement(pickerMod.ResourceAllocationPicker, {
        multiMachine: true,
        mode: "hill_climb",
        targetDevice: "cpu",
        machines: [hybrid],
        runs: [],
        value: {},
        onChange: () => {},
      }),
    );
    assert.match(unpinnedHtml, /data-testid="cpu-pinning-warning-callout"/);
    assert.doesNotMatch(unpinnedHtml, /data-testid="cpu-pinning-error-callout"/);

    // 1A Hard Error: overlapping cpuSet between Worker and Judge pools
    const overlapPools: ApiMod.ResourcePoolEntry[] = [
      {
        poolId: "worker-cpu",
        role: "worker",
        machineId: hybrid.machineId,
        gpuShare: 0,
        cpuCores: 4,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "0,2,4,6",
      },
      {
        poolId: "judge-cpu",
        role: "judge",
        machineId: hybrid.machineId,
        gpuShare: 0,
        cpuCores: 2,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "6,8",
      },
    ];
    const overlapCheck = cpuTopoMod.validateMachineCpuPoolsUi({
      pools: overlapPools,
      machine: hybrid,
      mode: "hill_climb",
    });
    assert.ok(overlapCheck.errors.length >= 1);
    assert.equal(overlapCheck.overlappingPoolIds.has("worker-cpu"), true);
    assert.equal(overlapCheck.overlappingPoolIds.has("judge-cpu"), true);

    const overlapHtml = renderToStaticMarkup(
      createElement(pickerMod.ResourceAllocationPicker, {
        multiMachine: true,
        mode: "hill_climb",
        targetDevice: "cpu",
        machines: [hybrid],
        runs: [],
        value: { pools: overlapPools },
        pools: overlapPools,
        onChange: () => {},
      }),
    );
    assert.match(overlapHtml, /data-testid="cpu-pinning-error-callout"/);
    assert.match(overlapHtml, /CPU core overlap/);

    // 4A Fail-Closed: runner with cpusetEnforceable === false surfaces honest status, hint, and error on explicit pin
    const unenforceable = makeHybridCpuMachine({
      machineId: "mach_no_cpuset",
      name: "rootless-box",
      cpusetEnforceable: false,
      cpusetDetail: "cgroup v2 cpuset not delegated (enable systemd Delegate=yes)",
    });
    const pinnedOnNoCpuset: ApiMod.ResourcePoolEntry[] = [
      {
        poolId: "judge-no-cpuset",
        role: "judge",
        machineId: unenforceable.machineId,
        gpuShare: 0,
        cpuCores: 2,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "0,2",
      },
    ];
    const noCpusetHtml = renderToStaticMarkup(
      createElement(pickerMod.ResourceAllocationPicker, {
        multiMachine: true,
        mode: "hill_climb",
        targetDevice: "cpu",
        machines: [unenforceable],
        runs: [],
        value: { pools: pinnedOnNoCpuset },
        pools: pinnedOnNoCpuset,
        onChange: () => {},
      }),
    );
    assert.match(
      noCpusetHtml,
      /data-testid="cpu-pin-cap-badge-mach_no_cpuset"[^>]*>Unpinned only</,
    );
    assert.match(noCpusetHtml, /data-testid="cpu-pin-unenforceable-hint-mach_no_cpuset"/);
    assert.match(noCpusetHtml, /Delegate=yes/);
    assert.match(noCpusetHtml, /data-testid="cpu-pinning-error-callout"/);
  });

  it("round-trips CPU pinning fields through buildStructuredYaml, parseCampaignYaml (strict), and parsePoolsAndParallelismFromYaml", () => {
    const pools: ApiMod.ResourcePoolEntry[] = [
      {
        poolId: "worker-cpu-bench",
        role: "worker",
        machineId: "mach_cpu_hybrid",
        gpuShare: 0,
        cpuCores: 4,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "0,2,4,6",
        memoryMb: 12288,
      },
      {
        poolId: "judge-cpu-bench",
        role: "judge",
        machineId: "mach_cpu_hybrid",
        gpuShare: 0,
        cpuCores: 2,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "8,10",
        memoryMb: 8192,
      },
    ];
    const structured: CampaignDraftMod.StructuredDraft = {
      ...draftMod.INITIAL_DRAFT,
      name: "microgpt-c23",
      mode: "hill_climb",
      device: "cpu",
      build: "cc -O3 src/train.c -o build/train",
      run: "./build/train --bench --json",
      metric: "step_ms",
      direction: "min",
      editablePaths: "src/**",
    };
    const yaml = draftMod.buildStructuredYaml(
      structured,
      { pools, machines: [{ machineId: "mach_cpu_hybrid", cpuCores: 6, memoryMb: 20480 }] },
      {},
      [],
      undefined,
      draftMod.EMPTY_KNOWLEDGE,
      { workerLanes: 2, judgeConcurrency: 1, experimentDemand: { cpuCores: 2, memoryMb: 4096 } },
    );

    assert.match(yaml, /cpuCoreClass: p_core/);
    assert.match(yaml, /cpuSmtPolicy: one_thread_per_core/);
    assert.match(yaml, /cpuSet: "0,2,4,6"/);
    assert.match(yaml, /cpuSet: "8,10"/);

    // Core strict parser accepts the emitted YAML with 0 errors and preserves every pinning field
    const strict = parseCampaignYaml(yaml, { strict: true });
    assert.equal(strict.valid, true, strict.errors.join("; "));
    assert.equal(strict.manifest?.resources?.pools?.length, 2);
    assert.equal(strict.manifest?.resources?.pools?.[0]?.cpuSet, "0,2,4,6");
    assert.equal(strict.manifest?.resources?.pools?.[0]?.cpuCoreClass, "p_core");
    assert.equal(strict.manifest?.resources?.pools?.[0]?.cpuSmtPolicy, "one_thread_per_core");
    assert.equal(strict.manifest?.resources?.pools?.[1]?.cpuSet, "8,10");

    // UI parser extracts exact pools & parallelism cleanly
    const extracted = draftMod.parsePoolsAndParallelismFromYaml(yaml);
    assert.equal(extracted.pools?.length, 2);
    assert.equal(extracted.pools?.[0]?.cpuSet, "0,2,4,6");
    assert.equal(extracted.pools?.[1]?.cpuSet, "8,10");
    assert.equal(extracted.parallelism?.workerLanes, 2);
  });

  it("formats quiet read-only hybrid CPU topology on ComputeView rows and recognizes ?config=compute", () => {
    const hybrid = makeHybridCpuMachine();
    const cap = computeMod.formatMachineCapacityLines(
      { cpuCores: 28, ramBytes: 32 * 1024 ** 3, gpus: [], totalGpuVramBytes: 0 },
      hybrid,
    );
    assert.equal(cap.primary, "28 cores · 32.0 GiB");
    assert.equal(cap.secondary, "8P + 12E · 28 threads");

    const unenforceable = makeHybridCpuMachine({ cpusetEnforceable: false });
    const capUnp = computeMod.formatMachineCapacityLines(
      { cpuCores: 28, ramBytes: 32 * 1024 ** 3, gpus: [], totalGpuVramBytes: 0 },
      unenforceable,
    );
    assert.equal(capUnp.secondary, "8P + 12E · 28 threads");

    // Verify ComputeView Col 2 containment prevents horizontal overflow into Col 3 at 1440px
    const computeSrc = readFileSync(resolve(UI_ROOT, "src/app/ComputeView.tsx"), "utf8");
    assert.match(
      computeSrc,
      /lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-1 lg:overflow-hidden/,
    );

    assert.equal(runConfigErrorsMod.parseConfigQueryParam("compute"), "compute");
    assert.equal(runConfigErrorsMod.parseConfigQueryParam("COMPUTE"), "compute");
  });

  it("wires draft helpers via ThermiteClient, renders launched-draft banner (Decision 2A), and suppresses corner on ?draft=", async () => {
    const ctrl = createMockControlHandler({ scenario: "active-lab" });
    const client = createThermiteClient({
      baseUrl: "http://mockup.local",
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const handled = await ctrl.handleRequest(url, init);
        assert.ok(handled, `Expected mock response for ${url}`);
        return new Response(JSON.stringify(handled.body), {
          status: handled.status ?? 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const initial = await draftsMod.listCampaignDrafts(client);
    assert.equal(initial.length, 2);
    assert.equal(draftsMod.isLaunchedDraft(initial[0]), false);

    const saved = await draftsMod.saveCampaignDraft(client, {
      name: "hybrid-hill-climb",
      mode: "hill_climb",
      entry: "guided",
      device: "cpu",
      yaml: "name: hybrid-hill-climb\nmode: hill_climb\ndevice: cpu\n",
      guidedSessionId: "sess_guided_99",
      guidedScopeId: "campaign_setup:hybrid-hill-climb",
    });
    assert.ok(saved);
    assert.equal(saved.name, "hybrid-hill-climb");
    assert.equal(saved.guidedSessionId, "sess_guided_99");
    assert.equal(
      draftsMod.buildDraftRouteHash(saved.draftId, { path: "manual", focus: "compute" }),
      `#/campaigns/new?draft=${encodeURIComponent(saved.draftId)}&path=manual&focus=compute`,
    );

    const fetched = await draftsMod.getCampaignDraft(client, saved.draftId);
    assert.equal(fetched?.draftId, saved.draftId);

    const deleted = await draftsMod.deleteCampaignDraft(client, saved.draftId);
    assert.equal(deleted, true);
    const missing = await draftsMod.getCampaignDraft(client, saved.draftId);
    assert.equal(missing, null);

    // Deterministic relative age formatting
    const baseMs = Date.parse("2026-12-27T12:00:00Z");
    assert.equal(draftsMod.formatDraftAge("2026-12-27T11:59:30Z", baseMs), "just now");
    assert.equal(draftsMod.formatDraftAge("2026-12-27T11:55:00Z", baseMs), "5m ago");
    assert.equal(draftsMod.formatDraftAge("2026-12-27T09:00:00Z", baseMs), "3h ago");

    // 2A Launched draft banner renders cleanly with Open run CTA and zero colored left borders
    const launchedHtml = renderToStaticMarkup(
      createElement(campaignsMod.LaunchedDraftBanner, {
        info: {
          draftId: "draft_done_1",
          name: "microgpt-c23",
          launchedRunId: "run_abc123",
        },
        onNavigate: () => {},
        onStartNew: () => {},
      }),
    );
    assert.match(launchedHtml, /data-testid="launched-draft-banner"/);
    assert.match(launchedHtml, /This draft was launched as Run/);
    assert.match(launchedHtml, /run_abc123/);
    assert.match(launchedHtml, /<a\b[^>]*data-testid="launched-draft-open-run-btn"/);
    assert.match(launchedHtml, /href="#\/runs\/run_abc123"/);
    assert.match(launchedHtml, /Open run/);
    assert.doesNotMatch(launchedHtml, /border-l-(?:needs|wrong|good|working|brand-accent)/);

    // Corner popover is suppressed on ?draft=<id> (guided resume) but NOT on ?draft=<id>&path=manual
    const fakeSlot = {
      id: "assistant-guided",
      pluginName: "sample-assistant",
      slot: "campaign.guided" as const,
      suppressesCorner: true,
      composerSelector: '[data-assistant-composer="guided"]',
      render: () => null,
    };
    assert.deepEqual(
      appMod.resolveCornerSuppression(
        { kind: "campaigns", isNew: true, query: "draft=draft_123" },
        [],
        [],
        [fakeSlot],
      ),
      { suppressed: true, composerSelector: '[data-assistant-composer="guided"]' },
    );
    assert.deepEqual(
      appMod.resolveCornerSuppression(
        { kind: "campaigns", isNew: true, query: "draft=draft_123&path=manual" },
        [],
        [],
        [fakeSlot],
      ),
      { suppressed: false },
    );
  });

  it("enforces Tenet #2 (zero raw fetch), Tenet #3 (zero thermy identifiers in Core UI), and zero Gate 4 overlay shims", () => {
    const coreUiFiles = [
      "src/app/campaign-drafts.ts",
      "src/app/cpu-topology.ts",
      "src/app/CampaignsView.tsx",
      "src/app/ResourceAllocationPicker.tsx",
      "src/app/ComputeView.tsx",
      "src/app/campaign-draft.ts",
      "src/app/run-config-errors.ts",
    ] as const;

    for (const rel of coreUiFiles) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /\bfetch\s*\(/, `${rel} must not use raw fetch()`);
      assert.doesNotMatch(
        src,
        /setCpuTopologyOverlay|setCpuPoolPinOverlay|applyPoolPinOverlay/,
        `${rel} must not retain temporary Gate 4 overlay shims`,
      );
      if (rel !== "src/app/ComputeView.tsx") {
        assert.doesNotMatch(src, /thermy/i, `${rel} must contain zero thermy identifiers`);
      }
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${rel} must not use colored left borders`,
      );
      assert.doesNotMatch(src, /<select\b/, `${rel} must not use raw <select>`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${rel} must not use raw checkbox`,
      );
    }
  });

  it("rehydrates Thermy guided sessions via hydrateGuidedSession, matches active drafts for Workbench CTA, and documents CPU pinning in campaign-setup skill", async () => {
    const drafts = [
      {
        draftId: "draft_active_1",
        status: "draft",
        guidedSessionId: "sess_guided_42",
        guidedScopeId: "campaign_setup:microgpt",
      },
      {
        draftId: "draft_launched_1",
        status: "launched",
        guidedSessionId: "sess_launched_9",
        guidedScopeId: "campaign_setup:done",
      },
    ];
    assert.equal(
      ThermyUiClient.findMatchingCampaignDraftForSession(drafts, {
        id: "sess_guided_42",
        scopeId: "campaign_setup:other",
      })?.draftId,
      "draft_active_1",
    );
    assert.equal(
      ThermyUiClient.findMatchingCampaignDraftForSession(drafts, {
        id: "sess_unknown",
        scopeId: "campaign_setup:microgpt",
      })?.draftId,
      "draft_active_1",
    );
    assert.equal(
      ThermyUiClient.findMatchingCampaignDraftForSession(drafts, {
        id: "sess_launched_9",
        scopeId: "campaign_setup:done",
      }),
      null,
      "Launched drafts must not match Workbench resume CTA",
    );

    const pluginCalls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const rt = {
      client: {
        call: async () => ({ drafts: [] }),
        callPlugin: async (method: string, path: string, body?: Record<string, unknown>) => {
          pluginCalls.push({ method, path, body });
          if (path.startsWith("/v1/plugins/thermy/sessions/sess_guided_42")) {
            return {
              session: {
                id: "sess_guided_42",
                title: "MicroGPT CPU Pinning",
                scopeKind: "page",
                scopeId: "campaign_setup:microgpt",
                turns: [
                  {
                    id: "t1",
                    userText: "Pin Judge to 2 P-cores",
                    reply: "Draft updated.",
                    done: true,
                  },
                ],
              },
            };
          }
          if (path.startsWith("/v1/plugins/thermy/sessions")) {
            return {
              sessions: [
                {
                  id: "sess_guided_42",
                  title: "MicroGPT CPU Pinning",
                  scopeKind: "page",
                  scopeId: "campaign_setup:microgpt",
                  current: true,
                },
              ],
            };
          }
          return {};
        },
      },
    };

    const store = ThermyUiClient.createThermyStore(rt);
    try {
      const hydratedId = await store.hydrateGuidedSession(
        "sess_guided_42",
        "campaign_setup:microgpt",
      );
      assert.equal(hydratedId, "sess_guided_42");
      assert.equal(store.getState().guidedSessionId, "sess_guided_42");
      assert.equal(store.getState().guidedScopeId, "campaign_setup:microgpt");
      const details = store.getState().sessionDetails as Record<string, { turns?: unknown[] }>;
      assert.equal(details.sess_guided_42?.turns?.length, 1);

      // Hydrating by scopeId alone discovers and loads the linked session
      store.resetGuidedSession();
      const byScope = await store.hydrateGuidedSession("", "campaign_setup:microgpt");
      assert.equal(byScope, "sess_guided_42");
      assert.equal(store.getState().guidedSessionId, "sess_guided_42");
      assert.ok(
        pluginCalls.some(
          (c) =>
            c.method === "GET" &&
            c.path === "/v1/plugins/thermy/sessions" &&
            c.body?.scopeId === "campaign_setup:microgpt",
        ),
      );
    } finally {
      store.dispose();
    }

    // Verify Thermy client source does not call resetGuidedSession in unmount cleanup and wires Workbench resume CTA
    const thermyUiSrc = readFileSync(
      resolve(UI_ROOT, "../control/src/plugins/thermy/ui/client.mjs"),
      "utf8",
    );
    assert.match(thermyUiSrc, /"data-testid": "thermy-workbench-resume-draft"/);
    assert.match(thermyUiSrc, /Resume in Campaign Studio/);
    assert.match(thermyUiSrc, /rt\.client[\s\S]{0,60}campaigns\.drafts_list/);
    assert.match(thermyUiSrc, /onBindRef\.current\(\{ sessionId: sid, scopeId: scope \}\)/);
    assert.match(
      thermyUiSrc,
      /if \(!ownsGuidedSessionRef\.current\) return;/,
      "ThermyCampaignGuidedPane must only bind sessions initiated in the active pane (never stale prior-draft sessions)",
    );
    assert.doesNotMatch(
      thermyUiSrc,
      /store\.setGuidedDraftHandler\(null\);\s*store\.resetGuidedSession\(\)/,
      "ThermyCampaignGuidedPane must not destructively reset guided session on unmount",
    );

    const campaignsSrc = readFileSync(resolve(UI_ROOT, "src/app/CampaignsView.tsx"), "utf8");
    assert.match(
      campaignsSrc,
      /if \(launchedDraftInfoRef\.current \|\| pendingDraftHydrationRef\.current\) return/,
      "CampaignsView must gate draft saves and session binds until ?draft= hydration completes and draft is not launched",
    );
    const pickerSrc = readFileSync(
      resolve(UI_ROOT, "src/app/ResourceAllocationPicker.tsx"),
      "utf8",
    );
    assert.doesNotMatch(
      pickerSrc,
      /sm:grid-cols-2 lg:grid-cols-4/,
      "CPU pool row controls must stay <= 2 columns in Manual Studio so Allow SMT never clips at 1440px",
    );

    const skillMd = readFileSync(
      resolve(UI_ROOT, "../control/src/plugins/thermy/skills/campaign-setup/SKILL.md"),
      "utf8",
    );
    assert.match(skillMd, /cpuTopology/);
    assert.match(skillMd, /cpuCoreClass: p_core/);
    assert.match(skillMd, /cpuSmtPolicy: one_thread_per_core/);
    assert.match(skillMd, /cpusetEnforceable/);
  });
});
