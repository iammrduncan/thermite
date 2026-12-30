import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { isThermiteError } from "@thermite/core/errors";
import React, { useState } from "react";
import * as Api from "../app/api.ts";
import {
  type PluginMachineDetailContext,
  type PluginMachineSummaryContext,
  registerSlot,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

type ProviderToggle = "off" | "enabled" | "active_jobs" | "locked" | "upgrade";

const CPU_MACHINE_ID = "m_cpu_01";
const ML_PLUGIN = "machinelearning-models";
const UPGRADE_CMD =
  "curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- --upgrade --version v1.0.0-alpha.4";

let activeState: ProviderToggle = "off";
let liveEnabledProviders: string[] = [];

function parseProviderToggle(val: string | undefined): ProviderToggle {
  if (
    val === "enabled" ||
    val === "active_jobs" ||
    val === "locked" ||
    val === "upgrade"
  ) {
    return val;
  }
  return "off";
}

function buildCpuRunner(mode: ProviderToggle, enabledProviders: readonly string[]) {
  const nowIso = new Date().toISOString();
  const hasMl = enabledProviders.includes(ML_PLUGIN);
  return {
    machineId: CPU_MACHINE_ID,
    name: "cpu-runner-01",
    status: "online" as const,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    degraded: false,
    infraCrashStreak: 0,
    transport: "Tailscale",
    runnerVersion: mode === "upgrade" ? "1.0.0-alpha.2" : "1.0.0-alpha.4",
    wallDetail: "runner active wall selfTest verified",
    wallProofDigest: "482b71cf0c0f1727101a07f3a4c889acf4ce5684025522af66a29375dab6f220",
    lastHeartbeatAt: nowIso,
    activeJobs: mode === "active_jobs" ? ["job_goal_eval_42"] : [],
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Intel Core i7-14700KF (28 cores)",
        cpuCores: 28,
        memoryBytes: 32_810_049_536,
        capabilities: ["cpu", "x64"],
        cpuTopology: {
          physicalCores: 20,
          logicalCpus: 28,
          smtEnabled: true,
          hybrid: true,
          numaNodes: 1,
          groups: [
            {
              kind: "p_core" as const,
              label: "P-cores",
              physicalCores: 8,
              logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
              primaryLogicalCpus: [0, 2, 4, 6, 8, 10, 12, 14],
            },
            {
              kind: "e_core" as const,
              label: "E-cores",
              physicalCores: 12,
              logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
              primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
            },
          ],
          cpusetEnforceable: true,
          cpusetMethod: "cgroup_cpuset" as const,
        },
      },
    ],
    telemetry: [
      {
        id: "cpu-0",
        utilizationPct: mode === "active_jobs" ? 42 : 2,
        memoryUsedBytes: 2_240_118_784,
        memoryFreeBytes: 30_569_930_752,
        allocatedMilliShare: mode === "active_jobs" ? 4000 : 0,
        activeSlots: mode === "active_jobs" ? 1 : 0,
        isolationMode: "exclusive" as const,
        drained: mode !== "active_jobs",
      },
    ],
    deviceProbes: [{ ok: true, devicePluginId: "device-cpu", probes: { cpu: "ok" } }],
    runtimeCapabilities: {
      containerEngine: "podman" as const,
      allowDockerfileBuild: true,
      imagePolicyMode: "any" as const,
      requireDigestPin: false,
      cacheUsedBytes: 1_620_236_457,
      cacheLimitBytes: 42_949_672_960,
      defaultImage: "docker.io/library/alpine:3.20",
      artifactStorage: "container_volume" as const,
      artifactStorageLocked: false,
      artifactCacheUsedBytes: hasMl ? 4_620_000_000 : 0,
      artifactCacheLimitBytes: 214_748_364_800,
      artifactProviders: [...enabledProviders],
      availableArtifactProviders: [ML_PLUGIN],
      artifactPluginsLocked: mode === "locked",
      ctrlLane: true,
      notebooksSupported: true,
      allowNotebookEgress: false,
    },
    artifacts: hasMl
      ? [
          {
            name: "ml/qwen-7b-instruct-q4",
            kind: "volume" as const,
            sizeBytes: 4_540_000_000,
            available: true,
            provider: ML_PLUGIN,
            source: "cached" as const,
            digest: "sha256:94e8ecfd435ed146c43c683278e14ae3eab1153f850d3bf972c7145370813ae8",
            format: "gguf",
            storageTarget: "container_volume" as const,
            managed: true,
            hasPickleWeights: false,
            activeRuns: mode === "active_jobs" ? 1 : 0,
            verifiedAt: nowIso,
            tags: ["volume", "gguf"],
          },
          {
            name: "toolchains/compiler-0.17.1",
            kind: "volume" as const,
            sizeBytes: 80_000_000,
            available: true,
            provider: ML_PLUGIN,
            source: "cached" as const,
            digest: "sha256:3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
            format: "unknown",
            storageTarget: "container_volume" as const,
            managed: true,
            hasPickleWeights: false,
            activeRuns: 0,
            verifiedAt: nowIso,
            tags: ["volume", "url"],
          },
        ]
      : [],
  };
}

