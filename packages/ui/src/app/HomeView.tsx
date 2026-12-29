import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { addUsage, type UsageTotals } from "@thermite/core/machine";
import { MessageSquareIcon, PlusIcon } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import {
  PluginErrorBoundary,
  type PluginHomeSlotContext,
  usePluginSlots,
} from "./plugin-bridge.ts";
import { computeBlockedRunIds } from "./run-breakers.ts";
import * as Api from "./shell-api.ts";
import {
  eventTone,
  formatCostUsd,
  formatEventSummary,
  formatTokens,
  formatUsageBreakdown,
  formatUsageTooltip,
  notifyRunsChanged,
  RunList,
  shortId,
  sortRunsActiveFirst,
  useAsync,
} from "./ui.tsx";

export const HOME_READINESS_DISMISSED_KEY = "thermite-home-readiness-dismissed";

export function readHomeReadinessDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(HOME_READINESS_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeHomeReadinessDismissed(dismissed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (dismissed) {
      window.localStorage.setItem(HOME_READINESS_DISMISSED_KEY, "1");
    } else {
      window.localStorage.removeItem(HOME_READINESS_DISMISSED_KEY);
    }
  } catch {
    // Storage unavailable; keep dismissal in memory only.
  }
}

export interface SidebarSnapshot {
  openNeeds: number;
  onlineMachines: number;
  runs: readonly Api.RunSummary[];
}

