import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as LocalRunnerMod from "../src/app/LocalRunnerCard.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeMachine(overrides: Partial<Api.MachineSummary> = {}): Api.MachineSummary {
  return {
    machineId: "mach_gpu_01",
    name: "gpu-node-01",
    status: "online",
    wallPlugin: "container",
    wallVersion: "1.0.0",
    wallPassed: true,
    wallProofDigest: "sha256:abcdef0123456789abcdef0123456789",
    transport: "tailscale",
    lastHeartbeatAt: new Date(Date.now() - 10_000).toISOString(),
    devices: [
      {
        id: "cuda:0",
        kind: "cuda",
        name: "NVIDIA GeForce RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
        capabilities: ["cuda", "sm_89"],
      },
      {
        id: "cuda:1",
        kind: "cuda",
        name: "NVIDIA GeForce RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
        capabilities: ["cuda", "sm_89"],
      },
      {
        id: "cpu:0",
        kind: "cpu",
        name: "AMD EPYC 7543P (32 cores)",
        cpuCores: 32,
        memoryBytes: 128 * 1024 ** 3,
      },
    ],
    runtimeCapabilities: {
      containerEngine: "podman",
      cacheUsedBytes: 12 * 1024 ** 3,
      cacheLimitBytes: 40 * 1024 ** 3,
      artifactStorage: "container_volume",
    },
    artifacts: [],
    activeJobs: [],
    ...overrides,
  };
}