function MlMachineSummaryMock(ctx: PluginMachineSummaryContext) {
  const m = ctx.machine as Api.MachineSummary & {
    artifacts?: readonly { provider?: string; name?: string }[];
  };
  const providers = m.runtimeCapabilities?.artifactProviders ?? [];
  const enabled = providers.includes(ML_PLUGIN);
  const mlArtifacts = (m.artifacts ?? []).filter(
    (a) => a.provider === ML_PLUGIN || String(a.name ?? "").startsWith("ml/"),
  );
  if (!enabled && mlArtifacts.length === 0) {
    return (
      <span className="block truncate text-needs" title="ML Models runner provider is disabled">
        Provider off
      </span>
    );
  }
  const used = m.runtimeCapabilities?.artifactCacheUsedBytes ?? 0;
  const limit = m.runtimeCapabilities?.artifactCacheLimitBytes ?? 0;
  const n = mlArtifacts.length;
  const usedLabel = used > 0 ? Api.formatBytes(used) : "0 MiB";
  const usage =
    limit > 0
      ? `${usedLabel} / ${Api.formatBytes(limit)}`
      : used > 0
        ? usedLabel
        : "";
  const label = `${n} ${n === 1 ? "ML model" : "ML models"}${usage ? ` · ${usage}` : ""}`;
  return (
    <span className="block truncate" title={label}>
      {label}
    </span>
  );
}