export function HomeView({
  client,
  grant,
  onNavigate,
  onNeedsCount,
  onSidebarSync,
}: {
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  onNavigate?: (hash: string) => void;
  onNeedsCount?: (n: number) => void;
  onSidebarSync?: (snap: SidebarSnapshot) => void;
}) {
  const homeSlots = usePluginSlots("home.main");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const [readinessDismissed, setReadinessDismissed] = useState<boolean>(readHomeReadinessDismissed);
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");

  const view = useAsync(async (signal) => {
    const [n, r, m, p, ev] = await Promise.all([
      Api.listNeeds(client, { status: "open" }, { signal }),
      Api.listRuns(client, { archived: false }, { signal }),
      Api.listMachines(client, {}, { signal }),
      Api.listProviders({ signal }, client).then(
        (res) => ({ providers: res.providers, error: false }),
        () => ({ providers: [] as Api.ProviderRecord[], error: true }),
      ),
      Api.listEvents({ limit: 12 }, client, { signal }).catch(() => ({ events: [] })),
    ]);
    const onlineMachines = m.machines.filter((item) => item.status === "online").length;
    onNeedsCount?.(n.needs.length);
    onSidebarSync?.({ openNeeds: n.needs.length, onlineMachines, runs: r.runs });
    return {
      needs: n.needs,
      runs: r.runs,
      machines: m.machines,
      providers: p.providers,
      providersError: p.error,
      events: ev.events,
    };
  });

  const resolve = (need: Api.NeedSummary, resolution: Api.NeedResolution) => () => {
    setBusyId(need.needId);
    setActErr("");
    const note = notes[need.needId]?.trim();
    void client
      .call("needs.resolve", {
        needId: need.needId,
        runId: need.runId,
        resolution,
        ...(note ? { note } : {}),
      })
      .then(
        () => {
          notifyRunsChanged();
          return view.refresh();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusyId(""));
  };

  const d = view.data;
  const runNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of d?.runs ?? []) {
      if (r.campaignName) map.set(r.runId, r.campaignName);
    }
    return map;
  }, [d?.runs]);

  const missing = d
    ? [
        ...(!d.providersError && !d.providers.length
          ? [["Connect a model provider", "#/setup"] as const]
          : []),
        ...(!d.machines.length ? [["Enroll a compute machine", "#/compute"] as const] : []),
        ...(!d.runs.length ? [["Start your first campaign", "#/campaigns/new"] as const] : []),
      ]
    : [];

  const waitingRunIds = useMemo(
    () => new Set(d?.needs.map((n) => n.runId).filter((id): id is string => Boolean(id)) ?? []),
    [d?.needs],
  );
  const blockedRunIds = useMemo(
    () => computeBlockedRunIds(d?.needs ?? [], d?.runs ?? []),
    [d?.needs, d?.runs],
  );
  const sortedRuns = useMemo(() => sortRunsActiveFirst(d?.runs ?? []), [d?.runs]);
  const visibleRuns = useMemo(() => sortedRuns.filter((r) => !r.archivedAt), [sortedRuns]);
  const activeRuns = useMemo(() => visibleRuns.filter(Api.isOpenRun), [visibleRuns]);
  const shownRuns = activeRuns.length > 0 ? activeRuns : visibleRuns.slice(0, 6);
  const totalUsage = useMemo(() => {
    let acc: UsageTotals | undefined;
    for (const r of d?.runs ?? []) {
      if (r.usage) acc = addUsage(acc, r.usage);
    }
    return acc;
  }, [d?.runs]);
  const hasUsage = Boolean(
    totalUsage &&
      (totalUsage.calls > 0 || totalUsage.inputTokens > 0 || totalUsage.outputTokens > 0),
  );
  const totalTokens = totalUsage
    ? Math.max(0, totalUsage.inputTokens) + Math.max(0, totalUsage.outputTokens)
    : 0;
  const runningCount = activeRuns.filter((r) => r.status === "running").length;
  const pausedCount = activeRuns.filter((r) => r.status === "paused").length;
  const totalAttempts = useMemo(
    () => (d?.runs ?? []).reduce((sum, r) => sum + (r.attemptsCount ?? 0), 0),
    [d?.runs],
  );
  const onlineCount = d?.machines.filter((m) => m.status === "online").length ?? 0;
  const drainingCount = d?.machines.filter((m) => m.status === "draining").length ?? 0;
  const offlineCount = d?.machines.filter((m) => m.status === "offline").length ?? 0;
  const enabledProviders = d?.providers.filter((p) => p.enabled).length ?? 0;
  const active = activeRuns.length;
  const open = d?.needs.length ?? 0;
  const barMeta = d ? undefined : "Loading overview";

  const defaultHome = (
    <M.Workbench>
      <M.WorkbenchBar
        title="Home"
        meta={barMeta}
        actions={
          <>
            <M.Act icon={PlusIcon} href="#/compute" className="h-8 px-3 text-xs">
              Add machine
            </M.Act>
            <M.Act look="main" icon={PlusIcon} href="#/campaigns/new" className="h-8 px-3 text-xs">
              New campaign
            </M.Act>
          </>
        }
      />

      {!view.loading && !view.error && d && (
        <M.KpiStrip label="Workspace overview metrics">
          <M.KpiCell
            label="Active runs"
            value={active}
            delta={
              pausedCount > 0
                ? `${pausedCount} paused`
                : runningCount > 0
                  ? `${runningCount} running`
                  : undefined
            }
            deltaTone={pausedCount > 0 ? "needs" : "good"}
            sub={`${d.runs.length} total ${d.runs.length === 1 ? "run" : "runs"} · ${totalAttempts} ${totalAttempts === 1 ? "attempt" : "attempts"}`}
          />
          <M.KpiCell
            label="Compute"
            value={d.machines.length > 0 ? `${onlineCount} online` : "0 machines"}
            delta={
              drainingCount > 0
                ? `${drainingCount} draining`
                : offlineCount > 0
                  ? `${offlineCount} offline`
                  : d.machines.length > 0
                    ? "ready"
                    : undefined
            }
            deltaTone={drainingCount > 0 ? "needs" : offlineCount > 0 ? "wrong" : "good"}
            sub={`${d.machines.length} enrolled · ${enabledProviders} ${enabledProviders === 1 ? "provider" : "providers"}`}
          />
          <M.KpiCell
            label="Needs you"
            value={open}
            delta={open > 0 ? "waiting" : "clear"}
            deltaTone={open > 0 ? "needs" : "good"}
            sub={
              open > 0
                ? `${waitingRunIds.size} ${waitingRunIds.size === 1 ? "run" : "runs"} waiting`
                : "All lanes autonomous"
            }
          />
          <M.KpiCell
            label="Model usage"
            value={hasUsage ? `${formatTokens(totalTokens)} tok` : "—"}
            delta={
              hasUsage && totalUsage && totalUsage.costUsd !== null
                ? formatCostUsd(totalUsage.costUsd)
                : undefined
            }
            deltaTone="none"
            sub={
              hasUsage && totalUsage ? (
                <span title={formatUsageTooltip(totalUsage)}>
                  {formatUsageBreakdown(totalUsage)}
                </span>
              ) : (
                "No model calls yet"
              )
            }
          />
        </M.KpiStrip>
      )}

      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1040px] flex-col gap-7 px-5 py-6">
          {view.loading && <M.Loading what="Loading workspace overview" />}
          {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
          {actErr && <M.Wrong said={actErr} />}

          {!view.loading && !view.error && d && (
            <>
              {!readinessDismissed && missing.length > 0 && (
                <section aria-label="Finish setup">
                  <M.Callout
                    tone="neutral"
                    className="px-3.5 py-2"
                    action={
                      <M.Act
                        type="button"
                        look="text"
                        onClick={() => {
                          writeHomeReadinessDismissed(true);
                          setReadinessDismissed(true);
                        }}
                        className="h-auto text-xs"
                      >
                        Dismiss
                      </M.Act>
                    }
                  >
                    <span className="inline-flex flex-wrap items-center gap-2 text-[13px]">
                      <strong className="text-[12.5px] font-semibold text-soft">
                        Finish setup
                      </strong>
                      {missing.map(([label, href]) => (
                        <Fragment key={href}>
                          <span aria-hidden="true" className="text-quiet">
                            ·
                          </span>
                          <a
                            href={href}
                            className="font-medium text-foreground underline decoration-input underline-offset-[3px] outline-none transition-colors hover:text-brand-accent hover:decoration-brand-accent focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {label}
                          </a>
                        </Fragment>
                      ))}
                    </span>
                  </M.Callout>
                </section>
              )}

              <section aria-label="Needs you" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-[15px] font-semibold tracking-tight text-foreground tabular-nums">
                    Needs you ({d.needs.length})
                  </h2>
                  <span className="text-xs text-quiet">
                    Non-blocking · other worker lanes keep running
                  </span>
                </div>

                {!d.needs.length ? (
                  <div className="border-y px-2 py-3.5 text-sm text-soft">
                    Nothing waits for you. Active runs continue autonomously under circuit breakers.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {d.needs.map((need) => {
                      const busy = busyId === need.needId;
                      const campName = runNames.get(need.runId);
                      const showNote = Boolean(openNotes[need.needId]);
                      const hasNote = Boolean(notes[need.needId]?.trim());
                      return (
                        <M.NeedCard
                          key={need.needId}
                          who={
                            <>
                              <span className="font-semibold">
                                {need.kind === "research_oscillation"
                                  ? "Research oscillating"
                                  : need.kind === "research_question_proposal"
                                    ? "Proposed research question"
                                    : need.kind === "worker_blocked"
                                      ? "Worker blocked"
                                      : need.kind}
                              </span>
                              <span className="text-quiet">
                                {" · "}
                                {campName ? `${campName} / ${need.runId}` : need.runId}
                              </span>
                            </>
                          }
                          question={need.summary}
                          footer={
                            showNote ? (
                              <M.TextInput
                                aria-label={`Optional note for ${need.needId}`}
                                placeholder="Optional decision note..."
                                value={notes[need.needId] ?? ""}
                                onChange={(e) =>
                                  setNotes((p) => ({ ...p, [need.needId]: e.target.value }))
                                }
                                className="h-9 max-w-none bg-background text-base sm:h-8 sm:text-xs"
                              />
                            ) : undefined
                          }
                        >
                          <button
                            type="button"
                            aria-expanded={showNote}
                            aria-label={`Toggle note for ${need.needId}`}
                            onClick={() =>
                              setOpenNotes((p) => ({ ...p, [need.needId]: !p[need.needId] }))
                            }
                            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md border border-edge bg-background px-2 text-xs font-medium text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                            <span>{hasNote ? "Note*" : "Note"}</span>
                          </button>
                          <M.Act
                            href={`#/runs/${encodeURIComponent(need.runId)}`}
                            className="h-8 px-2.5 text-xs"
                          >
                            Inspect
                          </M.Act>
                          {Api.getNeedResolutionActions(need.kind, {
                            goalId: need.blocker?.goalId ?? need.scope?.goalId,
                          }).map((actSpec) => (
                            <M.Act
                              key={actSpec.resolution}
                              look={actSpec.look === "red" ? "red" : "plain"}
                              disabled={busy}
                              title={actSpec.description}
                              data-testid={`need-action-${need.needId}-${actSpec.resolution}`}
                              onClick={resolve(need, actSpec.resolution)}
                              className="h-8 px-2.5 text-xs"
                            >
                              {actSpec.label}
                            </M.Act>
                          ))}
                        </M.NeedCard>
                      );
                    })}
                  </div>
                )}
              </section>

              <section aria-label="Active runs" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-[15px] font-semibold tracking-tight text-foreground tabular-nums">
                      Active runs ({activeRuns.length})
                    </h2>
                    {activeRuns.length === 0 && shownRuns.length > 0 && (
                      <span className="text-xs text-quiet">Showing recent runs</span>
                    )}
                  </div>
                  <M.TextLink href="#/campaigns" className="text-xs font-medium">
                    View all
                  </M.TextLink>
                </div>

                <RunList
                  runs={shownRuns}
                  blockedRunIds={blockedRunIds}
                  emptyText="No runs yet. Create a campaign or pick a starter template."
                  emptyAction={<M.Act href="#/campaigns/new">New campaign</M.Act>}
                />
              </section>

              <section aria-label="Recent events" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
                    Recent events
                  </h2>
                  <M.TextLink href="#/explorer" className="text-xs font-medium">
                    Open Explorer
                  </M.TextLink>
                </div>

                {!d.events.length ? (
                  <div className="border-y px-2 py-3.5 text-sm text-soft">
                    No events recorded yet.
                  </div>
                ) : (
                  <M.HairlineList>
                    {d.events.map((ev) => {
                      const age = Api.formatRelativeAge(new Date(ev.at).toISOString());
                      const href = ev.runId
                        ? `#/runs/${encodeURIComponent(ev.runId)}`
                        : ev.machineId
                          ? "#/compute"
                          : "#/explorer";
                      const targetLabel = ev.runId
                        ? shortId(ev.runId)
                        : ev.machineId
                          ? shortId(ev.machineId)
                          : `#${ev.seq}`;
                      return (
                        <M.HairlineRow
                          key={ev.seq}
                          href={href}
                          className="gap-2.5 px-2.5 py-2.5 text-[13px]"
                        >
                          <span className="w-15 flex-none font-mono text-[11.5px] text-quiet tabular-nums">
                            {age || "—"}
                          </span>
                          <M.Dot tone={eventTone(ev)} className="size-1.5" />
                          <span className="min-w-0 flex-1 truncate text-foreground">
                            {formatEventSummary(ev, runNames)}
                          </span>
                          <span className="hidden flex-none font-mono text-[11.5px] text-quiet md:inline">
                            {ev.type}
                          </span>
                          <span className="flex-none font-mono text-[11.5px] text-soft">
                            {targetLabel}
                          </span>
                        </M.HairlineRow>
                      );
                    })}
                  </M.HairlineList>
                )}
              </section>
            </>
          )}
        </div>
      </main>
    </M.Workbench>
  );

  const primaryHomeSlot = homeSlots[0];
  if (!primaryHomeSlot) return defaultHome;

  const homeContext: PluginHomeSlotContext = {
    loading: view.loading,
    error: view.error,
    actionError: actErr,
    needs: d?.needs ?? [],
    runs: d?.runs ?? [],
    activeRuns,
    shownRuns,
    machines: d?.machines ?? [],
    providers: d?.providers ?? [],
    providersError: d?.providersError ?? false,
    events: d?.events ?? [],
    runNames,
    waitingRunIds,
    blockedRunIds,
    onlineCount,
    drainingCount,
    offlineCount,
    enabledProviders,
    runningCount,
    pausedCount,
    totalAttempts,
    totalUsage,
    readinessMissing: missing,
    readinessDismissed,
    onDismissReadiness: () => {
      writeHomeReadinessDismissed(true);
      setReadinessDismissed(true);
    },
    busyNeedId: busyId,
    notes,
    openNotes,
    onNoteChange: (needId, value) => setNotes((p) => ({ ...p, [needId]: value })),
    onToggleNote: (needId) => setOpenNotes((p) => ({ ...p, [needId]: !p[needId] })),
    onResolveNeed: (need, resolution) => resolve(need, resolution)(),
    onReload: () => void view.reload(),
    onRefresh: () => void view.refresh(),
  };

  return (
    <PluginErrorBoundary
      key={primaryHomeSlot.id}
      pluginName={primaryHomeSlot.pluginName}
      fallback={defaultHome}
    >
      {primaryHomeSlot.render({
        client,
        pluginId: primaryHomeSlot.id,
        navigate: onNavigate,
        grant: grant ?? null,
        homeContext,
        renderDefault: () => defaultHome,
      })}
    </PluginErrorBoundary>
  );
}
