import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@iammrduncan/magnesium/chat";
import { useIsMobile } from "@iammrduncan/magnesium/hooks/use-mobile";
import * as M from "@iammrduncan/magnesium/parts";
import { ArrowDownIcon, SearchIcon, XIcon } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentThreadView, type SavedScrollPosition } from "./AgentThreadView.tsx";
import {
  DEFAULT_VISIBLE_EVENT_LIMIT,
  type EventRow,
  type LaneDescriptor,
  type LaneStatus,
  type SseStatus,
  selectEventRows,
  selectLanes,
  selectTurnsForLane,
  type ThreadViewMode,
} from "./agentThreadReducer.ts";
import type * as Api from "./api.ts";
import { type RunLiveStore, useRunLiveStreamState } from "./useRunLiveStream.ts";

const VIEW_MODE_STORAGE_KEY = "thermite.liveTrace.viewMode";

const VIEW_MODE_OPTIONS: readonly { value: ThreadViewMode; label: string }[] = [
  { value: "agent", label: "Agent" },
  { value: "events", label: "Events" },
];

export interface SteeringDraftProps {
  text: string;
  onTextChange: (text: string) => void;
  laneId: string;
  onLaneChange: (laneId: string) => void;
  keepAsRule: boolean;
  onKeepAsRuleChange: (keep: boolean) => void;
  ruleKind: M.SteeringRuleKind;
  onRuleKindChange: (kind: M.SteeringRuleKind) => void;
  sending: boolean;
  statusBadge: M.SteeringStatusBadge | null;
  error: string | null;
  onSubmit: () => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}

export interface LiveTracePanelProps {
  runId: string;
  runStatus?: Api.RunStatus;
  isBlocked?: boolean;
  knownLanes: readonly string[];
  activeRulesCount?: number;
  liveStore: RunLiveStore;
  readOnly?: boolean;
  steering?: SteeringDraftProps;
  onOpenDiff?: (attemptId: string) => void;
  onOpenRules?: () => void;
}

function readStoredViewMode(): ThreadViewMode {
  if (typeof window === "undefined") return "agent";
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return raw === "events" ? "events" : "agent";
  } catch {
    return "agent";
  }
}