function MlMachineDetailMock(ctx: PluginMachineDetailContext) {
  const machine = ctx.machine;
  const machineId = machine.machineId;
  const machineName = machine.name || machineId;
  const caps = machine.runtimeCapabilities as
    | (NonNullable<Api.MachineSummary["runtimeCapabilities"]> & {
        artifactPluginsLocked?: boolean;
      })
    | undefined;
  const providers = caps?.artifactProviders ?? [];
  const providerEnabled = providers.includes(ML_PLUGIN);
  const locked = Boolean(caps?.artifactPluginsLocked);
  const used = caps?.artifactCacheUsedBytes ?? 0;
  const limit = caps?.artifactCacheLimitBytes ?? 0;
  const mlArtifacts = (machine.artifacts ?? []).filter(
    (a) => a.provider === ML_PLUGIN || String(a.name ?? "").startsWith("ml/"),
  );

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState<{ kind: "upgrade" | "error"; message: string } | null>(null);

  const handleEnableOnRunner = async () => {
    if (busy || locked) return;
    setBusy(true);
    setErr(null);
    setMsg("");
    try {
      const next = [...new Set([...providers, ML_PLUGIN])];
      await Api.setMachineArtifactPlugins(machineId, next, ctx.client);
      setMsg(`Enabled ${ML_PLUGIN} on ${machineName}.`);
      ctx.onRefresh?.();
    } catch (e) {
      const text = isThermiteError(e) ? e.message : Api.errMsg(e);
      setErr({
        kind: /upgrade|older version|join\.sh --upgrade/i.test(text) ? "upgrade" : "error",
        message: text,
      });
    } finally {
      setBusy(false);
    }
  };

  const readout = providerEnabled
    ? `${mlArtifacts.length} cached${limit > 0 ? ` · ${Api.formatBytes(used)} / ${Api.formatBytes(limit)}` : ""}`
    : "Provider off on runner";

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="ml-machine-detail-slot">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <h2 className="text-sm font-semibold text-foreground">ML Models &amp; Cache</h2>
          <span className="font-mono text-xs text-quiet tabular-nums">{readout}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <P.Button type="button" variant="ghost" size="xs" disabled={!providerEnabled || busy}>
            Rescan
          </P.Button>
          <P.Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!providerEnabled || busy || mlArtifacts.length === 0}
          >
            Prune unused
          </P.Button>
          <P.Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => ctx.navigate?.("#/plugins/ml-models")}
          >
            Open Models
          </P.Button>
        </div>
      </div>

      {err && providerEnabled && (
        <M.Callout
          tone={err.kind === "upgrade" ? "needs" : "wrong"}
          eyebrow={err.kind === "upgrade" ? "Runner upgrade required (409)" : "Could not enable provider"}
          data-testid="ml-provider-enable-error"
        >
          <div className="flex flex-col gap-2 text-xs">
            <span>{err.message}</span>
            {err.kind === "upgrade" && (
              <div className="rounded-sm border bg-background px-2.5 py-1.5">
                <M.CopyId id={UPGRADE_CMD} label="runner upgrade command" />
              </div>
            )}
          </div>
        </M.Callout>
      )}
      {msg && (
        <p role="status" className="text-xs font-medium text-good">
          {msg}
        </p>
      )}

      {!providerEnabled ? (
        <M.Callout
          tone={err && err.kind !== "upgrade" ? "wrong" : "needs"}
          eyebrow={
            err
              ? err.kind === "upgrade"
                ? "Runner upgrade required (409)"
                : "Could not enable provider"
              : "Runner artifact provider disabled"
          }
          data-testid={err ? "ml-provider-enable-error" : "ml-provider-disabled-callout"}
          action={
            err?.kind === "upgrade" ? undefined : (
              <P.Button
                type="button"
                size="xs"
                variant="default"
                disabled={busy || locked || machine.status === "offline" || machine.status === "retired"}
                data-testid="ml-enable-provider-btn"
                onClick={() => void handleEnableOnRunner()}
              >
                {busy ? "Enabling…" : locked ? "Locked by host" : `Enable on ${machineName}`}
              </P.Button>
            )
          }
        >
          {err ? (
            <div className="flex flex-col gap-2 text-xs">
              <span>{err.message}</span>
              {err.kind === "upgrade" && (
                <div className="rounded-sm border bg-background px-2.5 py-1.5">
                  <M.CopyId id={UPGRADE_CMD} label="runner upgrade command" />
                </div>
              )}
            </div>
          ) : (
            <span className="text-xs text-soft">
              <span className="font-mono text-foreground">{machineName}</span> does not have{" "}
              <span className="font-mono text-foreground">{ML_PLUGIN}</span> active in its runner
              artifact providers, so Control cannot stage or pre-warm pinned URL or Hugging Face
              mounts on this machine yet.
            </span>
          )}
        </M.Callout>
      ) : mlArtifacts.length === 0 ? (
        <div className="border-y border-border py-4 text-xs text-quiet">
          No artifacts cached on <span className="font-mono">{machineName}</span> yet. Pre-warm
          weights from the Models catalog or let a run stage them on demand.
        </div>
      ) : (
        <M.HairlineList>
          {mlArtifacts.map((art) => (
            <div
              key={art.name}
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-mono font-medium text-foreground">{art.name}</span>
                <M.Status tone="good">Verified</M.Status>
              </div>
              <span className="font-mono text-[11.5px] text-quiet tabular-nums">
                {Api.formatBytes(art.sizeBytes ?? 0)} · {art.storageTarget ?? "container_volume"}
              </span>
            </div>
          ))}
        </M.HairlineList>
      )}
    </div>
  );
}

function syncMachinesInController(ctx: MockupPhaseRuntimeContext) {
  const mode = parseProviderToggle(ctx.toggles.providerState);
  activeState = mode;
  liveEnabledProviders =
    mode === "enabled" || mode === "active_jobs" ? [ML_PLUGIN] : [];

  const st = ctx.controller.getState();
  const cpuRunner = buildCpuRunner(mode, liveEnabledProviders);
  const others = st.machines
    .filter((m) => m.machineId !== CPU_MACHINE_ID)
    .map((m) => ({
      ...m,
      runtimeCapabilities: {
        ...(m.runtimeCapabilities ?? {}),
        availableArtifactProviders: [ML_PLUGIN],
        artifactPluginsLocked: false,
      },
    }));
  st.machines = [cpuRunner as (typeof st.machines)[number], ...others];
}

