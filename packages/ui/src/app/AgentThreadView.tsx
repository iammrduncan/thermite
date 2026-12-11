import {
  Markdown,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  type ToolLabelSpec,
  TraceSteps,
} from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowDownIcon,
  BookmarkCheckIcon,
  FileDiffIcon,
  FlaskConicalIcon,
  ListIcon,
  LoaderCircleIcon,
  SendIcon,
  TerminalIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SseStatus, ThreadNotice, ThreadTurn, TurnUsageTotals } from "./agentThreadReducer.ts";
import type * as Api from "./api.ts";
import { formatCostUsd, formatTokens } from "./ui.tsx";

export interface SavedScrollPosition {
  atBottom: boolean;
  scrollTop: number;
}

export interface AgentThreadViewProps {
  turns: readonly ThreadTurn[];
  laneLabel: string;
  runStatus?: Api.RunStatus;
  sseStatus: SseStatus;
  compact?: boolean;
  scrollKey: string;
  savedScroll?: SavedScrollPosition;
  onSaveScroll?: (key: string, pos: SavedScrollPosition) => void;
  onOpenDiff?: (attemptId: string) => void;
  runnerEvaluating?: boolean;
  onViewRunnerLogs?: () => void;
}

const WORKER_TOOL_LABELS: Readonly<Record<string, ToolLabelSpec>> = {
  checkpoint_wip: {
    icon: BookmarkCheckIcon,
    doing: "Checkpointing WIP",
    done: "checkpoint_wip",
    failed: "checkpoint_wip failed",
    gist: (input) => input?.summary,
  },
  run_experiment: {
    icon: FlaskConicalIcon,
    doing: "Previewing on worker device",
    done: "run_experiment",
    failed: "run_experiment failed",
    gist: (input) => {
      const target =
        typeof input?.goalId === "string" && input.goalId.trim()
          ? input.goalId.trim()
          : Array.isArray(input?.goalIds)
            ? input.goalIds.filter((g): g is string => typeof g === "string").join(", ")
            : typeof input?.ideaId === "string" && input.ideaId.trim()
              ? input.ideaId.trim()
              : "";
      const caseName =
        typeof input?.caseName === "string" && input.caseName.trim() ? input.caseName.trim() : "";
      const dev = typeof input?.device === "string" ? input.device : "";
      const subject = target && caseName ? `${target} · ${caseName}` : target || caseName;
      if (subject && dev) return `${subject} on ${dev}`;
      if (subject) return subject;
      if (typeof input?.summary === "string") return input.summary;
      return dev || undefined;
    },
  },
  submit_attempt: {
    icon: SendIcon,
    doing: "Submitting to Judge",
    done: "submit_attempt",
    failed: "submit_attempt · NOT_READY",
    gist: (input) =>
      typeof input?.summary === "string" && input.summary.trim()
        ? input.summary
        : typeof input?.goalId === "string" && input.goalId.trim()
          ? input.goalId
          : typeof input?.ideaId === "string" && input.ideaId.trim()
            ? input.ideaId
            : undefined,
  },
  discard_wip: {
    icon: ArchiveIcon,
    doing: "Shelving WIP dead-end",
    done: "discard_wip",
    failed: "discard_wip failed",
    gist: (input) => input?.reason,
  },
  escalate_blocker: {
    icon: AlertTriangleIcon,
    doing: "Escalating external blocker",
    done: "escalate_blocker",
    failed: "escalate_blocker failed",
    gist: (input) => input?.summary,
  },
  run_probe: {
    icon: TerminalIcon,
    doing: "Running walled worker probe",
    done: "run_probe",
    failed: "run_probe failed",
    gist: (input) => input?.command,
  },
  list_attempts: {
    icon: ListIcon,
    doing: "Listing attempts",
    done: "list_attempts",
    failed: "list_attempts failed",
    gist: (input) => (typeof input?.limit === "number" ? `last ${input.limit}` : undefined),
  },
};

