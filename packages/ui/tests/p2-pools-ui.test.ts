import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  applyCampaignManifestPatch,
  classifyCampaignDiff,
  parseCampaignYaml,
  patchCampaignYamlTopLevel,
} from "@thermite/core/campaign";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as MachineDetailMod from "../src/app/MachineDetailView.tsx";
import type * as PickerMod from "../src/app/ResourceAllocationPicker.tsx";
import type * as RunConfigMod from "../src/app/RunConfigSheet.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeClusterMachines(): ApiMod.MachineSummary[] {
  return [
    {
      machineId: "mach_rtx",
      name: "gpu-node-01",
      status: "online",
      wallPlugin: "container",
      wallVersion: "1.0.0",
      wallPassed: true,
      devices: [
        {
          id: "cuda-0",
          kind: "cuda",
          name: "NVIDIA GeForce RTX 5090",
          memoryBytes: 32 * 1024 ** 3,
          capabilities: ["cuda", "sm_120"],
          fractionalCapabilities: {
            supported: true,
            modes: ["mps_soft", "exclusive"],
            minMilliShare: 250,
            mpsPipeDir: "/tmp/nvidia-mps",
          },
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "NVIDIA GeForce RTX 5090",
          memoryBytes: 32 * 1024 ** 3,
          capabilities: ["cuda", "sm_120"],
          fractionalCapabilities: {
            supported: true,
            modes: ["mps_soft", "exclusive"],
            minMilliShare: 250,
            mpsPipeDir: "/tmp/nvidia-mps",
          },
        },
        {
          id: "cpu-0",
          kind: "cpu",
          name: "AMD EPYC 9354 (32 cores)",
          cpuCores: 32,
          memoryBytes: 128 * 1024 ** 3,
        },
      ],
      telemetry: [
        {
          id: "cuda-0",
          utilizationPct: 68,
          memoryUsedBytes: 16 * 1024 ** 3,
          memoryFreeBytes: 16 * 1024 ** 3,
          temperatureC: 61,
          allocatedMilliShare: 500,
          activeSlots: 2,
          isolationMode: "mps_soft",
          drained: false,
        },
        {
          id: "cuda-1",
          utilizationPct: 22,
          memoryUsedBytes: 8 * 1024 ** 3,
          memoryFreeBytes: 24 * 1024 ** 3,
          temperatureC: 48,
          allocatedMilliShare: 250,
          activeSlots: 1,
          isolationMode: "mps_soft",
          drained: false,
        },
      ],
      activeJobs: ["job_1", "job_2"],
      artifacts: [],
    },
    {
      machineId: "mach_h100",
      name: "gpu-node-02",
      status: "online",
      wallPlugin: "container",
      wallVersion: "1.0.0",
      wallPassed: true,
      devices: [
        {
          id: "cuda-0:mig-0",
          kind: "cuda",
          name: "NVIDIA H100 80GB (MIG 3g.40gb)",
          memoryBytes: 40 * 1024 ** 3,
          capabilities: ["cuda", "sm_90", "mig"],
          parentDeviceId: "cuda-0",
          fractionalCapabilities: {
            supported: true,
            modes: ["mig", "exclusive"],
            migInstance: true,
            parentDeviceId: "cuda-0",
          },
        },
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Intel Xeon 8480+ (16 cores)",
          cpuCores: 16,
          memoryBytes: 64 * 1024 ** 3,
        },
      ],
      telemetry: [
        {
          id: "cuda-0:mig-0",
          utilizationPct: 45,
          memoryUsedBytes: 12 * 1024 ** 3,
          memoryFreeBytes: 28 * 1024 ** 3,
          temperatureC: 52,
          allocatedMilliShare: 1000,
          activeSlots: 1,
          isolationMode: "mig",
          drained: false,
        },
      ],
      activeJobs: ["job_3"],
      artifacts: [],
    },
  ];
}