function createPhaseRouteOverrides(toggles: Readonly<Record<string, string>>): MockRouteOverride[] {
  const mode = parseProviderToggle(toggles.providerState);

  const patchArtifactPlugins: MockRouteOverride = (ctx) => {
    const match = /^\/v1\/machines\/([^/]+)\/artifact-plugins$/.exec(ctx.pathname);
    if (ctx.method !== "PATCH" || !match) return null;
    const machineId = decodeURIComponent(match[1] ?? "");
    const body =
      ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
    const requested = Array.isArray(body.artifactPlugins)
      ? body.artifactPlugins.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];

    if (machineId === CPU_MACHINE_ID && activeState === "locked") {
      return {
        status: 403,
        body: {
          error: {
            code: "FORBIDDEN",
            message: `Artifact providers on machine "${machineId}" are locked by runner policy (lockArtifactPlugins: true).`,
          },
        },
      };
    }
    if (machineId === CPU_MACHINE_ID && activeState === "active_jobs") {
      return {
        status: 409,
        body: {
          error: {
            code: "CONFLICT",
            message: `Machine "${machineId}" has active jobs holding mounts; wait for them to finish before changing artifact providers.`,
          },
        },
      };
    }
    if (machineId === CPU_MACHINE_ID && activeState === "upgrade") {
      return {
        status: 409,
        body: {
          error: {
            code: "CONFLICT",
            message: `Runner "cpu-runner-01" (v1.0.0-alpha.2) does not support live artifact plugin updates yet. Upgrade with join.sh --upgrade or add "artifactPlugins" to runner.json.`,
          },
        },
      };
    }

    const prev = [...liveEnabledProviders];
    const target = ctx.state.machines.find((m) => m.machineId === machineId);
    if (machineId === CPU_MACHINE_ID) {
      liveEnabledProviders = [...new Set(requested)];
      const updated = buildCpuRunner(mode, liveEnabledProviders);
      ctx.state.machines = ctx.state.machines.map((m) =>
        m.machineId === CPU_MACHINE_ID ? (updated as typeof m) : m,
      );
    } else if (target) {
      target.runtimeCapabilities = {
        ...(target.runtimeCapabilities ?? {}),
        artifactProviders: [...new Set(requested)],
      };
    }

    return {
      body: {
        machineId,
        artifactPlugins: [...new Set(requested)],
        previousArtifactPlugins: prev,
        availableArtifactProviders: [ML_PLUGIN],
        updatedAt: new Date().toISOString(),
      },
    };
  };

  const systemUpdatesOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/system/updates") return null;
    return {
      body: {
        checkedAt: new Date().toISOString(),
        offlineMode: false,
        registrySource: "cache",
        control: {
          current: "1.0.0-alpha.4",
          latest: "1.0.0-alpha.4",
          minRunnerVersion: "1.0.0-alpha.3",
          updateAvailable: false,
        },
        upgradeCommand: UPGRADE_CMD,
        runners: [
          {
            machineId: CPU_MACHINE_ID,
            name: "cpu-runner-01",
            runnerVersion: mode === "upgrade" ? "1.0.0-alpha.2" : "1.0.0-alpha.4",
            status: mode === "upgrade" ? "outdated" : "current",
          },
        ],
      },
    };
  };

  return [patchArtifactPlugins, systemUpdatesOverride];
}

const runnerArtifactPluginsMockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    return createPhaseRouteOverrides(toggles);
  },
  installRuntime(ctx) {
    syncMachinesInController(ctx);
    unregisterPlugin(ML_PLUGIN);
    const unregSummary = registerSlot({
      id: "ml-models-compute-summary",
      slot: "compute.machine.summary",
      pluginName: ML_PLUGIN,
      order: 10,
      render: (slotCtx) => React.createElement(MlMachineSummaryMock, slotCtx),
    });
    const unregDetail = registerSlot({
      id: "ml-models-compute-detail",
      slot: "compute.machine.detail",
      label: "ML Models & Cache",
      pluginName: ML_PLUGIN,
      order: 10,
      render: (slotCtx) => React.createElement(MlMachineDetailMock, slotCtx),
    });
    return () => {
      unregSummary();
      unregDetail();
    };
  },
  resetRuntime(ctx) {
    syncMachinesInController(ctx);
  },
};

export default runnerArtifactPluginsMockModule;
