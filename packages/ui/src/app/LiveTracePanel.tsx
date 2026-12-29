import { useIsMobile } from "@iammrduncan/magnesium/hooks/use-mobile";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@iammrduncan/magnesium/primitives/message-scroller";
import { ArrowDownIcon, PlayIcon, SearchIcon, XIcon } from "lucide-react";
import {
  memo,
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
  createInitialThreadState,
  DEFAULT_VISIBLE_EVENT_LIMIT,
  type EventCategory,
  type EventRow,
  formatAgentRoleLabel,
  type LaneDescriptor,
  type LaneStatus,
  laneOrderTuple,
  SPECIALIST_AGENT_ROLES,
  type SseStatus,
  selectActiveRunnerJob,
  selectEventCategoryCounts,
  selectEventRows,
  selectLanes,
  selectTurnsForLane,
  type ThreadViewMode,
} from "./agentThreadReducer.ts";
import type * as Api from "./api.ts";
import {
  type RunLiveStore,
  useLaneTraceHydration,
  useRunLiveSelector,
} from "./useRunLiveStream.ts";

const EMPTY_EVENTS: readonly EventRow[] = Object.freeze([]);
const EMPTY_CATEGORY_COUNTS: Readonly<Record<"all" | EventCategory, number>> = Object.freeze({
  all: 0,
  agent: 0,
  jobs: 0,
  control: 0,
  kb: 0,
  needs: 0,
  machines: 0,
});
const EMPTY_EVENTS_WINDOW = Object.freeze({
  rows: EMPTY_EVENTS,
  hiddenCount: 0,
  totalCount: 0,
});
const INITIAL_EMPTY_STATE = createInitialThreadState();

const VIEW_MODE_STORAGE_KEY = "thermite.liveTrace.viewMode";

const VIEW_MODE_OPTIONS: readonly { value: ThreadViewMode; label: string }[] = [
  { value: "agent", label: "Agent" },
  { value: "events", label: "Events" },
];

const EVENT_CATEGORY_CHIPS: readonly { id: "all" | EventCategory; label: string }[] = [
  { id: "all", label: "All" },
  { id: "agent", label: "Agent" },
  { id: "jobs", label: "Jobs" },
  { id: "control", label: "Control" },
  { id: "kb", label: "KB" },
  { id: "needs", label: "Needs" },
  { id: "machines", label: "Machines" },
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
  onTriggerTeacher?: (topic?: string) => Promise<Api.TriggerTeacherResult>;
  includeTeacherLane?: boolean;
  hasEarlierHistory?: boolean;
  loadingHistory?: boolean;
  onLoadEarlier?: (laneId: string) => void;
}