function makeUnisolatedMachine(): ApiMod.MachineSummary {
  return {
    machineId: "mach_fallback",
    name: "gpu-fallback-01",
    status: "online",
    wallPlugin: "container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: [
      {
        id: "cuda-0",
        kind: "cuda",
        name: "NVIDIA RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
        capabilities: ["cuda", "sm_89"],
        fractionalCapabilities: {
          supported: true,
          modes: ["unisolated_time_slice", "exclusive"],
          minMilliShare: 250,
          notice:
            "UNISOLATED_GPU_SHARE: cooperative CUDA time-slicing only; zero hardware VRAM/SM enforcement.",
        },
      },
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Ryzen 9 7950X (16 cores)",
        cpuCores: 16,
        memoryBytes: 64 * 1024 ** 3,
      },
    ],
    telemetry: [
      {
        id: "cuda-0",
        utilizationPct: 40,
        memoryUsedBytes: 8 * 1024 ** 3,
        memoryFreeBytes: 16 * 1024 ** 3,
        allocatedMilliShare: 500,
        activeSlots: 2,
        isolationMode: "unisolated_time_slice",
        drained: false,
      },
    ],
    activeJobs: ["job_u1"],
    artifacts: [],
  };
}

describe("P2 UI — api.ts, FractionalPoolAllocator, Compute Slice Ledger & RunConfigSheet (REQ-097, REQ-099)", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let pickerMod: typeof PickerMod;
  let computeMod: typeof ComputeMod;
  let machineDetailMod: typeof MachineDetailMod;
  let runConfigMod: typeof RunConfigMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    pickerMod = (await vite.ssrLoadModule(
      "/src/app/ResourceAllocationPicker.tsx",
    )) as typeof PickerMod;
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    machineDetailMod = (await vite.ssrLoadModule(
      "/src/app/MachineDetailView.tsx",
    )) as typeof MachineDetailMod;
    runConfigMod = (await vite.ssrLoadModule("/src/app/RunConfigSheet.tsx")) as typeof RunConfigMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("re-exports P2 Core helpers in api.ts and dispatches pushRunToRemote via git-sync plugin action", async () => {
    assert.equal(typeof apiMod.computePoolSlots, "function");
    assert.equal(typeof apiMod.checkHillClimbJudgeTimingGuard, "function");
    assert.equal(typeof apiMod.normalizeManifestResearchQuestions, "function");
    assert.equal(typeof apiMod.pushRunToRemote, "function");

    const calls: { method: string; path: string; body: Record<string, unknown> | undefined }[] = [];
    const mockClient = {
      call: async () => {
        throw new Error("unexpected core call");
      },
      callAction: async () => {
        throw new Error("unexpected action call");
      },
      callPlugin: async (method: string, path: string, body?: Record<string, unknown>) => {
        calls.push({ method, path, body });
        return { ok: true, ref: "refs/heads/thermite/camp-1/run-1" };
      },
    } as unknown as ThermiteClient;

    const res = await apiMod.pushRunToRemote(
      {
        runId: "run_p2_1",
        targetRemoteUrl: "https://example.invalid/org/repo.git",
        branch: "  thermite/custom  ",
        gitCredentialId: "   ",
      },
      mockClient,
    );
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.path, "/v1/plugins/git-sync/push-to-remote");
    assert.deepEqual(calls[0]?.body, {
      runId: "run_p2_1",
      targetRemoteUrl: "https://example.invalid/org/repo.git",
      branch: "thermite/custom",
    });

    const poolSummary = apiMod.formatResourceAllocation({
      pools: [
        {
          poolId: "worker-1",
          role: "worker",
          machineId: "mach_rtx",
          devices: [
            { deviceId: "cuda-0", gpuShare: 1 },
            { deviceId: "cuda-1", gpuShare: 1 },
          ],
          cpuCores: 16,
          memoryMb: 32768,
        },
      ],
    });
    assert.match(poolSummary, /1 pool/);
    assert.match(poolSummary, /2 GPU/);
    assert.match(poolSummary, /16 CPU cores/);
    assert.match(poolSummary, /32 GiB RAM/);
  });

  it("renders FractionalPoolAllocator simple-first default with collapsed Advanced fold and live utilization", () => {
    const machines = makeClusterMachines();
    const html = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        mode: "goal",
        targetDevice: "cuda",
        machines,
        runs: [],
        value: {},
        onChange: () => {},
        parallelism: {
          workerLanes: 6,
          judgeConcurrency: 2,
          experimentDemand: { gpuShare: 0.5 },
        },
        liveUtilization: {
          workerLanes: 6,
          activeWorkerLanes: 4,
          judgeConcurrency: 2,
          workerSlotsTotal: 4,
          workerSlotsUsed: 4,
          judgeSlotsTotal: 2,
          judgeSlotsUsed: 1,
        },
      }),
    );

    // Simple-first primary controls: Worker Lanes stepper + Pool preset M.Segmented
    assert.match(html, /Worker Lanes/);
    assert.match(html, /data-testid="worker-lanes-value"[^>]*>6</);
    assert.match(html, /4 active · 2 queued/);
    assert.match(html, /Pool preset/);
    assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>Auto-balanced</);
    assert.match(html, /role="radio"[^>]*aria-checked="false"[^>]*>Custom pools</);

    // Advanced disclosure is collapsed by default (no `open` attribute on <details>)
    assert.match(html, /<details class="group border-y">/);
    assert.doesNotMatch(html, /<details[^>]*\sopen(?:=|\s|>)/);
    assert.match(html, /Advanced pool &amp; hardware allocation/);

    // Auto-balanced partitions MIG H100 to Judge and RTX 5090s to Worker (zero Lane-Pinned card)
    assert.match(html, /Worker Pool/);
    assert.match(html, /Judge Pool/);
    assert.doesNotMatch(html, />Lane-Pinned</);
    // Regression (#473 #2): UtilBar fills card with outer w-full and svg flex-1 (never svg w-full pushing % outside border)
    assert.match(html, /class="inline-flex items-center gap-2 w-full"/);
    assert.match(
      html,
      /<svg[^>]*class="block h-1\.5 overflow-hidden rounded-\[2px\] bg-muted min-w-0 flex-1"/,
    );
    assert.doesNotMatch(html, /<svg[^>]*\bw-full\b/);

    // Honest read-only probed isolation badges present (MIG + MPS), zero manual isolation <select>
    assert.match(html, /data-testid="device-isolation-badge-cuda-0"[^>]*>MPS</);
    assert.match(html, /data-testid="device-isolation-badge-cuda-0:mig-0"[^>]*>MIG</);
    assert.doesNotMatch(html, /aria-label="[^"]*isolation[^"]*"/i);
  });

  it("computes custom pool + fractional GPU share slot math and caps per-runner slots at 16", () => {
    const machines = makeClusterMachines();
    const customPools: ApiMod.ResourcePoolEntry[] = [
      {
        poolId: "worker-mach_rtx",
        role: "worker",
        machineId: "mach_rtx",
        devices: [{ deviceId: "cuda-0", gpuShare: 1 }],
      },
      {
        poolId: "lane-lane-1-mach_rtx",
        role: { laneId: "lane-1" },
        machineId: "mach_rtx",
        devices: [{ deviceId: "cuda-1", gpuShare: 1 }],
      },
      {
        poolId: "judge-mach_h100",
        role: "judge",
        machineId: "mach_h100",
        devices: [{ deviceId: "cuda-0:mig-0", gpuShare: 1 }],
      },
    ];

    const math = pickerMod.summarizePoolsSlotMath({
      pools: customPools,
      machines,
      demand: { gpuShare: 0.25 },
      devicePool: "cuda",
    });
    assert.equal(math.totalGpus, 3);
    assert.equal(math.workerGpus, 1);
    assert.equal(math.lanePinnedGpus, 1);
    assert.equal(math.judgeGpus, 1);
    // 1 worker GPU @ 0.25 -> 4 slots + 1 lane-pinned GPU @ 0.25 -> 4 slots = 8 worker slots; 1 MIG @ 0.25 -> 4 judge slots
    assert.equal(math.workerSlots, 8);
    assert.equal(math.judgeSlots, 4);
    assert.equal(math.cappedByRunnerLimit, false);

    // Rendered custom pools activates Custom preset and displays Lane-Pinned card
    const html = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        mode: "goal",
        targetDevice: "cuda",
        machines,
        runs: [],
        value: {},
        pools: customPools,
        parallelism: { workerLanes: 6, judgeConcurrency: 2, experimentDemand: { gpuShare: 0.25 } },
        onChange: () => {},
      }),
    );
    assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>Custom pools</);
    assert.match(html, />Lane-Pinned</);
    assert.match(html, /3 GPUs @ 0\.25× → 8 worker \+ 4 judge slots/);

    // Runner cap (16/runner) verified with 8 GPUs @ 0.25x = 32 uncapped -> 16 capped
    const bigHost: ApiMod.MachineSummary = {
      machineId: "mach_8gpu",
      name: "gpu-8x",
      status: "online",
      wallPlugin: "container",
      wallVersion: "1.0.0",
      wallPassed: true,
      devices: Array.from({ length: 8 }, (_, idx) => ({
        id: `cuda-${idx}`,
        kind: "cuda",
        name: "NVIDIA H100",
        memoryBytes: 80 * 1024 ** 3,
        capabilities: ["cuda"],
        fractionalCapabilities: { supported: true, modes: ["mps_soft", "exclusive"] },
      })),
      activeJobs: [],
      artifacts: [],
    };
    const cappedMath = pickerMod.summarizePoolsSlotMath({
      pools: [
        {
          poolId: "worker-8gpu",
          role: "worker",
          machineId: "mach_8gpu",
          devices: bigHost.devices.map((d) => ({ deviceId: d.id, gpuShare: 1 })),
        },
      ],
      machines: [bigHost],
      demand: { gpuShare: 0.25 },
      devicePool: "cuda",
    });
    assert.equal(cappedMath.cappedByRunnerLimit, true);
    assert.equal(cappedMath.workerSlots, 16);
    assert.equal(cappedMath.bottleneck, "runner_cap");
  });

  it("renders honest UNISOLATED_GPU_SHARE notice and Hill-Climb Judge timing warning on non-MIG fractional GPUs", () => {
    const fallbackMachine = makeUnisolatedMachine();
    const dev = fallbackMachine.devices[0];
    assert.ok(dev);
    assert.equal(pickerMod.deriveProbedIsolationBadge(dev, 1).label, "Exclusive");
    assert.equal(pickerMod.deriveProbedIsolationBadge(dev, 0.5).label, "UNISOLATED_GPU_SHARE");

    const html = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        mode: "hill_climb",
        targetDevice: "cuda",
        machines: [fallbackMachine],
        runs: [],
        value: {},
        parallelism: {
          workerLanes: 2,
          judgeConcurrency: 1,
          experimentDemand: { gpuShare: 0.5 },
        },
        onChange: () => {},
      }),
    );

    assert.match(html, /data-testid="unisolated-gpu-share-notice"/);
    assert.match(html, /UNISOLATED_GPU_SHARE/);
    assert.match(html, /Switch to 1\.0 whole \(Exclusive\)/);
    assert.match(html, /data-testid="device-isolation-badge-cuda-0"[^>]*>UNISOLATED_GPU_SHARE</);
    assert.match(html, /data-testid="hill-climb-judge-timing-warning"/);
    assert.match(html, /allowSharedJudgeTiming/);
    assert.match(html, /data-testid="allow-shared-judge-timing-switch"/);
  });

  it("renders read-only fractional slice ledger in ComputeView helpers and MachineDetailView MachineDevicesLedger", () => {
    const [rtxHost, h100Host] = makeClusterMachines();
    assert.ok(rtxHost && h100Host);
    const fallbackHost = makeUnisolatedMachine();

    const rtxSummary = computeMod.summarizeMachineSliceLedger(rtxHost);
    assert.equal(rtxSummary.hasSliceInfo, true);
    assert.equal(rtxSummary.allocatedMilli, 750);
    assert.equal(rtxSummary.totalMilli, 2000);
    assert.equal(rtxSummary.activeSlots, 3);
    assert.equal(rtxSummary.freeBytes, 40 * 1024 ** 3);
    assert.deepEqual(
      rtxSummary.badges.map((b) => b.label),
      ["MPS"],
    );

    const h100Summary = computeMod.summarizeMachineSliceLedger(h100Host);
    assert.equal(h100Summary.migChildCount, 1);
    assert.deepEqual(
      h100Summary.badges.map((b) => b.label),
      ["MIG"],
    );

    // Render MachineDevicesLedger for both MPS/MIG hosts and unisolated fallback host
    const rtxLedgerHtml = renderToStaticMarkup(
      createElement(machineDetailMod.MachineDevicesLedger, { machine: rtxHost }),
    );
    assert.match(rtxLedgerHtml, /data-testid="device-isolation-cuda-0"[^>]*>MPS</);
    assert.match(
      rtxLedgerHtml,
      /data-testid="device-slice-ledger-cuda-0"[^>]*>500\/1000m · 2 slots</,
    );
    assert.match(rtxLedgerHtml, /16\.0 GiB free/);
    assert.match(rtxLedgerHtml, /min slice 250m/);

    const h100LedgerHtml = renderToStaticMarkup(
      createElement(machineDetailMod.MachineDevicesLedger, { machine: h100Host }),
    );
    assert.match(h100LedgerHtml, /data-testid="device-isolation-cuda-0:mig-0"[^>]*>MIG</);
    assert.match(h100LedgerHtml, /data-testid="device-parent-cuda-0:mig-0"[^>]*>.*parent: cuda-0/);
    assert.match(
      h100LedgerHtml,
      /data-testid="device-slice-ledger-cuda-0:mig-0"[^>]*>1000\/1000m · 1 slot</,
    );
    // Regression (#473 #3): memoryFreeBytes renders on a non-truncated break-words secondary line
    assert.match(
      h100LedgerHtml,
      /data-testid="device-spec-meta-cuda-0:mig-0"[^>]*class="break-words[^"]*"[^>]*>28\.0 GiB free/,
    );
    assert.doesNotMatch(h100LedgerHtml, /truncate[^>]*>[^<]*28\.0 GiB free/);

    const unisolatedHtml = renderToStaticMarkup(
      createElement(machineDetailMod.MachineDevicesLedger, { machine: fallbackHost }),
    );
    assert.match(
      unisolatedHtml,
      /data-testid="device-isolation-cuda-0"[^>]*>UNISOLATED_GPU_SHARE</,
    );
    assert.doesNotMatch(rtxLedgerHtml, /border-l-[24]|border-l-(?:needs|wrong|good|working)/);
    assert.doesNotMatch(h100LedgerHtml, /border-l-[24]|border-l-(?:needs|wrong|good|working)/);
  });

  it("renders RunConfigSheet live lane scale-down selector, Research question editor, and 2-mode System-1 controls + YAML round-trip", () => {
    // 1. Live scale-down graceful drain vs apply_now selector
    const scaleDownHtml = renderToStaticMarkup(
      createElement(runConfigMod.LaneScaleDownSelector, {
        fromLanes: 6,
        toLanes: 3,
        applyMode: "next_attempt",
        onChange: () => {},
      }),
    );
    assert.match(scaleDownHtml, /data-testid="config-lane-scaledown-selector"/);
    assert.match(scaleDownHtml, /6 → 3 lanes/);
    assert.match(
      scaleDownHtml,
      /role="radio"[^>]*aria-checked="true"[^>]*>Graceful drain \(next attempt\)</,
    );
    assert.match(
      scaleDownHtml,
      /role="radio"[^>]*aria-checked="false"[^>]*>Abort removed &amp; apply now</,
    );

    // 2. 2-Mode System-1 Decision Judge controls (off | prejudge | replace)
    const s1OffHtml = renderToStaticMarkup(
      createElement(runConfigMod.System1JudgeFields, {
        idPrefix: "t",
        draft: {
          mode: "off",
          target: "reviewer",
          judgeId: "",
          passThreshold: "",
          failThreshold: "",
        },
        onChange: () => {},
      }),
    );
    assert.match(s1OffHtml, /role="radio"[^>]*aria-checked="true"[^>]*>Off</);
    assert.doesNotMatch(s1OffHtml, /data-testid="config-system1-target"/);

    const s1ReplaceHtml = renderToStaticMarkup(
      createElement(runConfigMod.System1JudgeFields, {
        idPrefix: "t",
        draft: {
          mode: "replace",
          target: "both",
          judgeId: "decision-s1",
          passThreshold: "0.85",
          failThreshold: "0.15",
        },
        onChange: () => {},
      }),
    );
    assert.match(s1ReplaceHtml, /role="radio"[^>]*aria-checked="true"[^>]*>Replace</);
    assert.match(s1ReplaceHtml, /data-testid="config-system1-target"/);
    assert.match(s1ReplaceHtml, /data-testid="config-system1-judge-id"/);
    assert.match(s1ReplaceHtml, /data-testid="config-system1-pass-threshold"/);
    assert.match(s1ReplaceHtml, /data-testid="config-system1-fail-threshold"/);
    assert.match(s1ReplaceHtml, /Fail-closed replace mode/);
    assert.match(s1ReplaceHtml, /calibrateAA\(\)/);

    // System-1 patch validation + Tier 3 diff classification
    const badRes = runConfigMod.buildSystem1JudgePatch(undefined, {
      mode: "prejudge",
      target: "reviewer",
      judgeId: "",
      passThreshold: "0.3",
      failThreshold: "0.8",
    });
    assert.equal(badRes.ok, false);

    const baseHcYaml = [
      "name: kernel-bench",
      "mode: hill_climb",
      "device: cuda",
      "run: python3 bench.py",
      "score: { metric: time_s, direction: min, minEffect: 0.03 }",
      "",
    ].join("\n");
    const parsedBase = parseCampaignYaml(baseHcYaml);
    assert.equal(parsedBase.valid, true);
    assert.ok(parsedBase.manifest);

    // Tier 1 live lane scaling preserves judge epoch in Hill-Climb; fractional Judge GPU share bumps to Tier 3
    const tier1Manifest = applyCampaignManifestPatch(parsedBase.manifest, {
      parallelism: { workerLanes: 4, judgeConcurrency: 2 },
    });
    const tier1Diff = classifyCampaignDiff(parsedBase.manifest, tier1Manifest);
    assert.equal(tier1Diff.tier, "runtime");

    const hcFractionalManifest = applyCampaignManifestPatch(parsedBase.manifest, {
      parallelism: { workerLanes: 4, judgeConcurrency: 2, experimentDemand: { gpuShare: 0.5 } },
    });
    const hcFractionalDiff = classifyCampaignDiff(parsedBase.manifest, hcFractionalManifest);
    assert.equal(hcFractionalDiff.tier, "judge");

    // Tier 3 System-1 + score.target + informationalMetrics + optional limits.maxFailedAttempts patch
    const goodS1 = runConfigMod.buildSystem1JudgePatch(undefined, {
      mode: "prejudge",
      target: "auditor",
      judgeId: "decision-s1",
      passThreshold: "0.9",
      failThreshold: "0.2",
    });
    assert.equal(goodS1.ok, true);
    const tier3Manifest = applyCampaignManifestPatch(parsedBase.manifest, {
      score: { target: 1.5, targetOp: "<=" },
      informationalMetrics: [{ metric: "peak_vram_mb", direction: "min", unit: "MiB" }],
      limits: { maxFailedAttempts: 12 },
      judge: goodS1.judge,
    });
    const tier3Yaml = patchCampaignYamlTopLevel(
      baseHcYaml,
      ["score", "informationalMetrics", "limits", "judge"],
      tier3Manifest,
    );
    const reparsedTier3 = parseCampaignYaml(tier3Yaml);
    assert.equal(reparsedTier3.valid, true, reparsedTier3.errors.join("; "));
    assert.equal(reparsedTier3.manifest?.score.target, 1.5);
    assert.equal(reparsedTier3.manifest?.score.targetOp, "<=");
    assert.equal(reparsedTier3.manifest?.informationalMetrics?.[0]?.metric, "peak_vram_mb");
    assert.equal(reparsedTier3.manifest?.limits?.maxFailedAttempts, 12);
    assert.equal(reparsedTier3.manifest?.judge?.system1?.mode, "prejudge");
    const tier3Diff = classifyCampaignDiff(parsedBase.manifest, tier3Manifest);
    assert.equal(tier3Diff.tier, "judge");

    // 3. Research structured questions editor & mobile >=16px controls
    const researchYaml = [
      "name: compiler-survey",
      "mode: research",
      "objective: Compare register allocation heuristics on GPU kernels",
      "thesis: Graph coloring outperforms linear scan above 64 live registers",
      "questions:",
      '  - { id: q1, text: "Does spill cost grow super-linearly?", kind: question, targetGrade: thorough }',
      "",
    ].join("\n");
    const parsedRes = parseCampaignYaml(researchYaml);
    assert.equal(parsedRes.valid, true);
    assert.ok(parsedRes.manifest);
    const qDrafts = runConfigMod.manifestToResearchQuestionDrafts(parsedRes.manifest);
    assert.equal(qDrafts.length, 1);
    assert.equal(qDrafts[0]?.targetGrade, "thorough");

    const qHtml = renderToStaticMarkup(
      createElement(runConfigMod.ResearchQuestionListEditor, {
        items: qDrafts,
        onChange: () => {},
      }),
    );
    assert.match(qHtml, /data-testid="config-research-questions-editor"/);
    assert.match(qHtml, /Does spill cost grow super-linearly\?/);
    assert.match(qHtml, /\btext-base\b/);
  });

  it("enforces strict Magnesium guardrails across all 5 Wave 4B owned UI files", () => {
    const owned = [
      "src/app/api.ts",
      "src/app/ResourceAllocationPicker.tsx",
      "src/app/ComputeView.tsx",
      "src/app/MachineDetailView.tsx",
      "src/app/RunConfigSheet.tsx",
    ] as const;

    for (const rel of owned) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /<select\b/, `${rel}: raw <select> forbidden`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${rel}: raw checkbox forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${rel}: static colored left border forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
        `${rel}: raw Tailwind palette color forbidden`,
      );
      assert.doesNotMatch(
        src,
        /from\s+["'](?:@radix-ui\/|radix-ui|class-variance-authority)/,
        `${rel}: direct radix/cva import forbidden`,
      );
    }

    // Regression (#473 #1): MachineDetailView machine-switcher keeps >=16px mobile select font
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    assert.match(
      detailSrc,
      /data-testid="machine-switcher"[\s\S]{0,300}\[&_select\]:text-base[^"]*sm:\[&_select\]:text-xs/,
    );
    assert.match(
      detailSrc,
      /data-testid="machine-switcher"[\s\S]{0,300}\[&_select\]:h-9[^"]*sm:\[&_select\]:h-7\.5/,
    );

    // Regression (#473 #2): ResourceAllocationPicker never passes widthClass="w-full" to M.UtilBar
    const pickerSrc = readFileSync(
      resolve(UI_ROOT, "src/app/ResourceAllocationPicker.tsx"),
      "utf8",
    );
    assert.doesNotMatch(pickerSrc, /<M\.UtilBar[^>]*widthClass="w-full"/);
  });
});
