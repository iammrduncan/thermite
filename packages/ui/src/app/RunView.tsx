import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ActivityIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  GitBranchIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  RadioIcon,
  RefreshCwIcon,
  SendIcon,
  XIcon,
} from "lucide-react";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./api.ts";
import {
  capitalizeStatus,
  deltaTone,
  eventTone,
  formatDeltaPct,
  formatEventSummary,
  formatMetricValue,
  formatRunMode,
  notifyRunsChanged,
  shortId,
  useAsync,
} from "./ui.tsx";

const RUN_TABS = [
  { id: "summary", label: "Summary" },
  { id: "live", label: "Live trace" },
  { id: "attempts", label: "Attempts" },
  { id: "results", label: "Results" },
] as const;

type RunTab = (typeof RUN_TABS)[number]["id"];
type LayoutDir = "A" | "B";
type InspectorTab = "trace" | "diff" | "steer";
type StreamFilter = "all" | "promoted" | "held" | "running" | "invalid";
type DirectiveKind = "focus" | "avoid" | "constraint";

interface IndexedAttempt extends Api.AttemptSummary {
  seq: number;
}

interface DiffCacheEntry {
  loading: boolean;
  data?: Api.AttemptDiffResult;
  error?: string;
}

interface TraceRow {
  id: string;
  who: string;
  title: string;
  tone: M.Tone;
  meta: string;
  badge?: string;
  body?: string;
  atMs: number;
}

interface SteerLogEntry {
  id: string;
  who: string;
  target: string;
  kind?: string;
  text: string;
  at: string;
}

function readRunResources(run: Api.RunDetail): Api.ResourceAllocation | null {
  const raw =
    run.config &&
    typeof run.config === "object" &&
    "resources" in run.config &&
    run.config.resources &&
    typeof run.config.resources === "object"
      ? (run.config.resources as Record<string, unknown>)
      : run.resources && typeof run.resources === "object"
        ? (run.resources as Record<string, unknown>)
        : null;
  if (!raw) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const cpuCores = num(raw.cpuCores);
  const memoryMb = num(raw.memoryMb);
  const gpuCount = num(raw.gpuCount);
  const gpuMemoryMb = num(raw.gpuMemoryMb);
  const machineId = str(raw.machineId);
  if (
    cpuCores === undefined &&
    memoryMb === undefined &&
    gpuCount === undefined &&
    gpuMemoryMb === undefined &&
    machineId === undefined
  ) {
    return null;
  }
  return {
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
  };
}

function attemptVisual(
  a: Api.AttemptSummary,
  championAttemptId?: string,
): { tone: M.Tone; label: string; chartStatus: M.StepChartStatus } {
  if (championAttemptId && a.attemptId === championAttemptId) {
    return { tone: "good", label: "Champion", chartStatus: "promoted" };
  }
  if (a.promoted || a.status === "promoted") {
    return { tone: "good", label: "Promoted", chartStatus: "promoted" };
  }
  if (a.status === "held") {
    return { tone: "needs", label: "Held", chartStatus: "held" };
  }
  if (a.status === "invalidated" || a.verdictOutcome === "invalid") {
    return { tone: "wrong", label: "Invalid", chartStatus: "invalid" };
  }
  if (
    a.status === "submitted" ||
    a.status === "running" ||
    a.status === "measuring" ||
    a.status === "judging"
  ) {
    return {
      tone: "working",
      label: a.status === "submitted" ? "Measuring" : capitalizeStatus(a.status),
      chartStatus: "running",
    };
  }
  const neg = (a.metricDelta ?? 0) < 0;
  return {
    tone: neg ? "wrong" : "none",
    label: capitalizeStatus(a.status),
    chartStatus: neg ? "regressed" : "neutral",
  };
}

function isRunningAttempt(a: Api.AttemptSummary): boolean {
  return (
    a.status === "submitted" ||
    a.status === "running" ||
    a.status === "measuring" ||
    a.status === "judging"
  );
}

function isInvalidAttempt(a: Api.AttemptSummary): boolean {
  return (
    a.status === "invalidated" ||
    a.verdictOutcome === "invalid" ||
    a.status === "declined" ||
    a.status === "rejected"
  );
}

function eventActor(ev: Api.EventListItem): string {
  const lane = typeof ev.payload.laneId === "string" ? ev.payload.laneId.trim() : "";
  if (lane) return lane;
  if (
    ev.type === "attempt.judged" ||
    ev.type === "attempt.rejudge_requested" ||
    ev.type === "attempt.invalidated"
  ) {
    return "judge";
  }
  if (ev.type === "advisor.completed") {
    const role = typeof ev.payload.role === "string" ? ev.payload.role.trim() : "";
    return role || "advisor";
  }
  if (ev.type === "planner.epoch_completed") return "planner";
  return "control";
}

function liveMessageToTrace(m: Api.LiveMessage): TraceRow {
  const parts = m.subject.split(".");
  const obj = m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null;
  let who = "live";
  if (obj && typeof obj.laneId === "string" && obj.laneId.trim()) {
    who = obj.laneId.trim();
  } else if (parts.includes("judge")) {
    who = "judge";
  } else {
    const laneIdx = parts.indexOf("lane");
    if (laneIdx >= 0 && parts[laneIdx + 1]) who = parts[laneIdx + 1] ?? "live";
  }
  const summaryStr =
    obj && typeof obj.summary === "string"
      ? obj.summary
      : obj && typeof obj.message === "string"
        ? obj.message
        : obj && typeof obj.type === "string"
          ? obj.type
          : typeof m.data === "string"
            ? m.data
            : m.subject;
  const body = typeof m.data === "string" ? m.data : JSON.stringify(m.data, null, 2);
  const rawAt: unknown = m.at;
  const parsedMs =
    typeof rawAt === "number"
      ? rawAt
      : typeof rawAt === "string"
        ? /^\d+$/.test(rawAt.trim())
          ? Number(rawAt.trim())
          : Date.parse(rawAt)
        : Number.NaN;
  const atMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
  const isoAt = new Date(atMs).toISOString();
  return {
    id: `live-${m.id}`,
    who,
    title: summaryStr,
    tone: "working",
    meta: Api.formatRelativeAge(atMs) || isoAt.slice(11, 19),
    badge: "live",
    body,
    atMs,
  };
}

function persistedEventToTrace(ev: Api.EventListItem): TraceRow {
  const iso = new Date(ev.at).toISOString();
  const payloadKeys = Object.keys(ev.payload);
  return {
    id: `ev-${ev.seq}`,
    who: eventActor(ev),
    title: formatEventSummary({ ...ev, runId: null }),
    tone: eventTone(ev),
    meta: Api.formatRelativeAge(iso) || `#${ev.seq}`,
    badge: ev.type,
    body: payloadKeys.length > 0 ? JSON.stringify(ev.payload, null, 2) : undefined,
    atMs: ev.at,
  };
}

function deltaColorClass(delta: number | undefined): string {
  const t = deltaTone(delta);
  if (t === "good") return "text-good";
  if (t === "wrong") return "text-wrong";
  return "text-quiet";
}