function formatClock(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const d = new Date(atMs);
  if (Number.isNaN(d.getTime())) return "";
  return d.toTimeString().slice(0, 8);
}

function formatTurnUsage(usage: TurnUsageTotals): { label: string; tooltip: string } | null {
  const total = Math.max(0, usage.inputTokens) + Math.max(0, usage.outputTokens);
  if (usage.calls <= 0 && total <= 0) return null;
  const meanServerTps =
    usage.serverTpsCount && usage.serverTpsCount > 0 && usage.serverTpsSum
      ? usage.serverTpsSum / usage.serverTpsCount
      : null;
  const parts: string[] = [];
  if (total > 0) parts.push(`${formatTokens(total)} tok`);
  if (meanServerTps !== null) parts.push(`${Math.round(meanServerTps).toLocaleString()} tok/s`);
  if (usage.costUsd > 0) parts.push(formatCostUsd(usage.costUsd));
  const label = parts.join(" · ") || `${usage.calls} ${usage.calls === 1 ? "call" : "calls"}`;
  const tip = [
    `${Math.round(usage.inputTokens).toLocaleString()} in`,
    `${Math.round(usage.outputTokens).toLocaleString()} out`,
    ...(usage.cacheReadTokens > 0
      ? [`${Math.round(usage.cacheReadTokens).toLocaleString()} cached`]
      : []),
    ...(meanServerTps !== null
      ? [`${meanServerTps.toFixed(1)} tok/s server mean (${usage.serverTpsCount} measured)`]
      : []),
    `${usage.calls} ${usage.calls === 1 ? "call" : "calls"}`,
    ...(usage.costUsd > 0 ? [formatCostUsd(usage.costUsd)] : []),
  ].join(" · ");
  return { label, tooltip: tip };
}

function summarizeSessionServerSpeed(
  turns: readonly ThreadTurn[],
): { meanTps: number; requests: number } | null {
  let sum = 0;
  let count = 0;
  for (const t of turns) {
    const u = t.usage;
    if (u?.serverTpsCount && u.serverTpsCount > 0 && u.serverTpsSum) {
      sum += u.serverTpsSum;
      count += u.serverTpsCount;
    }
  }
  if (count <= 0) return null;
  const meanTps = sum / count;
  return Number.isFinite(meanTps) && meanTps > 0 ? { meanTps, requests: count } : null;
}

function deliveryVisual(delivery: ThreadTurn["delivery"]): {
  label: string;
  tone: M.Tone;
  cls: string;
} | null {
  if (delivery === "live") {
    return {
      label: "Live",
      tone: "good",
      cls: "border-good-edge text-good",
    };
  }
  if (delivery === "queued") {
    return {
      label: "Queued",
      tone: "needs",
      cls: "border-needs-edge text-needs",
    };
  }
  if (delivery === "rule") {
    return {
      label: "Saved rule",
      tone: "working",
      cls: "border-working-edge text-working",
    };
  }
  return null;
}