function writeStoredViewMode(mode: ThreadViewMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

function laneOrderTuple(id: string): [number, number, string] {
  if (id === "planner") return [0, 0, id];
  const m = /^lane-(\d+)$/.exec(id);
  if (m?.[1]) return [1, Number.parseInt(m[1], 10), id];
  if (id === "advisor") return [3, 0, id];
  if (id === "control") return [4, 0, id];
  return [2, 0, id];
}

function formatLaneLabel(id: string): string {
  if (id === "planner") return "Planner";
  if (id === "advisor") return "Advisor";
  if (id === "control") return "Control";
  if (id === "agent") return "Agent";
  return id;
}

function laneDotTone(status: LaneStatus): M.Tone {
  if (status === "streaming") return "working";
  if (status === "waiting") return "needs";
  return "none";
}

function formatEventTime(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const d = new Date(atMs);
  if (Number.isNaN(d.getTime())) return "";
  return d.toTimeString().slice(0, 8);
}

function streamStatusIndicator(
  sseStatus: SseStatus,
  runStatus: Api.RunStatus | undefined,
): { tone: M.Tone; text: string; textClass: string } {
  if (runStatus === "completed") {
    return { tone: "good", text: "COMPLETED", textClass: "text-good" };
  }
  if (runStatus === "closed") {
    return { tone: "none", text: "CLOSED", textClass: "text-quiet" };
  }
  if (sseStatus === "open") {
    return { tone: "good", text: "NATS LIVE", textClass: "text-good" };
  }
  if (sseStatus === "error") {
    return { tone: "wrong", text: "RECONNECTING", textClass: "text-wrong" };
  }
  return { tone: "needs", text: "CONNECTING", textClass: "text-needs" };
}

function EventsStreamView({
  rows,
  hiddenCount,
  totalCount,
  compact,
  scrollKey,
  savedScroll,
  onSaveScroll,
  onShowEarlier,
}: {
  rows: readonly EventRow[];
  hiddenCount: number;
  totalCount: number;
  compact: boolean;
  scrollKey: string;
  savedScroll?: SavedScrollPosition;
  onSaveScroll: (key: string, pos: SavedScrollPosition) => void;
  onShowEarlier: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const restoredForRef = useRef<string>("");
  const [initialScrollPos] = useState<"start" | "end">(() =>
    savedScroll && !savedScroll.atBottom ? "start" : "end",
  );

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || restoredForRef.current === scrollKey) return;
    restoredForRef.current = scrollKey;
    if (savedScroll && !savedScroll.atBottom) {
      el.scrollTop = savedScroll.scrollTop;
    }
  }, [scrollKey, savedScroll]);

  const handleScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
    onSaveScroll(scrollKey, { atBottom, scrollTop: el.scrollTop });
  }, [onSaveScroll, scrollKey]);

  return (
    <div
      data-testid="events-stream-view"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <MessageScrollerProvider
        key={scrollKey}
        autoScroll={true}
        defaultScrollPosition={initialScrollPos}
        scrollEdgeThreshold={32}
      >
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport
            ref={viewportRef}
            preserveScrollOnPrepend={true}
            aria-label="Chronological events stream"
            onScroll={handleScroll}
          >
            {hiddenCount > 0 && (
              <div
                className={`mx-auto flex w-full max-w-4xl items-center justify-center border-b py-2 ${
                  compact ? "px-2" : "px-3 md:px-4"
                }`}
              >
                <button
                  type="button"
                  data-testid="show-earlier-events"
                  onClick={onShowEarlier}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-sm border border-edge bg-sidebar px-2.5 font-mono text-[11.5px] font-medium text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Show earlier ({hiddenCount} more of {totalCount})
                </button>
              </div>
            )}

            <MessageScrollerContent
              className={`mx-auto flex w-full max-w-4xl flex-col gap-0 pb-10 ${
                compact ? "px-2" : "px-3 md:px-4"
              }`}
            >
              {rows.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-quiet">
                  No trace events match this filter yet.
                </div>
              ) : (
                rows.map((row) => (
                  <M.TraceItem
                    key={row.id}
                    data-message-id={row.id}
                    who={row.actor}
                    title={row.summary}
                    tone={row.tone}
                    badge={
                      row.coalescedCount && row.coalescedCount > 1
                        ? compact
                          ? `×${row.coalescedCount}`
                          : `${row.kind} ×${row.coalescedCount}`
                        : compact
                          ? undefined
                          : row.kind
                    }
                    meta={formatEventTime(row.atMs)}
                    body={row.body}
                    className="border-b last:border-b-0"
                  />
                ))
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>

          <MessageScrollerButton
            size="sm"
            data-testid="jump-to-latest"
            className="gap-1.5 px-2.5 shadow-sm"
          >
            <ArrowDownIcon className="size-3.5" aria-hidden="true" />
            <span>Jump to latest</span>
          </MessageScrollerButton>
        </MessageScroller>
      </MessageScrollerProvider>
    </div>
  );
}