export function formatTriggerTeacherNotice(
  result: Api.TriggerTeacherResult | undefined,
  topic?: string,
): { tone: M.Tone; text: string } {
  if (result && result.triggered === false) {
    if (result.reason === "already_running") {
      return {
        tone: "needs",
        text: "Teacher is already running a round — wait for the active turn to finish.",
      };
    }
    return {
      tone: "needs",
      text: result.reason
        ? `Teacher round was not triggered (${result.reason}).`
        : "Teacher round was not triggered.",
    };
  }
  return {
    tone: "good",
    text: topic ? `Teacher round triggered: "${topic}"` : "Teacher research round triggered.",
  };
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

function isNonSteerableAgentLane(id: string): boolean {
  return (
    SPECIALIST_AGENT_ROLES.has(id) || id === "advisor" || id === "bootstrap" || id === "control"
  );
}

function formatEventBadge(row: EventRow, compact: boolean): string | undefined {
  const base =
    row.kind === "job.output"
      ? row.stream === "stderr"
        ? "Job stderr"
        : "Job"
      : row.kind === "prepare_runtime"
        ? "Runtime"
        : row.kind;
  if (row.coalescedCount && row.coalescedCount > 1) {
    return compact ? `×${row.coalescedCount}` : `${base} ×${row.coalescedCount}`;
  }
  return compact ? undefined : base;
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

const EventsStreamView = memo(function EventsStreamView({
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
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent"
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
                  <MessageScrollerItem
                    key={row.id}
                    data-ev-category={row.category}
                    className="border-b last:border-b-0"
                  >
                    <M.TraceItem
                      data-message-id={row.id}
                      who={row.actor}
                      title={row.summary}
                      tone={row.tone}
                      badge={formatEventBadge(row, compact)}
                      meta={formatEventTime(row.atMs)}
                      body={row.body}
                    />
                  </MessageScrollerItem>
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
});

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
  onTriggerTeacher,
  includeTeacherLane = false,
  hasEarlierHistory,
  loadingHistory,
  onLoadEarlier,
}: LiveTracePanelProps) {
  const isMobile = useIsMobile();
  const [viewMode, setViewMode] = useState<ThreadViewMode>(readStoredViewMode);
  const turns = useRunLiveSelector(liveStore, (s) => s.turns);
  const sseStatus = useRunLiveSelector(liveStore, (s) => s.sseStatus);
  const events = useRunLiveSelector(liveStore, (s) =>
    viewMode === "events" ? s.events : EMPTY_EVENTS,
  );
  const turnsViewState = useMemo(
    () => ({ ...INITIAL_EMPTY_STATE, turns, sseStatus }),
    [turns, sseStatus],
  );
  const eventsViewState = useMemo(
    () => (viewMode === "events" ? { ...INITIAL_EMPTY_STATE, events, sseStatus } : null),
    [viewMode, events, sseStatus],
  );
  const [selectedAgentLane, setSelectedAgentLane] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    const q = window.location.hash.split("?")[1] ?? "";
    return new URLSearchParams(q).get("lane")?.trim() ?? "";
  });
  const [teacherPromptOpen, setTeacherPromptOpen] = useState(false);
  const [teacherTopic, setTeacherTopic] = useState("");
  const [teacherBusy, setTeacherBusy] = useState(false);
  const [teacherNotice, setTeacherNotice] = useState<{ tone: M.Tone; text: string } | null>(null);
  const [eventCategory, setEventCategory] = useState<"all" | EventCategory>("all");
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
      setTeacherPromptOpen(false);
      setTeacherTopic("");
      setTeacherBusy(false);
      setTeacherNotice(null);
      setEventCategory("all");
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
    const derived = selectLanes(turnsViewState);
    const byId = new Map<string, LaneDescriptor>();
    const isSyntheticControl =
      derived.length === 1 &&
      derived[0]?.id === "control" &&
      !turns.some((t) => t.laneKey === "control");
    for (const lane of derived) {
      if (isSyntheticControl) continue;
      byId.set(lane.id, lane);
    }
    for (const raw of knownLanes) {
      const id = raw.trim();
      if (!id || id === "all" || id === "*" || byId.has(id)) continue;
      byId.set(id, {
        id,
        label: formatAgentRoleLabel(id),
        role: isNonSteerableAgentLane(id) ? id : "worker",
        streaming: false,
        status: "idle",
        lastActivityMs: 0,
        turnCount: 0,
      });
    }
    if ((onTriggerTeacher || includeTeacherLane) && !byId.has("teacher")) {
      byId.set("teacher", {
        id: "teacher",
        label: formatAgentRoleLabel("teacher"),
        role: "teacher",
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
  }, [turnsViewState, turns, knownLanes, isTerminal, onTriggerTeacher, includeTeacherLane]);

  const activeAgentLane = useMemo<LaneDescriptor>(() => {
    const found = agentLanes.find((l) => l.id === selectedAgentLane);
    if (found) return found;
    const preferred = agentLanes.filter((l) => l.id !== "bootstrap");
    const pool = preferred.length > 0 ? preferred : agentLanes;
    const streaming = pool.find((l) => l.streaming);
    if (streaming) return streaming;
    const withTurns = pool.find((l) => l.turnCount > 0);
    if (withTurns) return withTurns;
    return (
      pool[0] ?? {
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
        !steering.laneId &&
        !isNonSteerableAgentLane(activeAgentLane.id)
      ) {
        steering.onLaneChange(activeAgentLane.id);
      }
    }
  }, [activeAgentLane.id, agentLanes, readOnly, selectedAgentLane, steering, viewMode]);

  const handleSelectAgentLane = useCallback(
    (laneId: string) => {
      setSelectedAgentLane(laneId);
      manualLaneOverrideRef.current = false;
      if (!readOnly && steering && !isNonSteerableAgentLane(laneId)) {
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
    () => (viewMode === "agent" ? selectTurnsForLane(turnsViewState, activeAgentLane.id) : []),
    [viewMode, turnsViewState, activeAgentLane.id],
  );

  const laneHydration = useLaneTraceHydration(liveStore, activeAgentLane.id);

  // Lazy per-lane persisted agent_trace hydration when viewing a lane in Agent view.
  useEffect(() => {
    if (viewMode !== "agent") return;
    if (!runId || !activeAgentLane.id) return;
    if (hasEarlierHistory !== undefined || onLoadEarlier !== undefined) return;
    void liveStore.ensureLaneTraceHydrated(runId, activeAgentLane.id);
  }, [viewMode, runId, activeAgentLane.id, liveStore, hasEarlierHistory, onLoadEarlier]);

  const effectiveHasEarlierHistory = hasEarlierHistory ?? Boolean(laneHydration.nextCursor);
  const effectiveLoadingHistory = loadingHistory ?? laneHydration.loading;
  const effectiveHistoryError =
    hasEarlierHistory === undefined && onLoadEarlier === undefined ? laneHydration.error : null;

  const handleLoadEarlierHistory = useCallback(() => {
    if (onLoadEarlier) {
      onLoadEarlier(activeAgentLane.id);
      return;
    }
    void liveStore.loadEarlierLaneTrace(runId, activeAgentLane.id);
  }, [onLoadEarlier, liveStore, runId, activeAgentLane.id]);

  const handleRetryHistory = useCallback(() => {
    if (laneHydration.loaded && laneHydration.nextCursor) {
      void liveStore.loadEarlierLaneTrace(runId, activeAgentLane.id);
      return;
    }
    void liveStore.ensureLaneTraceHydrated(runId, activeAgentLane.id, { force: true });
  }, [liveStore, runId, activeAgentLane.id, laneHydration.loaded, laneHydration.nextCursor]);

  const hasActiveRunnerJob = useRunLiveSelector(liveStore, (s) =>
    viewMode === "agent" && runStatus === "running" && !activeAgentLane.streaming
      ? Boolean(selectActiveRunnerJob(s, activeAgentLane.id))
      : false,
  );

  const handleViewRunnerLogs = useCallback(() => {
    setEventCategory("jobs");
    setEventLaneFilter("all");
    setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
    handleViewModeChange("events");
  }, [handleViewModeChange]);

  const categoryCounts = useMemo(
    () => (eventsViewState ? selectEventCategoryCounts(eventsViewState) : EMPTY_CATEGORY_COUNTS),
    [eventsViewState],
  );

  const eventsWindow = useMemo(
    () =>
      eventsViewState
        ? selectEventRows(eventsViewState, {
            category: eventCategory,
            laneFilter: eventLaneFilter,
            search: eventSearch,
            visibleLimit: visibleEventLimit,
          })
        : EMPTY_EVENTS_WINDOW,
    [eventsViewState, eventCategory, eventLaneFilter, eventSearch, visibleEventLimit],
  );

  const composerLaneOptions = useMemo<readonly M.SteeringLaneOption[]>(
    () =>
      agentLanes
        .filter((l) => !isNonSteerableAgentLane(l.id))
        .map((l) => ({ id: l.id, label: l.label })),
    [agentLanes],
  );

  const statusInfo = streamStatusIndicator(sseStatus, runStatus);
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
        className="no-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden"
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
        key="event-categories"
        aria-label="Event category filters"
        data-testid="event-category-chips"
        className="no-scrollbar m-0 flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden border-0 p-0"
      >
        {EVENT_CATEGORY_CHIPS.map((chip) => {
          const active = eventCategory === chip.id;
          const count = categoryCounts[chip.id] ?? 0;
          return (
            <button
              key={chip.id}
              type="button"
              aria-pressed={active}
              data-filter-category={chip.id}
              onClick={() => {
                setEventCategory(chip.id);
                setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
              }}
              className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border px-2 font-mono text-[11.5px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "border-edge bg-background font-semibold text-foreground"
                  : "border-transparent bg-transparent font-medium text-soft hover:bg-muted hover:text-foreground"
              }`}
            >
              <span>{chip.label}</span>
              <span className="text-[10.5px] text-quiet tabular-nums">{count}</span>
            </button>
          );
        })}
      </fieldset>
    );

  const eventsFilterControls =
    viewMode === "events" ? (
      <div className="flex min-w-0 items-center gap-1.5">
        {agentLanes.length > 1 && (
          <M.Select
            aria-label="Filter events by lane"
            data-testid="events-lane-select"
            value={eventLaneFilter}
            onChange={(e) => {
              setEventLaneFilter(e.target.value);
              setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
            }}
            className="w-auto min-w-[96px] max-w-[140px] flex-none [&_select]:h-6.5 [&_select]:bg-background [&_select]:py-0 [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="all">All lanes</P.NativeSelectOption>
            {agentLanes.map((lane) => (
              <P.NativeSelectOption key={lane.id} value={lane.id}>
                {lane.label}
              </P.NativeSelectOption>
            ))}
          </M.Select>
        )}
        <div className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon
            className="pointer-events-none absolute left-2 size-3.5 text-quiet"
            aria-hidden="true"
          />
          <input
            type="text"
            aria-label="Filter events"
            data-testid="events-search-input"
            placeholder="Filter events…"
            value={eventSearch}
            onChange={(e) => {
              setEventSearch(e.target.value);
              setVisibleEventLimit(DEFAULT_VISIBLE_EVENT_LIMIT);
            }}
            className={`h-6.5 min-w-0 flex-1 rounded-sm border border-edge bg-background pr-6 pl-7 text-base text-foreground placeholder:text-quiet outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-xs ${
              readOnly ? "w-full" : "w-full lg:w-32 xl:w-40"
            }`}
          />
          {eventSearch && (
            <button
              type="button"
              aria-label="Clear event filter"
              onClick={() => setEventSearch("")}
              className="absolute right-0.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-quiet hover:text-foreground"
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    ) : null;

  const showRunTeacherTrigger =
    !readOnly &&
    !isTerminal &&
    viewMode === "agent" &&
    activeAgentLane.id === "teacher" &&
    Boolean(onTriggerTeacher);

  const handleRunTeacher = async () => {
    if (!onTriggerTeacher || teacherBusy) return;
    setTeacherBusy(true);
    setTeacherNotice(null);
    try {
      const cleaned = teacherTopic.trim() || undefined;
      const result = await onTriggerTeacher(cleaned);
      const notice = formatTriggerTeacherNotice(result, cleaned);
      setTeacherNotice(notice);
      if (result?.triggered !== false) {
        setTeacherTopic("");
        setTeacherPromptOpen(false);
      }
    } catch (err) {
      setTeacherNotice({
        tone: "wrong",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTeacherBusy(false);
    }
  };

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
            {!readOnly && eventsFilterControls && (
              <div className="hidden items-center lg:flex">{eventsFilterControls}</div>
            )}

            {showRunTeacherTrigger && (
              <button
                type="button"
                data-testid="run-teacher-trigger-btn"
                onClick={() => setTeacherPromptOpen((v) => !v)}
                className="inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-sm border border-edge bg-background px-2 font-sans text-[11.5px] font-medium text-foreground outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
              >
                <PlayIcon className="size-3 text-brand-accent" aria-hidden="true" />
                <span>Run Teacher</span>
              </button>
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
        {eventsFilterControls && (
          <div className={readOnly ? "flex min-w-0" : "flex min-w-0 lg:hidden"}>
            {eventsFilterControls}
          </div>
        )}
      </div>

      {showRunTeacherTrigger && teacherPromptOpen && (
        <div
          data-testid="run-teacher-topic-bar"
          className="mx-auto mt-2 flex w-full max-w-4xl flex-col gap-1.5 border-t border-border pt-2 sm:flex-row sm:items-center"
        >
          <input
            type="text"
            aria-label="Optional research topic for Teacher"
            placeholder="Optional research topic (e.g. CUTLASS FP8 swizzle or FlashAttention-3)…"
            value={teacherTopic}
            onChange={(e) => setTeacherTopic(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRunTeacher();
            }}
            className="h-8 min-w-0 flex-1 rounded-sm border border-edge bg-background px-2.5 text-base text-foreground placeholder:text-quiet outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7 sm:text-xs"
          />
          <div className="flex items-center gap-1.5">
            <M.Act
              look="main"
              disabled={teacherBusy}
              onClick={() => void handleRunTeacher()}
              className="h-7 px-2.5 text-xs"
            >
              {teacherBusy ? "Triggering…" : "Start round"}
            </M.Act>
            <M.Act onClick={() => setTeacherPromptOpen(false)} className="h-7 px-2 text-xs">
              Cancel
            </M.Act>
          </div>
        </div>
      )}

      {teacherNotice && activeAgentLane.id === "teacher" && (
        <div
          role="status"
          data-testid="teacher-trigger-notice"
          className="mx-auto mt-1.5 flex w-full max-w-4xl items-center justify-between gap-2 border-t border-border pt-1.5 text-[11.5px] text-soft"
        >
          <span className="inline-flex items-center gap-1.5">
            <M.Dot tone={teacherNotice.tone} className="size-1.5" />
            <span>{teacherNotice.text}</span>
          </span>
          <button
            type="button"
            onClick={() => setTeacherNotice(null)}
            className="cursor-pointer text-quiet hover:text-foreground"
            aria-label="Dismiss notice"
          >
            <XIcon className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}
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
  const eventsScrollKey = `${runId}:events:${eventCategory}:${eventLaneFilter}`;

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
          sseStatus={sseStatus}
          compact={readOnly}
          scrollKey={agentScrollKey}
          savedScroll={scrollMemoryRef.current[agentScrollKey]}
          onSaveScroll={handleSaveScroll}
          onOpenDiff={onOpenDiff}
          runnerEvaluating={hasActiveRunnerJob}
          onViewRunnerLogs={handleViewRunnerLogs}
          hasEarlierHistory={effectiveHasEarlierHistory}
          loadingHistory={effectiveLoadingHistory}
          historyError={effectiveHistoryError}
          onLoadEarlier={effectiveHasEarlierHistory ? handleLoadEarlierHistory : undefined}
          onRetryHistory={effectiveHistoryError ? handleRetryHistory : undefined}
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
