import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  CheckIcon,
  CopyIcon,
  HardDriveIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  extractRemediationCommand,
  formatBytesOrZero,
  formatCardCapacityParts,
  formatDeviceCapabilities,
  formatDeviceMemorySpec,
  formatDeviceModelName,
  formatDeviceProbeSummary,
  formatMachineStatusLabel,
  MachineIdCopy,
  matchDeviceProbe,
  proofDigestPrefix,
  WallStatusPopover,
} from "./ComputeView.tsx";
import { goPluginHash, PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { useAsync } from "./ui.tsx";

const DEFAULT_OCI_LIMIT_BYTES = 40 * 1024 ** 3;

function formatStorageLabel(target: Api.ArtifactStorageTarget): string {
  return target === "runner_host" ? "Runner host cache" : "Container-managed volumes";
}

function getMachineRunAllocations(
  machineId: string,
  openRuns: readonly Api.RunSummary[],
): readonly { run: Api.RunSummary; summary: string }[] {
  const out: { run: Api.RunSummary; summary: string }[] = [];
  for (const run of openRuns) {
    const slice = Api.getAllocationForMachine(run.resources, machineId);
    if (!slice) continue;
    const summary = Api.formatResourceAllocation(slice) || "Attached";
    out.push({ run, summary });
  }
  return out;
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
  const detailSlots = usePluginSlots("compute.machine.detail");
  const [actErr, setActErr] = useState("");
  const [notice, setNotice] = useState("");
  const [storageErr, setStorageErr] = useState<{
    kind: "conflict" | "forbidden" | "error";
    message: string;
  } | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [reverifyBusy, setReverifyBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [copiedFix, setCopiedFix] = useState(false);
  const [pendingAction, setPendingAction] = useState<"machines.drain" | "machines.retire" | null>(
    null,
  );
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const view = useAsync(async () => {
    const [listRes, detailRes, runsRes] = await Promise.all([
      client.call("machines.list", {}).catch(() => ({ machines: [] as Api.MachineSummary[] })),
      client.call("machines.get", { machineId }).catch(() => null),
      client.call("runs.list", {}).catch(() => ({ runs: [] as Api.RunSummary[] })),
    ]);
    const fromList = listRes.machines.find((m) => m.machineId === machineId) ?? null;
    const machine = (detailRes as Api.MachineSummary | null) ?? fromList;
    return {
      machine,
      machines: listRes.machines,
      runs: runsRes.runs,
    };
  }, machineId);

  const machine = view.data?.machine ?? null;
  const machines = view.data?.machines ?? [];
  const openRuns = useMemo(() => (view.data?.runs ?? []).filter(Api.isOpenRun), [view.data?.runs]);
  const machineAllocations = useMemo(
    () => (machine ? getMachineRunAllocations(machine.machineId, openRuns) : []),
    [machine, openRuns],
  );

  const navigate = (hash: string) => {
    if (onNavigate) onNavigate(hash);
    else goPluginHash(hash);
  };

  const handleSetArtifactStorage = async (next: Api.ArtifactStorageTarget) => {
    if (!machine || storageBusy) return;
    const current: Api.ArtifactStorageTarget =
      machine.runtimeCapabilities?.artifactStorage ??
      (machine.wallPlugin === "host" ? "runner_host" : "container_volume");
    if (current === next) return;
    setStorageBusy(true);
    setStorageErr(null);
    setNotice("");
    try {
      await client.call("machines.set_artifact_storage", {
        machineId: machine.machineId,
        artifactStorage: next,
      });
      setNotice(`Artifact storage switched to ${formatStorageLabel(next)}.`);
      await view.refresh();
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

  const handlePruneOci = async () => {
    if (!machine || pruneBusy) return;
    setPruneBusy(true);
    setActErr("");
    setNotice("");
    try {
      await client.call("machines.prune_runtime_cache", {
        machineId: machine.machineId,
        scope: "images",
      });
      setNotice("OCI image cache prune queued — active images are preserved.");
      await view.refresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setPruneBusy(false);
    }
  };

  const handleReverify = async () => {
    if (!machine || reverifyBusy) return;
    setReverifyBusy(true);
    setActErr("");
    setNotice("");
    try {
      await client.call("machines.reverify", { machineId: machine.machineId });
      setNotice("Wall & device probe reverification queued.");
      await view.refresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setReverifyBusy(false);
    }
  };

  const executeLifecycle = async (action: "machines.drain" | "machines.retire") => {
    if (!machine || actionBusy) return;
    setActionBusy(true);
    setActErr("");
    setNotice("");
    try {
      await client.call(action, { machineId: machine.machineId });
      setNotice(action === "machines.drain" ? "Machine draining." : "Machine retired.");
      await view.refresh();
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

  const confirmCopy = useMemo(() => {
    if (!pendingAction || !machine) return null;
    const activeJobs = machine.activeJobs?.length ?? 0;
    if (pendingAction === "machines.retire") {
      return {
        title: `Retire ${machine.name}?`,
        text:
          activeJobs > 0
            ? `Retiring permanently revokes ${machine.name}'s NATS credentials while ${activeJobs} active ${activeJobs === 1 ? "job is" : "jobs are"} running. To reconnect later, mint a new join token.`
            : `Retiring permanently revokes ${machine.name}'s NATS credentials and removes it from the compute pool. To reconnect later, mint a new join token.`,
        keep: "Keep machine",
        lose: "Retire machine",
      };
    }
    return {
      title: `Drain ${machine.name}?`,
      text:
        activeJobs > 0
          ? `Draining stops new jobs from scheduling on ${machine.name} while letting its ${activeJobs} active ${activeJobs === 1 ? "job" : "jobs"} finish.`
          : `Draining marks ${machine.name} unavailable for new runs until it is brought back online or re-enrolled.`,
      keep: "Cancel",
      lose: "Drain machine",
    };
  }, [pendingAction, machine]);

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

  const caps = machine.runtimeCapabilities;
  const heartbeatAge = Api.formatRelativeAge(machine.lastHeartbeatAt);
  const machineSummary = Api.summarizeMachineResources(machine.devices);
  const capacityParts = formatCardCapacityParts(machineSummary, heartbeatAge);
  const machineTone = Api.machineTone(machine.status);
  const activeCount = machine.activeJobs?.length ?? 0;
  const deviceProbes = machine.deviceProbes ?? [];
  const failingProbes = deviceProbes.filter((p) => !p.ok);
  const hasDegradedIssue =
    machine.status !== "retired" &&
    (failingProbes.length > 0 ||
      (!machine.wallPassed && Boolean(machine.wallDetail || machine.lastHeartbeatAt)));
  const fixCmd = hasDegradedIssue ? extractRemediationCommand(machine, failingProbes) : null;
  const cpuDeviceCount = machine.devices.filter((d) => d.kind.toLowerCase() === "cpu").length;

  const storageTarget: Api.ArtifactStorageTarget =
    caps?.artifactStorage ?? (machine.wallPlugin === "host" ? "runner_host" : "container_volume");
  const storageLocked = Boolean(caps?.artifactStorageLocked);
  const containerEngine = caps?.containerEngine && caps.containerEngine !== "none";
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
  const artifacts = machine.artifacts ?? [];

  return (
    <M.Workbench>
      <M.WorkbenchBar
        crumbs={[{ label: "Compute", href: "#/compute" }]}
        title={<span className="font-mono">{machine.name}</span>}
        state={<M.Status tone={machineTone}>{formatMachineStatusLabel(machine.status)}</M.Status>}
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
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {machines.length > 1 && (
              <M.Select
                aria-label="Switch machine"
                data-testid="machine-switcher"
                value={machine.machineId}
                onChange={(e) => navigate(`#/compute/${encodeURIComponent(e.target.value)}`)}
                className="w-auto min-w-[140px] max-w-[220px] [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-xs"
              >
                {machines.map((other) => (
                  <P.NativeSelectOption key={other.machineId} value={other.machineId}>
                    {other.name} ({other.status})
                  </P.NativeSelectOption>
                ))}
              </M.Select>
            )}
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              disabled={reverifyBusy || machine.status === "retired"}
              onClick={() => void handleReverify()}
            >
              <RefreshCwIcon
                className={reverifyBusy ? "size-3 animate-spin" : "size-3"}
                aria-hidden="true"
              />
              {reverifyBusy ? "Reverifying…" : "Reverify"}
            </P.Button>
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              disabled={actionBusy || machine.status === "draining" || machine.status === "retired"}
              onClick={() => setPendingAction("machines.drain")}
            >
              Drain
            </P.Button>
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              disabled={actionBusy || machine.status === "retired"}
              onClick={() => setPendingAction("machines.retire")}
              className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
            >
              Retire
            </P.Button>
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="machine-detail-view">
        <div className="mx-auto flex max-w-[1080px] flex-col gap-5 px-5 py-5">
          {actErr && <M.Wrong said={actErr} />}
          {notice && (
            <M.Callout tone="good" className="px-3.5 py-2">
              <span className="text-xs font-medium text-good">{notice}</span>
            </M.Callout>
          )}

          {/* Section 1: Wall Self-Test Proof & Probes */}
          <section
            data-testid="machine-wall-section"
            className={`overflow-hidden rounded-md border bg-card ${
              hasDegradedIssue ? "border-wrong-edge" : "border-border"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <ShieldCheckIcon className="size-4 text-soft" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-foreground">
                  Wall Self-Test Proof &amp; Probes
                </h2>
                <span
                  className={`inline-flex h-6 flex-none items-center gap-0.5 rounded-sm border pr-0.5 pl-2 text-xs font-medium whitespace-nowrap ${
                    machine.wallPassed
                      ? "border-good-edge bg-good-tint/50 text-good"
                      : "border-needs-edge bg-needs-tint/60 text-needs"
                  }`}
                >
                  <span>{machine.wallPassed ? "Wall verified" : "Wall unverified"}</span>
                  <WallStatusPopover machine={machine} onRefresh={view.reload} />
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-quiet">
                <MachineIdCopy id={machine.machineId} />
                {machine.wallProofDigest && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span title={machine.wallProofDigest}>
                      proof {proofDigestPrefix(machine.wallProofDigest)}
                    </span>
                  </>
                )}
              </div>
            </div>

            {capacityParts.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-sidebar/30 px-4 py-2 text-xs text-soft tabular-nums">
                <span>{capacityParts.join(" · ")}</span>
                {activeCount > 0 && (
                  <span className="font-mono font-medium text-working">
                    {activeCount} active {activeCount === 1 ? "job" : "jobs"}
                  </span>
                )}
              </div>
            )}

            {deviceProbes.length > 0 && (
              <div
                data-testid="machine-detail-probes"
                className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-b bg-sidebar/40 px-4 py-2.5 text-xs"
              >
                <span className="font-semibold text-quiet">Device probes:</span>
                {deviceProbes.map((probe) => (
                  <span
                    key={probe.devicePluginId}
                    className={`inline-flex items-center gap-1.5 font-mono ${
                      probe.ok ? "text-good" : "text-wrong"
                    }`}
                    title={probe.detail || formatDeviceProbeSummary(probe)}
                  >
                    <M.Dot tone={probe.ok ? "good" : "wrong"} className="size-1.5" />
                    <span className="font-semibold">{probe.devicePluginId}</span>
                    <span className="text-soft">{formatDeviceProbeSummary(probe)}</span>
                  </span>
                ))}
              </div>
            )}

            {hasDegradedIssue && (
              <div className="border-b px-4 py-3">
                <M.Callout
                  tone="wrong"
                  eyebrow={
                    failingProbes.length > 0
                      ? `${failingProbes.length} device ${failingProbes.length === 1 ? "probe" : "probes"} failed`
                      : "Wall verification failed"
                  }
                  action={
                    <div className="flex flex-wrap items-center gap-1.5">
                      {fixCmd && (
                        <P.Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => handleCopyFix(fixCmd)}
                          className="h-7 gap-1 px-2 text-xs"
                        >
                          {copiedFix ? (
                            <>
                              <CheckIcon className="size-3 text-good" aria-hidden="true" />
                              Copied
                            </>
                          ) : (
                            <>
                              <CopyIcon className="size-3" aria-hidden="true" />
                              Copy fix cmd
                            </>
                          )}
                        </P.Button>
                      )}
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={reverifyBusy}
                        onClick={() => void handleReverify()}
                        className="h-7 gap-1 px-2.5 text-xs"
                      >
                        <RefreshCwIcon
                          className={reverifyBusy ? "size-3 animate-spin" : "size-3"}
                          aria-hidden="true"
                        />
                        {reverifyBusy ? "Reverifying…" : "Reverify & recover"}
                      </P.Button>
                    </div>
                  }
                >
                  <div className="flex flex-col gap-1 text-xs text-wrong">
                    {!machine.wallPassed && machine.wallDetail && <div>{machine.wallDetail}</div>}
                    {failingProbes.map((p) => (
                      <div key={p.devicePluginId}>
                        <strong className="font-mono font-semibold">{p.devicePluginId}:</strong>{" "}
                        {formatDeviceProbeSummary(p)}
                      </div>
                    ))}
                  </div>
                </M.Callout>
              </div>
            )}

            {/* Devices & Allocations */}
            {machine.devices.length > 0 ? (
              <div className="divide-y" data-testid="machine-detail-devices">
                {machine.devices.map((d) => {
                  const tel = machine.telemetry?.find((t) => t.id === d.id);
                  const isGpu =
                    d.kind.toLowerCase() !== "cpu" || Boolean(d.capabilities?.includes("gpu"));
                  const stripTrailingCores =
                    !isGpu && cpuDeviceCount === 1 && machineSummary.cpuCores > 0;
                  const modelName = formatDeviceModelName(d, stripTrailingCores);
                  const memSpec = formatDeviceMemorySpec(
                    tel?.memoryUsedBytes,
                    d.memoryBytes,
                    isGpu,
                  );
                  const extraCoresSpec =
                    !isGpu &&
                    cpuDeviceCount > 1 &&
                    d.cpuCores &&
                    d.cpuCores > 0 &&
                    !/\bcores?\b/i.test(modelName)
                      ? `${d.cpuCores} ${d.cpuCores === 1 ? "core" : "cores"}`
                      : "";
                  const capsSpec = formatDeviceCapabilities(d);
                  const probe = matchDeviceProbe(d, deviceProbes);
                  const probeSummary = probe ? formatDeviceProbeSummary(probe) : "";
                  const specParts = [memSpec, extraCoresSpec, capsSpec].filter(Boolean);
                  const deviceBusy = tel?.drained === false || activeCount > 0;

                  return (
                    <div
                      key={d.id}
                      className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="inline-flex h-5 flex-none items-center rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10.5px] font-semibold tracking-wide text-soft uppercase">
                            {d.kind}
                          </span>
                          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                            {modelName}
                          </span>
                        </div>
                        {specParts.length > 0 && (
                          <div className="truncate font-mono text-xs text-quiet tabular-nums">
                            {specParts.join(" · ")}
                          </div>
                        )}
                        {probe && probeSummary && (
                          <div
                            className={`inline-flex items-center gap-1.5 truncate font-mono text-[11px] ${
                              probe.ok ? "text-good" : "text-wrong"
                            }`}
                          >
                            <M.Dot tone={probe.ok ? "good" : "wrong"} className="size-1.5" />
                            <span className="truncate">{probeSummary}</span>
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
                        {tel?.utilizationPct !== undefined && (
                          <M.UtilBar
                            pct={tel.utilizationPct}
                            tone={
                              machine.status === "draining"
                                ? "needs"
                                : deviceBusy
                                  ? "working"
                                  : "good"
                            }
                          />
                        )}
                        {tel?.temperatureC !== undefined && (
                          <span className="w-10 text-right font-mono text-xs text-quiet tabular-nums">
                            {Math.round(tel.temperatureC)}°C
                          </span>
                        )}
                        <span className="flex min-w-[68px] justify-end">
                          {machine.status === "retired" ? (
                            <M.Status tone="none">Retired</M.Status>
                          ) : machine.status === "offline" ? (
                            <M.Status tone="wrong">Offline</M.Status>
                          ) : machine.status === "draining" ? (
                            <M.Status tone="needs">Draining</M.Status>
                          ) : deviceBusy ? (
                            <M.Status tone="working">Busy</M.Status>
                          ) : (
                            <M.Status tone="good">Ready</M.Status>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="px-4 py-3 text-xs text-quiet">No hardware devices reported yet.</div>
            )}

            {machineAllocations.length > 0 && (
              <div className="flex flex-col gap-1.5 border-t bg-sidebar/30 px-4 py-2.5 text-xs">
                <span className="font-semibold text-quiet">Active run allocations:</span>
                <div className="flex flex-wrap gap-2">
                  {machineAllocations.map(({ run, summary }) => (
                    <a
                      key={run.runId}
                      href={`#/runs/${encodeURIComponent(run.runId)}`}
                      className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1 text-xs text-foreground transition-colors hover:border-brand-accent"
                    >
                      <M.Dot tone={Api.runTone(run.status)} className="size-1.5" />
                      <span className="font-medium">{run.campaignName || run.runId}</span>
                      <span className="font-mono text-[11px] text-quiet">{summary}</span>
                    </a>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Section 2: Core Artifact Storage & OCI Image Cache (always visible, even with 0 plugins) */}
          <section
            data-testid="machine-storage-section"
            className="overflow-hidden rounded-md border border-border bg-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <HardDriveIcon className="size-4 text-soft" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-foreground">
                  Runtime &amp; Artifact Storage
                </h2>
                <span className="inline-flex h-5 items-center rounded-sm border border-border bg-card px-1.5 font-mono text-[11px] text-soft">
                  {formatStorageLabel(storageTarget)}
                </span>
                {storageLocked && (
                  <span
                    data-testid="artifact-storage-locked-badge"
                    className="inline-flex h-5 items-center gap-1 rounded-sm border border-needs-edge bg-needs-tint/60 px-1.5 font-mono text-[11px] text-needs"
                  >
                    <LockIcon className="size-3" aria-hidden="true" />
                    Locked by host
                  </span>
                )}
              </div>
              {caps?.containerEngine && caps.containerEngine !== "none" && (
                <span className="font-mono text-[11px] text-quiet">{caps.containerEngine}</span>
              )}
            </div>

            <div className="flex flex-col gap-4 p-4">
              {/* Per-machine Artifact Storage Target Selector */}
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Artifact storage target ({machine.name})
                  </span>
                  <span className="font-mono text-[11px] text-quiet">
                    Per-machine setting · overrides workspace default
                  </span>
                </div>

                <div
                  role="radiogroup"
                  aria-label="Runner artifact storage target"
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                >
                  {(
                    [
                      {
                        value: "container_volume" as const,
                        title: "Container-managed volumes",
                        badge: storageTarget === "container_volume" ? "Active" : "Default",
                        desc: "Stages verified read-only artifacts inside container engine named volumes (thermite-art-*). Zero artifact files written to the raw host filesystem under --wall container.",
                      },
                      {
                        value: "runner_host" as const,
                        title: "Runner host cache",
                        badge: storageTarget === "runner_host" ? "Active" : "CAS + scanRoots",
                        desc: "Stores verified content-addressed snapshots under the runner data directory and enables opt-in local scanRoots discovery (logical aliases only).",
                      },
                    ] as const
                  ).map((opt) => {
                    const selected = storageTarget === opt.value;
                    const optionDisabled =
                      storageDisabled ||
                      (opt.value === "container_volume" && machine.wallPlugin === "host");
                    return (
                      // biome-ignore lint/a11y/useSemanticElements: interactive two-card radio selector
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={optionDisabled}
                        data-testid={`artifact-storage-opt-${opt.value}`}
                        onClick={() => void handleSetArtifactStorage(opt.value)}
                        className={`flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-md border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                          selected
                            ? "border-brand-accent bg-chosen/30 shadow-[inset_2px_0_0_var(--brand-accent)]"
                            : "border-border bg-background hover:bg-muted/40"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground">{opt.title}</span>
                          <span
                            className={`inline-flex h-5 items-center rounded-sm border px-1.5 font-mono text-[10.5px] font-medium ${
                              selected
                                ? "border-good-edge bg-good-tint/50 text-good"
                                : "border-border bg-sidebar text-quiet"
                            }`}
                          >
                            {storageBusy && !selected ? "Updating…" : opt.badge}
                          </span>
                        </div>
                        <p className="text-[11.5px] leading-relaxed text-soft">{opt.desc}</p>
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

                <M.Callout
                  tone="info"
                  eyebrow={
                    storageTarget === "container_volume"
                      ? "zero raw host disk writes · --wall container"
                      : "runner host CAS · local scanRoots enabled"
                  }
                  dismissible
                  dismissKey="machine-storage-boundary"
                  restoreLabel="Show storage note"
                  data-testid="machine-storage-boundary-callout"
                >
                  <span className="text-xs">
                    {storageTarget === "container_volume" ? (
                      <>
                        On <strong className="font-mono text-foreground">{machine.name}</strong>,{" "}
                        <span className="font-mono">prepare_runtime</span> stages verified artifacts
                        directly into container-managed named volumes (
                        <span className="font-mono">thermite-art-*</span>) mounted{" "}
                        <span className="font-mono">:ro</span> — avoiding writes to the raw host
                        filesystem. Local host <span className="font-mono">scanRoots</span>{" "}
                        discovery is bypassed unless switched to Runner host cache.
                      </>
                    ) : (
                      <>
                        On <strong className="font-mono text-foreground">{machine.name}</strong>,
                        verified artifacts are materialized in the runner CAS store and mounted{" "}
                        <span className="font-mono">:ro</span> into containers alongside any
                        configured runner-local <span className="font-mono">scanRoots</span>{" "}
                        (advertised strictly as logical aliases, never raw host paths).
                      </>
                    )}
                  </span>
                </M.Callout>
              </div>

              {/* OCI Container Image Cache & Core Generic Artifact Telemetry */}
              <M.HairlineList>
                <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-xs">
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

                <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-semibold text-foreground">
                      Artifact cache &amp; mounts
                    </span>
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
                        {artifacts.filter((a) => a.available).length} available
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
              </M.HairlineList>
            </div>
          </section>

          {/* Section 3: Full compute.machine.detail plugin slot (0 DOM nodes when empty/disabled) */}
          {detailSlots.length > 0 && (
            <div data-testid="machine-detail-plugin-slots" className="flex flex-col gap-5">
              {detailSlots.map((slot) => (
                <div key={slot.id} className="min-w-0">
                  <PluginErrorBoundary pluginName={slot.pluginName}>
                    {slot.render({
                      client,
                      pluginId: slot.id,
                      machine,
                      navigate,
                      onRefresh: () => void view.refresh(),
                    })}
                  </PluginErrorBoundary>
                </div>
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