function AttemptsGridCard({
  attempts,
  selectedAttemptId,
  championAttemptId,
  onSelect,
  title = "Champion lineage & recent attempts",
  hint = "Select row to inspect diff & verdict",
}: {
  attempts: readonly IndexedAttempt[];
  selectedAttemptId?: string;
  championAttemptId?: string;
  onSelect: (attemptId: string) => void;
  title?: string;
  hint?: string;
}) {
  return (
    <section aria-label={title} className="overflow-hidden rounded-md border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-sidebar px-3.5 py-2.5">
        <strong className="text-[13.5px] font-semibold text-foreground">{title}</strong>
        <span className="text-xs text-quiet">{hint}</span>
      </div>

      {!attempts.length ? (
        <div className="px-4 py-6 text-center text-xs text-quiet">
          No attempts recorded for this run yet.
        </div>
      ) : (
        <div className="divide-y">
          <div className="grid grid-cols-[44px_minmax(0,1fr)_96px_76px] items-center gap-2 bg-background px-3 py-2 text-[11.5px] font-semibold text-quiet sm:grid-cols-[48px_minmax(0,1fr)_104px_84px_76px]">
            <span>#</span>
            <span>Change summary</span>
            <span>Status</span>
            <span className="text-right">Delta</span>
            <span className="hidden text-right sm:block">Lane</span>
          </div>

          {attempts.map((a) => {
            const vis = attemptVisual(a, championAttemptId);
            const selected = a.attemptId === selectedAttemptId;
            return (
              <button
                key={a.attemptId}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelect(a.attemptId)}
                className={`grid w-full cursor-pointer grid-cols-[44px_minmax(0,1fr)_96px_76px] items-center gap-2 px-3 py-2 text-left text-[13px] outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:grid-cols-[48px_minmax(0,1fr)_104px_84px_76px] ${
                  selected
                    ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                    : "bg-background"
                }`}
              >
                <span className="font-mono text-xs text-quiet tabular-nums">#{a.seq}</span>
                <span
                  className="min-w-0 truncate font-medium text-foreground"
                  title={a.summary || a.attemptId}
                >
                  {a.summary || a.attemptId}
                </span>
                <span className="min-w-0">
                  <M.Status tone={vis.tone}>{vis.label}</M.Status>
                </span>
                <span
                  className={`text-right font-semibold whitespace-nowrap tabular-nums ${deltaColorClass(a.metricDelta)}`}
                >
                  {formatDeltaPct(a.metricDelta)}
                </span>
                <span className="hidden truncate text-right font-mono text-xs text-quiet sm:block">
                  {a.laneId}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function AttemptDiffPanel({
  attempt,
  run,
  diffEntry,
  busy,
  onRejudge,
  onInvalidate,
  onPromote,
  maxHeight = "max-h-[380px]",
}: {
  attempt: IndexedAttempt | undefined;
  run: Api.RunDetail;
  diffEntry: DiffCacheEntry | undefined;
  busy: boolean;
  onRejudge: (a: IndexedAttempt) => void;
  onInvalidate: (a: IndexedAttempt) => void;
  onPromote: (a: IndexedAttempt) => void;
  maxHeight?: string;
}) {
  if (!attempt) {
    return (
      <M.Nothing>
        Select an attempt from the chart or table to inspect its diff and verdict.
      </M.Nothing>
    );
  }
  const vis = attemptVisual(attempt, run.championAttemptId);
  const canPromote =
    !busy &&
    !attempt.promoted &&
    attempt.attemptId !== run.championAttemptId &&
    !["held", "invalidated", "declined"].includes(attempt.status);
  const diff = diffEntry?.data;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono text-sm text-foreground tabular-nums">#{attempt.seq}</strong>
          <M.Status tone={vis.tone}>{vis.label}</M.Status>
          <span
            className={`text-xs font-semibold tabular-nums ${deltaColorClass(attempt.metricDelta)}`}
          >
            {formatDeltaPct(attempt.metricDelta)}
          </span>
          <span className="ml-auto">
            <M.CopyId id={attempt.commitRef} label="commit ref" />
          </span>
        </div>
        <div className="text-[13px] font-semibold text-foreground">
          {attempt.summary || attempt.attemptId}
        </div>
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-quiet">
          <span>{attempt.laneId}</span>
          {attempt.createdAt && (
            <>
              <span>·</span>
              <span>{Api.formatRelativeAge(attempt.createdAt)}</span>
            </>
          )}
          {attempt.candidatePrimary !== undefined && (
            <>
              <span>·</span>
              <span>
                {formatMetricValue(attempt.candidatePrimary, run.metricName)}
                {attempt.baselinePrimary !== undefined
                  ? ` (base ${formatMetricValue(attempt.baselinePrimary, run.metricName)})`
                  : ""}
              </span>
            </>
          )}
        </div>
      </div>

      {(attempt.verdictSummary || attempt.verdictOutcome || attempt.judgePlugin) && (
        <div className="rounded-md border border-l-2 border-l-input bg-sidebar px-3 py-2 text-xs text-soft">
          <strong className="text-foreground">Judge verdict:</strong>{" "}
          {attempt.verdictSummary || capitalizeStatus(attempt.verdictOutcome ?? "")}
          {attempt.judgePlugin ? (
            <span className="ml-1 font-mono text-[11px] text-quiet">({attempt.judgePlugin})</span>
          ) : null}
        </div>
      )}

      {diffEntry?.loading ? (
        <M.Loading what="Loading commit diff" />
      ) : diffEntry?.error ? (
        <M.Wrong said={diffEntry.error} />
      ) : (
        <M.DiffView
          title={diff?.files[0] ?? attempt.commitRef}
          stats={
            diff && diff.files.length > 1
              ? `${attempt.laneId} · ${diff.files.length} files`
              : attempt.laneId
          }
          diff={diff?.diffText ?? ""}
          maxHeight={maxHeight}
          emptyText="No unified diff available for this attempt yet."
        />
      )}

      <div className="flex flex-wrap gap-1.5 pt-0.5">
        <M.Act
          icon={RefreshCwIcon}
          disabled={busy}
          onClick={() => onRejudge(attempt)}
          className="h-7.5 px-2.5 text-xs"
        >
          Rejudge
        </M.Act>
        <M.Act
          look="red"
          disabled={busy || attempt.status === "invalidated"}
          onClick={() => onInvalidate(attempt)}
          className="h-7.5 px-2.5 text-xs"
        >
          Invalidate
        </M.Act>
        {canPromote && (
          <M.Act look="main" onClick={() => onPromote(attempt)} className="h-7.5 px-2.5 text-xs">
            Promote champion
          </M.Act>
        )}
      </div>
    </div>
  );
}

function TraceFilterBar({
  filters,
  activeFilter,
  onFilter,
  liveStatus,
}: {
  filters: readonly string[];
  activeFilter: string;
  onFilter: (f: string) => void;
  liveStatus: Api.LiveStatus;
}) {
  const statusTone: M.Tone =
    liveStatus === "open" ? "good" : liveStatus === "error" ? "wrong" : "needs";
  const statusText =
    liveStatus === "open" ? "NATS LIVE" : liveStatus === "error" ? "RECONNECTING" : "CONNECTING";
  const statusColor =
    liveStatus === "open" ? "text-good" : liveStatus === "error" ? "text-wrong" : "text-needs";

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-1.5">
      <div className="flex flex-wrap items-center gap-3">
        {filters.map((f) => {
          const active = activeFilter === f;
          return (
            <button
              key={f}
              type="button"
              aria-pressed={active}
              onClick={() => onFilter(f)}
              className={`-mb-[7px] cursor-pointer border-b-2 pb-1.5 text-xs outline-none transition-colors focus-visible:text-brand-accent ${
                active
                  ? "border-brand-accent font-semibold text-foreground"
                  : "border-transparent font-medium text-quiet hover:text-foreground"
              }`}
            >
              {f === "all" ? "All" : f}
            </button>
          );
        })}
      </div>
      <span
        className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-medium ${statusColor}`}
      >
        <M.Dot tone={statusTone} className="size-1.5" />
        {statusText}
      </span>
    </div>
  );
}

function SteerPanel({
  run,
  lanes,
  steerLane,
  setSteerLane,
  steerKind,
  setSteerKind,
  steerText,
  setSteerText,
  keepAsRule,
  setKeepAsRule,
  sending,
  onSubmit,
  onRemoveRule,
  removingId,
  steerLog,
  inputRef,
}: {
  run: Api.RunDetail;
  lanes: readonly string[];
  steerLane: string;
  setSteerLane: (v: string) => void;
  steerKind: DirectiveKind;
  setSteerKind: (v: DirectiveKind) => void;
  steerText: string;
  setSteerText: (v: string) => void;
  keepAsRule: boolean;
  setKeepAsRule: (v: boolean) => void;
  sending: boolean;
  onSubmit: (e: FormEvent) => void;
  onRemoveRule: (directiveId: string) => void;
  removingId: string;
  steerLog: readonly SteerLogEntry[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const directives = run.directives ?? [];
  return (
    <div className="flex flex-col gap-5">
      <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
        <div className="text-[12.5px] font-semibold text-foreground">Send steering directive</div>
        <div className="grid grid-cols-2 gap-2">
          <M.Select
            aria-label="Target lane"
            value={steerLane}
            onChange={(e) => setSteerLane(e.target.value)}
            className="max-w-none [&_select]:h-8 [&_select]:text-xs"
          >
            <P.NativeSelectOption value="">All lanes</P.NativeSelectOption>
            {lanes.map((lane) => (
              <P.NativeSelectOption key={lane} value={lane}>
                {lane}
              </P.NativeSelectOption>
            ))}
          </M.Select>
          <M.Select
            aria-label="Directive kind"
            value={steerKind}
            onChange={(e) => setSteerKind(e.target.value as DirectiveKind)}
            className="max-w-none [&_select]:h-8 [&_select]:text-xs"
          >
            <P.NativeSelectOption value="focus">Focus</P.NativeSelectOption>
            <P.NativeSelectOption value="avoid">Avoid</P.NativeSelectOption>
            <P.NativeSelectOption value="constraint">Constraint</P.NativeSelectOption>
          </M.Select>
        </div>

        <M.TextArea
          ref={inputRef}
          aria-label="Steering directive"
          rows={3}
          placeholder="Write a concise directive or AVOID carve-out..."
          value={steerText}
          onChange={(e) => setSteerText(e.target.value)}
          className="max-w-none text-xs"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-soft">
            <input
              type="checkbox"
              checked={keepAsRule}
              onChange={(e) => setKeepAsRule(e.target.checked)}
              className="size-3.5 accent-brand-accent"
            />
            <span>Keep as active rule</span>
          </label>
          <M.Act
            look="main"
            type="submit"
            icon={SendIcon}
            disabled={sending || !steerText.trim()}
            className="h-7.5 px-3 text-xs"
          >
            {sending ? "Sending..." : "Send"}
          </M.Act>
        </div>
      </form>

      <div className="flex flex-col gap-1.5">
        <div className="text-[12.5px] font-semibold text-foreground tabular-nums">
          Active rules injected into prompts ({directives.length})
        </div>
        {!directives.length ? (
          <div className="border-y py-2.5 text-xs text-quiet">
            No active steering directives for this run.
          </div>
        ) : (
          <M.HairlineList>
            {directives.map((d) => (
              <div key={d.id} className="flex items-start gap-2 px-2 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-quiet">
                    <span className="font-semibold text-brand-accent">[{d.kind}]</span>
                    {d.laneId && <span>{d.laneId}</span>}
                    {d.pathPattern && <span>{d.pathPattern}</span>}
                  </div>
                  <div className="mt-0.5 text-foreground">{d.instruction}</div>
                </div>
                <button
                  type="button"
                  disabled={removingId === d.id}
                  onClick={() => onRemoveRule(d.id)}
                  aria-label={`Remove directive ${d.instruction}`}
                  title="Remove rule"
                  className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </M.HairlineList>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="text-[12.5px] font-semibold text-foreground">Recent steer log</div>
        {!steerLog.length ? (
          <div className="border-y py-2.5 text-xs text-quiet">No steering messages sent yet.</div>
        ) : (
          <M.HairlineList>
            {steerLog.map((entry) => (
              <div key={entry.id} className="px-2 py-2 text-xs">
                <div className="mb-0.5 flex items-center justify-between gap-2 text-[11px] text-quiet">
                  <span className="font-mono font-semibold text-foreground">
                    {entry.who} → {entry.target}
                    {entry.kind ? ` [${entry.kind}]` : ""}
                  </span>
                  <span className="font-mono tabular-nums">{entry.at}</span>
                </div>
                <div className="text-soft">{entry.text}</div>
              </div>
            ))}
          </M.HairlineList>
        )}
      </div>
    </div>
  );
}

export function RunView({
  runId,
  client,
  onRunsChanged,
}: {
  runId: string;
  client: ThermiteClient;
  onRunsChanged?: () => void;
}) {
  const [tab, setTab] = useState<RunTab>("summary");
  const [layoutDir, setLayoutDir] = useState<LayoutDir>("A");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("trace");
  const [selectedAttemptId, setSelectedAttemptId] = useState("");
  const [traceFilter, setTraceFilter] = useState("all");
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");
  const [streamChartOpen, setStreamChartOpen] = useState(false);
  const [expandedStream, setExpandedStream] = useState<Record<string, boolean>>({});
  const [diffs, setDiffs] = useState<Record<string, DiffCacheEntry>>({});
  const [actErr, setActErr] = useState("");
  const [busy, setBusy] = useState("");
  const [needNotes, setNeedNotes] = useState<Record<string, string>>({});
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("connecting");
  const [messages, setMessages] = useState<Api.LiveMessage[]>([]);
  const [copiedKey, setCopiedKey] = useState("");
  const [attemptReason, setAttemptReason] = useState("");

  // Steer state
  const [steerLane, setSteerLane] = useState("");
  const [steerKind, setSteerKind] = useState<DirectiveKind>("focus");
  const [steerText, setSteerText] = useState("");
  const [keepAsRule, setKeepAsRule] = useState(true);
  const [steerSending, setSteerSending] = useState(false);
  const [removingDirId, setRemovingDirId] = useState("");
  const [sessionSteers, setSessionSteers] = useState<SteerLogEntry[]>([]);
  const [streamSteerLane, setStreamSteerLane] = useState("");
  const [streamSteerText, setStreamSteerText] = useState("");
  const [termLane, setTermLane] = useState("");
  const [termInput, setTermInput] = useState("");
  const [termSending, setTermSending] = useState(false);

  const steerInputRef = useRef<HTMLTextAreaElement>(null);
  const diffRequestedRef = useRef(new Set<string>());

  const view = useAsync(async () => {
    const [run, a, n, ev] = await Promise.all([
      client.call("runs.get", { runId }),
      client.call("attempts.list", { runId }),
      client.call("needs.list", { status: "open" }).catch(() => ({ needs: [] })),
      Api.listEvents({ runId, limit: 80 }).catch(() => ({ events: [] })),
    ]);
    const openNeeds = n.needs.filter((item) => item.runId === runId);
    return { run, attempts: a.attempts, openNeeds, events: ev.events };
  }, runId);

  useEffect(() => {
    setMessages([]);
    setNeedNotes({});
    setSelectedAttemptId("");
    setExpandedStream({});
    setDiffs({});
    setSessionSteers([]);
    setTraceFilter("all");
    setActErr("");
    diffRequestedRef.current.clear();
    return Api.subscribeRunLive(
      runId,
      (m) => setMessages((p) => [...p.slice(-199), m]),
      setLiveStatus,
    );
  }, [runId]);

  const run = view.data?.run ?? null;
  const openNeeds = view.data?.openNeeds ?? [];
  const persistedEvents = view.data?.events ?? [];

  const chronologicalAttempts = useMemo<IndexedAttempt[]>(() => {
    const raw = view.data?.attempts ?? [];
    const sorted = [...raw].sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
      const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return 0;
    });
    return sorted.map((item, idx) => ({ ...item, seq: idx + 1 }));
  }, [view.data?.attempts]);

  const attemptsNewestFirst = useMemo(
    () => [...chronologicalAttempts].reverse(),
    [chronologicalAttempts],
  );

  useEffect(() => {
    if (!chronologicalAttempts.length) {
      if (selectedAttemptId) setSelectedAttemptId("");
      return;
    }
    if (selectedAttemptId && chronologicalAttempts.some((a) => a.attemptId === selectedAttemptId)) {
      return;
    }
    const preferred =
      (run?.championAttemptId
        ? chronologicalAttempts.find((a) => a.attemptId === run.championAttemptId)
        : undefined) ??
      attemptsNewestFirst.find((a) => a.status === "held") ??
      attemptsNewestFirst[0];
    if (preferred) setSelectedAttemptId(preferred.attemptId);
  }, [chronologicalAttempts, attemptsNewestFirst, run?.championAttemptId, selectedAttemptId]);

  const selectedAttempt = useMemo(
    () =>
      chronologicalAttempts.find((a) => a.attemptId === selectedAttemptId) ??
      attemptsNewestFirst[0],
    [chronologicalAttempts, attemptsNewestFirst, selectedAttemptId],
  );

  const loadDiff = useCallback(
    (attemptId: string) => {
      const cacheKey = `${runId}:${attemptId}`;
      if (diffRequestedRef.current.has(cacheKey)) return;
      diffRequestedRef.current.add(cacheKey);
      setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: true } }));
      void Api.getAttemptDiff(runId, attemptId).then(
        (data) => setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, data } })),
        (err) =>
          setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, error: Api.errMsg(err) } })),
      );
    },
    [runId],
  );

  useEffect(() => {
    if (!selectedAttempt) return;
    if (tab === "attempts" || (tab === "summary" && inspectorOpen && inspectorTab === "diff")) {
      loadDiff(selectedAttempt.attemptId);
    }
  }, [selectedAttempt, tab, inspectorOpen, inspectorTab, loadDiff]);

  const copyWithFeedback = useCallback((key: string, text: string) => {
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 2000);
    });
  }, []);

  const act = (key: string, fn: () => Promise<unknown>) => () => {
    setBusy(key);
    setActErr("");
    void fn()
      .then(
        () => {
          notifyRunsChanged();
          onRunsChanged?.();
          return view.refresh();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  };

  const life = (k: "runs.pause" | "runs.resume" | "runs.close") =>
    act(k, () => client.call(k, { runId }));

  const toggleLive = (next: boolean) => {
    setBusy("live");
    setActErr("");
    void client
      .call("runs.update_config", { runId, patch: { live: next } })
      .then(
        () => {
          notifyRunsChanged();
          onRunsChanged?.();
          return view.refresh();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  };

  const resolveNeed = (need: Api.NeedSummary, resolution: "approve" | "decline" | "dismiss") =>
    act(`need:${need.needId}`, () => {
      const note = needNotes[need.needId]?.trim();
      return client.call("needs.resolve", {
        needId: need.needId,
        runId: need.runId,
        resolution,
        ...(note ? { note } : {}),
      });
    });

  const handleRejudge = (a: IndexedAttempt, customReason?: string) => {
    act(`rejudge:${a.attemptId}`, () =>
      client.call("attempts.rejudge", {
        runId,
        attemptId: a.attemptId,
        reason: customReason?.trim() || "Owner requested rejudge from Run Workspace",
      }),
    )();
  };

  const handleInvalidate = (a: IndexedAttempt, customReason?: string) => {
    act(`invalidate:${a.attemptId}`, () =>
      client.call("attempts.invalidate", {
        runId,
        attemptId: a.attemptId,
        reason: customReason?.trim() || "Owner requested invalidation from Run Workspace",
      }),
    )();
  };

  const handlePromote = (a: IndexedAttempt, customNote?: string) => {
    act(`promote:${a.attemptId}`, () =>
      client.call("promotions.approve", {
        runId,
        attemptId: a.attemptId,
        ...(customNote?.trim() ? { note: customNote.trim() } : {}),
      }),
    )();
  };

  const selectAttemptForDiff = useCallback(
    (attemptId: string) => {
      setSelectedAttemptId(attemptId);
      setInspectorTab("diff");
      setInspectorOpen(true);
      loadDiff(attemptId);
    },
    [loadDiff],
  );

  const openSteerInspector = useCallback(() => {
    if (tab !== "summary") setTab("summary");
    setInspectorTab("steer");
    setInspectorOpen(true);
    window.requestAnimationFrame(() => {
      window.setTimeout(() => steerInputRef.current?.focus(), 30);
    });
  }, [tab]);

  const submitDirective = async (opts: {
    text: string;
    lane: string;
    kind: DirectiveKind;
    keep: boolean;
    onDone: () => void;
  }) => {
    const clean = opts.text.trim();
    if (!clean) return;
    setSteerSending(true);
    setActErr("");
    try {
      if (opts.keep) {
        await Api.addRunDirective(runId, {
          kind: opts.kind,
          instruction: clean,
          ...(opts.lane ? { laneId: opts.lane } : {}),
        });
        if (run?.status === "running") {
          await client
            .call("terminal.input", {
              runId,
              ...(opts.lane ? { laneId: opts.lane } : {}),
              data: `[${opts.kind.toUpperCase()}] ${clean}`,
            })
            .catch(() => {});
        }
      } else {
        await client.call("terminal.input", {
          runId,
          ...(opts.lane ? { laneId: opts.lane } : {}),
          data: clean,
        });
      }
      setSessionSteers((prev) => [
        {
          id: `steer-${Date.now()}`,
          who: "owner",
          target: opts.lane || "All lanes",
          kind: opts.keep ? opts.kind : "message",
          text: clean,
          at: "just now",
        },
        ...prev.slice(0, 19),
      ]);
      opts.onDone();
      notifyRunsChanged();
      onRunsChanged?.();
      await view.refresh();
    } catch (e) {
      setActErr(Api.errMsg(e));
    } finally {
      setSteerSending(false);
    }
  };

  const handleSteerForm = (e: FormEvent) => {
    e.preventDefault();
    void submitDirective({
      text: steerText,
      lane: steerLane,
      kind: steerKind,
      keep: keepAsRule,
      onDone: () => setSteerText(""),
    });
  };

  const handleStreamSteer = (e: FormEvent) => {
    e.preventDefault();
    void submitDirective({
      text: streamSteerText,
      lane: streamSteerLane,
      kind: "focus",
      keep: true,
      onDone: () => setStreamSteerText(""),
    });
  };

  const handleRemoveRule = (directiveId: string) => {
    setRemovingDirId(directiveId);
    setActErr("");
    void Api.removeRunDirective(runId, directiveId)
      .then(
        () => {
          notifyRunsChanged();
          onRunsChanged?.();
          return view.refresh();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setRemovingDirId(""));
  };

  const handleTerminalSend = (e: FormEvent) => {
    e.preventDefault();
    const clean = termInput.trim();
    if (!clean) return;
    setTermSending(true);
    setActErr("");
    const lane = termLane.trim();
    void client
      .call("terminal.input", { runId, ...(lane ? { laneId: lane } : {}), data: clean })
      .then(
        () => setTermInput(""),
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setTermSending(false));
  };

  const isBlocked = openNeeds.length > 0;
  const promoted = useMemo(
    () => chronologicalAttempts.filter((a) => a.promoted || a.status === "promoted"),
    [chronologicalAttempts],
  );
  const held = useMemo(
    () => chronologicalAttempts.filter((a) => a.status === "held"),
    [chronologicalAttempts],
  );
  const invalidCount = useMemo(
    () =>
      chronologicalAttempts.filter(
        (a) => a.status === "invalidated" || a.verdictOutcome === "invalid",
      ).length,
    [chronologicalAttempts],
  );
  const championAttempt = useMemo(
    () =>
      (run?.championAttemptId
        ? chronologicalAttempts.find((a) => a.attemptId === run.championAttemptId)
        : undefined) ?? promoted[promoted.length - 1],
    [chronologicalAttempts, promoted, run?.championAttemptId],
  );

  const chartPoints = useMemo<M.StepChartPoint[]>(() => {
    const out: M.StepChartPoint[] = [];
    for (const a of chronologicalAttempts) {
      const value = a.candidatePrimary ?? a.baselinePrimary;
      if (value === undefined || !Number.isFinite(value)) continue;
      const vis = attemptVisual(a, run?.championAttemptId);
      out.push({
        id: a.attemptId,
        seq: a.seq,
        label: a.status === "held" ? `#${a.seq} hold` : `#${a.seq}`,
        value,
        status: vis.chartStatus,
      });
    }
    return out;
  }, [chronologicalAttempts, run?.championAttemptId]);

  const traceRows = useMemo<TraceRow[]>(() => {
    const live = [...messages].reverse().map(liveMessageToTrace);
    const persisted = persistedEvents.map(persistedEventToTrace);
    return [...live, ...persisted].sort((a, b) => b.atMs - a.atMs);
  }, [messages, persistedEvents]);

  const knownLanes = useMemo(() => {
    const set = new Set<string>();
    for (const l of run?.lanes ?? []) set.add(l.laneId);
    for (const a of chronologicalAttempts) {
      if (a.laneId) set.add(a.laneId);
    }
    return [...set];
  }, [run?.lanes, chronologicalAttempts]);

  const traceFilters = useMemo(() => {
    const ordered: string[] = ["all"];
    const seen = new Set<string>(["all"]);
    const add = (v: string) => {
      if (v && !seen.has(v)) {
        seen.add(v);
        ordered.push(v);
      }
    };
    for (const lane of knownLanes) add(lane);
    if (!knownLanes.length) add("lane-1");
    add("judge");
    add("control");
    for (const row of traceRows) add(row.who);
    return ordered;
  }, [knownLanes, traceRows]);

  const filteredTrace = useMemo(
    () => (traceFilter === "all" ? traceRows : traceRows.filter((row) => row.who === traceFilter)),
    [traceRows, traceFilter],
  );

  const steerLog = useMemo<SteerLogEntry[]>(() => {
    const fromEvents: SteerLogEntry[] = [];
    for (const ev of persistedEvents) {
      if (ev.type !== "advisor.completed") continue;
      const dirs = Array.isArray(ev.payload.directives) ? ev.payload.directives : [];
      const role = typeof ev.payload.role === "string" ? ev.payload.role : "advisor";
      const age = Api.formatRelativeAge(new Date(ev.at).toISOString()) || `#${ev.seq}`;
      for (let i = 0; i < dirs.length; i += 1) {
        const d = dirs[i];
        if (!d || typeof d !== "object") continue;
        const rec = d as Record<string, unknown>;
        const text = typeof rec.instruction === "string" ? rec.instruction : "";
        if (!text) continue;
        fromEvents.push({
          id: `ev-${ev.seq}-${i}`,
          who: role,
          target: typeof rec.laneId === "string" && rec.laneId ? rec.laneId : "All lanes",
          kind: typeof rec.kind === "string" ? rec.kind : undefined,
          text,
          at: age,
        });
      }
    }
    return [...sessionSteers, ...fromEvents].slice(0, 20);
  }, [persistedEvents, sessionSteers]);

  const filteredStreamAttempts = useMemo(() => {
    return attemptsNewestFirst.filter((a) => {
      if (streamFilter === "all") return true;
      if (streamFilter === "promoted") return a.promoted || a.status === "promoted";
      if (streamFilter === "held") return a.status === "held";
      if (streamFilter === "running") return isRunningAttempt(a);
      if (streamFilter === "invalid") return isInvalidAttempt(a);
      return true;
    });
  }, [attemptsNewestFirst, streamFilter]);

  const resources = run ? readRunResources(run) : null;
  const allocated = Api.formatResourceAllocation(resources);
  const gitMode = run?.gitOnChampion ?? "none";
  const gitTone: M.Tone = run?.gitSync
    ? run.gitSync.ok
      ? "good"
      : "wrong"
    : gitMode !== "none"
      ? "good"
      : "none";
  const infraStreak = run?.infraCrashStreak ?? 0;
  const laneCount = Math.max(1, run?.lanes?.length ?? 1);
  const activeLaneJob = run?.lanes?.find((l) => l.activeJobId);
  const activeLanesVal = !run
    ? "—"
    : isBlocked
      ? "Blocked"
      : run.status === "paused"
        ? "Paused"
        : run.status === "closed"
          ? "Closed"
          : run.status === "completed"
            ? "Completed"
            : `${laneCount} ${laneCount === 1 ? "worker" : "workers"}`;
  const activeLanesSub = activeLaneJob
    ? `${activeLaneJob.laneId} running ${shortId(activeLaneJob.activeJobId ?? "")}`
    : allocated || "Auto host limits";

  const selectedDiffEntry = selectedAttempt
    ? diffs[`${runId}:${selectedAttempt.attemptId}`]
    : undefined;

  const inspectorPanel = run ? (
    <M.BesidePanel
      open={inspectorOpen}
      onClose={() => setInspectorOpen(false)}
      label="Run inspector"
      description="Inspect live traces, attempt diffs, and steering directives"
      storageKey="run-inspector"
      defaultWidth="390px"
      minWidth={320}
      maxWidth={560}
    >
      <div className="flex min-h-[42px] flex-none items-center justify-between gap-2 border-b bg-background px-3">
        <div className="min-w-0 flex-1 overflow-x-auto [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[41px] [&_[role=tab]]:text-xs [&_[role=tablist]]:flex-nowrap [&_[role=tablist]]:gap-x-3.5 [&_[role=tablist]]:border-b-0">
          <M.Tabs
            bare
            label="Inspector views"
            tabs={[
              { id: "trace", label: "Live trace" },
              {
                id: "diff",
                label: selectedAttempt ? `Attempt #${selectedAttempt.seq} diff` : "Attempt diff",
              },
              { id: "steer", label: "Steer & rules" },
            ]}
            chosen={inspectorTab}
            onChoose={(id) => {
              const next = id as InspectorTab;
              setInspectorTab(next);
              if (next === "diff" && selectedAttempt) loadDiff(selectedAttempt.attemptId);
            }}
          />
        </div>
        <button
          type="button"
          onClick={() => setInspectorOpen(false)}
          aria-label="Close inspector"
          title="Close inspector"
          className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
        {inspectorTab === "trace" && (
          <>
            <TraceFilterBar
              filters={traceFilters}
              activeFilter={traceFilter}
              onFilter={setTraceFilter}
              liveStatus={liveStatus}
            />
            <M.TraceList emptyText="No trace events for this filter yet.">
              {filteredTrace.map((row) => (
                <M.TraceItem
                  key={row.id}
                  who={row.who}
                  title={row.title}
                  tone={row.tone}
                  meta={row.meta}
                  body={row.body}
                />
              ))}
            </M.TraceList>
          </>
        )}

        {inspectorTab === "diff" && (
          <AttemptDiffPanel
            attempt={selectedAttempt}
            run={run}
            diffEntry={selectedDiffEntry}
            busy={Boolean(busy)}
            onRejudge={(a) => handleRejudge(a)}
            onInvalidate={(a) => handleInvalidate(a)}
            onPromote={(a) => handlePromote(a)}
          />
        )}

        {inspectorTab === "steer" && (
          <SteerPanel
            run={run}
            lanes={knownLanes}
            steerLane={steerLane}
            setSteerLane={setSteerLane}
            steerKind={steerKind}
            setSteerKind={setSteerKind}
            steerText={steerText}
            setSteerText={setSteerText}
            keepAsRule={keepAsRule}
            setKeepAsRule={setKeepAsRule}
            sending={steerSending}
            onSubmit={handleSteerForm}
            onRemoveRule={handleRemoveRule}
            removingId={removingDirId}
            steerLog={steerLog}
            inputRef={steerInputRef}
          />
        )}
      </div>
    </M.BesidePanel>
  ) : null;

  const champLabel = championAttempt ? `#${championAttempt.seq}` : "none yet";
  const metricChartTitle = run?.metricName
    ? `${run.metricName} (${run.metricDirection === "min" ? "lower is better" : "higher is better"})`
    : "Run progress";
  const chartHeadline =
    run?.championMetric !== undefined ? formatMetricValue(run.championMetric, run.metricName) : "—";
  const chartDelta =
    run?.championDeltaPct !== undefined
      ? `${formatDeltaPct(run.championDeltaPct)} vs baseline`
      : undefined;

  return (
    <M.Workbench>
      <M.WorkbenchBar
        crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
        title={run?.campaignName || runId}
        meta={<span title={runId}>{shortId(runId, 14)}</span>}
        state={
          run ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <M.Status tone={isBlocked ? "needs" : Api.runTone(run.status)}>
                {isBlocked ? "Blocked" : capitalizeStatus(run.status)}
              </M.Status>
              <span
                className="max-w-[210px] truncate font-mono text-xs text-quiet"
                title={`${run.assignedMachineName ?? "auto"}${run.assignedDeviceLabel ? ` > ${run.assignedDeviceLabel}` : ""}`}
              >
                · {run.assignedMachineName ?? "auto"}
                {run.assignedDeviceLabel ? ` > ${run.assignedDeviceLabel}` : ""}
              </span>
            </span>
          ) : undefined
        }
        actions={
          run ? (
            <>
              <P.Popover>
                <P.PopoverTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-edge bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <GitBranchIcon className="size-3.5 text-quiet" aria-hidden="true" />
                    <span>git-sync: {gitMode}</span>
                    <M.Dot tone={gitTone} className="size-1.5" />
                  </button>
                </P.PopoverTrigger>
                <P.PopoverContent align="end" className="w-80 gap-2.5 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="text-[13px] font-semibold text-foreground">
                      Git auto-sync
                    </strong>
                    <M.Status tone={gitTone}>
                      {run.gitSync
                        ? run.gitSync.ok
                          ? "Synced"
                          : "Sync failed"
                        : gitMode === "none"
                          ? "Disabled"
                          : "Configured"}
                    </M.Status>
                  </div>
                  <div className="text-soft">
                    Mode: <strong className="font-mono text-foreground">{gitMode}</strong>{" "}
                    <span className="text-quiet">(push | pr | tag | none)</span>
                  </div>
                  <div className="flex flex-col gap-1 rounded-sm border bg-sidebar px-2.5 py-2 font-mono text-[11.5px] text-quiet">
                    <div>Branch: {run.gitBranch ?? "—"}</div>
                    {run.gitSync?.ref && <div>Ref: {run.gitSync.ref}</div>}
                    {run.gitSync?.syncedAt && (
                      <div>
                        Last sync:{" "}
                        {Api.formatRelativeAge(new Date(run.gitSync.syncedAt).toISOString())}
                      </div>
                    )}
                    {run.gitSync?.prUrl && (
                      <div className="truncate">
                        PR:{" "}
                        <a
                          href={run.gitSync.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-brand-accent underline"
                        >
                          {run.gitSync.prUrl}
                        </a>
                      </div>
                    )}
                    {run.gitSync?.error && (
                      <div className="text-wrong">Error: {run.gitSync.error}</div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <M.Act
                      icon={copiedKey === "git-pull" ? CheckIcon : CopyIcon}
                      onClick={() => copyWithFeedback("git-pull", `thermite pull ${runId}`)}
                      className="h-7 px-2.5 text-xs"
                    >
                      {copiedKey === "git-pull" ? "Copied pull cmd" : "Copy pull cmd"}
                    </M.Act>
                    <M.Act href="#/setup/git" className="h-7 px-2.5 text-xs">
                      Configure Git
                    </M.Act>
                  </div>
                </P.PopoverContent>
              </P.Popover>

              <div className="inline-flex h-7.5 items-center gap-2 rounded-md border border-edge bg-background px-2.5 text-xs font-medium text-foreground">
                <P.Switch
                  size="sm"
                  checked={run.live}
                  disabled={Boolean(busy)}
                  onCheckedChange={toggleLive}
                  aria-label="Toggle live broadcast stream"
                />
                <span aria-hidden="true">Live</span>
              </div>

              {run.status === "running" && (
                <M.Act
                  icon={PauseIcon}
                  disabled={Boolean(busy)}
                  onClick={life("runs.pause")}
                  className="h-7.5 px-2.5 text-xs"
                >
                  Pause
                </M.Act>
              )}
              {run.status === "paused" && (
                <M.Act
                  icon={PlayIcon}
                  disabled={Boolean(busy)}
                  onClick={life("runs.resume")}
                  className="h-7.5 px-2.5 text-xs"
                >
                  Resume
                </M.Act>
              )}

              <M.Act
                icon={ActivityIcon}
                href={`#/explorer?run=${encodeURIComponent(runId)}`}
                className="h-7.5 px-2.5 text-xs"
              >
                Open in Explorer
              </M.Act>

              <M.Act
                icon={RefreshCwIcon}
                disabled={Boolean(busy) || !selectedAttempt}
                onClick={() => selectedAttempt && handleRejudge(selectedAttempt)}
                className="h-7.5 px-2.5 text-xs"
              >
                {selectedAttempt ? `Rejudge #${selectedAttempt.seq}` : "Rejudge"}
              </M.Act>

              <M.Act look="main" onClick={openSteerInspector} className="h-7.5 px-3 text-xs">
                Steer
              </M.Act>

              {run.status !== "closed" && (
                <M.Act
                  look="red"
                  disabled={Boolean(busy)}
                  onClick={life("runs.close")}
                  className="h-7.5 px-2.5 text-xs"
                >
                  Close
                </M.Act>
              )}
            </>
          ) : undefined
        }
      >
        {run?.live && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-l-2 border-l-good bg-sidebar px-3 py-1.5 text-xs">
            <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 font-semibold text-good">
              <RadioIcon className="size-3.5 flex-none" aria-hidden="true" />
              <span>
                Broadcasting sanitized stream on{" "}
                <span className="font-mono text-foreground">t.live.{runId}.&gt;</span>
              </span>
            </span>
            <M.Act
              icon={copiedKey === "live-url" ? CheckIcon : CopyIcon}
              onClick={() =>
                copyWithFeedback(
                  "live-url",
                  `${window.location.origin}/v1/runs/${encodeURIComponent(runId)}/live`,
                )
              }
              className="h-6.5 px-2 text-[11.5px]"
            >
              {copiedKey === "live-url" ? "Copied live URL" : "Copy live URL"}
            </M.Act>
          </div>
        )}
      </M.WorkbenchBar>

      <M.WorkbenchSubbar
        tabs={
          <M.Tabs
            bare
            label="Run views"
            tabs={RUN_TABS.map((t) =>
              t.id === "attempts" && chronologicalAttempts.length > 0
                ? { ...t, count: chronologicalAttempts.length }
                : t,
            )}
            chosen={tab}
            onChoose={(id) => setTab(id as RunTab)}
          />
        }
        end={
          tab === "summary" ? (
            <>
              <M.Segmented
                small
                label="Run workspace layout direction"
                options={[
                  { value: "A" as const, label: "Dir A · Split" },
                  { value: "B" as const, label: "Dir B · Stream" },
                ]}
                chosen={layoutDir}
                onChoose={(next) => {
                  setLayoutDir(next);
                  setInspectorOpen(next === "A");
                }}
              />
              <M.Act
                icon={PanelRightIcon}
                onClick={() => setInspectorOpen((v) => !v)}
                className="h-7 px-2.5 text-xs"
              >
                Inspector
              </M.Act>
            </>
          ) : run ? (
            <span className="font-mono text-xs text-quiet">
              {run.gitBranch || formatRunMode(run.mode)}
            </span>
          ) : undefined
        }
      />

      {run && (
        <M.KpiStrip label="Run summary metrics">
          <M.KpiCell
            label="Champion"
            value={
              run.championMetric !== undefined
                ? formatMetricValue(run.championMetric, run.metricName)
                : "—"
            }
            delta={
              run.championDeltaPct !== undefined ? formatDeltaPct(run.championDeltaPct) : undefined
            }
            deltaTone={deltaTone(run.championDeltaPct)}
            sub={`Champion ${champLabel} · ${chronologicalAttempts.length} ${chronologicalAttempts.length === 1 ? "attempt" : "attempts"}`}
          />
          <M.KpiCell
            label="Verdicts"
            value={`${promoted.length} promoted`}
            delta={held.length > 0 ? `· ${held.length} held` : undefined}
            deltaTone="needs"
            sub={`${chronologicalAttempts.length} total · ${invalidCount} invalid`}
          />
          <M.KpiCell label="Active Lanes" value={activeLanesVal} sub={activeLanesSub} />
          <M.KpiCell
            label="Noise & Breakers"
            value={infraStreak > 0 ? `${infraStreak}/3 infra` : "Healthy"}
            delta={infraStreak >= 2 ? "warning" : undefined}
            deltaTone={infraStreak >= 2 ? "wrong" : "none"}
            sub={`${infraStreak}/3 infra · ${invalidCount}/5 invalid`}
          />
        </M.KpiStrip>
      )}

      {view.loading && (
        <div className="p-6">
          <M.Loading what={`Loading run ${runId}`} />
        </div>
      )}
      {view.error && (
        <div className="p-6">
          <M.Failure said={view.error} again={() => void view.reload()} />
        </div>
      )}
      {actErr && (
        <div className="px-5 pt-3">
          <M.Wrong said={actErr} />
        </div>
      )}

      {!view.loading && !view.error && run && tab === "summary" && layoutDir === "A" && (
        <M.BesideHost panel={inspectorPanel}>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 md:p-5">
            {openNeeds.length > 0 && (
              <section
                aria-label="Needs you"
                className="divide-y overflow-hidden rounded-md border border-l-2 border-l-needs bg-background"
              >
                {openNeeds.map((need) => (
                  <article key={need.needId} className="flex flex-col gap-2 px-3.5 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-xs text-quiet">
                          <span className="font-semibold text-needs">{need.kind}</span> ·{" "}
                          {need.needId}
                        </div>
                        <div className="mt-0.5 text-sm font-semibold text-foreground">
                          {need.summary}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <M.Act
                          disabled={Boolean(busy)}
                          onClick={resolveNeed(need, "dismiss")}
                          className="h-7.5 px-2.5 text-xs"
                        >
                          Dismiss
                        </M.Act>
                        <M.Act
                          look="red"
                          disabled={Boolean(busy)}
                          onClick={resolveNeed(need, "decline")}
                          className="h-7.5 px-2.5 text-xs"
                        >
                          Decline
                        </M.Act>
                        <M.Act
                          look="main"
                          disabled={Boolean(busy)}
                          onClick={resolveNeed(need, "approve")}
                          className="h-7.5 px-2.5 text-xs"
                        >
                          Approve
                        </M.Act>
                      </div>
                    </div>
                    <M.TextInput
                      aria-label={`Optional note for ${need.needId}`}
                      placeholder="Optional decision note..."
                      value={needNotes[need.needId] ?? ""}
                      onChange={(e) =>
                        setNeedNotes((p) => ({ ...p, [need.needId]: e.target.value }))
                      }
                      className="h-8 max-w-none text-xs"
                    />
                  </article>
                ))}
              </section>
            )}

            <M.StepChart
              title={metricChartTitle}
              headline={chartHeadline}
              delta={chartDelta}
              deltaTone={deltaTone(run.championDeltaPct)}
              baseline={run.baselineMetric}
              unit={run.metricName}
              direction={run.metricDirection ?? "max"}
              points={chartPoints}
              selectedId={selectedAttempt?.attemptId}
              onSelect={selectAttemptForDiff}
            />

            <AttemptsGridCard
              attempts={attemptsNewestFirst}
              selectedAttemptId={selectedAttempt?.attemptId}
              championAttemptId={run.championAttemptId}
              onSelect={selectAttemptForDiff}
            />

            <button
              type="button"
              onClick={openSteerInspector}
              className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md border bg-sidebar px-3 py-2 text-left text-xs text-soft outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {run.directives && run.directives.length > 0 ? (
                <>
                  <span className="min-w-0 truncate">
                    <strong className="text-foreground">
                      Active directive
                      {run.directives.length > 1 ? ` (${run.directives.length})` : ""}:
                    </strong>{" "}
                    <span className="font-mono text-brand-accent">[{run.directives[0]?.kind}]</span>{" "}
                    {run.directives[0]?.instruction}
                  </span>
                  <span className="flex-none font-medium text-brand-accent">Edit rules →</span>
                </>
              ) : (
                <>
                  <span className="min-w-0 truncate">
                    No active steer directives — click Steer to guide the next attempt
                  </span>
                  <span className="flex-none font-medium text-brand-accent">Steer →</span>
                </>
              )}
            </button>
          </div>
        </M.BesideHost>
      )}

      {!view.loading && !view.error && run && tab === "summary" && layoutDir === "B" && (
        <M.BesideHost panel={inspectorPanel}>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-5">
              <div className="mx-auto flex max-w-[860px] flex-col gap-3.5">
                <div className="flex flex-wrap items-center gap-3 rounded-md border bg-sidebar px-3.5 py-2.5 text-xs">
                  {run.lanes && run.lanes.length > 0 ? (
                    run.lanes.map((lane) => (
                      <M.Status key={lane.laneId} tone={lane.activeJobId ? "working" : "none"}>
                        {lane.laneId} {lane.status}
                      </M.Status>
                    ))
                  ) : (
                    <M.Status tone={isBlocked ? "needs" : Api.runTone(run.status)}>
                      {isBlocked ? "Blocked" : capitalizeStatus(run.status)}
                    </M.Status>
                  )}
                  <span className="text-quiet">·</span>
                  <span className="font-mono text-quiet tabular-nums">
                    Breakers {infraStreak}/3 · {invalidCount}/5
                  </span>
                  <M.Act
                    onClick={() => setStreamChartOpen((v) => !v)}
                    className="ml-auto h-6.5 px-2 text-[11.5px]"
                  >
                    {streamChartOpen ? "Hide chart" : "Show chart"}
                  </M.Act>
                </div>

                {streamChartOpen && (
                  <M.StepChart
                    title={metricChartTitle}
                    headline={chartHeadline}
                    delta={chartDelta}
                    deltaTone={deltaTone(run.championDeltaPct)}
                    baseline={run.baselineMetric}
                    unit={run.metricName}
                    direction={run.metricDirection ?? "max"}
                    points={chartPoints}
                    selectedId={selectedAttempt?.attemptId}
                    onSelect={selectAttemptForDiff}
                    height={150}
                  />
                )}

                <div className="flex flex-wrap items-center gap-4 border-b">
                  {(
                    [
                      ["all", `All (${attemptsNewestFirst.length})`],
                      ["promoted", `Promoted (${promoted.length})`],
                      ["held", `Held (${held.length})`],
                      [
                        "running",
                        `Running (${attemptsNewestFirst.filter(isRunningAttempt).length})`,
                      ],
                      [
                        "invalid",
                        `Invalid (${attemptsNewestFirst.filter(isInvalidAttempt).length})`,
                      ],
                    ] as const
                  ).map(([id, label]) => {
                    const active = streamFilter === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setStreamFilter(id)}
                        className={`-mb-px cursor-pointer border-b-2 pb-2 text-xs outline-none transition-colors focus-visible:text-brand-accent ${
                          active
                            ? "border-brand-accent font-semibold text-foreground"
                            : "border-transparent font-medium text-quiet hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {!filteredStreamAttempts.length ? (
                  <div className="rounded-md border border-dashed px-4 py-8 text-center text-xs text-quiet">
                    No attempts match this stream filter.
                  </div>
                ) : (
                  filteredStreamAttempts.map((a) => {
                    const vis = attemptVisual(a, run.championAttemptId);
                    const open = Boolean(expandedStream[a.attemptId]);
                    const diffEntry = diffs[`${runId}:${a.attemptId}`];
                    const deltaNum = a.metricDelta ?? 0;
                    const barPct = Math.min(100, Math.max(8, Math.abs(deltaNum) * 4.5));
                    const barTone: M.Tone =
                      deltaNum > 0 ? "good" : deltaNum < 0 ? "wrong" : "working";
                    const canPromote =
                      !busy &&
                      !a.promoted &&
                      a.attemptId !== run.championAttemptId &&
                      !["held", "invalidated", "declined"].includes(a.status);

                    const togglePreview = () => {
                      const next = !open;
                      setExpandedStream((p) => ({ ...p, [a.attemptId]: next }));
                      if (next) loadDiff(a.attemptId);
                    };

                    return (
                      <article
                        key={a.attemptId}
                        className={`flex flex-col gap-2.5 rounded-md border bg-background p-3.5 ${
                          a.status === "held" ? "border-l-2 border-l-needs" : ""
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-[1_1_280px]">
                            <div className="mb-1 flex flex-wrap items-center gap-2 font-mono text-xs text-quiet">
                              <span className="tabular-nums">#{a.seq}</span>
                              <M.Status tone={vis.tone}>{vis.label}</M.Status>
                              <span>· {a.laneId}</span>
                              {a.createdAt && <span>· {Api.formatRelativeAge(a.createdAt)}</span>}
                            </div>
                            <button
                              type="button"
                              onClick={togglePreview}
                              className="cursor-pointer text-left text-sm font-semibold text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {a.summary || a.attemptId}
                            </button>
                          </div>

                          <div className="flex items-center gap-2.5">
                            {a.metricDelta !== undefined && (
                              <M.UtilBar
                                pct={barPct}
                                tone={barTone}
                                label={formatDeltaPct(a.metricDelta)}
                                widthClass="w-[76px]"
                              />
                            )}
                          </div>
                        </div>

                        {open &&
                          (diffEntry?.loading ? (
                            <M.Loading what="Loading diff preview" />
                          ) : diffEntry?.error ? (
                            <M.Wrong said={diffEntry.error} />
                          ) : (
                            <M.DiffView
                              title={diffEntry?.data?.files[0] ?? a.commitRef}
                              stats="Preview"
                              diff={diffEntry?.data?.diffText ?? ""}
                              maxHeight="max-h-56"
                              emptyText="No unified diff recorded for this attempt yet."
                            />
                          ))}

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={togglePreview}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1.5 py-1 text-xs font-medium text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {open ? (
                              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                            )}
                            <span>{open ? "Hide diff preview" : "Preview diff"}</span>
                          </button>

                          <div className="flex flex-wrap gap-1.5">
                            <M.Act
                              onClick={() => selectAttemptForDiff(a.attemptId)}
                              className="h-6.5 px-2 text-[11.5px]"
                            >
                              Inspect in drawer
                            </M.Act>
                            <M.Act
                              disabled={Boolean(busy)}
                              onClick={() => handleRejudge(a)}
                              className="h-6.5 px-2 text-[11.5px]"
                            >
                              Rejudge
                            </M.Act>
                            {canPromote && (
                              <M.Act
                                look="main"
                                onClick={() => handlePromote(a)}
                                className="h-6.5 px-2 text-[11.5px]"
                              >
                                Promote
                              </M.Act>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </div>

            <div className="flex-none border-t bg-sidebar px-4 py-2.5">
              <form
                onSubmit={handleStreamSteer}
                className="mx-auto flex max-w-[860px] flex-wrap items-center gap-2 sm:flex-nowrap"
              >
                <M.Select
                  aria-label="Stream steer target lane"
                  value={streamSteerLane}
                  onChange={(e) => setStreamSteerLane(e.target.value)}
                  className="w-36 flex-none [&_select]:h-8 [&_select]:text-xs"
                >
                  <P.NativeSelectOption value="">All lanes</P.NativeSelectOption>
                  {knownLanes.map((lane) => (
                    <P.NativeSelectOption key={lane} value={lane}>
                      {lane}
                    </P.NativeSelectOption>
                  ))}
                </M.Select>
                <M.TextInput
                  aria-label="Quick steering directive"
                  placeholder="Steer workers or add a rule (e.g., AVOID uncoalesced striding)..."
                  value={streamSteerText}
                  onChange={(e) => setStreamSteerText(e.target.value)}
                  className="h-8 min-w-0 max-w-none flex-1 text-xs"
                />
                <M.Act
                  look="main"
                  type="submit"
                  icon={SendIcon}
                  disabled={steerSending || !streamSteerText.trim()}
                  className="h-8 px-3 text-xs"
                >
                  {steerSending ? "Sending..." : "Steer"}
                </M.Act>
              </form>
            </div>
          </div>
        </M.BesideHost>
      )}

      {!view.loading && !view.error && run && tab === "live" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-[1040px] flex-col gap-4 px-5 py-5">
            <TraceFilterBar
              filters={traceFilters}
              activeFilter={traceFilter}
              onFilter={setTraceFilter}
              liveStatus={liveStatus}
            />

            <M.TraceList emptyText="Waiting for trace events from Control...">
              {filteredTrace.map((row) => (
                <M.TraceItem
                  key={row.id}
                  who={row.who}
                  title={row.title}
                  tone={row.tone}
                  meta={row.meta}
                  badge={row.badge}
                  body={row.body}
                />
              ))}
            </M.TraceList>

            <form
              onSubmit={handleTerminalSend}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-sidebar p-3"
            >
              <M.TextInput
                aria-label="Lane ID (optional)"
                placeholder="Lane ID (optional)"
                value={termLane}
                onChange={(e) => setTermLane(e.target.value)}
                className="h-8 w-40 text-xs"
              />
              <M.TextInput
                aria-label="Terminal input"
                placeholder="Send live terminal input to run..."
                value={termInput}
                onChange={(e) => setTermInput(e.target.value)}
                className="h-8 min-w-0 max-w-none flex-1 text-xs"
              />
              <M.Act
                look="main"
                type="submit"
                icon={SendIcon}
                disabled={termSending || !termInput.trim()}
                className="h-8 px-3 text-xs"
              >
                {termSending ? "Sending..." : "Send"}
              </M.Act>
            </form>
          </div>
        </div>
      )}

      {!view.loading && !view.error && run && tab === "attempts" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-[1040px] flex-col gap-4 px-5 py-5">
            <M.TextInput
              aria-label="Action reason or note"
              placeholder="Optional reason or note for rejudge / invalidate / promote..."
              value={attemptReason}
              onChange={(e) => setAttemptReason(e.target.value)}
              className="h-8.5 max-w-none text-xs"
            />

            <AttemptsGridCard
              title={`All attempts (${chronologicalAttempts.length})`}
              attempts={attemptsNewestFirst}
              selectedAttemptId={selectedAttempt?.attemptId}
              championAttemptId={run.championAttemptId}
              onSelect={(id) => {
                setSelectedAttemptId(id);
                loadDiff(id);
              }}
            />

            <section aria-label="Selected attempt diff" className="rounded-md border bg-card p-4">
              <AttemptDiffPanel
                attempt={selectedAttempt}
                run={run}
                diffEntry={selectedDiffEntry}
                busy={Boolean(busy)}
                onRejudge={(a) => handleRejudge(a, attemptReason)}
                onInvalidate={(a) => handleInvalidate(a, attemptReason)}
                onPromote={(a) => handlePromote(a, attemptReason)}
                maxHeight="max-h-[460px]"
              />
            </section>
          </div>
        </div>
      )}

      {!view.loading && !view.error && run && tab === "results" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-[1040px] flex-col gap-5 px-5 py-5">
            <M.StepChart
              title={metricChartTitle}
              headline={chartHeadline}
              delta={chartDelta}
              deltaTone={deltaTone(run.championDeltaPct)}
              baseline={run.baselineMetric}
              unit={run.metricName}
              direction={run.metricDirection ?? "max"}
              points={chartPoints}
              selectedId={selectedAttempt?.attemptId}
              onSelect={(id) => {
                setSelectedAttemptId(id);
                setTab("attempts");
                loadDiff(id);
              }}
            />

            <section aria-label="Champion and run facts" className="rounded-md border bg-card p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">
                Champion &amp; run details
              </h2>
              <M.Facts
                facts={[
                  { label: "Run ID", value: <M.CopyId id={run.runId} label="run ID" /> },
                  {
                    label: "Campaign ID",
                    value: <M.CopyId id={run.campaignId} label="campaign ID" />,
                  },
                  {
                    label: "Allocated compute",
                    value: allocated ? (
                      <span className="font-mono text-xs tabular-nums">{allocated}</span>
                    ) : (
                      "Auto (host proportional)"
                    ),
                  },
                  {
                    label: "Git sync",
                    value: (
                      <span className="font-mono text-xs">
                        {gitMode}
                        {run.gitBranch ? ` · ${run.gitBranch}` : ""}
                        {run.gitSync?.ref ? ` · ${run.gitSync.ref}` : ""}
                      </span>
                    ),
                  },
                  {
                    label: "Champion commit",
                    value: championAttempt ? (
                      <M.CopyId id={championAttempt.commitRef} label="champion commit ref" />
                    ) : (
                      "None yet"
                    ),
                  },
                  {
                    label: "Pull locally",
                    value: <M.CopyId id={`thermite pull ${runId}`} label="pull command" />,
                  },
                ]}
              />
            </section>

            {promoted.length > 0 && (
              <AttemptsGridCard
                title={`Promoted lineage (${promoted.length})`}
                hint="Select row to open diff in Attempts"
                attempts={[...promoted].reverse()}
                selectedAttemptId={selectedAttempt?.attemptId}
                championAttemptId={run.championAttemptId}
                onSelect={(id) => {
                  setSelectedAttemptId(id);
                  setTab("attempts");
                  loadDiff(id);
                }}
              />
            )}

            <M.Fold title="Run configuration">
              <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
                {JSON.stringify(run.config, null, 2)}
              </pre>
            </M.Fold>
          </div>
        </div>
      )}
    </M.Workbench>
  );
}