describe("Compute & Machine Detail editorial hairline UI (REQ-080 Item #4)", () => {
  let vite: ViteDevServer;
  let computeMod: typeof ComputeMod;
  let localRunnerMod: typeof LocalRunnerMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    localRunnerMod = (await vite.ssrLoadModule(
      "/src/app/LocalRunnerCard.tsx",
    )) as typeof LocalRunnerMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("shows zero abnormal status badge on healthy machines and surfaces Degraded/Draining/Offline/Unverified accurately", () => {
    const healthy = makeMachine();
    assert.equal(computeMod.isMachineDegraded(healthy), false);
    assert.equal(computeMod.getMachineAbnormalStatus(healthy, false), null);

    const probeFailed = makeMachine({
      wallPassed: false,
      wallDetail:
        "CUDA CDI spec missing; run `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`",
      deviceProbes: [
        {
          ok: false,
          devicePluginId: "cuda",
          probes: { cdi: "missing" },
          detail: "CDI spec missing",
        },
      ],
    });
    assert.equal(computeMod.isMachineDegraded(probeFailed), true);
    assert.deepEqual(computeMod.getMachineAbnormalStatus(probeFailed, true), {
      label: "Degraded",
      tone: "wrong",
    });
    assert.equal(
      computeMod.extractRemediationCommand(probeFailed, probeFailed.deviceProbes ?? []),
      "sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml",
    );

    // Ready for future explicit `machine.degraded` flag (Audit HIGH-03 alignment)
    const explicitDegraded = { ...makeMachine(), degraded: true } as Api.MachineSummary;
    assert.equal(computeMod.isMachineDegraded(explicitDegraded), true);

    const draining = makeMachine({ status: "draining" });
    assert.deepEqual(computeMod.getMachineAbnormalStatus(draining, false), {
      label: "Draining",
      tone: "needs",
    });

    const offline = makeMachine({ status: "offline" });
    assert.deepEqual(computeMod.getMachineAbnormalStatus(offline, false), {
      label: "Offline",
      tone: "wrong",
    });

    const unverified = makeMachine({
      wallPassed: false,
      wallDetail: undefined,
      lastHeartbeatAt: "",
    });
    assert.equal(computeMod.isMachineDegraded(unverified), false);
    assert.deepEqual(computeMod.getMachineAbnormalStatus(unverified, false), {
      label: "Unverified",
      tone: "needs",
    });

    const retired = makeMachine({ status: "retired", wallPassed: false, wallDetail: "retired" });
    assert.equal(computeMod.isMachineDegraded(retired), false);
    assert.deepEqual(computeMod.getMachineAbnormalStatus(retired, false), {
      label: "Retired",
      tone: "none",
    });
  });

  it("formats hardware summary without 'Devices:' prefix, prioritizes GPUs before CPU, tabular capacity lines, and runtime subline", () => {
    const gpuMachine = makeMachine();
    const hw = computeMod.formatHardwareSummary(gpuMachine.devices, 1, 32);
    assert.equal(hw, "2× NVIDIA GeForce RTX 4090 (CUDA) · AMD EPYC 7543P (CPU)");
    assert.doesNotMatch(hw, /^Devices:/);

    // Even when a runner reports CPU before GPUs, GPU devices lead the inline hardware summary
    const cpuFirstDevices = [...gpuMachine.devices].reverse();
    assert.equal(
      computeMod.formatHardwareSummary(cpuFirstDevices, 1, 32),
      "2× NVIDIA GeForce RTX 4090 (CUDA) · AMD EPYC 7543P (CPU)",
    );

    const cap = computeMod.formatMachineCapacityLines({
      cpuCores: 32,
      ramBytes: 128 * 1024 ** 3,
      gpus: [
        { id: "cuda:0", kind: "cuda", name: "RTX 4090", memoryBytes: 24 * 1024 ** 3 },
        { id: "cuda:1", kind: "cuda", name: "RTX 4090", memoryBytes: 24 * 1024 ** 3 },
      ],
      totalGpuVramBytes: 48 * 1024 ** 3,
    });
    assert.equal(cap.primary, "32 cores · 128.0 GiB");
    assert.equal(cap.secondary, "2 GPUs · 48 GiB VRAM");

    const cpuCap = computeMod.formatMachineCapacityLines({
      cpuCores: 8,
      ramBytes: 16 * 1024 ** 3,
      gpus: [],
      totalGpuVramBytes: 0,
    });
    assert.equal(cpuCap.primary, "8 cores · 16.0 GiB");
    assert.equal(cpuCap.secondary, "CPU only");

    assert.equal(computeMod.formatRuntimeSubline(gpuMachine), "podman · tailscale");
    assert.equal(
      computeMod.formatRuntimeSubline(
        makeMachine({
          transport: undefined,
          runtimeCapabilities: { containerEngine: "none" },
        }),
      ),
      "1.0.0",
    );
  });

  it("renders LocalRunnerCard without nested box-in-box chrome when bare=true (inside Local limits dialog)", () => {
    const localHost: Api.LocalHostStatus = {
      available: true,
      canConfigure: true,
      allowedDevices: null,
      host: {
        hostname: "workstation-01",
        platform: "linux",
        arch: "x64",
        wallMode: "container",
        devices: [
          {
            id: "cpu:0",
            kind: "cpu",
            name: "Workstation CPU (12 cores)",
            cpuCores: 12,
            memoryBytes: 32 * 1024 ** 3,
          },
        ],
      },
      machine: makeMachine({ name: "workstation-01" }),
    };

    const bareHtml = renderToStaticMarkup(
      createElement(localRunnerMod.LocalRunnerCard, {
        localHost,
        bare: true,
        onRefresh: async () => {},
        onClose: () => {},
      }),
    );
    assert.match(
      bareHtml,
      /^<div data-testid="local-runner-panel" class="flex min-w-0 flex-col gap-3 text-sm">/,
    );
    assert.doesNotMatch(bareHtml, /^<section\b/);
    assert.match(bareHtml, /Online · Wall verified/);
    assert.match(bareHtml, /Close/);

    const framedHtml = renderToStaticMarkup(
      createElement(localRunnerMod.LocalRunnerCard, {
        localHost,
        bare: false,
        onRefresh: async () => {},
      }),
    );
    assert.match(framedHtml, /<section[^>]*aria-label="This machine"/);
  });

  it("enforces de-boxed editorial Magnesium contracts and zero ML/NATS hardcoding across Compute UI", () => {
    const computeSrc = readFileSync(resolve(UI_ROOT, "src/app/ComputeView.tsx"), "utf8");
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    const localSrc = readFileSync(resolve(UI_ROOT, "src/app/LocalRunnerCard.tsx"), "utf8");

    // ComputeView: zero outer per-machine cards, zero decorative Details arrows, zero detached fold bar
    assert.doesNotMatch(computeSrc, /machine-card-/);
    assert.doesNotMatch(computeSrc, /machine-details-btn-/);
    assert.doesNotMatch(computeSrc, /ArrowRightIcon/);
    assert.doesNotMatch(computeSrc, /Local machine device limits \(optional\)/);
    assert.match(computeSrc, /data-testid="local-limits-trigger"/);
    assert.match(computeSrc, /<M\.Menu\b/);
    assert.match(computeSrc, /data-testid=\{`machine-plugin-summary-\$\{m\.machineId\}`\}/);
    // Machine table keeps rows compact: filters out default exclusive badge, surfaces only drifted runner versions, and constrains storage column
    assert.match(computeSrc, /b\.mode !== "exclusive"/);
    assert.match(computeSrc, /\{isRunnerDrifted && \(/);
    assert.match(computeSrc, /lg:items-stretch/);
    assert.doesNotMatch(computeSrc, /lg:pl-7/);

    // MachineDetailView: flat KpiStrip + 4 borderless editorial sections, zero card wrappers or redundant blue callout
    assert.match(detailSrc, /<M\.KpiStrip\s+columns=\{4\}/);
    assert.match(detailSrc, /<M\.Facts\b/);
    assert.match(detailSrc, /<M\.HairlineList\b/);
    assert.match(detailSrc, /<M\.Menu\b/);
    assert.match(detailSrc, /data-slot="compute\.machine\.detail"/);
    assert.match(detailSrc, /border-t border-border pt-6/);
    assert.doesNotMatch(detailSrc, /rounded-md border(?:\s+border-border)?\s+bg-card/);
    assert.doesNotMatch(detailSrc, /machine-storage-boundary-callout/);

    // Zero ML or NATS hardcoding in Core UI
    for (const [name, src] of [
      ["ComputeView.tsx", computeSrc],
      ["MachineDetailView.tsx", detailSrc],
      ["LocalRunnerCard.tsx", localSrc],
    ] as const) {
      assert.doesNotMatch(src, /machinelearning-models|ml-models|ML Models/i, `${name}: ML leak`);
      assert.doesNotMatch(src, /jetstream|plugin_nats/i, `${name}: NATS leak`);
    }
  });

  it("renders degradedReason + Reverify CTA inside flat M.Callout and exposes Drain/Undrain menu toggle (HIGH-03, HIGH-10)", () => {
    const degradedMachine = makeMachine({
      wallPassed: true,
      degraded: true,
      degradedReason: "3 consecutive infra crashes (CUDA Xid 79 fallen off bus)",
      infraCrashStreak: 3,
    });
    assert.equal(computeMod.isMachineDegraded(degradedMachine), true);
    assert.deepEqual(computeMod.getMachineAbnormalStatus(degradedMachine, true), {
      label: "Degraded",
      tone: "wrong",
    });

    const calloutHtml = renderToStaticMarkup(
      createElement(computeMod.MachineDegradedCallout, {
        machine: degradedMachine,
        failingProbes: [],
        busy: false,
        copied: false,
        onCopyFix: () => {},
        onReverify: () => {},
        reverifyLabel: "Reverify",
        testId: "machine-degraded-alert-mach_gpu_01",
        reverifyTestId: "reverify-recover-mach_gpu_01",
      }),
    );
    assert.match(calloutHtml, /3 consecutive infra crashes \(CUDA Xid 79 fallen off bus\)/);
    assert.match(calloutHtml, /Machine degraded/);
    assert.match(calloutHtml, /Reverify/);
    assert.doesNotMatch(calloutHtml, /border-l-[24]/);

    // Drain / Undrain toggle state
    const getToggle = (
      computeMod as typeof ComputeMod & {
        getMachineDrainToggleAction?: (
          m: Pick<Api.MachineSummary, "status">,
        ) => "machines.drain" | "machines.undrain" | null;
      }
    ).getMachineDrainToggleAction;
    assert.equal(typeof getToggle, "function", "getMachineDrainToggleAction must be exported");
    assert.equal(getToggle?.({ status: "online" }), "machines.drain");
    assert.equal(getToggle?.({ status: "offline" }), "machines.drain");
    assert.equal(getToggle?.({ status: "draining" }), "machines.undrain");
    assert.equal(getToggle?.({ status: "retired" }), null);

    // Both ComputeView and MachineDetailView wire machines.undrain in M.Menu
    const computeSrc = readFileSync(resolve(UI_ROOT, "src/app/ComputeView.tsx"), "utf8");
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    assert.match(computeSrc, /machines\.undrain/);
    assert.match(computeSrc, /"Undrain"/);
    assert.match(detailSrc, /machines\.undrain/);
    assert.match(detailSrc, /"Undrain machine"/);
  });
});