function NoticeRow({
  notice,
  onOpenDiff,
}: {
  notice: ThreadNotice;
  onOpenDiff?: (attemptId: string) => void;
}) {
  const isWait = notice.kind === "provider_wait";
  const isError = notice.kind === "error" || notice.tone === "wrong";
  const isCompacted = notice.kind === "compacted";
  const untilLabel = notice.untilIso ? formatClock(Date.parse(notice.untilIso)) : "";

  const dotTone: M.Tone | null = isWait ? "needs" : isError ? "wrong" : null;
  const cls = isWait
    ? "border-needs-edge bg-needs-card text-needs"
    : isError
      ? "border-wrong-edge bg-wrong-tint text-wrong"
      : isCompacted
        ? "bg-sidebar text-quiet"
        : "bg-sidebar text-soft";

  return (
    <div
      role={isError ? "alert" : isWait ? "status" : undefined}
      data-notice-kind={notice.kind}
      className={`flex flex-wrap items-center justify-between gap-2 rounded-sm border px-2.5 py-1.5 text-xs ${cls}`}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2 break-words">
        {dotTone && <M.Dot tone={dotTone} className="size-1.5 shrink-0" />}
        <span className="min-w-0 flex-1 break-words">
          {notice.text}
          {isWait && untilLabel ? (
            <span className="ml-1.5 font-mono text-[11px] tabular-nums opacity-85">
              (until {untilLabel})
            </span>
          ) : null}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums opacity-80">
        {notice.attemptId && onOpenDiff && (
          <button
            type="button"
            onClick={() => onOpenDiff(notice.attemptId as string)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-sm font-sans text-xs font-semibold text-brand-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            Diff
          </button>
        )}
        <span>{formatClock(notice.atMs)}</span>
      </span>
    </div>
  );
}

function OperatorSteerBlock({ turn }: { turn: ThreadTurn }) {
  const badge = deliveryVisual(turn.delivery);
  return (
    <article
      data-message-id={turn.id}
      data-turn-kind="operator"
      className="my-1.5 flex flex-col gap-1.5 rounded-md border bg-sidebar px-3 py-2"
    >
      <div className="flex items-start gap-2 text-[13.5px] leading-snug text-foreground">
        <span aria-hidden="true" className="select-none font-mono font-semibold text-brand-accent">
          &gt;
        </span>
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{turn.text}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-4 text-[11.5px] text-quiet">
        <span className="font-mono">{turn.laneId || "All lanes"}</span>
        {badge && (
          <span
            data-testid="operator-delivery-badge"
            className={`inline-flex h-4.5 items-center gap-1 rounded-sm border bg-background px-1.5 font-mono text-[10.5px] font-semibold ${badge.cls}`}
          >
            <M.Dot tone={badge.tone} className="size-1.5" />
            {badge.label}
          </span>
        )}
        <span className="ml-auto font-mono text-[11px] tabular-nums">
          {formatClock(turn.startedAtMs)}
        </span>
      </div>
    </article>
  );
}

function MilestoneRow({
  turn,
  onOpenDiff,
}: {
  turn: ThreadTurn;
  onOpenDiff?: (attemptId: string) => void;
}) {
  const diffBtn =
    turn.attemptId && onOpenDiff ? (
      <button
        type="button"
        onClick={() => onOpenDiff(turn.attemptId as string)}
        className="inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-sm border border-edge bg-background px-1.5 font-sans text-[11px] font-semibold text-brand-accent outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
      >
        <FileDiffIcon className="size-3" aria-hidden="true" />
        Diff
      </button>
    ) : undefined;

  return (
    <M.TraceItem
      who={turn.actor}
      title={turn.text}
      tone={turn.tone ?? "none"}
      badge={turn.badge}
      meta={formatClock(turn.startedAtMs)}
      body={turn.body}
      action={diffBtn}
      data-message-id={turn.id}
      data-testid="milestone-row"
      className="border-b last:border-b-0"
    />
  );
}

function AgentTurnBlock({
  turn,
  onOpenDiff,
}: {
  turn: ThreadTurn;
  onOpenDiff?: (attemptId: string) => void;
}) {
  const isStreaming = turn.status === "streaming";
  const usageInfo = turn.usage ? formatTurnUsage(turn.usage) : null;
  const modelLabel = turn.usage?.modelId
    ? `${turn.usage.modelId}${turn.usage.effort ? ` · ${turn.usage.effort}` : ""}`
    : "";

  return (
    <article
      data-message-id={turn.id}
      data-turn-kind="agent"
      data-turn-status={turn.status}
      className="flex flex-col gap-2 border-b py-3 first:pt-1 last:border-b-0"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-quiet">
        <span className="font-mono font-semibold text-foreground">{turn.actor}</span>
        {modelLabel && <span className="font-mono text-[11.5px] text-quiet">{modelLabel}</span>}
        {turn.badge && (
          <span className="rounded-sm border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] text-soft">
            {turn.badge}
          </span>
        )}
        {isStreaming && (
          <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-working">
            <M.Dot tone="working" className="size-1.5" />
            Streaming
          </span>
        )}
        {turn.status === "waiting" && (
          <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-needs">
            <M.Dot tone="needs" className="size-1.5" />
            Waiting
          </span>
        )}
        {(turn.status === "cancelled" || turn.status === "interrupted") && (
          <span className="rounded-sm border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] text-quiet">
            {turn.status === "cancelled" ? "Cancelled" : "Interrupted"}
          </span>
        )}
        {turn.status === "error" && (
          <span className="rounded-sm border border-wrong-edge bg-wrong-tint px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-wrong">
            Error
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums text-quiet">
          {usageInfo && <span title={usageInfo.tooltip}>{usageInfo.label}</span>}
          <span>{formatClock(turn.startedAtMs)}</span>
          {turn.attemptId && onOpenDiff && (
            <button
              type="button"
              onClick={() => onOpenDiff(turn.attemptId as string)}
              className="inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-sm border border-edge bg-background px-1.5 font-sans text-[11px] font-semibold text-brand-accent outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
            >
              <FileDiffIcon className="size-3" aria-hidden="true" />
              Diff
            </button>
          )}
        </div>
      </header>

      {turn.steps.length > 0 && (
        <TraceSteps steps={turn.steps} working={isStreaming} toolLabels={WORKER_TOOL_LABELS} />
      )}

      {isStreaming && !turn.text && turn.steps.length === 0 && (
        <div className="inline-flex items-center gap-2 py-0.5 text-xs text-quiet">
          <LoaderCircleIcon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          <span>Thinking…</span>
        </div>
      )}

      {turn.text && (
        <div className="min-w-0 text-[13.5px] leading-relaxed text-foreground">
          <Markdown
            mode={isStreaming ? "streaming" : "static"}
            parseIncompleteMarkdown={isStreaming}
            isAnimating={isStreaming}
            className="min-w-0 break-words"
          >
            {turn.text}
          </Markdown>
        </div>
      )}

      {turn.notices.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {turn.notices.map((notice) => (
            <NoticeRow key={notice.id} notice={notice} onOpenDiff={onOpenDiff} />
          ))}
        </div>
      )}

      {turn.error && (
        <M.Callout tone="wrong" className="px-2.5 py-1.5">
          <span className="text-xs text-wrong">{turn.error}</span>
        </M.Callout>
      )}
    </article>
  );
}

function emptyMessageFor(
  laneLabel: string,
  runStatus: Api.RunStatus | undefined,
  sseStatus: SseStatus,
): { title: string; detail: string } {
  if (runStatus === "completed" || runStatus === "closed") {
    return {
      title: `No recorded turns for ${laneLabel}`,
      detail: `This run is ${runStatus}. Switch lanes above or open Events view to inspect persisted milestones.`,
    };
  }
  if (runStatus === "paused") {
    return {
      title: `Run is paused — no active turn on ${laneLabel}`,
      detail:
        "Resume the run to continue, or send a steer below to queue guidance for the next turn.",
    };
  }
  if (sseStatus === "error") {
    return {
      title: "Reconnecting to live stream…",
      detail: "Control will replay recent buffered turns as soon as the SSE stream reconnects.",
    };
  }
  return {
    title: `Waiting for ${laneLabel} to start a turn`,
    detail:
      "Agent thoughts, tool calls, and streaming output will appear here as soon as Control dispatches work.",
  };
}

export function AgentThreadView({
  turns,
  laneLabel,
  runStatus,
  sseStatus,
  compact = false,
  scrollKey,
  savedScroll,
  onSaveScroll,
  onOpenDiff,
  runnerEvaluating = false,
  onViewRunnerLogs,
}: AgentThreadViewProps) {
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
    if (!el || !onSaveScroll) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
    onSaveScroll(scrollKey, { atBottom, scrollTop: el.scrollTop });
  }, [onSaveScroll, scrollKey]);

  const empty = emptyMessageFor(laneLabel, runStatus, sseStatus);
  const showDisconnected =
    sseStatus === "error" && runStatus !== "completed" && runStatus !== "closed";
  const hasStreamingTurn = turns.some((t) => t.status === "streaming");
  const showRunnerEvaluatingCue = Boolean(
    runnerEvaluating && !hasStreamingTurn && onViewRunnerLogs,
  );
  const sessionServerSpeed = summarizeSessionServerSpeed(turns);

  return (
    <div
      data-testid="agent-thread-view"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {showDisconnected && (
        <div
          role="status"
          className="shrink-0 border-b border-wrong-edge bg-wrong-tint px-3 py-1.5 text-xs text-wrong md:px-4"
        >
          <div className="mx-auto flex w-full max-w-4xl items-center gap-2">
            <M.Dot tone="wrong" className="size-1.5 shrink-0" />
            <span>
              Live stream disconnected — reconnecting automatically and restoring buffered turns.
            </span>
          </div>
        </div>
      )}

      {sessionServerSpeed && (
        <div
          data-testid="session-server-speed"
          role="status"
          title="Mean of per-request completion tokens divided by provider-reported server completion time. Requests without server timing are excluded."
          className="shrink-0 border-b bg-surface-header px-3 py-1.5 text-[11px] text-soft md:px-4"
        >
          <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-mono tabular-nums">
            <span className="text-quiet">Server generation speed</span>
            <span>
              <strong className="font-semibold text-brand-accent">
                {sessionServerSpeed.meanTps.toFixed(1)} tok/s
              </strong>{" "}
              mean · {sessionServerSpeed.requests} measured
            </span>
          </div>
        </div>
      )}

      <MessageScrollerProvider
        key={scrollKey}
        autoScroll={true}
        defaultScrollPosition={initialScrollPos}
        scrollEdgeThreshold={32}
      >
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport
            ref={viewportRef}
            aria-label={`${laneLabel} agent stream`}
            onScroll={handleScroll}
          >
            <MessageScrollerContent
              className={`mx-auto flex w-full max-w-4xl flex-col gap-0 pb-10 ${
                compact ? "px-2.5 pt-2.5" : "px-3 pt-3.5 md:px-4"
              }`}
            >
              {turns.length === 0 ? (
                <div className="my-6 rounded-md border bg-sidebar px-4 py-5 text-left">
                  <div className="text-[13px] font-semibold text-foreground">{empty.title}</div>
                  <p className="mt-1 text-xs leading-relaxed text-quiet">{empty.detail}</p>
                </div>
              ) : (
                turns.map((turn) =>
                  turn.kind === "operator" ? (
                    <OperatorSteerBlock key={turn.id} turn={turn} />
                  ) : turn.kind === "milestone" ? (
                    <MilestoneRow key={turn.id} turn={turn} onOpenDiff={onOpenDiff} />
                  ) : (
                    <AgentTurnBlock key={turn.id} turn={turn} onOpenDiff={onOpenDiff} />
                  ),
                )
              )}

              {showRunnerEvaluatingCue && onViewRunnerLogs && (
                <div
                  data-testid="agent-runner-evaluating-cue"
                  className="mt-2 flex flex-wrap items-center gap-1.5 border-t pt-2.5 text-xs text-quiet"
                >
                  <M.Dot tone="working" className="size-1.5 shrink-0" />
                  <span>Evaluating on runner —</span>
                  <button
                    type="button"
                    data-testid="agent-view-runner-logs-btn"
                    onClick={onViewRunnerLogs}
                    className="cursor-pointer font-medium text-brand-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    view runner logs in Events
                  </button>
                </div>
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