export function LiveTracePanel({
  runId,
  runStatus,
  isBlocked = false,
  knownLanes,
  activeRulesCount = 0,
  liveStore,
  readOnly = false,
  steering,
  onOpenDiff,
  onOpenRules,
}: LiveTracePanelProps) {
  const isMobile = useIsMobile();
  const threadState = useRunLiveStreamState(liveStore);
  const [viewMode, setViewMode] = useState<ThreadViewMode>(readStoredViewMode);
  const [selectedAgentLane, setSelectedAgentLane] = useState<string>("");
  const [eventLaneFilter, setEventLaneFilter] = useState<string>("all");
  const [eventSearch, setEventSearch] = useState<string>("");
  const [visibleEventLimit, setVisibleEventLimit] = useState<number>(DEFAULT_VISIBLE_EVENT_LIMIT);

  const scrollMemoryRef = useRef<Record<string, SavedScrollPosition>>({});
  const manualLaneOverrideRef = useRef<boolean>(false);
  const lastRunIdRef = useRef<string>(runId);

  useEffect(() => {
    if (lastRunIdRef.current !== runId) {
      lastRunIdRef.current = runId;
      scrollMemoryRef.current = {};
      manualLaneOverrideRef.current = false;
      setSelectedAgentLane("");
      setEventLaneFilter("all");
      setEventSearch("");
      setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
    }
  }, [runId]);

  const handleViewModeChange = useCallback((next: ThreadViewMode) => {
    setViewMode(next);
    writeStoredViewMode(next);
  }, []);

  const handleSaveScroll = useCallback((key: string, pos: SavedScrollPosition) => {
    scrollMemoryRef.current[key] = pos;
  }, []);

  const isTerminal = runStatus === "completed" || runStatus === "closed";

  // Merge reducer-derived active lanes with configured/known lanes for single-lane Agent view.
  const agentLanes = useMemo<readonly LaneDescriptor[]>(() => {
    const derived = selectLanes(threadState);
    const byId = new Map<string, LaneDescriptor>();
    const isSyntheticControl =
      derived.length === 1 &&
      derived[0]?.id === "control" &&
      !threadState.turns.some((t) => t.laneKey === "control");
    for (const lane of derived) {
      if (isSyntheticControl) continue;
      byId.set(lane.id, lane);
    }
    for (const raw of knownLanes) {
      const id = raw.trim();
      if (!id || id === "all" || id === "*" || byId.has(id)) continue;
      byId.set(id, {
        id,
        label: formatLaneLabel(id),
        role: id === "planner" || id === "advisor" ? id : "worker",
        streaming: false,
        status: "idle",
        lastActivityMs: 0,
        turnCount: 0,
      });
    }
    if (byId.size === 0) {
      if (isSyntheticControl && isTerminal && derived[0]) {
        byId.set("control", derived[0]);
      } else {
        byId.set("lane-1", {
          id: "lane-1",
          label: "lane-1",
          role: "worker",
          streaming: false,
          status: "idle",
          lastActivityMs: 0,
          turnCount: 0,
        });
      }
    }
    return [...byId.values()].sort((a, b) => {
      const [ap, an, as] = laneOrderTuple(a.id);
      const [bp, bn, bs] = laneOrderTuple(b.id);
      return ap - bp || an - bn || as.localeCompare(bs);
    });
  }, [threadState, knownLanes, isTerminal]);

  const activeAgentLane = useMemo<LaneDescriptor>(() => {
    const found = agentLanes.find((l) => l.id === selectedAgentLane);
    if (found) return found;
    const streaming = agentLanes.find((l) => l.streaming);
    if (streaming) return streaming;
    const withTurns = agentLanes.find((l) => l.turnCount > 0);
    if (withTurns) return withTurns;
    return (
      agentLanes[0] ?? {
        id: "lane-1",
        label: "lane-1",
        role: "worker",
        streaming: false,
        status: "idle",
        lastActivityMs: 0,
        turnCount: 0,
      }
    );
  }, [agentLanes, selectedAgentLane]);

  // Keep selectedAgentLane anchored to a real lane and sync SteeringComposer target on initial load.
  useEffect(() => {
    if (!selectedAgentLane || !agentLanes.some((l) => l.id === selectedAgentLane)) {
      setSelectedAgentLane(activeAgentLane.id);
      if (
        !readOnly &&
        steering &&
        viewMode === "agent" &&
        !manualLaneOverrideRef.current &&
        !steering.laneId
      ) {
        steering.onLaneChange(activeAgentLane.id);
      }
    }
  }, [activeAgentLane.id, agentLanes, readOnly, selectedAgentLane, steering, viewMode]);

  const handleSelectAgentLane = useCallback(
    (laneId: string) => {
      setSelectedAgentLane(laneId);
      manualLaneOverrideRef.current = false;
      if (!readOnly && steering) {
        steering.onLaneChange(laneId);
      }
    },
    [readOnly, steering],
  );

  const handleComposerLaneChange = useCallback(
    (laneId: string) => {
      manualLaneOverrideRef.current = true;
      steering?.onLaneChange(laneId);
    },
    [steering],
  );

  const agentTurns = useMemo(
    () => selectTurnsForLane(threadState, activeAgentLane.id),
    [threadState, activeAgentLane.id],
  );

  const eventFilterPills = useMemo<readonly string[]>(() => {
    const ordered: string[] = ["all"];
    const seen = new Set<string>(["all"]);
    const add = (id: string) => {
      const clean = id.trim();
      if (!clean || clean === "*" || seen.has(clean)) return;
      seen.add(clean);
      ordered.push(clean);
    };
    for (const l of agentLanes) add(l.id);
    for (const row of threadState.events) {
      if (row.laneKey && row.laneKey !== "*") add(row.laneKey);
      else if (row.actor) add(row.actor);
    }
    return ordered;
  }, [agentLanes, threadState.events]);

  const eventsWindow = useMemo(
    () =>
      selectEventRows(threadState, {
        laneFilter: eventLaneFilter,
        search: readOnly ? "" : eventSearch,
        visibleLimit: visibleEventLimit,
      }),
    [threadState, eventLaneFilter, eventSearch, readOnly, visibleEventLimit],
  );

  const composerLaneOptions = useMemo<readonly M.SteeringLaneOption[]>(
    () => agentLanes.map((l) => ({ id: l.id, label: l.label })),
    [agentLanes],
  );

  const statusInfo = streamStatusIndicator(threadState.sseStatus, runStatus);
  const disabledReason =
    runStatus === "completed"
      ? "Run is completed — steering is unavailable."
      : runStatus === "closed"
        ? "Run is closed — steering is unavailable."
        : undefined;
  const composerHint =
    runStatus === "paused"
      ? "Run is paused — message queues for resume, or check Keep as active rule."
      : isBlocked
        ? "Run is blocked on an open need — message queues for next turn, or check Keep as active rule."
        : undefined;

  const lanePills =
    viewMode === "agent" ? (
      <div
        key="agent-lanes"
        role="tablist"
        aria-label="Agent lanes"
        data-testid="agent-lane-tabs"
        className="no-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto"
      >
        {agentLanes.map((lane) => {
          const active = lane.id === activeAgentLane.id;
          return (
            <button
              key={lane.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-lane-id={lane.id}
              onClick={() => handleSelectAgentLane(lane.id)}
              className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border px-2 font-mono text-[11.5px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "border-edge bg-background font-semibold text-foreground"
                  : "border-transparent bg-transparent font-medium text-soft hover:bg-muted hover:text-foreground"
              }`}
            >
              <M.Dot tone={laneDotTone(lane.status)} className="size-1.5" />
              <span>{lane.label}</span>
            </button>
          );
        })}
      </div>
    ) : (
      <fieldset
        key="event-lanes"
        aria-label="Event lane filters"
        data-testid="events-lane-filters"
        className="no-scrollbar m-0 flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto border-0 p-0"
      >
        {eventFilterPills.map((pill) => {
          const active = eventLaneFilter === pill;
          return (
            <button
              key={pill}
              type="button"
              aria-pressed={active}
              data-filter-id={pill}
              onClick={() => {
                setEventLaneFilter(pill);
                setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
              }}
              className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center rounded-sm border px-2 font-mono text-[11.5px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "border-edge bg-background font-semibold text-foreground"
                  : "border-transparent bg-transparent font-medium text-soft hover:bg-muted hover:text-foreground"
              }`}
            >
              {pill === "all" ? "All" : formatLaneLabel(pill)}
            </button>
          );
        })}
      </fieldset>
    );

  const header = (
    <div data-testid="trace-filter-bar" className="border-b bg-sidebar px-3 py-1.5 md:px-4">
      <div
        className={`mx-auto flex w-full max-w-4xl flex-col gap-1.5 ${
          readOnly ? "" : "lg:flex-row lg:items-center lg:gap-2.5"
        }`}
      >
        <div
          className={`flex min-w-0 items-center justify-between gap-2 ${
            readOnly ? "" : "lg:contents"
          }`}
        >
          <div className="shrink-0">
            <M.Segmented
              small
              label="Live trace view mode"
              options={VIEW_MODE_OPTIONS}
              chosen={viewMode}
              onChoose={handleViewModeChange}
            />
          </div>

          {!readOnly && <div className="hidden min-w-0 flex-1 lg:flex">{lanePills}</div>}

          <div className="flex shrink-0 items-center gap-2">
            {!readOnly && viewMode === "events" && (
              <div className="relative hidden items-center lg:flex">
                <SearchIcon
                  className="pointer-events-none absolute left-2 size-3.5 text-quiet"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  aria-label="Filter events"
                  placeholder="Filter events…"
                  value={eventSearch}
                  onChange={(e) => {
                    setEventSearch(e.target.value);
                    setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
                  }}
                  className="h-6.5 w-32 rounded-sm border border-edge bg-background pr-6 pl-7 text-xs text-foreground placeholder:text-quiet outline-none focus-visible:ring-2 focus-visible:ring-ring xl:w-40"
                />
                {eventSearch && (
                  <button
                    type="button"
                    aria-label="Clear event filter"
                    onClick={() => setEventSearch("")}
                    className="absolute right-1.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-quiet hover:text-foreground"
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <span
              data-testid="live-stream-status"
              className={`inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-medium whitespace-nowrap ${statusInfo.textClass}`}
            >
              <M.Dot tone={statusInfo.tone} className="size-1.5" />
              {statusInfo.text}
            </span>
          </div>
        </div>

        <div className={readOnly ? "flex min-w-0" : "flex min-w-0 lg:hidden"}>{lanePills}</div>
      </div>
    </div>
  );

  const footer =
    !readOnly && steering ? (
      <M.SteeringComposer
        value={steering.text}
        onChange={steering.onTextChange}
        onSubmit={steering.onSubmit}
        lanes={composerLaneOptions}
        laneId={steering.laneId}
        onLaneChange={handleComposerLaneChange}
        keepAsRule={steering.keepAsRule}
        onKeepAsRuleChange={steering.onKeepAsRuleChange}
        ruleKind={steering.ruleKind}
        onRuleKindChange={steering.onRuleKindChange}
        disabled={isTerminal}
        disabledReason={disabledReason}
        disabledAction={
          isTerminal && activeRulesCount > 0 && onOpenRules ? (
            <M.Act onClick={onOpenRules} className="h-6.5 px-2 text-[11.5px]">
              View rules ({activeRulesCount})
            </M.Act>
          ) : undefined
        }
        sending={steering.sending}
        statusBadge={steering.statusBadge}
        hint={composerHint}
        error={steering.error}
        inputRef={steering.inputRef}
      />
    ) : undefined;

  const agentScrollKey = `${runId}:agent:${activeAgentLane.id}`;
  const eventsScrollKey = `${runId}:events:${eventLaneFilter}`;

  return (
    <M.ThreadViewport
      label={readOnly ? "Inspector live trace" : "Live trace"}
      header={header}
      footer={footer}
    >
      {viewMode === "agent" ? (
        <AgentThreadView
          key={agentScrollKey}
          turns={agentTurns}
          laneLabel={activeAgentLane.label}
          runStatus={runStatus}
          sseStatus={threadState.sseStatus}
          compact={readOnly}
          scrollKey={agentScrollKey}
          savedScroll={scrollMemoryRef.current[agentScrollKey]}
          onSaveScroll={handleSaveScroll}
          onOpenDiff={onOpenDiff}
        />
      ) : (
        <EventsStreamView
          key={eventsScrollKey}
          rows={eventsWindow.rows}
          hiddenCount={eventsWindow.hiddenCount}
          totalCount={eventsWindow.totalCount}
          compact={readOnly || isMobile}
          scrollKey={eventsScrollKey}
          savedScroll={scrollMemoryRef.current[eventsScrollKey]}
          onSaveScroll={handleSaveScroll}
          onShowEarlier={() => setVisibleEventLimit((n) => n + DEFAULT_VISIBLE_EVENT_LIMIT)}
        />
      )}
    </M.ThreadViewport>
  );
}
