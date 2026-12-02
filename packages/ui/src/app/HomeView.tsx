import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { addUsage, type UsageTotals } from "@thermite/core/machine";
import { MessageSquareIcon, PlusIcon } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import * as Api from "./api.ts";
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

export interface SidebarSnapshot {
  openNeeds: number;
  onlineMachines: number;
  runs: readonly Api.RunSummary[];
}

export function HomeView({
  client,
  onNeedsCount,
  onSidebarSync,
}: {
  client: ThermiteClient;
  onNeedsCount?: (n: number) => void;
  onSidebarSync?: (snap: SidebarSnapshot) => void;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const [readinessDismissed, setReadinessDismissed] = useState(false);
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");

  const view = useAsync(async () => {
    const [n, r, m, p, ev] = await Promise.all([
      client.call("needs.list", { status: "open" }),
      client.call("runs.list", {}),
      client.call("machines.list", {}),
      Api.listProviders().catch(() => ({ providers: [] })),
      Api.listEvents({ limit: 12 }).catch(() => ({ events: [] })),
    ]);
    const onlineMachines = m.machines.filter((item) => item.status === "online").length;
    onNeedsCount?.(n.needs.length);
    onSidebarSync?.({ openNeeds: n.needs.length, onlineMachines, runs: r.runs });
    return {
      needs: n.needs,
      runs: r.runs,
      machines: m.machines,
      providers: p.providers,
      events: ev.events,
    };
  });

  const resolve = (need: Api.NeedSummary, resolution: "approve" | "decline" | "dismiss") => () => {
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
        ...(!d.providers.length ? [["Connect a model provider", "#/setup"] as const] : []),
        ...(!d.machines.length ? [["Enroll a compute machine", "#/compute"] as const] : []),
        ...(!d.runs.length ? [["Start your first campaign", "#/campaigns/new"] as const] : []),
      ]
    : [];

  const blockedRunIds = useMemo(
    () => new Set(d?.needs.map((n) => n.runId).filter((id): id is string => Boolean(id)) ?? []),
    [d?.needs],
  );
  const sortedRuns = useMemo(() => sortRunsActiveFirst(d?.runs ?? []), [d?.runs]);
  const activeRuns = useMemo(() => sortedRuns.filter(Api.isOpenRun), [sortedRuns]);
  const shownRuns = activeRuns.length > 0 ? activeRuns : sortedRuns.slice(0, 6);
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
  const barMeta = d
    ? `${active} active · ${onlineCount} ${onlineCount === 1 ? "machine" : "machines"}${open > 0 ? ` · ${open} waiting` : ""}`
    : "Loading overview";

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Home"
        meta={barMeta}
        actions={
          <>
            <M.Act icon={PlusIcon} href="#/compute" className="h-8 px-3 text-xs">
              Add machine
            </M.Act>
            <M.Act look="main" href="#/campaigns/new" className="h-8 px-3 text-xs">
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
                ? `${blockedRunIds.size} ${blockedRunIds.size === 1 ? "run" : "runs"} waiting`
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
                <section
                  aria-label="Finish setup"
                  className="flex flex-wrap items-center gap-2.5 border-y bg-sidebar px-3 py-2 text-[13px]"
                >
                  <strong className="text-[12.5px] font-semibold text-soft">Finish setup</strong>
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
                  <button
                    type="button"
                    onClick={() => setReadinessDismissed(true)}
                    className="ml-auto cursor-pointer rounded-sm px-1 text-xs font-medium text-quiet outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Dismiss
                  </button>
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
                  <div className="divide-y overflow-hidden rounded-md border border-l-2 border-l-needs bg-background">
                    {d.needs.map((need) => {
                      const busy = busyId === need.needId;
                      const campName = runNames.get(need.runId);
                      const showNote = Boolean(openNotes[need.needId]);
                      const hasNote = Boolean(notes[need.needId]?.trim());
                      return (
                        <article key={need.needId} className="flex flex-col gap-2.5 px-4 py-3.5">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-1">
                              <div className="font-mono text-xs text-quiet">
                                <span className="font-semibold text-needs">{need.kind}</span>
                                {" · "}
                                {campName ? `${campName} / ${need.runId}` : need.runId}
                              </div>
                              <div className="text-sm font-semibold text-foreground">
                                {need.summary}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 self-center">
                              <button
                                type="button"
                                aria-expanded={showNote}
                                aria-label={`Toggle note for ${need.needId}`}
                                onClick={() =>
                                  setOpenNotes((p) => ({ ...p, [need.needId]: !p[need.needId] }))
                                }
                                className="inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-md border border-edge bg-background px-2 text-xs font-medium text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                                <span>{hasNote ? "Note*" : "Note"}</span>
                              </button>
                              <M.Act
                                href={`#/runs/${encodeURIComponent(need.runId)}`}
                                className="h-7.5 px-2.5 text-xs"
                              >
                                Inspect
                              </M.Act>
                              <M.Act
                                disabled={busy}
                                onClick={resolve(need, "dismiss")}
                                className="h-7.5 px-2.5 text-xs"
                              >
                                Dismiss
                              </M.Act>
                              <M.Act
                                look="red"
                                disabled={busy}
                                onClick={resolve(need, "decline")}
                                className="h-7.5 px-2.5 text-xs"
                              >
                                Decline
                              </M.Act>
                              <M.Act
                                look="main"
                                disabled={busy}
                                onClick={resolve(need, "approve")}
                                className="h-7.5 px-2.5 text-xs"
                              >
                                Approve
                              </M.Act>
                            </div>
                          </div>

                          {showNote && (
                            <M.TextInput
                              aria-label={`Optional note for ${need.needId}`}
                              placeholder="Optional decision note..."
                              value={notes[need.needId] ?? ""}
                              onChange={(e) =>
                                setNotes((p) => ({ ...p, [need.needId]: e.target.value }))
                              }
                              className="h-8 max-w-none text-xs"
                            />
                          )}
                        </article>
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
                    View all →
                  </M.TextLink>
                </div>

                <RunList
                  runs={shownRuns}
                  blockedRunIds={blockedRunIds}
                  emptyText="No runs yet. Create a campaign or launch the matmul-cpu sample."
                  emptyAction={
                    <M.Act look="main" href="#/campaigns/new">
                      New campaign
                    </M.Act>
                  }
                />
              </section>

              <section aria-label="Recent events" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
                    Recent events
                  </h2>
                  <M.TextLink href="#/explorer" className="text-xs font-medium">
                    Open Explorer →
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
}
