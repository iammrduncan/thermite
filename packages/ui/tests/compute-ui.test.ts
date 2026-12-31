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
import type * as MachineDetailMod from "../src/app/MachineDetailView.tsx";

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
  let apiMod: typeof Api;
  let computeMod: typeof ComputeMod;
  let localRunnerMod: typeof LocalRunnerMod;
  let detailMod: typeof MachineDetailMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof Api;
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    localRunnerMod = (await vite.ssrLoadModule(
      "/src/app/LocalRunnerCard.tsx",
    )) as typeof LocalRunnerMod;
    detailMod = (await vite.ssrLoadModule(
      "/src/app/MachineDetailView.tsx",
    )) as typeof MachineDetailMod;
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

  it("LocalRunnerCard defaults to container wall when engine detected, preserves attached wallPlugin, surfaces UNISOLATED_HOST notice, and uses 45s poll timeout", () => {
    assert.equal(localRunnerMod.POLL_TIMEOUT_MS, 45_000);

    // Default wall resolution matches attached wallPlugin first, then containerEngine / wallMode
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(
        { wallPlugin: "wall-container" },
        { wallMode: "host", containerEngine: null },
      ),
      "container",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(
        { wallPlugin: "container" },
        { wallMode: "host", containerEngine: null },
      ),
      "container",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(
        { wallPlugin: "wall-host" },
        { wallMode: "container", containerEngine: "docker" },
      ),
      "host",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(
        { wallPlugin: "host" },
        { wallMode: "container", containerEngine: "podman" },
      ),
      "host",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(null, {
        wallMode: "host",
        containerEngine: "docker",
      }),
      "container",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(null, {
        wallMode: "host",
        containerEngine: "podman",
      }),
      "container",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(null, {
        wallMode: "container",
        containerEngine: undefined,
      }),
      "container",
    );
    assert.equal(
      localRunnerMod.resolveDefaultLocalWall(null, {
        wallMode: "host",
        containerEngine: null,
      }),
      "host",
    );

    const baseDevices: Api.DeviceInfo[] = [
      {
        id: "cpu:0",
        kind: "cpu",
        name: "Workstation CPU (12 cores)",
        cpuCores: 12,
        memoryBytes: 32 * 1024 ** 3,
      },
    ];

    // Unattached host with podman engine: selects Container wall (podman), hides UNISOLATED_HOST warning
    const containerHtml = renderToStaticMarkup(
      createElement(localRunnerMod.LocalRunnerCard, {
        localHost: {
          available: true,
          canConfigure: true,
          allowedDevices: null,
          host: {
            hostname: "workstation-01",
            platform: "linux",
            arch: "x64",
            wallMode: "container",
            containerEngine: "podman",
            devices: baseDevices,
          },
          machine: null,
        },
        bare: true,
        onRefresh: async () => {},
      }),
    );
    assert.match(containerHtml, /data-testid="local-runner-wall-control"/);
    assert.match(containerHtml, /Execution wall/);
    assert.match(containerHtml, /aria-checked="true"[^>]*>Container \(podman\)</);
    assert.match(containerHtml, /aria-checked="false"[^>]*>Host \(unisolated\)</);
    assert.doesNotMatch(containerHtml, /data-testid="local-host-unisolated-notice"/);
    assert.doesNotMatch(containerHtml, /<select\b/);
    assert.doesNotMatch(containerHtml, /border-l-[24]|border-l-needs/);

    // Attached host running wall-host: selects Host wall and shows flat 1px UNISOLATED_HOST M.Callout
    const hostWallHtml = renderToStaticMarkup(
      createElement(localRunnerMod.LocalRunnerCard, {
        localHost: {
          available: true,
          canConfigure: true,
          allowedDevices: null,
          host: {
            hostname: "workstation-01",
            platform: "linux",
            arch: "x64",
            wallMode: "container",
            containerEngine: "docker",
            devices: baseDevices,
          },
          machine: makeMachine({ name: "workstation-01", wallPlugin: "wall-host" }),
        },
        bare: true,
        onRefresh: async () => {},
      }),
    );
    assert.match(hostWallHtml, /aria-checked="true"[^>]*>Host \(unisolated\)</);
    assert.match(hostWallHtml, /data-testid="local-host-unisolated-notice"/);
    assert.match(hostWallHtml, /data-tone="needs"/);
    assert.match(hostWallHtml, /UNISOLATED_HOST/);
    assert.match(hostWallHtml, /boundary: app/);
    assert.doesNotMatch(hostWallHtml, /border-l-[24]|border-l-needs/);

    // Non-container host (containerEngine: null): defaults to Host wall and shows honest UNISOLATED_HOST notice
    const noEngineHtml = renderToStaticMarkup(
      createElement(localRunnerMod.LocalRunnerCard, {
        localHost: {
          available: true,
          canConfigure: true,
          allowedDevices: null,
          host: {
            hostname: "macbook-pro",
            platform: "darwin",
            arch: "arm64",
            wallMode: "host",
            containerEngine: null,
            devices: baseDevices,
          },
          machine: null,
        },
        bare: true,
        onRefresh: async () => {},
      }),
    );
    assert.match(noEngineHtml, /aria-checked="true"[^>]*>Host \(unisolated\)</);
    assert.match(noEngineHtml, /data-testid="local-host-unisolated-notice"/);
    assert.match(noEngineHtml, /UNISOLATED_HOST/);
    assert.match(noEngineHtml, /boundary: app/);

    const localSrc = readFileSync(resolve(UI_ROOT, "src/app/LocalRunnerCard.tsx"), "utf8");
    assert.match(localSrc, /wall:\s*requestedWall/);
    assert.match(localSrc, /const isModified = devicesModified \|\| wallModified;/);
    assert.match(localSrc, /45_000/);
  });

  it("ComputeView suppresses top local attach nag once pool has machines, exposes This machine in Add machine modal, and wires retired machine deletion across Compute and Machine Detail", () => {
    // Decision 2a: top local attach strip only on empty pool or active localPending
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        localPending: false,
        machineCount: 0,
      }),
      true,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        localPending: false,
        machineCount: 1,
      }),
      false,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: true,
        localLimitsOpen: false,
        localPending: false,
        machineCount: 2,
      }),
      false,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        localPending: true,
        machineCount: 2,
      }),
      true,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: true,
        localPending: true,
        machineCount: 0,
      }),
      false,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: false,
        attachedLocal: false,
        localLimitsOpen: false,
        localPending: false,
        machineCount: 0,
      }),
      false,
    );
    // Regression (#17): suppress top attach strip while Add machine -> This machine modal is open
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        addLocalModalOpen: true,
        localPending: false,
        machineCount: 0,
      }),
      false,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        addLocalModalOpen: true,
        localPending: true,
        machineCount: 2,
      }),
      false,
    );
    assert.equal(
      computeMod.shouldShowLocalAttachStrip({
        localHostAvailable: true,
        attachedLocal: false,
        localLimitsOpen: false,
        addLocalModalOpen: false,
        localPending: false,
        machineCount: 0,
      }),
      true,
    );

    // Add machine modal enrollment modes include "This machine" when unattached local host is available
    assert.deepEqual(
      computeMod.buildAddMachineModes({
        pluginLabel: "P2P Pairing",
        hasPluginSlots: true,
        canAttachLocal: true,
      }),
      [
        { value: "plugin", label: "P2P Pairing" },
        { value: "direct", label: "Direct token" },
        { value: "local", label: "This machine" },
      ],
    );
    assert.deepEqual(
      computeMod.buildAddMachineModes({
        hasPluginSlots: false,
        canAttachLocal: true,
      }),
      [
        { value: "direct", label: "Direct token" },
        { value: "local", label: "This machine" },
      ],
    );
    assert.deepEqual(
      computeMod.buildAddMachineModes({
        hasPluginSlots: false,
        canAttachLocal: false,
      }),
      [{ value: "direct", label: "Direct token" }],
    );

    // Delete confirm copy matches contract verbatim
    const retiredMachine = makeMachine({ name: "gpu-retired-01", status: "retired" });
    assert.deepEqual(computeMod.machineLifecycleConfirmCopy(retiredMachine, "machines.delete"), {
      title: "Delete gpu-retired-01?",
      text: "Permanently removes retired machine gpu-retired-01 from Compute. Past run, attempt, event, and log history is preserved.",
      keep: "Keep record",
      lose: "Delete machine",
    });

    // Source contracts for ComputeView, MachineDetailView, and api.ts
    const computeSrc = readFileSync(resolve(UI_ROOT, "src/app/ComputeView.tsx"), "utf8");
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    const apiSrc = readFileSync(resolve(UI_ROOT, "src/app/api.ts"), "utf8");

    assert.match(computeSrc, /action:\s*"machines\.delete"/);
    assert.match(computeSrc, /label:\s*"Delete"[\s\S]*?icon:\s*Trash2Icon[\s\S]*?red:\s*true/);
    assert.match(computeSrc, /Api\.deleteMachine\(client,\s*machineId\)/);
    assert.match(computeSrc, /onClose=\{\(\) => setOpen\(false\)\}/);
    assert.match(computeSrc, /addLocalModalOpen:\s*Boolean\(open && modalMode === "local"\)/);

    assert.match(detailSrc, /data-testid="machine-detail-delete-btn"/);
    assert.match(detailSrc, /setPendingAction\("machines\.delete"\)/);
    assert.match(detailSrc, /Api\.deleteMachine\(client,\s*machine\.machineId\)/);
    assert.match(detailSrc, /navigate\("#\/compute"\)/);

    assert.match(apiSrc, /export const deleteMachine\s*=/);
    assert.match(apiSrc, /\.call\("machines\.delete"/);
    assert.match(apiSrc, /containerEngine\?:\s*"docker"\s*\|\s*"podman"\s*\|\s*null/);
    assert.match(apiSrc, /machineId\?:\s*S/);
  });

  it("api.ts configureLocalHost forwards explicit wall and deleteMachine calls machines.delete via ThermiteClient", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    const fakeClient = {
      call: async (name: string, input: unknown) => {
        calls.push({ name, input });
        if (name === "machines.local_host_configure") {
          return {
            queued: true,
            requestId: "req_1",
            devices: (input as { devices?: string[] | null }).devices ?? null,
          };
        }
        if (name === "machines.delete") {
          return {
            machineId: (input as { machineId: string }).machineId,
            deleted: true,
            deletedAt: "2026-12-31T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected action ${name}`);
      },
      callAction: async () => {
        throw new Error("unused");
      },
      callPlugin: async () => {
        throw new Error("unused");
      },
    } as unknown as Parameters<typeof Api.deleteMachine>[0];

    const cfgRes = await apiMod.configureLocalHost(
      { devices: ["cpu:0"], wall: "container" },
      fakeClient,
    );
    assert.equal(cfgRes.queued, true);
    assert.deepEqual(cfgRes.devices, ["cpu:0"]);

    const delRes = await apiMod.deleteMachine(fakeClient, "mach_ret_01", "decommissioned");
    assert.deepEqual(delRes, {
      machineId: "mach_ret_01",
      deleted: true,
      deletedAt: "2026-12-31T00:00:00.000Z",
    });

    assert.deepEqual(calls, [
      {
        name: "machines.local_host_configure",
        input: { devices: ["cpu:0"], wall: "container" },
      },
      {
        name: "machines.delete",
        input: { machineId: "mach_ret_01", reason: "decommissioned" },
      },
    ]);
  });

  it("MachineDetailView honestly reports wall-host vs wall-container boundary, network egress, KPI sub, and artifact storage defaults (Blocker #7)", () => {
    const fakeClient = {
      call: async () => {
        throw new Error("unused");
      },
      callAction: async () => {
        throw new Error("unused");
      },
      callPlugin: async () => {
        throw new Error("unused");
      },
    } as unknown as Parameters<typeof Api.deleteMachine>[0];

    const renderDetail = (machine: Api.MachineSummary) =>
      renderToStaticMarkup(
        createElement(detailMod.MachineDetailContent, {
          machine,
          machines: [machine],
          openRuns: [],
          runnerUpdate: null,
          client: fakeClient,
          onRefresh: async () => {},
          onReload: async () => {},
        }),
      );

    // 1. wall-host with explicit wallBoundary: "app" (even when host also has docker installed)
    const hostWithBoundary = makeMachine({
      name: "mac-studio-01",
      wallPlugin: "wall-host",
      wallBoundary: "app",
      runtimeCapabilities: {
        containerEngine: "docker",
      },
    });
    assert.equal(detailMod.isHostWallMachine(hostWithBoundary), true);
    const hostBoundaryHtml = renderDetail(hostWithBoundary);
    assert.match(
      hostBoundaryHtml,
      /wall-host 1\.0\.0 · boundary: app · network_egress: unisolated/,
    );
    assert.doesNotMatch(hostBoundaryHtml, /boundary: os/);
    assert.doesNotMatch(hostBoundaryHtml, /network_egress: blocked/);
    assert.match(hostBoundaryHtml, /wall-host · app/);
    assert.doesNotMatch(hostBoundaryHtml, /wall-host · docker/);
    assert.doesNotMatch(hostBoundaryHtml, /wall-host · os/);
    assert.match(
      hostBoundaryHtml,
      /<button[^>]*role="radio"[^>]*aria-checked="false"[^>]*disabled=""[^>]*data-testid="artifact-storage-opt-container_volume"/,
    );
    assert.match(
      hostBoundaryHtml,
      /<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*data-testid="artifact-storage-opt-runner_host"/,
    );
    assert.doesNotMatch(
      hostBoundaryHtml,
      /<button[^>]*disabled=""[^>]*data-testid="artifact-storage-opt-runner_host"/,
    );

    // 2. wall-host with wallBoundary: undefined (older runner heartbeat)
    const hostLegacyHeartbeat = makeMachine({
      name: "host-legacy-01",
      wallPlugin: "wall-host",
      wallBoundary: undefined,
      runtimeCapabilities: undefined,
    });
    assert.equal(detailMod.isHostWallMachine(hostLegacyHeartbeat), true);
    const hostLegacyHtml = renderDetail(hostLegacyHeartbeat);
    assert.match(hostLegacyHtml, /wall-host 1\.0\.0 · boundary: app · network_egress: unisolated/);
    assert.doesNotMatch(hostLegacyHtml, /boundary: os/);
    assert.doesNotMatch(hostLegacyHtml, /network_egress: blocked/);
    assert.match(hostLegacyHtml, /wall-host · app/);
    assert.match(
      hostLegacyHtml,
      /<button[^>]*role="radio"[^>]*aria-checked="false"[^>]*disabled=""[^>]*data-testid="artifact-storage-opt-container_volume"/,
    );
    assert.match(
      hostLegacyHtml,
      /<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*data-testid="artifact-storage-opt-runner_host"/,
    );

    // 3. wall-container with wallBoundary: "container" and podman engine
    const containerMachine = makeMachine({
      name: "gpu-container-01",
      wallPlugin: "wall-container",
      wallBoundary: "container",
      runtimeCapabilities: {
        containerEngine: "podman",
      },
    });
    assert.equal(detailMod.isHostWallMachine(containerMachine), false);
    const containerHtml = renderDetail(containerMachine);
    assert.match(
      containerHtml,
      /wall-container 1\.0\.0 · boundary: container · network_egress: blocked/,
    );
    assert.match(containerHtml, /wall-container · podman/);
    assert.match(
      containerHtml,
      /<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*data-testid="artifact-storage-opt-container_volume"/,
    );
    assert.doesNotMatch(
      containerHtml,
      /<button[^>]*disabled=""[^>]*data-testid="artifact-storage-opt-container_volume"/,
    );

    // 4. wall-container without wallBoundary or containerEngine falls back to container (never os)
    const containerFallback = makeMachine({
      name: "gpu-container-02",
      wallPlugin: "wall-container",
      wallBoundary: undefined,
      runtimeCapabilities: undefined,
    });
    assert.equal(detailMod.isHostWallMachine(containerFallback), false);
    const containerFallbackHtml = renderDetail(containerFallback);
    assert.match(
      containerFallbackHtml,
      /wall-container 1\.0\.0 · boundary: container · network_egress: blocked/,
    );
    assert.match(containerFallbackHtml, /wall-container · container/);
    assert.doesNotMatch(containerFallbackHtml, /wall-container · os/);
    assert.doesNotMatch(
      containerFallbackHtml,
      /<button[^>]*disabled=""[^>]*data-testid="artifact-storage-opt-container_volume"/,
    );

    // Guardrail: MachineDetailView.tsx must not compare raw wallPlugin === "host" directly
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    assert.doesNotMatch(detailSrc, /wallPlugin\s*===\s*"host"/);
  });
});
