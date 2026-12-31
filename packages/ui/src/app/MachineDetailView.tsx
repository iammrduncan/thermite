import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  LockIcon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  PowerOffIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  formatBytesOrZero,
  formatDeviceCapabilities,
  formatDeviceFreeMemory,
  formatDeviceMemorySpec,
  formatDeviceModelName,
  formatDeviceProbeSummary,
  formatDeviceSliceLedger,
  formatMachineCapacityLines,
  formatMachineStatusLabel,
  getDeviceIsolationBadge,
  getMachineDrainToggleAction,
  isMachineDegraded,
  type MachineConfirmAction,
  MachineDegradedCallout,
  machineLifecycleConfirmCopy,
  matchDeviceProbe,
  sliceBadgeToneClass,
  WallStatusPopover,
} from "./ComputeView.tsx";
import { wallModeFromPlugin } from "./LocalRunnerCard.tsx";
import { goPluginHash, PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { useAsync } from "./ui.tsx";

const DEFAULT_OCI_LIMIT_BYTES = 40 * 1024 ** 3;

export function isHostWallMachine(
  machine: Pick<Api.MachineSummary, "wallPlugin" | "wallBoundary">,
): boolean {
  return machine.wallBoundary === "app" || wallModeFromPlugin(machine.wallPlugin) === "host";
}

function formatStorageLabel(target: Api.ArtifactStorageTarget): string {
  return target === "runner_host" ? "Runner host cache" : "Container-managed volumes";
}

function getMachineRunAllocations(
  machineId: string,
  openRuns: readonly Api.RunSummary[],
): readonly { run: Api.RunSummary; summary: string }[] {
  const out: { run: Api.RunSummary; summary: string }[] = [];
  for (const run of openRuns) {
    const poolsForMachine = run.resources?.pools?.filter((p) => p.machineId === machineId);
    if (poolsForMachine && poolsForMachine.length > 0) {
      const summary = Api.formatResourceAllocation({ pools: poolsForMachine }) || "Pooled";
      out.push({ run, summary });
      continue;
    }
    const slice = Api.getAllocationForMachine(run.resources, machineId);
    if (!slice) continue;
    const summary = Api.formatResourceAllocation(slice) || "Attached";
    out.push({ run, summary });
  }
  return out;
}

export function MachineDevicesLedger({
  machine,
}: {
  machine: Pick<
    Api.MachineSummary,
    "machineId" | "status" | "devices" | "telemetry" | "deviceProbes" | "activeJobs"
  >;
}) {
  const machineSummary = Api.summarizeMachineResources(machine.devices);
  const activeCount = machine.activeJobs?.length ?? 0;
  const deviceProbes = machine.deviceProbes ?? [];
  const cpuDeviceCount = machine.devices.filter((d) => d.kind.toLowerCase() === "cpu").length;

  return (
    <div className="border-y bg-background" data-testid="machine-detail-devices">
      <div
        aria-hidden="true"
        className="hidden border-b bg-surface-header px-3 py-2 text-[11.5px] font-semibold text-quiet md:grid md:grid-cols-[minmax(0,1.75fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.25fr)_minmax(76px,auto)] md:items-center md:gap-3"
      >
        <span>Device &amp; isolation</span>
        <span>Specs &amp; memory</span>
        <span>Probe</span>
        <span>Slices &amp; load</span>
        <span className="text-right">State</span>
      </div>
      <div className="divide-y">
        {machine.devices.map((d) => {
          const tel = machine.telemetry?.find((t) => t.id === d.id);
          const isGpu = d.kind.toLowerCase() !== "cpu" || Boolean(d.capabilities?.includes("gpu"));
          const stripTrailingCores = !isGpu && cpuDeviceCount === 1 && machineSummary.cpuCores > 0;
          const modelName = formatDeviceModelName(d, stripTrailingCores);
          const memSpec = formatDeviceMemorySpec(tel?.memoryUsedBytes, d.memoryBytes, isGpu);
          const freeMemSpec = formatDeviceFreeMemory(tel);
          const extraCoresSpec =
            !isGpu && d.cpuCores && d.cpuCores > 0 && !/\bcores?\b/i.test(modelName)
              ? `${d.cpuCores} ${d.cpuCores === 1 ? "core" : "cores"}`
              : "";
          const capsSpec = formatDeviceCapabilities(d);
          const probe = matchDeviceProbe(d, deviceProbes);
          const probeSummary = probe ? formatDeviceProbeSummary(probe) : "";
          const primarySpecParts = [extraCoresSpec, memSpec].filter(Boolean);
          const secondarySpecParts = [freeMemSpec, capsSpec].filter(Boolean);
          const isoBadge = getDeviceIsolationBadge(d, tel);
          const sliceLedgerText = formatDeviceSliceLedger(d, tel);
          const hasSpecs = primarySpecParts.length > 0 || secondarySpecParts.length > 0;
          const hasProbe = Boolean(probe && probeSummary);
          const hasLoad =
            tel?.utilizationPct !== undefined ||
            tel?.temperatureC !== undefined ||
            Boolean(sliceLedgerText);
          const deviceBusy =
            tel?.drained === false ||
            (tel?.allocatedMilliShare !== undefined && tel.allocatedMilliShare > 0) ||
            (tel?.activeSlots !== undefined && tel.activeSlots > 0) ||
            activeCount > 0;
          const probeBlocked = Boolean(probe && !probe.ok);

          return (
            <div
              key={d.id}
              data-testid={`machine-device-row-${d.id}`}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 px-3 py-2.5 md:grid-cols-[minmax(0,1.75fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.25fr)_minmax(76px,auto)] md:items-center md:gap-3"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="shrink-0 font-mono text-[11px] text-quiet uppercase">
                    {d.kind}
                  </span>
                  <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                    {modelName}
                  </span>
                  {isoBadge && (
                    <P.Badge
                      variant="outline"
                      data-testid={`device-isolation-${d.id}`}
                      title={isoBadge.title}
                      className={`h-4 shrink-0 px-1.5 font-mono text-[10px] ${sliceBadgeToneClass(isoBadge.tone)}`}
                    >
                      {isoBadge.label}
                    </P.Badge>
                  )}
                </div>
                {(d.parentDeviceId || d.fractionalCapabilities?.minMilliShare !== undefined) && (
                  <div
                    data-testid={`device-parent-${d.id}`}
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-quiet tabular-nums"
                  >
                    {d.parentDeviceId && <span>parent: {d.parentDeviceId}</span>}
                    {d.fractionalCapabilities?.minMilliShare !== undefined && (
                      <span>min slice {d.fractionalCapabilities.minMilliShare}m</span>
                    )}
                  </div>
                )}
              </div>

              <div
                className={`${
                  hasSpecs ? "flex" : "hidden md:flex"
                } col-span-2 min-w-0 flex-col gap-0.5 font-mono text-xs text-soft tabular-nums md:col-span-1`}
              >
                {primarySpecParts.length > 0 ? (
                  <span className="break-words">{primarySpecParts.join(" · ")}</span>
                ) : secondarySpecParts.length === 0 ? (
                  <span>—</span>
                ) : null}
                {secondarySpecParts.length > 0 && (
                  <span
                    data-testid={`device-spec-meta-${d.id}`}
                    className="break-words text-[11px] text-quiet"
                  >
                    {secondarySpecParts.join(" · ")}
                  </span>
                )}
              </div>

              <div
                className={`${hasProbe ? "block" : "hidden md:block"} col-span-2 min-w-0 md:col-span-1`}
              >
                {probe && probeSummary ? (
                  <M.Status
                    tone={probe.ok ? "good" : "wrong"}
                    className="max-w-full font-mono text-[11.5px] font-normal"
                  >
                    <span className="truncate">{probeSummary}</span>
                  </M.Status>
                ) : (
                  <span className="font-mono text-[11.5px] text-quiet">—</span>
                )}
              </div>

              <div
                className={`${
                  hasLoad ? "flex" : "hidden md:flex"
                } col-span-2 min-w-0 flex-col gap-1 md:col-span-1`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {tel?.utilizationPct !== undefined ? (
                    <M.UtilBar
                      pct={tel.utilizationPct}
                      widthClass="w-16"
                      tone={
                        probeBlocked
                          ? "wrong"
                          : machine.status === "draining"
                            ? "needs"
                            : deviceBusy
                              ? "working"
                              : "good"
                      }
                    />
                  ) : !sliceLedgerText ? (
                    <span className="font-mono text-[11.5px] text-quiet">—</span>
                  ) : null}
                  {tel?.temperatureC !== undefined && (
                    <span className="font-mono text-[11.5px] text-quiet tabular-nums">
                      {Math.round(tel.temperatureC)}°C
                    </span>
                  )}
                </div>
                {sliceLedgerText && (
                  <span
                    data-testid={`device-slice-ledger-${d.id}`}
                    className="font-mono text-[11px] text-soft tabular-nums"
                  >
                    {sliceLedgerText}
                  </span>
                )}
              </div>

              <div className="col-start-2 row-start-1 flex shrink-0 justify-end md:col-start-auto md:row-start-auto">
                {machine.status === "retired" ? (
                  <M.Status tone="none">Retired</M.Status>
                ) : machine.status === "offline" ? (
                  <M.Status tone="wrong">Offline</M.Status>
                ) : probeBlocked ? (
                  <M.Status tone="wrong">Blocked</M.Status>
                ) : machine.status === "draining" ? (
                  <M.Status tone="needs">Draining</M.Status>
                ) : deviceBusy ? (
                  <M.Status tone="working">Busy</M.Status>
                ) : (
                  <M.Status tone="good">Ready</M.Status>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function MachineRunnerUpdateCallout({
  runnerVersion,
  status,
  controlVersion,
  upgradeCommand,
}: {
  runnerVersion: string | null;
  status: Api.RunnerVersionStatus;
  controlVersion: string;
  upgradeCommand: string;
}) {
  if (status !== "outdated" && status !== "incompatible") return null;
  return (
    <M.Callout
      tone={status === "incompatible" ? "wrong" : "needs"}
      data-testid="machine-detail-runner-update"
      className="py-2.5"
    >
      <div className="flex flex-col gap-2 text-xs text-foreground">
        <span>
          <strong>
            {runnerVersion ? `Runner v${runnerVersion}` : "Runner"}{" "}
            {status === "incompatible" ? "is incompatible with" : "is behind"} Control v
            {controlVersion}
          </strong>{" "}
          <span className="text-soft">— upgrade this runner without re-enrolling:</span>
        </span>
        <div className="rounded-sm border bg-background px-2.5 py-1.5">
          <M.CopyId id={upgradeCommand} label="runner upgrade command" />
        </div>
      </div>
    </M.Callout>
  );
}

export type ArtifactProviderErrorState = Readonly<{
  kind: "conflict" | "forbidden" | "upgrade" | "not_found" | "error";
  message: string;
}>;

export function computeNextArtifactProviders(
  current: readonly string[],
  slug: string,
  enable: boolean,
): string[] {
  return enable ? [...new Set([...current, slug])] : current.filter((item) => item !== slug);
}

export function classifyArtifactProviderError(e: unknown): ArtifactProviderErrorState {
  if (isThermiteError(e) && e.code === "FORBIDDEN") {
    return { kind: "forbidden", message: e.message };
  }
  if (isThermiteError(e) && e.code === "NOT_FOUND") {
    return { kind: "not_found", message: e.message };
  }
  if (isThermiteError(e) && e.code === "CONFLICT") {
    const needsUpgrade = /upgrade|older version|join\.sh --upgrade/i.test(e.message);
    return { kind: needsUpgrade ? "upgrade" : "conflict", message: e.message };
  }
  return { kind: "error", message: Api.errMsg(e) };
}

export function MachineArtifactProvidersRows({
  availableArtifactProviders,
  artifactProviders,
  artifactPluginsLocked,
  machineStatus,
  providerBusySlug,
  onToggle,
}: {
  availableArtifactProviders: readonly string[];
  artifactProviders: readonly string[];
  artifactPluginsLocked: boolean;
  machineStatus: Api.MachineSummary["status"];
  providerBusySlug: string | null;
  onToggle: (slug: string, enable: boolean) => void;
}) {
  const slugs = [...new Set([...availableArtifactProviders, ...artifactProviders])].sort();
  if (slugs.length === 0) return null;
  const providersDisabled =
    Boolean(providerBusySlug) ||
    artifactPluginsLocked ||
    machineStatus === "offline" ||
    machineStatus === "retired";
  return (
    <div
      data-testid="machine-artifact-providers"
      className="flex flex-col divide-y divide-border/50 px-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 py-2">
        <span className="font-semibold text-foreground">Artifact providers</span>
        {artifactPluginsLocked ? (
          <span
            data-testid="artifact-providers-locked-badge"
            className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-needs"
          >
            <LockIcon className="size-3" aria-hidden="true" />
            Locked by host
          </span>
        ) : (
          <span className="font-mono text-[11px] text-quiet">Live runner config · no restart</span>
        )}
      </div>
      {slugs.map((slug) => {
        const enabled = artifactProviders.includes(slug);
        const busy = providerBusySlug === slug;
        return (
          <div
            key={slug}
            data-testid={`artifact-provider-row-${slug}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5"
          >
            <div className="flex min-w-0 flex-wrap items-baseline gap-2">
              <span className="font-mono text-xs font-medium text-foreground">{slug}</span>
              <span className="text-[11.5px] text-quiet">
                {busy
                  ? "Updating runner…"
                  : enabled
                    ? "Active · stages :ro mounts"
                    : "Installed on runner · off"}
              </span>
            </div>
            <P.Switch
              checked={enabled}
              disabled={providersDisabled}
              aria-label={`Enable artifact provider ${slug}`}
              data-testid={`artifact-provider-toggle-${slug}`}
              onCheckedChange={(checked) => onToggle(slug, checked)}
            />
          </div>
        );
      })}
    </div>
  );
}

export function MachineArtifactProvidersErrorCallout({
  error,
  upgradeCommand,
}: {
  error: ArtifactProviderErrorState | null;
  upgradeCommand?: string | null;
}) {
  if (!error) return null;
  return (
    <M.Callout
      tone={error.kind === "error" || error.kind === "not_found" ? "wrong" : "needs"}
      eyebrow={
        error.kind === "conflict"
          ? "Active jobs hold artifact mounts (409)"
          : error.kind === "upgrade"
            ? "Runner upgrade required (409)"
            : error.kind === "forbidden"
              ? "Artifact providers locked on host (403)"
              : error.kind === "not_found"
                ? "Plugin not installed on runner (404)"
                : "Could not update artifact providers"
      }
      data-testid="artifact-providers-error"
    >
      <div className="flex flex-col gap-2 text-xs">
        <span>{error.message}</span>
        {error.kind === "upgrade" && upgradeCommand && (
          <div className="rounded-sm border bg-background px-2.5 py-1.5">
            <M.CopyId id={upgradeCommand} label="runner upgrade command" />
          </div>
        )}
      </div>
    </M.Callout>
  );
}

export function MachineDetailView({
  machineId,
  client,
  onNavigate,
}: {
  machineId: string;
  client: ThermiteClient;
  onNavigate?: (hash: string) => void;
}) {
  const view = useAsync(async (signal) => {
    const [listRes, detailRes, runsRes] = await Promise.all([
      Api.listMachines(client, {}, { signal }).catch(() => ({
        machines: [] as Api.MachineSummary[],
      })),
      client.call("machines.get", { machineId }, { signal }).catch(() => null),
      Api.listRuns(client, { archived: false, includeCost: false }, { signal }).catch(() => ({
        runs: [] as Api.RunSummary[],
      })),
    ]);
    const fromList = listRes.machines.find((m) => m.machineId === machineId) ?? null;
    const machine = detailRes ?? fromList;
    return {
      machine,
      machines: listRes.machines,
      runs: runsRes.runs,
    };
  }, machineId);
  const updatesView = useAsync(
    (signal) => Api.getSystemUpdates(client, {}, { signal }).catch(() => null),
    "machine-detail-system-updates",
  );

  const machine = view.data?.machine ?? null;
  const machines = view.data?.machines ?? [];
  const runnerUpdate = useMemo(() => {
    const updatesRes = updatesView.data;
    const runnerMatch = updatesRes?.runners.find((r) => r.machineId === machineId) ?? null;
    if (!runnerMatch || !updatesRes) return null;
    return {
      ...runnerMatch,
      controlVersion: updatesRes.control.current,
      upgradeCommand: updatesRes.upgradeCommand,
    };
  }, [updatesView.data, machineId]);
  const openRuns = useMemo(() => (view.data?.runs ?? []).filter(Api.isOpenRun), [view.data?.runs]);

  if (view.loading && !view.data) {
    return (
      <M.Workbench>
        <M.WorkbenchBar crumbs={[{ label: "Compute", href: "#/compute" }]} title={machineId} />
        <div className="p-6">
          <M.Loading what={`Loading machine ${machineId}`} />
        </div>
      </M.Workbench>
    );
  }

  if (view.error && !machine) {
    return (
      <M.Workbench>
        <M.WorkbenchBar crumbs={[{ label: "Compute", href: "#/compute" }]} title={machineId} />
        <div className="p-6">
          <M.Failure said={view.error} again={() => void view.reload()} />
        </div>
      </M.Workbench>
    );
  }

  if (!machine) {
    return (
      <M.Workbench>
        <M.WorkbenchBar crumbs={[{ label: "Compute", href: "#/compute" }]} title={machineId} />
        <div className="p-6">
          <M.Empty
            action={
              <M.Act look="main" href="#/compute">
                Back to Compute
              </M.Act>
            }
          >
            Machine <span className="font-mono">{machineId}</span> was not found.
          </M.Empty>
        </div>
      </M.Workbench>
    );
  }

  return (
    <MachineDetailContent
      machine={machine}
      machines={machines}
      openRuns={openRuns}
      runnerUpdate={runnerUpdate}
      upgradeCommand={runnerUpdate?.upgradeCommand ?? updatesView.data?.upgradeCommand}
      client={client}
      onNavigate={onNavigate}
      onRefresh={() => view.refresh()}
      onReload={() => view.reload()}
    />
  );
}

export function MachineDetailContent({
  machine,
  machines,
  openRuns,
  runnerUpdate,
  upgradeCommand,
  client,
  onNavigate,
  onRefresh,
  onReload,
}: {
  machine: Api.MachineSummary;
  machines: readonly Api.MachineSummary[];
  openRuns: readonly Api.RunSummary[];
  runnerUpdate: {
    runnerVersion: string | null;
    status: Api.RunnerVersionStatus;
    controlVersion: string;
    upgradeCommand: string;
  } | null;
  upgradeCommand?: string | null;
  client: ThermiteClient;
  onNavigate?: (hash: string) => void;
  onRefresh: () => Promise<unknown>;
  onReload: () => Promise<unknown>;
}) {
  const detailSlots = usePluginSlots("compute.machine.detail");
  const [actErr, setActErr] = useState("");
  const [notice, setNotice] = useState("");
  const [storageErr, setStorageErr] = useState<{
    kind: "conflict" | "forbidden" | "error";
    message: string;
  } | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [providerBusySlug, setProviderBusySlug] = useState<string | null>(null);
  const [providerErr, setProviderErr] = useState<ArtifactProviderErrorState | null>(null);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [reverifyBusy, setReverifyBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [copiedFix, setCopiedFix] = useState(false);
  const [pendingAction, setPendingAction] = useState<MachineConfirmAction | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    void machine.machineId;
    setProviderErr(null);
  }, [machine.machineId]);

  const runnerVersion = runnerUpdate?.runnerVersion ?? machine.runnerVersion ?? null;
  const runnerStatus = runnerUpdate?.status ?? null;
  const machineAllocations = useMemo(
    () => getMachineRunAllocations(machine.machineId, openRuns),
    [machine.machineId, openRuns],
  );
  const isHostWall = isHostWallMachine(machine);

  const navigate = (hash: string) => {
    if (onNavigate) onNavigate(hash);
    else goPluginHash(hash);
  };

  const handleSetArtifactStorage = async (next: Api.ArtifactStorageTarget) => {
    if (storageBusy) return;
    const current: Api.ArtifactStorageTarget =
      machine.runtimeCapabilities?.artifactStorage ??
      (isHostWall ? "runner_host" : "container_volume");
    if (current === next) return;
    setStorageBusy(true);
    setStorageErr(null);
    setNotice("");
    try {
      await client.call("machines.set_artifact_storage", {
        machineId: machine.machineId,
        artifactStorage: next,
      });
      Api.invalidateClientQueries(client, ["machines"]);
      Api.invalidateActiveQueryTags(["machines"]);
      setNotice(`Artifact storage switched to ${formatStorageLabel(next)}.`);
      await onRefresh();
    } catch (e) {
      if (isThermiteError(e) && e.code === "CONFLICT") {
        setStorageErr({ kind: "conflict", message: e.message });
      } else if (isThermiteError(e) && e.code === "FORBIDDEN") {
        setStorageErr({ kind: "forbidden", message: e.message });
      } else {
        setStorageErr({ kind: "error", message: Api.errMsg(e) });
      }
    } finally {
      setStorageBusy(false);
    }
  };

  const handleToggleArtifactProvider = async (slug: string, enable: boolean) => {
    if (providerBusySlug) return;
    const current = machine.runtimeCapabilities?.artifactProviders ?? [];
    const next = computeNextArtifactProviders(current, slug, enable);
    setProviderBusySlug(slug);
    setProviderErr(null);
    setNotice("");
    try {
      await Api.setMachineArtifactPlugins(machine.machineId, next, client);
      setNotice(
        enable
          ? `Artifact provider "${slug}" enabled on ${machine.name}.`
          : `Artifact provider "${slug}" disabled on ${machine.name}.`,
      );
      await onRefresh();
    } catch (e) {
      setProviderErr(classifyArtifactProviderError(e));
    } finally {
      setProviderBusySlug(null);
    }
  };

  const handlePruneOci = async () => {
    if (pruneBusy) return;
    setPruneBusy(true);
    setActErr("");
    setNotice("");
    try {
      await client.call("machines.prune_runtime_cache", {
        machineId: machine.machineId,
        scope: "images",
      });
      Api.invalidateClientQueries(client, ["machines"]);
      Api.invalidateActiveQueryTags(["machines"]);
      setNotice("OCI image cache prune queued — active images are preserved.");
      await onRefresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setPruneBusy(false);
    }
  };

  const handleReverify = async () => {
    if (reverifyBusy) return;
    setReverifyBusy(true);
    setActErr("");
    setNotice("");
    try {
      await client.call("machines.reverify", { machineId: machine.machineId });
      Api.invalidateClientQueries(client, ["machines"]);
      Api.invalidateActiveQueryTags(["machines"]);
      setNotice("Wall & device probe reverification queued.");
      await onRefresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setReverifyBusy(false);
    }
  };

  const executeLifecycle = async (
    action: "machines.drain" | "machines.undrain" | "machines.retire" | "machines.delete",
  ) => {
    if (actionBusy) return;
    setActionBusy(true);
    setActErr("");
    setNotice("");
    try {
      if (action === "machines.delete") {
        await Api.deleteMachine(client, machine.machineId);
        navigate("#/compute");
        return;
      }
      await client.call(action, { machineId: machine.machineId });
      Api.invalidateClientQueries(client, ["machines"]);
      Api.invalidateActiveQueryTags(["machines"]);
      setNotice(
        action === "machines.drain"
          ? "Machine draining."
          : action === "machines.undrain"
            ? machine.degraded
              ? "Machine undrained — run Reverify to clear degraded status."
              : "Machine undrained."
            : "Machine retired.",
      );
      await onRefresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setActionBusy(false);
    }
  };

  const handleCopyFix = (cmd: string) => {
    void M.copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedFix(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedFix(false), 2000);
    });
  };

  const confirmCopy = useMemo(
    () => (pendingAction ? machineLifecycleConfirmCopy(machine, pendingAction) : null),
    [pendingAction, machine],
  );

  const caps = machine.runtimeCapabilities;
  const heartbeatAge = Api.formatRelativeAge(machine.lastHeartbeatAt);
  const machineSummary = Api.summarizeMachineResources(machine.devices);
  const capacity = formatMachineCapacityLines(machineSummary);
  const machineTone = Api.machineTone(machine.status);
  const activeCount = machine.activeJobs?.length ?? 0;
  const deviceProbes = machine.deviceProbes ?? [];
  const failingProbes = deviceProbes.filter((p) => !p.ok);
  const hasDegradedIssue = isMachineDegraded(machine);

  const storageTarget: Api.ArtifactStorageTarget =
    caps?.artifactStorage ?? (isHostWall ? "runner_host" : "container_volume");
  const storageLocked = Boolean(caps?.artifactStorageLocked);
  const containerEngine = Boolean(caps?.containerEngine && caps.containerEngine !== "none");
  const storageDisabled =
    storageBusy || storageLocked || machine.status === "offline" || machine.status === "retired";

  const ociUsedBytes =
    typeof caps?.cacheUsedBytes === "number" && Number.isFinite(caps.cacheUsedBytes)
      ? caps.cacheUsedBytes
      : 0;
  const ociLimitBytes =
    typeof caps?.cacheLimitBytes === "number" &&
    Number.isFinite(caps.cacheLimitBytes) &&
    caps.cacheLimitBytes > 0
      ? caps.cacheLimitBytes
      : DEFAULT_OCI_LIMIT_BYTES;
  const ociPct = Math.min(100, Math.round((ociUsedBytes / ociLimitBytes) * 100));

  const artifactCacheUsed =
    typeof caps?.artifactCacheUsedBytes === "number" && Number.isFinite(caps.artifactCacheUsedBytes)
      ? caps.artifactCacheUsedBytes
      : 0;
  const artifactCacheLimit =
    typeof caps?.artifactCacheLimitBytes === "number" &&
    Number.isFinite(caps.artifactCacheLimitBytes) &&
    caps.artifactCacheLimitBytes > 0
      ? caps.artifactCacheLimitBytes
      : 0;
  const artifactProviders = caps?.artifactProviders ?? [];
  const availableArtifactProviders = caps?.availableArtifactProviders ?? [];
  const artifactPluginsLocked = Boolean(caps?.artifactPluginsLocked);
  const artifacts = machine.artifacts ?? [];
  const availableArtifactsCount = artifacts.filter((a) => a.available).length;

  const lifecycleLines: M.MenuLine[] = [];
  const drainToggle = getMachineDrainToggleAction(machine);
  if (!actionBusy && drainToggle === "machines.undrain") {
    lifecycleLines.push({
      label: "Undrain machine",
      icon: PlayCircleIcon,
      onChoose: () => void executeLifecycle("machines.undrain"),
    });
  } else if (!actionBusy && drainToggle === "machines.drain") {
    lifecycleLines.push({
      label: "Drain machine",
      icon: PauseCircleIcon,
      onChoose: () => setPendingAction("machines.drain"),
    });
  }
  if (!actionBusy && machine.status !== "retired") {
    lifecycleLines.push({
      label: "Retire machine",
      icon: PowerOffIcon,
      red: true,
      onChoose: () => setPendingAction("machines.retire"),
    });
  }

  const headerStatus = hasDegradedIssue ? (
    <M.Status tone="wrong">Degraded</M.Status>
  ) : !machine.wallPassed && machine.status === "online" ? (
    <M.Status tone="needs">Unverified</M.Status>
  ) : (
    <M.Status tone={machineTone}>{formatMachineStatusLabel(machine.status)}</M.Status>
  );

  const hardwareSub =
    machine.devices.length === 0
      ? "0 devices probed"
      : capacity.secondary ||
        `${machine.devices.length} ${machine.devices.length === 1 ? "device" : "devices"}`;

  const wallFacts: { label: string; value: ReactNode }[] = [
    {
      label: "Machine ID",
      value: <M.CopyId id={machine.machineId} label="machine ID" />,
    },
    ...(runnerVersion || runnerStatus === "outdated" || runnerStatus === "incompatible"
      ? [
          {
            label: "Runner version",
            value: (
              <span
                data-testid="machine-detail-runner-version"
                className="inline-flex flex-wrap items-center gap-2 font-mono text-xs text-foreground"
              >
                <span>{runnerVersion ? `v${runnerVersion}` : "Unknown"}</span>
                {runnerStatus === "outdated" || runnerStatus === "incompatible" ? (
                  <M.Status
                    tone={runnerStatus === "incompatible" ? "wrong" : "needs"}
                    className="font-sans text-xs"
                  >
                    {runnerStatus === "incompatible" ? "Incompatible" : "Outdated"}
                    {runnerUpdate?.controlVersion
                      ? ` (Control v${runnerUpdate.controlVersion})`
                      : ""}
                  </M.Status>
                ) : runnerStatus === "current" ? (
                  <M.Status tone="good" className="font-sans text-xs">
                    Current
                  </M.Status>
                ) : null}
              </span>
            ),
          },
        ]
      : []),
    {
      label: "Wall plugin",
      value: (
        <span className="font-mono text-xs break-words text-foreground">
          {machine.wallPlugin} {machine.wallVersion} · boundary:{" "}
          {machine.wallBoundary ?? (isHostWall ? "app" : "container")} · network_egress:{" "}
          {isHostWall ? "unisolated" : "blocked"}
        </span>
      ),
    },
    {
      label: "Proof digest",
      value: machine.wallProofDigest ? (
        <M.CopyId id={machine.wallProofDigest} label="wall proof digest" />
      ) : (
        <span className="font-mono text-xs text-quiet">—</span>
      ),
    },
    {
      label: "Transport",
      value: (
        <span className="text-xs text-foreground">
          {machine.transport
            ? `${machine.transport} · Ed25519 NKey authenticated`
            : "Ed25519 NKey authenticated"}
        </span>
      ),
    },
  ];
  if (machine.degradedReason) {
    wallFacts.push({
      label: "Degraded reason",
      value: <span className="text-xs text-wrong">{machine.degradedReason}</span>,
    });
  }
  if ((machine.infraCrashStreak ?? 0) > 0) {
    wallFacts.push({
      label: "Infra crash streak",
      value: (
        <span className="font-mono text-xs text-wrong tabular-nums">
          {machine.infraCrashStreak}
        </span>
      ),
    });
  }
  if (deviceProbes.length > 0) {
    wallFacts.push({
      label: "Device probes",
      value: (
        <div
          data-testid="machine-detail-probes"
          className="flex flex-wrap items-center gap-x-3.5 gap-y-1"
        >
          {deviceProbes.map((probe) => (
            <M.Status
              key={probe.devicePluginId}
              tone={probe.ok ? "good" : "wrong"}
              className="font-mono text-xs"
            >
              <span className="font-semibold">{probe.devicePluginId}</span>
              <span className="font-normal text-soft">{formatDeviceProbeSummary(probe)}</span>
            </M.Status>
          ))}
        </div>
      ),
    });
  }

  return (
    <M.Workbench>
      <M.WorkbenchBar
        crumbs={[{ label: "Compute", href: "#/compute" }]}
        title={<span className="font-mono">{machine.name}</span>}
        state={headerStatus}
        meta={
          <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-xs">
            <span>
              {machine.wallPlugin} {machine.wallVersion}
            </span>
            {machine.transport && (
              <>
                <span aria-hidden="true">·</span>
                <span>{machine.transport}</span>
              </>
            )}
            {heartbeatAge && (
              <>
                <span aria-hidden="true">·</span>
                <span>heartbeat {heartbeatAge}</span>
              </>
            )}
            {runnerVersion && (
              <>
                <span aria-hidden="true">·</span>
                <span>runner v{runnerVersion}</span>
              </>
            )}
          </span>
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {machines.length > 1 && (
              <M.Select
                aria-label="Switch machine"
                data-testid="machine-switcher"
                value={machine.machineId}
                onChange={(e) => navigate(`#/compute/${encodeURIComponent(e.target.value)}`)}
                className="w-auto min-w-0 max-w-[200px] sm:min-w-[140px] sm:max-w-[215px] [&_select]:h-9 [&_select]:font-mono [&_select]:text-base sm:[&_select]:h-7.5 sm:[&_select]:text-xs"
              >
                {machines.map((other) => (
                  <P.NativeSelectOption key={other.machineId} value={other.machineId}>
                    {other.name} ({other.status})
                  </P.NativeSelectOption>
                ))}
              </M.Select>
            )}
            {machine.status === "retired" ? (
              <P.Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="machine-detail-delete-btn"
                disabled={actionBusy}
                onClick={() => setPendingAction("machines.delete")}
                className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
              >
                <Trash2Icon className="size-3" aria-hidden="true" />
                {actionBusy ? "Deleting…" : "Delete machine"}
              </P.Button>
            ) : (
              <P.Button
                type="button"
                size="xs"
                variant="outline"
                disabled={reverifyBusy}
                onClick={() => void handleReverify()}
              >
                <RefreshCwIcon
                  className={reverifyBusy ? "size-3 animate-spin" : "size-3"}
                  aria-hidden="true"
                />
                {reverifyBusy ? "Reverifying…" : "Reverify"}
              </P.Button>
            )}
            {lifecycleLines.length > 0 && (
              <M.Menu lines={lifecycleLines}>
                <P.Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  data-testid="machine-detail-menu"
                  aria-label="Machine lifecycle actions"
                  className="size-7 text-soft hover:text-foreground"
                >
                  <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
                </P.Button>
              </M.Menu>
            )}
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="machine-detail-view">
        <M.KpiStrip columns={4} label="Machine summary metrics">
          <M.KpiCell
            label="Hardware"
            value={capacity.primary || "Awaiting report"}
            sub={hardwareSub}
          />
          <M.KpiCell
            label="Execution wall"
            value={
              <M.Status
                tone={hasDegradedIssue ? "wrong" : machine.wallPassed ? "good" : "needs"}
                className="text-[15px] font-semibold"
              >
                {hasDegradedIssue
                  ? machine.degraded && machine.wallPassed
                    ? "Degraded"
                    : "Probe failed"
                  : machine.wallPassed
                    ? "Verified"
                    : "Unverified"}
              </M.Status>
            }
            delta={
              <span className="inline-flex align-middle">
                <WallStatusPopover machine={machine} onRefresh={onReload} />
              </span>
            }
            sub={`${machine.wallPlugin} · ${
              isHostWall
                ? "app"
                : containerEngine
                  ? caps?.containerEngine
                  : (machine.wallBoundary ?? "container")
            }`}
          />
          <M.KpiCell
            label="OCI image cache"
            value={
              <>
                {formatBytesOrZero(ociUsedBytes)}{" "}
                <span className="font-normal text-quiet">
                  / {Api.formatBytes(ociLimitBytes) || "40 GiB"}
                </span>
              </>
            }
            sub={`${ociPct}% used`}
          />
          <M.KpiCell
            label="Artifact storage"
            value={storageTarget === "container_volume" ? "Container volumes" : "Runner host cache"}
            sub={
              artifactCacheLimit > 0
                ? `${formatBytesOrZero(artifactCacheUsed)} / ${Api.formatBytes(artifactCacheLimit)} · :ro mounts`
                : `${availableArtifactsCount} available · :ro mounts`
            }
          />
        </M.KpiStrip>

        <div className="mx-auto flex max-w-[960px] flex-col gap-8 px-4 py-6 md:px-5 md:py-7">
          {actErr && <M.Wrong said={actErr} />}
          {notice && (
            <M.Callout tone="good" className="px-3.5 py-2">
              <span className="text-xs font-medium text-good">{notice}</span>
            </M.Callout>
          )}
          {runnerUpdate && (
            <MachineRunnerUpdateCallout
              runnerVersion={runnerVersion}
              status={runnerUpdate.status}
              controlVersion={runnerUpdate.controlVersion}
              upgradeCommand={runnerUpdate.upgradeCommand}
            />
          )}

          {/* Section 1: Hardware & Devices */}
          <section
            data-testid="machine-devices-section"
            className="flex min-w-0 flex-col gap-3.5 border-t-0 pt-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <h2 className="text-sm font-semibold tracking-tight text-foreground">
                  Hardware &amp; Devices
                </h2>
                <span className="font-mono text-[11.5px] text-quiet">
                  {machine.devices.length} {machine.devices.length === 1 ? "device" : "devices"}
                </span>
              </div>
              {activeCount > 0 && (
                <span className="font-mono text-xs font-medium text-working tabular-nums">
                  {activeCount} active {activeCount === 1 ? "job" : "jobs"}
                </span>
              )}
            </div>

            {machine.devices.length > 0 ? (
              <MachineDevicesLedger machine={machine} />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 border-y py-4 text-xs text-quiet">
                <span>
                  No hardware devices reported yet. Run Reverify once the runner completes its
                  initial join handshake.
                </span>
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={reverifyBusy || machine.status === "retired"}
                  onClick={() => void handleReverify()}
                >
                  Run device probe
                </P.Button>
              </div>
            )}

            {machineAllocations.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-quiet">
                <span>Active allocations:</span>
                {machineAllocations.map(({ run, summary }) => (
                  <M.TextLink
                    key={run.runId}
                    href={`#/runs/${encodeURIComponent(run.runId)}`}
                    className="inline-flex items-center gap-1.5 font-medium"
                  >
                    <M.Dot tone={Api.runTone(run.status)} className="size-1.5" />
                    <span>{run.campaignName || run.runId}</span>
                    <span className="font-mono text-[11px] font-normal text-quiet">
                      ({summary})
                    </span>
                  </M.TextLink>
                ))}
              </div>
            )}
          </section>

          {/* Section 2: Identity & Wall Proof */}
          <section
            data-testid="machine-wall-section"
            className="flex min-w-0 flex-col gap-3.5 border-t border-border pt-6"
          >
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h2 className="text-sm font-semibold tracking-tight text-foreground">
                Identity &amp; Wall Proof
              </h2>
              <span className="font-mono text-[11.5px] text-quiet">
                {hasDegradedIssue
                  ? machine.degraded
                    ? "degraded — reverify required"
                    : "action required"
                  : machine.wallPassed
                    ? heartbeatAge
                      ? `verified · heartbeat ${heartbeatAge}`
                      : "verified"
                    : "pending verification"}
              </span>
            </div>

            {hasDegradedIssue && (
              <MachineDegradedCallout
                machine={machine}
                failingProbes={failingProbes}
                busy={reverifyBusy}
                copied={copiedFix}
                onCopyFix={handleCopyFix}
                onReverify={() => void handleReverify()}
                reverifyLabel="Reverify & recover"
                testId="machine-degraded-alert"
              />
            )}

            <M.Facts facts={wallFacts} />
          </section>

          {/* Section 3: Runtime Storage & Caches */}
          <section
            data-testid="machine-storage-section"
            className="flex min-w-0 flex-col gap-4 border-t border-border pt-6"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <h2 className="text-sm font-semibold tracking-tight text-foreground">
                  Runtime Storage &amp; Caches
                </h2>
                <span className="font-mono text-[11.5px] text-quiet">
                  Per-machine override
                  {caps?.containerEngine && caps.containerEngine !== "none"
                    ? ` · ${caps.containerEngine}`
                    : ""}
                </span>
              </div>
              {storageLocked && (
                <span
                  data-testid="artifact-storage-locked-badge"
                  className="inline-flex items-center gap-1 font-mono text-xs font-medium text-needs"
                >
                  <LockIcon className="size-3" aria-hidden="true" />
                  Locked by host
                </span>
              )}
            </div>

            <div
              role="radiogroup"
              aria-label="Runner artifact storage target"
              className="grid grid-cols-1 gap-3 sm:grid-cols-2"
            >
              {(
                [
                  {
                    value: "container_volume" as const,
                    title: "Container-managed volumes",
                    statusLabel: storageTarget === "container_volume" ? "Active" : "Default",
                    desc: "Stages verified :ro artifacts inside named container volumes (thermite-art-*) with zero raw host writes.",
                  },
                  {
                    value: "runner_host" as const,
                    title: "Runner host cache",
                    statusLabel: storageTarget === "runner_host" ? "Active" : "CAS + scanRoots",
                    desc: "Materializes verified snapshots under the runner CAS store and enables opt-in logical scanRoots aliases.",
                  },
                ] as const
              ).map((opt) => {
                const selected = storageTarget === opt.value;
                const optionDisabled =
                  storageDisabled || (opt.value === "container_volume" && isHostWall);
                return (
                  // biome-ignore lint/a11y/useSemanticElements: interactive two-option hairline radio selector
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={optionDisabled}
                    data-testid={`artifact-storage-opt-${opt.value}`}
                    onClick={() => void handleSetArtifactStorage(opt.value)}
                    className={`flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-md border px-3.5 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                      selected
                        ? "border-foreground/30 bg-muted/40 shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "border-border bg-background hover:bg-muted/35"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">{opt.title}</span>
                      <span
                        className={`font-mono text-[11px] ${
                          selected ? "font-semibold text-good" : "text-quiet"
                        }`}
                      >
                        {storageBusy && !selected ? "Updating…" : opt.statusLabel}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-soft">{opt.desc}</p>
                  </button>
                );
              })}
            </div>

            {storageErr && (
              <M.Callout
                tone={storageErr.kind === "error" ? "wrong" : "needs"}
                eyebrow={
                  storageErr.kind === "conflict"
                    ? "Active jobs hold artifact mounts (409)"
                    : storageErr.kind === "forbidden"
                      ? "Artifact storage locked on host (403)"
                      : "Could not switch artifact storage"
                }
                data-testid="artifact-storage-error"
              >
                <span className="text-xs">{storageErr.message}</span>
              </M.Callout>
            )}

            <M.HairlineList>
              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-foreground">OCI container image cache</span>
                  <M.UtilBar
                    pct={ociPct}
                    widthClass="w-[88px]"
                    tone={ociPct >= 85 ? "needs" : "none"}
                    label={`${formatBytesOrZero(ociUsedBytes)} / ${Api.formatBytes(ociLimitBytes) || "40 GiB"}`}
                  />
                </div>
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="machine-prune-oci-btn"
                  disabled={
                    pruneBusy ||
                    !containerEngine ||
                    machine.status === "offline" ||
                    machine.status === "retired"
                  }
                  onClick={() => void handlePruneOci()}
                >
                  {pruneBusy ? "Pruning…" : "Prune OCI cache"}
                </P.Button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-foreground">Artifact cache &amp; mounts</span>
                  {artifactCacheLimit > 0 ? (
                    <M.UtilBar
                      pct={Math.min(
                        100,
                        Math.round((artifactCacheUsed / artifactCacheLimit) * 100),
                      )}
                      widthClass="w-[88px]"
                      tone={artifactCacheUsed / artifactCacheLimit >= 0.85 ? "needs" : "working"}
                      label={`${formatBytesOrZero(artifactCacheUsed)} / ${Api.formatBytes(artifactCacheLimit)}`}
                    />
                  ) : (
                    <span className="font-mono text-soft tabular-nums">
                      {availableArtifactsCount} available
                      {artifactCacheUsed > 0 ? ` · ${formatBytesOrZero(artifactCacheUsed)}` : ""}
                    </span>
                  )}
                </div>
                <span className="font-mono text-[11px] text-quiet">
                  {artifactProviders.length > 0
                    ? `Providers: ${artifactProviders.join(", ")}`
                    : "SHA-256 verified · :ro mounts"}
                </span>
              </div>

              <MachineArtifactProvidersRows
                availableArtifactProviders={availableArtifactProviders}
                artifactProviders={artifactProviders}
                artifactPluginsLocked={artifactPluginsLocked}
                machineStatus={machine.status}
                providerBusySlug={providerBusySlug}
                onToggle={(slug, checked) => void handleToggleArtifactProvider(slug, checked)}
              />
            </M.HairlineList>

            <MachineArtifactProvidersErrorCallout
              error={providerErr}
              upgradeCommand={upgradeCommand}
            />
          </section>

          {/* Section 4: compute.machine.detail plugin slots (seamless editorial siblings; 0 DOM nodes when empty) */}
          {detailSlots.length > 0 && (
            <div data-testid="machine-detail-plugin-slots" className="flex min-w-0 flex-col gap-8">
              {detailSlots.map((slot) => (
                <section
                  key={slot.id}
                  data-slot="compute.machine.detail"
                  className="flex min-w-0 flex-col gap-3.5 border-t border-border pt-6"
                >
                  <PluginErrorBoundary pluginName={slot.pluginName}>
                    {slot.render({
                      client,
                      pluginId: slot.id,
                      machine,
                      navigate,
                      onRefresh: () => void onRefresh(),
                    })}
                  </PluginErrorBoundary>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>

      <M.Confirm
        open={pendingAction !== null}
        onOpenChange={(next) => {
          if (!next) setPendingAction(null);
        }}
        title={confirmCopy?.title ?? ""}
        text={confirmCopy?.text ?? ""}
        keep={confirmCopy?.keep ?? "Cancel"}
        lose={confirmCopy?.lose ?? "Confirm"}
        onLose={() => {
          if (pendingAction) {
            void executeLifecycle(pendingAction);
          }
        }}
      />
    </M.Workbench>
  );
}
