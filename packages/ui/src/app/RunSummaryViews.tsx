import { Markdown } from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type {
  GoalFrontierStageOut,
  GoalProgress,
  GoalProgressStatus,
  ResearchProgress,
} from "@thermite/core/api";
import type { ThermiteClient } from "@thermite/core/client";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FileTextIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type * as Api from "./api.ts";
import { type PluginRunSlotContext, registerSlot } from "./plugin-bridge.ts";
import {
  deltaTone,
  formatDeltaPct,
  formatMetricValue,
  formatNumber,
  formatRunMode,
} from "./ui.tsx";

const CERT: Record<string, number> = { low: 1, medium: 2, high: 3, verified: 4 };
export const GOAL_ST: Record<
  GoalProgressStatus,
  readonly [M.Tone, string, string, string, string]
> = {
  met: ["good", "Met", "Passed", "Passed", "text-good"],
  carried_forward: ["good", "Carried forward", "Frontier", "Carried forward", "text-good"],
  failing: ["wrong", "Failing", "Failed", "Failing", "text-wrong"],
  blocked_by_build: ["wrong", "Blocked by build", "—", "Blocked by build", "text-wrong"],
  building: ["working", "Building", "Building…", "Building", "text-working"],
  checking: ["working", "Checking", "Checking…", "Checking", "text-working"],
  measuring: ["working", "Measuring", "Running…", "Running", "text-foreground"],
  skipped: ["none", "Skipped", "—", "Skipped", "text-quiet"],
  pending_validation: ["needs", "Review", "Passed", "Review", "text-foreground"],
  unmeasured: ["none", "Pending", "Not run", "—", "text-quiet"],
};
const FRONTIER_STAGE_LABEL: Record<GoalFrontierStageOut, string> = {
  build_fail: "Build failed",
  build_ok_check_fail: "Build passed",
  check_ok_partial_goals: "Partial goals",
  all_det_pass: "All checks passed",
  pass: "Passed",
};
export function formatGoalFrontierStage(stage?: GoalFrontierStageOut): string | undefined {
  return stage ? FRONTIER_STAGE_LABEL[stage] : undefined;
}
const NON_NUMERIC_GOAL_STATUS = new Set<GoalProgressStatus>([
  "unmeasured",
  "blocked_by_build",
  "skipped",
  "building",
  "checking",
]);
const isGoalMetStatus = (status: GoalProgressStatus) =>
  status === "met" || status === "carried_forward";
const SRC_ST = {
  archived: ["good", "Archived"],
  blocked: ["wrong", "Blocked"],
  queued: ["none", "Queued"],
} as const;
const ITEM_TONE = {
  met: "good",
  failing: "wrong",
  running: "working",
  info: "needs",
  pending: "none",
} as const;
const ACTIVE_ST = new Set(["submitted", "running", "measuring", "judging"]);
const PANEL = "overflow-hidden rounded-md border bg-card";
const G_GOAL = "sm:grid sm:grid-cols-[136px_minmax(0,1.25fr)_136px_132px_44px] sm:gap-2.5";
const G_HYP = "sm:grid sm:grid-cols-[100px_minmax(0,1fr)_120px_68px] sm:gap-2.5";
const G_SRC = "sm:grid sm:grid-cols-[minmax(0,1.5fr)_92px_84px_104px] sm:gap-2.5";
const ROW = "flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3.5 py-2.5 text-xs";
const MAIN = "order-first flex min-w-0 basis-full flex-col gap-0.5 sm:order-none sm:basis-auto";
const MONO = "font-mono text-[11.5px] tabular-nums";
const QUIET = "font-mono text-[11px] text-quiet";
const HEAD_CLS =
  "hidden items-center border-b bg-surface-header px-3.5 py-2 text-[11.5px] font-semibold text-quiet";
const CLOSE_CLS =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-chosen hover:text-foreground";

const passGuard = (v: number, op: Api.GuardOp, t: number) =>
  op === "<" ? v < t : op === "<=" ? v <= t : op === ">" ? v > t : op === ">=" ? v >= t : v === t;

function buildPoints(atts: readonly (Api.AttemptSummary & { seq: number })[], champId?: string) {
  const out: M.StepChartPoint[] = [];
  for (const a of atts) {
    const value = a.candidatePrimary ?? a.baselinePrimary;
    if (value === undefined || !Number.isFinite(value)) continue;
    const isRegressed = a.verdictOutcome === "regress" || (a.metricDelta ?? 0) < 0;
    let status: M.StepChartStatus = isRegressed ? "regressed" : "neutral";
    if (a.attemptId === champId || a.promoted || a.status === "promoted") status = "promoted";
    else if (a.status === "held") status = "held";
    else if (a.status === "invalidated" || a.verdictOutcome === "invalid") status = "invalid";
    else if (ACTIVE_ST.has(a.status)) status = "running";
    const base = a.status === "held" ? `#${a.seq} hold` : `#${a.seq}`;
    const label = a.model?.modelId ? `${base} · ${a.model.modelId}` : base;
    out.push({ id: a.attemptId, seq: a.seq, label, value, status });
  }
  return out;
}

export function goalDist(g: GoalProgress): { pct?: number; text: string } {
  if (
    g.actual === undefined ||
    g.target === undefined ||
    !g.op ||
    NON_NUMERIC_GOAL_STATUS.has(g.status)
  ) {
    const detail = g.detail?.trim();
    return { text: detail || GOAL_ST[g.status][3] };
  }
  const [diff, met, max] = [
    g.actual - g.target,
    passGuard(g.actual, g.op, g.target),
    g.op === "<=" || g.op === "<",
  ];
  const abs = formatNumber(Math.abs(diff));
  if (g.op === "==")
    return {
      pct: met ? 100 : 35,
      text: met ? "Exact" : `${diff > 0 ? "+" : ""}${formatNumber(diff)}`,
    };
  const r = max
    ? g.actual > 0 && g.target > 0
      ? (g.target / g.actual) * 100
      : 50
    : g.target > 0
      ? (g.actual / g.target) * 100
      : 50;
  const text = met
    ? diff === 0
      ? "Exact"
      : max
        ? `-${abs} under`
        : `+${abs} over`
    : max
      ? `+${abs} over`
      : `-${abs} short`;
  return { pct: met ? 100 : Math.min(99, Math.max(max ? 5 : 0, Math.round(r))), text };
}

type HeroProps = { k: string; h: ReactNode; m?: ReactNode; s?: string; a?: ReactNode };
const Hero = ({ k, h, m, s, a }: HeroProps) => (
  <div className="flex flex-wrap items-start justify-between gap-3 border-b bg-card px-4 py-3">
    <div className="min-w-0 flex-1">
      <div className="text-xs text-quiet">{k}</div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <strong className="text-[20px] font-semibold tracking-tight text-foreground tabular-nums">
          {h}
        </strong>
        {m}
      </div>
      {s && <p className="mt-1 max-w-[72ch] text-xs text-soft">{s}</p>}
    </div>
    {a}
  </div>
);

type CellProps = {
  lead?: string;
  t: string;
  sub?: string;
  detail?: string;
  err?: string;
  mono?: boolean;
};
const Cell = ({ lead, t, sub, detail, err, mono }: CellProps) => (
  <span className={MAIN}>
    <span
      className={`truncate font-semibold text-foreground ${mono ? "font-mono text-[13px]" : ""}`}
      title={t}
    >
      {lead && <span className="font-mono font-normal text-quiet">{lead} · </span>}
      {t}
    </span>
    {sub && (
      <span className={`truncate text-[11.5px] text-quiet ${mono ? "font-mono" : ""}`} title={sub}>
        {sub}
      </span>
    )}
    {detail && (
      <span
        className={`whitespace-pre-wrap break-words text-[11px] leading-snug text-soft ${mono ? "font-mono" : ""}`}
      >
        {detail}
      </span>
    )}
    {err && (
      <span
        className={`whitespace-pre-wrap break-words text-[11px] leading-snug text-wrong ${mono ? "font-mono" : ""}`}
      >
        {err}
      </span>
    )}
  </span>
);

type LRow = { key: string; cells: ReactNode; selected?: boolean; onClick?: () => void };
const Ledger = (p: {
  g: string;
  heads: readonly string[];
  empty: string;
  rows: readonly LRow[];
}) =>
  !p.rows.length ? (
    <div className="px-4 py-5 text-center text-xs text-quiet">{p.empty}</div>
  ) : (
    <>
      <div className={`${HEAD_CLS} ${p.g}`}>
        {p.heads.map((h) => (
          <span key={h} className={h[0] === ">" ? "text-right" : undefined}>
            {h[0] === ">" ? h.slice(1) : h}
          </span>
        ))}
      </div>
      <div className="divide-y">
        {p.rows.map((r) => (
          <M.HairlineRow
            key={r.key}
            selected={r.selected}
            onClick={r.onClick}
            className={`${ROW} ${p.g}`}
          >
            {r.cells}
          </M.HairlineRow>
        ))}
      </div>
    </>
  );

function CertaintyBars({ c, tone }: { c?: string; tone: M.Tone }) {
  const rank = c ? (CERT[c.toLowerCase()] ?? 0) : 0;
  const bar = M.toneBar[tone === "none" ? "working" : tone];
  return (
    <span
      role="img"
      aria-label={`Certainty ${c || "unmeasured"} (${rank} of 4)`}
      className="inline-flex items-center gap-1.5"
    >
      <span className="inline-flex gap-0.5" aria-hidden="true">
        {[1, 2, 3, 4].map((i) => (
          <span key={i} className={`size-[7px] rounded-[1.5px] ${i <= rank ? bar : "bg-muted"}`} />
        ))}
      </span>
      <span className={`${MONO} text-soft`}>{c || "unmeasured"}</span>
    </span>
  );
}

function hasLaneLabBenchData(lanes?: readonly Api.RunLaneDetail[]): boolean {
  if (!lanes || lanes.length === 0) return false;
  return lanes.some(
    (l) =>
      Boolean(l.workingPhase) ||
      Boolean(l.activeGoalId) ||
      Boolean(l.activeIdeaId) ||
      Boolean(l.lastPreview) ||
      l.wipTurns !== undefined ||
      l.shelvedCount !== undefined ||
      Boolean(l.recentShelved?.length) ||
      Boolean(l.blockedReason),
  );
}

function extractJudgeDeviceLabel(assignedDeviceLabel?: string): string | undefined {
  if (!assignedDeviceLabel) return undefined;
  const judgeMatch = /([a-z0-9_.:-]+)\s*\(\s*judge\s*\)/i.exec(assignedDeviceLabel);
  return judgeMatch?.[1];
}

function shortMetricUnit(metricName?: string): string | undefined {
  if (!metricName) return undefined;
  if (metricName.endsWith("_ms") || metricName === "ms") return "ms";
  if (metricName.endsWith("_us")) return "us";
  if (metricName.endsWith("_s")) return "s";
  return metricName;
}

function formatPreviewChecks(
  preview: Api.LaneLastPreview,
  activeGoalId: string | undefined,
  mode: "goal" | "hill_climb",
): {
  buildOk: boolean;
  checkOk: boolean;
  targetGoalId?: string;
  targetGoalOk: boolean;
  passed: number;
  total: number;
} {
  const buildOk = preview.buildPassed !== false;
  const checkOk = preview.checkPassed !== false;
  const targetGoalId =
    mode === "goal"
      ? (preview.targetGoalId ??
        activeGoalId ??
        preview.failedGoalIds?.[0] ??
        preview.passedGoalIds?.[0])
      : undefined;
  const targetGoalOk = targetGoalId
    ? preview.failedGoalIds?.includes(targetGoalId)
      ? false
      : preview.passedGoalIds?.includes(targetGoalId)
        ? true
        : preview.outcome === "ok"
    : preview.outcome === "ok";
  let passed = 0;
  let total = 0;
  if (preview.checksPassed !== undefined && preview.checksTotal !== undefined) {
    passed = preview.checksPassed;
    total = preview.checksTotal;
  } else {
    if (preview.buildPassed !== undefined) {
      total += 1;
      if (preview.buildPassed) passed += 1;
    }
    if (preview.checkPassed !== undefined) {
      total += 1;
      if (preview.checkPassed) passed += 1;
    }
    if (targetGoalId) {
      total += 1;
      if (targetGoalOk) passed += 1;
    }
  }
  return { buildOk, checkOk, targetGoalId, targetGoalOk, passed, total };
}

function formatWorkerDelta(
  relativeDeltaPct: number | undefined,
  metricDirection: Api.MetricDirection | undefined,
): { text: string; toneClass: string } | null {
  if (relativeDeltaPct === undefined || !Number.isFinite(relativeDeltaPct)) return null;
  const displayPct = metricDirection === "min" ? -relativeDeltaPct : relativeDeltaPct;
  const text = `${displayPct > 0 ? "+" : ""}${displayPct.toFixed(1)}%`;
  const toneClass =
    relativeDeltaPct > 0 ? "text-good" : relativeDeltaPct === 0 ? "text-soft" : "text-wrong";
  return { text, toneClass };
}

function describeLaneStage(
  lane: Api.RunLaneDetail,
  fallbackJudgeLabel?: string,
): readonly [M.Tone, string, string] {
  const workerDev = lane.workerDeviceLabel ?? lane.lastPreview?.deviceLabel;
  const judgeDev = lane.judgeDeviceLabel ?? lane.lastPreview?.judgeLabel ?? fallbackJudgeLabel;
  switch (lane.workingPhase) {
    case "working":
      return ["working", workerDev ? `Working on ${workerDev}` : "Working", "text-working"];
    case "previewing":
      return ["working", workerDev ? `Previewing on ${workerDev}` : "Previewing", "text-working"];
    case "ready":
      return ["good", judgeDev ? `Ready to submit → ${judgeDev}` : "Ready to submit", "text-good"];
    case "awaiting_verdict":
      return ["working", judgeDev ? `Judging on ${judgeDev}` : "Awaiting verdict", "text-working"];
    case "blocked":
      return ["needs", "Blocked", "text-needs"];
    default:
      return ["none", lane.status === "paused" ? "Paused" : "Idle", "text-quiet"];
  }
}

function formatWipMeta(lane: Api.RunLaneDetail): string {
  const parts: string[] = [];
  if (lane.wipTurns !== undefined) {
    parts.push(`${lane.wipTurns} WIP ${lane.wipTurns === 1 ? "checkpoint" : "checkpoints"}`);
  }
  if (lane.shelvedCount !== undefined) {
    parts.push(`${lane.shelvedCount} shelved`);
  }
  return parts.join(" · ");
}

function WorkerPreviewSummaryLine({
  lane,
  preview,
  mode,
  metricName,
  metricDirection,
  judgeDeviceLabel,
}: {
  lane: Api.RunLaneDetail;
  preview: Api.LaneLastPreview;
  mode: "goal" | "hill_climb";
  metricName?: string;
  metricDirection?: Api.MetricDirection;
  judgeDeviceLabel?: string;
}) {
  const checks = formatPreviewChecks(preview, lane.activeGoalId, mode);
  const matchesWorktree =
    preview.matchesWorktree ?? (!lane.wipTreeHash || lane.wipTreeHash === preview.treeHash);
  const allChecksOk =
    checks.buildOk &&
    checks.checkOk &&
    preview.guardsOk !== false &&
    (mode !== "goal" || checks.targetGoalOk);
  const treeShort = preview.treeHash.slice(0, 7);
  const unit = preview.metricUnit ?? shortMetricUnit(metricName);
  const effectiveDirection = preview.metricDirection ?? metricDirection;
  const delta = formatWorkerDelta(preview.relativeDeltaPct, effectiveDirection);
  const effectiveJudgeLabel = preview.judgeLabel ?? lane.judgeDeviceLabel ?? judgeDeviceLabel;
  const judgeUntouched =
    preview.judgeUntouched ??
    !(
      (lane.workingPhase === "ready" || lane.workingPhase === "awaiting_verdict") &&
      matchesWorktree &&
      allChecksOk
    );
  const submittingToJudge = !judgeUntouched && matchesWorktree && allChecksOk;

  return (
    <div
      data-testid="lane-preview-gate-line"
      className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3 font-mono text-[11.5px] leading-snug tabular-nums"
    >
      {mode === "hill_climb" &&
        preview.baselinePrimary !== undefined &&
        preview.primary !== undefined && (
          <>
            <span className="text-soft">{formatMetricValue(preview.baselinePrimary, unit)}</span>
            <span aria-hidden="true" className="text-quiet">
              →
            </span>
            <span className="font-semibold text-foreground">
              {formatMetricValue(preview.primary, unit)}
            </span>
            {delta && <span className={`font-semibold ${delta.toneClass}`}>({delta.text})</span>}
            <span aria-hidden="true" className="text-quiet">
              ·
            </span>
          </>
        )}
      <span className={checks.buildOk ? "text-good" : "text-wrong"}>
        build {checks.buildOk ? "✓" : "✗"}
      </span>
      <span aria-hidden="true" className="text-quiet">
        ·
      </span>
      <span className={checks.checkOk ? "text-good" : "text-wrong"}>
        check {checks.checkOk ? "✓" : "✗"}
      </span>
      {mode === "goal" && checks.targetGoalId && (
        <>
          <span aria-hidden="true" className="text-quiet">
            ·
          </span>
          <span className={checks.targetGoalOk ? "text-good" : "text-wrong"}>
            {checks.targetGoalId} {checks.targetGoalOk ? "✓" : "✗"}
          </span>
        </>
      )}
      {mode === "goal" && checks.total > 0 && (
        <span className="text-quiet">
          ({checks.passed}/{checks.total} checks)
        </span>
      )}
      <span aria-hidden="true" className="text-quiet">
        ·
      </span>
      <span className={matchesWorktree && allChecksOk ? "text-good" : "text-quiet"}>
        tree {treeShort}
        {matchesWorktree ? (allChecksOk ? " verified" : "") : " stale"}
      </span>
      {submittingToJudge ? (
        <span className="font-medium text-foreground">
          → submitting to Judge{effectiveJudgeLabel ? ` ${effectiveJudgeLabel}` : ""}
        </span>
      ) : (
        <span className="text-quiet">— Judge untouched</span>
      )}
    </div>
  );
}

function ActiveLanesLabStrip({ run, mode }: { run: Api.RunDetail; mode: "goal" | "hill_climb" }) {
  const lanes = run.lanes;
  if (!hasLaneLabBenchData(lanes)) return null;
  const activeLanes = (lanes ?? []).filter(
    (l) =>
      Boolean(l.workingPhase) ||
      Boolean(l.activeGoalId) ||
      Boolean(l.activeIdeaId) ||
      Boolean(l.lastPreview) ||
      l.wipTurns !== undefined ||
      l.shelvedCount !== undefined ||
      Boolean(l.recentShelved?.length) ||
      Boolean(l.blockedReason),
  );
  if (activeLanes.length === 0) return null;

  const judgeDeviceLabel = extractJudgeDeviceLabel(run.assignedDeviceLabel);
  const unit = shortMetricUnit(run.metricName);
  const shelvedEntries = activeLanes.flatMap((l) =>
    (l.recentShelved ?? []).map((item) => ({ laneId: l.laneId, item })),
  );

  return (
    <div
      data-testid={mode === "goal" ? "goal-lanes-lab-strip" : "hill-lab-bench-strip"}
      className={
        mode === "goal"
          ? "divide-y border-b bg-sidebar/40 text-xs"
          : "divide-y border-t bg-surface-header/50 text-xs"
      }
    >
      {activeLanes.map((lane) => {
        const [tone, stageLabel, stageInk] = describeLaneStage(lane, judgeDeviceLabel);
        const wipMeta = formatWipMeta(lane);
        return (
          <div
            key={lane.laneId}
            data-testid={`lane-lab-row-${lane.laneId}`}
            className="px-4 py-2.5"
          >
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <M.Dot tone={tone} className="size-1.5 shrink-0" />
                {mode === "hill_climb" && (
                  <span className="font-semibold text-foreground">Lab bench</span>
                )}
                <strong className="font-mono text-xs font-semibold text-foreground">
                  {lane.laneId}
                </strong>
                <span className={`font-medium ${stageInk}`}>{stageLabel}</span>
                {mode === "goal" && lane.activeGoalId && (
                  <>
                    <span aria-hidden="true" className="text-quiet">
                      ·
                    </span>
                    <span className="font-mono text-[11.5px] text-soft">
                      focus:{" "}
                      <strong className="font-semibold text-foreground">{lane.activeGoalId}</strong>
                    </span>
                  </>
                )}
              </div>
              {wipMeta && (
                <span
                  data-testid={`lane-wip-meta-${lane.laneId}`}
                  className="font-mono text-[11px] text-quiet tabular-nums"
                >
                  {wipMeta}
                </span>
              )}
            </div>
            {lane.workingPhase === "blocked" ? (
              <div className="mt-1 break-words pl-3 font-mono text-[11.5px] text-needs">
                {lane.blockedReason ??
                  `Blocked${lane.activeGoalId ? ` on ${lane.activeGoalId}` : ""} · 0 Judge jobs wasted — awaiting operator decision above`}
              </div>
            ) : lane.lastPreview ? (
              <WorkerPreviewSummaryLine
                lane={lane}
                preview={lane.lastPreview}
                mode={mode}
                metricName={run.metricName}
                metricDirection={run.metricDirection}
                judgeDeviceLabel={judgeDeviceLabel}
              />
            ) : null}
          </div>
        );
      })}
      {mode === "hill_climb" &&
        shelvedEntries.map(({ laneId, item }) => {
          const shelvedDelta = formatWorkerDelta(item.relativeDeltaPct, run.metricDirection);
          const metricLabel =
            item.metricSummary ??
            (item.primary !== undefined
              ? `${formatMetricValue(item.primary, unit)}${shelvedDelta ? ` (${shelvedDelta.text})` : ""}`
              : null);
          return (
            <div
              key={`${laneId}:${item.seq}:${item.ref}`}
              data-testid="hill-shelved-wip-row"
              className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 bg-sidebar px-4 py-2 text-xs"
            >
              <M.Dot tone="none" className="size-1.5 shrink-0 self-center" />
              <span className="font-mono text-[11px] font-semibold text-quiet">discard_wip</span>
              {metricLabel && (
                <span
                  className={`font-mono text-[11.5px] font-medium tabular-nums ${
                    shelvedDelta?.toneClass ?? "text-soft"
                  }`}
                >
                  {metricLabel}
                </span>
              )}
              <span className="min-w-0 break-words text-[11.5px] text-soft">{item.reason}</span>
              <span className="ml-auto font-mono text-[11px] text-quiet tabular-nums">
                {item.ref} · 0 Judge trials burned
              </span>
            </div>
          );
        })}
    </div>
  );
}

export function HillClimbSummaryMain({
  ctx,
  height = 180,
}: {
  ctx: PluginRunSlotContext;
  height?: number;
}) {
  const { run, attempts, selectedAttemptId, onSelectAttempt } = ctx;
  const [selEp, setSelEp] = useState<number | null>(null);
  useEffect(() => {
    void [run.runId, run.judgeEpoch];
    setSelEp(null);
  }, [run.runId, run.judgeEpoch]);
  const chrono = useMemo(() => attempts.map((a, i) => ({ ...a, seq: i + 1 })), [attempts]);
  const maxEp = chrono.reduce((m, a) => Math.max(m, a.judgeEpoch ?? 1), run.judgeEpoch ?? 1);
  const ep = selEp && selEp >= 1 && selEp <= maxEp ? selEp : (run.judgeEpoch ?? 1);
  const epAtts = maxEp > 1 ? chrono.filter((a) => (a.judgeEpoch ?? 1) === ep) : chrono;
  const points = useMemo(
    () => buildPoints(epAtts, run.championAttemptId),
    [epAtts, run.championAttemptId],
  );
  const extras =
    epAtts.find((a) => a.attemptId === run.championAttemptId && a.extraMetrics)?.extraMetrics ??
    [...epAtts].reverse().find((a) => a.extraMetrics)?.extraMetrics;
  const isCur = ep === (run.judgeEpoch ?? 1);
  const [guards, sec] = [run.guards ?? [], run.secondaryMetrics ?? []];
  const dir = run.metricDirection === "min" ? "lower is better" : "higher is better";
  const baseTitle = run.metricName ? `${run.metricName} (${dir})` : "Run progress";
  const headline =
    isCur && run.championMetric !== undefined
      ? formatMetricValue(run.championMetric, run.metricName)
      : "—";
  const delta =
    isCur && run.championDeltaPct !== undefined
      ? `${formatDeltaPct(run.championDeltaPct)} vs baseline`
      : undefined;
  const emptyText =
    maxEp > 1
      ? `No measured attempts in Epoch ${ep} yet.`
      : "Awaiting baseline and first measured attempt.";
  const secText = sec
    .map(
      (m) =>
        `${m.label || m.metric} ${extras?.[m.metric] !== undefined ? formatMetricValue(extras[m.metric], m.unit) : "—"}`,
    )
    .join(" · ");
  return (
    <div className="flex flex-col gap-3" data-testid="summary-hill-climb">
      {maxEp > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs text-quiet">
            Showing Judge Epoch {ep} of {maxEp}
          </span>
          <M.Segmented
            small
            label="Judge epoch"
            chosen={String(ep)}
            onChoose={(v) => setSelEp(Number(v))}
            options={Array.from({ length: maxEp }, (_, i) => ({
              value: String(i + 1),
              label: `Epoch ${i + 1}`,
            }))}
          />
        </div>
      )}
      <div className={PANEL}>
        <M.StepChart
          className="rounded-none border-0"
          title={maxEp > 1 ? `${baseTitle} · Epoch ${ep}` : baseTitle}
          headline={headline}
          delta={delta}
          deltaTone={deltaTone(run.championDeltaPct)}
          baseline={isCur ? run.baselineMetric : undefined}
          unit={run.metricName}
          direction={run.metricDirection ?? "max"}
          points={points}
          selectedId={selectedAttemptId}
          onSelect={onSelectAttempt}
          emptyText={emptyText}
          height={height}
        />
        {(guards.length > 0 || sec.length > 0) && (
          <div
            data-testid="hill-guards-strip"
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t bg-sidebar px-4 py-2 text-xs"
          >
            {guards.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-semibold text-foreground">Guards</span>
                {guards.map((g) => {
                  const v = extras?.[g.metric];
                  const t: M.Tone =
                    v === undefined ? "none" : passGuard(v, g.op, g.value) ? "good" : "wrong";
                  return (
                    <M.Status key={`${g.metric}:${g.op}:${g.value}`} tone={t} className={MONO}>
                      {g.label || g.metric} {v !== undefined ? `${formatNumber(v)} ` : ""}
                      {g.op} {formatNumber(g.value)}
                    </M.Status>
                  );
                })}
              </div>
            )}
            {sec.length > 0 && (
              <span className={`ml-auto ${MONO} text-quiet`}>Secondary: {secText}</span>
            )}
          </div>
        )}
        <ActiveLanesLabStrip run={run} mode="hill_climb" />
      </div>
    </div>
  );
}

export function formatGoalVerifierType(
  g: Pick<GoalProgress, "reviewRequired">,
  cfg?: Readonly<{ kind?: Api.GoalKind; judgeId?: string }>,
): string {
  if (cfg?.judgeId) return "System-1";
  if (cfg?.kind === "llm") return "LLM judge";
  if (cfg?.kind === "hybrid") return "Hybrid";
  if (g.reviewRequired) return "Deterministic + review";
  return "Deterministic";
}

export interface GoalPipelineStep {
  readonly id: "patch" | "building" | "verifying" | "judging";
  readonly label: string;
  readonly tone: M.Tone;
  readonly detail: string;
}

export function deriveGoalPipelineSteps(
  input: Readonly<{
    runStatus: string;
    attemptsCount: number;
    met: number;
    total: number;
    blockedCount: number;
    buildingCount: number;
    checkingCount: number;
    measuringCount: number;
    hasRev: boolean;
    revPass: boolean;
    revFail: boolean;
    hasFrontier: boolean;
  }>,
): readonly GoalPipelineStep[] {
  const patchStep: GoalPipelineStep =
    input.attemptsCount > 0
      ? { id: "patch", label: "Patch", tone: "good", detail: `${input.attemptsCount} submitted` }
      : input.runStatus === "running"
        ? { id: "patch", label: "Patch", tone: "working", detail: "Drafting diff" }
        : { id: "patch", label: "Patch", tone: "none", detail: "Waiting" };

  const buildStep: GoalPipelineStep =
    input.blockedCount > 0
      ? {
          id: "building",
          label: "Building",
          tone: "wrong",
          detail: `${input.blockedCount} blocked`,
        }
      : input.buildingCount > 0
        ? {
            id: "building",
            label: "Building",
            tone: "working",
            detail: `${input.buildingCount} building`,
          }
        : input.attemptsCount > 0 || input.met > 0
          ? { id: "building", label: "Building", tone: "good", detail: "Clean build" }
          : { id: "building", label: "Building", tone: "none", detail: "Pending" };

  const verifyActive = input.checkingCount + input.measuringCount;
  const verifyStep: GoalPipelineStep =
    verifyActive > 0
      ? { id: "verifying", label: "Verifying", tone: "working", detail: `${verifyActive} running` }
      : input.total > 0 && input.met === input.total
        ? {
            id: "verifying",
            label: "Verifying",
            tone: "good",
            detail: `${input.met}/${input.total} met`,
          }
        : input.met > 0
          ? {
              id: "verifying",
              label: "Verifying",
              tone: "working",
              detail: `${input.met}/${input.total} met`,
            }
          : input.blockedCount > 0
            ? { id: "verifying", label: "Verifying", tone: "wrong", detail: "Blocked" }
            : input.attemptsCount > 0 && input.total > 0
              ? {
                  id: "verifying",
                  label: "Verifying",
                  tone: "needs",
                  detail: `0/${input.total} met`,
                }
              : { id: "verifying", label: "Verifying", tone: "none", detail: "Pending" };

  const judgeStep: GoalPipelineStep = input.revFail
    ? { id: "judging", label: "Judging", tone: "wrong", detail: "Review failed" }
    : input.runStatus === "completed" || input.revPass
      ? {
          id: "judging",
          label: "Judging",
          tone: "good",
          detail: input.revPass ? "Review clean" : "Completed",
        }
      : input.hasRev && input.total > 0 && input.met === input.total
        ? { id: "judging", label: "Judging", tone: "needs", detail: "Awaiting review" }
        : input.hasFrontier
          ? { id: "judging", label: "Judging", tone: "good", detail: "Frontier pinned" }
          : { id: "judging", label: "Judging", tone: "none", detail: "Pending" };

  return [patchStep, buildStep, verifyStep, judgeStep];
}

function readGoalMetaFromConfig(config: Record<string, unknown> | undefined): {
  goals: ReadonlyMap<string, Readonly<{ kind?: Api.GoalKind; hidden?: boolean; judgeId?: string }>>;
  system1Mode?: string;
} {
  const goals = new Map<
    string,
    Readonly<{ kind?: Api.GoalKind; hidden?: boolean; judgeId?: string }>
  >();
  const raw = config?.goals;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
      if (!id) continue;
      const kind =
        rec.kind === "deterministic" || rec.kind === "llm" || rec.kind === "hybrid"
          ? rec.kind
          : undefined;
      const hidden = rec.hidden === true ? true : undefined;
      const rawJudgeId = rec.judgeId ?? rec.judge_id;
      const judgeId =
        typeof rawJudgeId === "string" && rawJudgeId.trim() ? rawJudgeId.trim() : undefined;
      goals.set(id, {
        ...(kind ? { kind } : {}),
        ...(hidden ? { hidden } : {}),
        ...(judgeId ? { judgeId } : {}),
      });
    }
  }
  const judgeObj =
    config?.judge && typeof config.judge === "object" && !Array.isArray(config.judge)
      ? (config.judge as Record<string, unknown>)
      : undefined;
  const s1Obj =
    judgeObj?.system1 && typeof judgeObj.system1 === "object" && !Array.isArray(judgeObj.system1)
      ? (judgeObj.system1 as Record<string, unknown>)
      : undefined;
  const system1Mode = typeof s1Obj?.mode === "string" ? s1Obj.mode : undefined;
  return { goals, ...(system1Mode ? { system1Mode } : {}) };
}

export function GoalSummaryMain({
  ctx,
  client,
}: {
  ctx: PluginRunSlotContext;
  client?: ThermiteClient;
}) {
  const { run, attempts, onSelectAttempt, onRefresh } = ctx;
  const [filter, setFilter] = useState<"all" | "remaining" | "met">("all");
  const [reverting, setReverting] = useState(false);
  const [frontierErr, setFrontierErr] = useState("");
  const goals = run.goals ?? [];
  const { goals: goalConfigById, system1Mode } = useMemo(
    () => readGoalMetaFromConfig(run.config),
    [run.config],
  );
  const seqById = useMemo(() => new Map(attempts.map((a, i) => [a.attemptId, i + 1])), [attempts]);
  const attemptById = useMemo(() => new Map(attempts.map((a) => [a.attemptId, a])), [attempts]);
  const met = goals.length
    ? goals.filter((g) => isGoalMetStatus(g.status)).length
    : (run.goalSummary?.met ?? 0);
  const total = goals.length || (run.goalSummary?.total ?? 0);
  const blockedCount = goals.filter((g) => g.status === "blocked_by_build").length;
  const buildingCount = goals.filter((g) => g.status === "building").length;
  const checkingCount = goals.filter((g) => g.status === "checking").length;
  const measuringCount = goals.filter((g) => g.status === "measuring").length;
  const hasActiveStage = buildingCount > 0 || checkingCount > 0 || measuringCount > 0;
  const isDense = goals.length > 6;
  const shown =
    !isDense || filter === "all"
      ? goals
      : goals.filter((g) =>
          filter === "met" ? isGoalMetStatus(g.status) : !isGoalMetStatus(g.status),
        );
  const revGoals = goals.filter((g) => g.reviewRequired);
  const hasRev = revGoals.length > 0 || Boolean(run.goalSummary?.reviewPending);
  const revPass =
    hasRev &&
    ((revGoals.length > 0 && revGoals.every((g) => g.reviewStatus === "passed")) ||
      (run.status === "completed" && !run.goalSummary?.reviewPending));
  const revFail = revGoals.some((g) => g.reviewStatus === "failed");
  const revSkipped =
    revGoals.length > 0 &&
    !revPass &&
    !revFail &&
    !run.goalSummary?.reviewPending &&
    revGoals.every((g) => g.reviewStatus === "skipped");
  const pct = total > 0 ? Math.round((met / total) * 100) : 0;
  let st: readonly [string, string] = ["text-working", `${total - met} remaining`];
  if (run.status === "completed")
    st = ["text-good", revPass ? "All goals met · review clean" : "All goals met"];
  else if (!total) st = ["text-quiet", "No goals configured"];
  else if (run.status === "paused" && !attempts.length)
    st = ["text-wrong", "Paused before evaluation"];
  else if (blockedCount > 0)
    st = [
      "text-wrong",
      blockedCount === total ? "Blocked by build" : `${blockedCount} blocked by build`,
    ];
  else if (buildingCount > 0) st = ["text-working", `${total - met} remaining · Building`];
  else if (checkingCount > 0) st = ["text-working", `${total - met} remaining · Checking`];
  else if (measuringCount > 0) st = ["text-working", `${total - met} remaining · Measuring`];
  else if (!attempts.length && !hasActiveStage) st = ["text-quiet", "Waiting for first attempt"];
  else if (met === total && hasRev && !revPass) st = ["text-needs", "Awaiting review"];

  const frontier = run.goalFrontier;
  const frontierAttemptId = frontier?.frontierAttemptId;
  const frontierSeq = frontierAttemptId ? seqById.get(frontierAttemptId) : undefined;
  const frontierAttempt = frontierAttemptId ? attemptById.get(frontierAttemptId) : undefined;
  const frontierBaseCommit = frontierAttempt?.commitRef ?? frontier?.epochBaseCommitRef;
  const wipHeadSeq = frontier?.wipHeadAttemptId
    ? seqById.get(frontier.wipHeadAttemptId)
    : undefined;
  const frontierMetaParts: string[] = [];
  if (frontier) {
    const maskMet = frontier.frontierMetMask?.length;
    if (maskMet !== undefined && total > 0) {
      frontierMetaParts.push(`${maskMet}/${total} goals met`);
    } else if (frontier.frontierStage) {
      const stageLbl = formatGoalFrontierStage(frontier.frontierStage);
      if (stageLbl) frontierMetaParts.push(stageLbl);
    }
    if (frontierBaseCommit) {
      frontierMetaParts.push(`base ${frontierBaseCommit.slice(0, 8)}`);
    }
    if (typeof frontier.wipStreak === "number" && frontier.wipStreak > 0) {
      const lim = frontier.wipLimit ?? 3;
      frontierMetaParts.push(
        `WIP ${frontier.wipStreak}/${lim}${wipHeadSeq !== undefined ? ` (#${wipHeadSeq})` : ""}`,
      );
    }
    if (blockedCount > 0 && frontierAttemptId) {
      frontierMetaParts.push("preserved across build failure");
    }
  }

  const lanes = run.lanes ?? [];
  const labBenchActive = hasLaneLabBenchData(lanes);
  const metGoalIds = useMemo(
    () => new Set(goals.filter((g) => isGoalMetStatus(g.status)).map((g) => g.id)),
    [goals],
  );
  const laneByGoalId = useMemo(() => {
    const map = new Map<string, Api.RunLaneDetail>();
    for (const lane of lanes) {
      if (lane.activeGoalId) map.set(lane.activeGoalId, lane);
    }
    return map;
  }, [lanes]);

  const rows: LRow[] = shown.map((g) => {
    const deps = g.dependsOn ?? [];
    const unmetDeps = g.waitingOnGoalIds ?? deps.filter((d) => !metGoalIds.has(d));
    const focusedLane =
      (g.activeLaneId ? lanes.find((l) => l.laneId === g.activeLaneId) : undefined) ??
      laneByGoalId.get(g.id);
    const isBlockedGoal = Boolean(g.blockedByNeedId || focusedLane?.workingPhase === "blocked");
    const isFocusedActive = Boolean(focusedLane && !isGoalMetStatus(g.status));
    const isWaitingDeps =
      !isGoalMetStatus(g.status) &&
      !isFocusedActive &&
      unmetDeps.length > 0 &&
      (g.status === "unmeasured" || g.status === "skipped");

    const baseStatus = GOAL_ST[g.status];
    const [tone, label, fbActual, shortState, ink]: readonly [
      M.Tone,
      string,
      string,
      string,
      string,
    ] = isBlockedGoal
      ? ["needs", "Blocked", "—", "Blocked", "text-needs"]
      : isFocusedActive && focusedLane?.workingPhase === "ready"
        ? ["good", "Ready", "Preview ✓", "Ready", "text-good"]
        : isFocusedActive && focusedLane
          ? ["working", `Active · ${focusedLane.laneId}`, "In progress", "Active", "text-working"]
          : isWaitingDeps
            ? ["none", "Waiting", "Not run", "Waiting", "text-quiet"]
            : baseStatus;
    const [dist, seq] = [goalDist(g), g.lastAttemptId ? seqById.get(g.lastAttemptId) : undefined];
    const cleanDetail = g.detail?.trim() || undefined;
    const isErrDetail = g.status === "failing" || g.status === "blocked_by_build";
    const gExtra = g as GoalProgress & { kind?: Api.GoalKind; hidden?: boolean; judgeId?: string };
    const cfgMeta = goalConfigById.get(g.id);
    const goalJudgeId = gExtra.judgeId ?? cfgMeta?.judgeId;
    const verifierKind = gExtra.kind ?? cfgMeta?.kind;
    const isSystem1Goal = Boolean(
      goalJudgeId ||
        (system1Mode &&
          system1Mode !== "off" &&
          (verifierKind === "llm" || verifierKind === "hybrid" || g.reviewRequired)),
    );
    const verifierLabel = formatGoalVerifierType(g, { kind: verifierKind, judgeId: goalJudgeId });
    const isHidden = Boolean(gExtra.hidden || cfgMeta?.hidden);
    const exceptionBadge = isHidden
      ? ({
          label: "Hidden",
          cls: "border-needs-edge bg-needs-tint text-needs",
        } as const)
      : g.status === "carried_forward"
        ? ({
            label: "Carried forward",
            cls: "border-good-edge bg-good-tint text-good",
          } as const)
        : g.status === "blocked_by_build"
          ? ({
              label: "Blocked by build",
              cls: "border-wrong-edge bg-wrong-tint text-wrong",
            } as const)
          : null;
    const tgt =
      g.target !== undefined && g.op
        ? `${g.op} ${formatNumber(g.target)}${g.metric ? ` ${g.metric}` : ""}`
        : (g.command ?? "").trim()
          ? "exit 0"
          : g.reviewRequired
            ? "review"
            : "exit 0";
    return {
      key: g.id,
      onClick: g.lastAttemptId
        ? () => g.lastAttemptId && onSelectAttempt(g.lastAttemptId)
        : undefined,
      cells: (
        <>
          <M.Status tone={tone}>{label}</M.Status>
          <span data-testid={`goal-row-${g.id}`} className={MAIN} title={g.command || g.id}>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="truncate font-mono text-[13px] font-semibold text-foreground">
                {g.id}
              </span>
              <span className="truncate text-[11.5px] font-normal text-quiet">{verifierLabel}</span>
              {isSystem1Goal && (
                <P.Badge
                  variant="outline"
                  data-testid={`goal-system1-badge-${g.id}`}
                  className="h-4.5 border-working-edge bg-working-tint px-1.5 font-mono text-[10px] text-working"
                >
                  System-1
                </P.Badge>
              )}
              {exceptionBadge && (
                <P.Badge
                  variant="outline"
                  data-testid={`goal-exception-badge-${g.id}`}
                  className={`h-4.5 px-1.5 font-mono text-[10px] ${exceptionBadge.cls}`}
                >
                  {exceptionBadge.label}
                </P.Badge>
              )}
              {isHidden && (g.status === "carried_forward" || g.status === "blocked_by_build") && (
                <P.Badge
                  variant="outline"
                  data-testid={`goal-status-badge-${g.id}`}
                  className={`h-4.5 px-1.5 font-mono text-[10px] ${
                    g.status === "carried_forward"
                      ? "border-good-edge bg-good-tint text-good"
                      : "border-wrong-edge bg-wrong-tint text-wrong"
                  }`}
                >
                  {g.status === "carried_forward" ? "Carried forward" : "Blocked by build"}
                </P.Badge>
              )}
            </span>
            {deps.length > 0 && (
              <span
                data-testid={`goal-deps-${g.id}`}
                className="break-words font-mono text-[11px] text-quiet"
              >
                {unmetDeps.length > 0
                  ? `waiting on: ${unmetDeps.join(", ")}`
                  : `after: ${deps.map((d) => `${d} ✓`).join(", ")}`}
              </span>
            )}
            {cleanDetail && (
              <span
                className={`whitespace-pre-wrap break-words font-mono text-[11px] leading-snug ${
                  isErrDetail ? "text-wrong" : isBlockedGoal ? "text-needs" : "text-soft"
                }`}
              >
                {cleanDetail}
              </span>
            )}
          </span>
          <span className="flex flex-wrap items-baseline gap-x-1.5 font-mono tabular-nums sm:flex-col sm:items-end sm:gap-0">
            <span className={`font-semibold ${ink}`}>
              {g.actual !== undefined ? formatNumber(g.actual) : fbActual}
            </span>
            <span className="text-[11px] text-quiet sm:text-right">target {tgt}</span>
          </span>
          <span className="min-w-0">
            {dist.pct !== undefined ? (
              <M.UtilBar pct={dist.pct} tone={tone} label={dist.text} widthClass="w-[52px]" />
            ) : (
              <span className={`${MONO} ${ink}`}>{shortState}</span>
            )}
          </span>
          <span className={`hidden text-right ${MONO} font-semibold sm:block`}>
            {seq !== undefined ? (
              <span className="text-brand-accent">#{seq}</span>
            ) : (
              <span className="text-quiet">—</span>
            )}
          </span>
        </>
      ),
    };
  });
  const aside = total > 0 && (
    <div className="pt-0.5">
      {total <= 12 ? (
        <div
          role="img"
          data-testid="goal-segmented-bar"
          aria-label={`${met} of ${total} goals met`}
          className="flex items-center gap-1"
        >
          {goals.map((g) => {
            const fl =
              (g.activeLaneId ? lanes.find((l) => l.laneId === g.activeLaneId) : undefined) ??
              laneByGoalId.get(g.id);
            const segTone: M.Tone =
              g.blockedByNeedId || fl?.workingPhase === "blocked"
                ? "needs"
                : fl && !isGoalMetStatus(g.status)
                  ? fl.workingPhase === "ready"
                    ? "good"
                    : "working"
                  : GOAL_ST[g.status][0];
            const segLabel =
              g.blockedByNeedId || fl?.workingPhase === "blocked"
                ? "Blocked"
                : fl && !isGoalMetStatus(g.status)
                  ? `Active (${fl.laneId})`
                  : GOAL_ST[g.status][1];
            return (
              <span
                key={g.id}
                title={`${g.id}: ${segLabel}`}
                className={`h-[7px] w-5 rounded-[2px] ${M.toneBar[segTone]}`}
              />
            );
          })}
        </div>
      ) : (
        <div data-testid="goal-util-bar">
          <M.UtilBar
            pct={pct}
            tone={met === total ? "good" : blockedCount > 0 ? "wrong" : "working"}
            label={`${pct}%`}
          />
        </div>
      )}
    </div>
  );
  const filters = [
    ["all", `All (${total})`],
    ["remaining", `Remaining (${total - met})`],
    ["met", `Met (${met})`],
  ] as const;
  const pipelineSteps = useMemo(() => {
    if (labBenchActive) {
      const primaryLane =
        lanes.find((l) => l.workingPhase && l.workingPhase !== "idle") ?? lanes[0];
      const prev = primaryLane?.lastPreview;
      const isBlockedLane = primaryLane?.workingPhase === "blocked";
      const isReadyLane = primaryLane?.workingPhase === "ready";
      const isJudgingLane = primaryLane?.workingPhase === "awaiting_verdict";
      const wipCount = primaryLane?.wipTurns ?? 0;
      const judgeLabel =
        primaryLane?.judgeDeviceLabel ??
        prev?.judgeLabel ??
        extractJudgeDeviceLabel(run.assignedDeviceLabel);
      const prevChecks = prev ? formatPreviewChecks(prev, primaryLane?.activeGoalId, "goal") : null;
      const labStep: GoalPipelineStep = isBlockedLane
        ? {
            id: "patch",
            label: "Lab Bench",
            tone: "needs",
            detail: `Blocked on ${primaryLane?.activeGoalId ?? "goal"}`,
          }
        : {
            id: "patch",
            label: "Lab Bench",
            tone: primaryLane?.activeGoalId ? "working" : "good",
            detail: primaryLane?.activeGoalId
              ? `${primaryLane.activeGoalId} (${wipCount} WIP)`
              : `${wipCount} WIP checkpoints`,
          };
      const previewStep: GoalPipelineStep = isBlockedLane
        ? { id: "building", label: "Worker Preview", tone: "needs", detail: "Halted (0 Judge)" }
        : prev && prevChecks
          ? prevChecks.buildOk && prevChecks.checkOk && prevChecks.targetGoalOk
            ? {
                id: "building",
                label: "Worker Preview",
                tone: "good",
                detail: `${prevChecks.passed}/${prevChecks.total} checks ✓`,
              }
            : {
                id: "building",
                label: "Worker Preview",
                tone: "working",
                detail: `${prevChecks.passed}/${prevChecks.total} checks on ${prev.deviceLabel ?? primaryLane?.workerDeviceLabel ?? "worker"}`,
              }
          : { id: "building", label: "Worker Preview", tone: "none", detail: "Pending" };
      const gateStep: GoalPipelineStep = isBlockedLane
        ? { id: "verifying", label: "Tree-Hash Gate", tone: "none", detail: "Judge untouched" }
        : isReadyLane || isJudgingLane
          ? {
              id: "verifying",
              label: "Tree-Hash Gate",
              tone: "good",
              detail: prev ? `tree ${prev.treeHash.slice(0, 7)} matched` : "Verified",
            }
          : {
              id: "verifying",
              label: "Tree-Hash Gate",
              tone: "needs",
              detail: "NOT_READY · Judge idle",
            };
      const judgeStep: GoalPipelineStep = isJudgingLane
        ? {
            id: "judging",
            label: "Judge",
            tone: "working",
            detail: judgeLabel ? `Confirming on ${judgeLabel}` : "Confirming on Judge",
          }
        : isReadyLane
          ? {
              id: "judging",
              label: "Judge",
              tone: "good",
              detail: judgeLabel ? `Queued on ${judgeLabel}` : "Queued for Judge",
            }
          : frontierAttemptId
            ? {
                id: "judging",
                label: "Judge",
                tone: "good",
                detail: `Frontier ${met}/${total} met`,
              }
            : { id: "judging", label: "Judge", tone: "none", detail: "Untouched" };
      return [labStep, previewStep, gateStep, judgeStep];
    }
    return deriveGoalPipelineSteps({
      runStatus: run.status,
      attemptsCount: attempts.length,
      met,
      total,
      blockedCount,
      buildingCount,
      checkingCount,
      measuringCount,
      hasRev,
      revPass,
      revFail,
      hasFrontier: Boolean(frontierAttemptId),
    });
  }, [
    labBenchActive,
    lanes,
    run.assignedDeviceLabel,
    run.status,
    attempts.length,
    met,
    total,
    blockedCount,
    buildingCount,
    checkingCount,
    measuringCount,
    hasRev,
    revPass,
    revFail,
    frontierAttemptId,
  ]);
  const activePipelineStep =
    pipelineSteps.find((s) => s.tone === "wrong") ??
    pipelineSteps.find((s) => s.tone === "working") ??
    pipelineSteps.find((s) => s.tone === "needs") ??
    pipelineSteps[pipelineSteps.length - 1];
  const canRevertFrontier = Boolean(
    frontierAttemptId && run.status !== "completed" && run.status !== "closed",
  );
  const handleRevertFrontier = () => {
    if (!client || !canRevertFrontier) return;
    setReverting(true);
    setFrontierErr("");
    void client
      .call("runs.set_frontier", {
        runId: run.runId,
        attemptId: null,
        reason: "Reverted frontier to baseline HEAD",
      })
      .then(
        () => {
          onRefresh();
        },
        (e) => {
          setFrontierErr(e instanceof Error ? e.message : String(e));
        },
      )
      .finally(() => setReverting(false));
  };

  return (
    <section
      aria-label="Goal progress and acceptance criteria"
      data-testid="summary-goal"
      className={PANEL}
    >
      <Hero
        k="Goals progress"
        h={`${met} / ${total} goals met`}
        m={<span className={`text-[13px] font-semibold ${st[0]}`}>{st[1]}</span>}
        s={run.objective}
        a={aside}
      />
      {frontier && (
        <div
          data-testid="goal-frontier-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {frontierAttemptId ? (
              <span
                aria-hidden="true"
                className="inline-block size-1.5 flex-none rounded-full bg-brand-accent"
              />
            ) : (
              <M.Dot tone="none" className="size-1.5" />
            )}
            <strong className="font-mono font-semibold text-foreground tabular-nums">
              {frontierAttemptId
                ? frontierSeq !== undefined
                  ? `Frontier #${frontierSeq}`
                  : `Frontier ${frontierAttemptId.slice(0, 8)}`
                : "Frontier HEAD (Baseline)"}
            </strong>
            {frontierMetaParts.length > 0 && (
              <span className="min-w-0 break-words font-mono text-[11.5px] text-quiet tabular-nums">
                {frontierMetaParts.join(" · ")}
              </span>
            )}
          </div>
          {(frontierAttemptId || canRevertFrontier) && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {frontierAttemptId && (
                <M.Act
                  type="button"
                  data-testid="btn-inspect-frontier"
                  onClick={() => onSelectAttempt(frontierAttemptId)}
                  className="h-6 px-2 text-[11.5px]"
                >
                  Inspect
                </M.Act>
              )}
              {canRevertFrontier && (
                <M.Act
                  type="button"
                  icon={RotateCcwIcon}
                  data-testid="btn-revert-frontier"
                  disabled={reverting || !client}
                  title="Revert Goal working base to baseline HEAD"
                  onClick={handleRevertFrontier}
                  className="h-6 px-2 text-[11.5px]"
                >
                  {reverting ? "Reverting…" : "Revert"}
                </M.Act>
              )}
            </div>
          )}
        </div>
      )}
      {frontierErr && (
        <div className="border-b px-4 py-2">
          <M.Wrong said={frontierErr} />
        </div>
      )}
      <ActiveLanesLabStrip run={run} mode="goal" />
      <details data-testid="goal-pipeline-fold" className="group border-b bg-sidebar/30">
        <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs text-soft outline-none select-none hover:bg-muted/40 focus-visible:text-brand-accent [&::-webkit-details-marker]:hidden">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ChevronRightIcon
              className="size-3.5 shrink-0 text-quiet transition-transform group-open:rotate-90"
              aria-hidden="true"
            />
            <span className="font-semibold text-foreground">Pipeline</span>
            <span className="truncate font-mono text-[11px] text-quiet">
              {labBenchActive
                ? "Lab Bench (WIP) → Worker Preview → Tree-Hash Gate → Judge"
                : "Patch → Building → Verifying → Judging"}
            </span>
          </span>
          {activePipelineStep && (
            <M.Status tone={activePipelineStep.tone} className="font-mono text-[11px]">
              {activePipelineStep.label}: {activePipelineStep.detail}
            </M.Status>
          )}
        </summary>
        <div
          data-testid="goal-pipeline-steps"
          className="grid grid-cols-2 gap-2 px-4 pb-3 sm:grid-cols-4"
        >
          {pipelineSteps.map((step, i) => (
            <div
              key={step.id}
              data-testid={`goal-pipeline-step-${step.id}`}
              className="flex min-w-0 flex-col gap-1 rounded-sm border border-border bg-background px-2.5 py-2"
            >
              <span className="font-mono text-[10.5px] font-semibold text-quiet">
                {i + 1}. {step.label}
              </span>
              <M.Status tone={step.tone} className="truncate text-[11.5px]">
                {step.detail}
              </M.Status>
            </div>
          ))}
        </div>
      </details>
      {isDense && (
        <div
          data-testid="goal-filter-bar"
          className="flex items-center justify-between gap-2 border-b bg-sidebar px-4"
        >
          <fieldset
            aria-label="Filter goals"
            className="m-0 flex items-center gap-3.5 border-0 p-0"
          >
            {filters.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
                className={`-mb-px h-8 cursor-pointer border-b-2 text-xs ${filter === id ? "border-b-brand-accent font-semibold text-foreground" : "border-b-transparent text-quiet hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <span className={`hidden ${QUIET} tabular-nums sm:inline`}>{shown.length} shown</span>
        </div>
      )}
      <Ledger
        g={G_GOAL}
        heads={["Status", "Goal", ">Current / Target", "Distance", ">Try"]}
        empty="No goals declared in this campaign manifest yet."
        rows={rows}
      />
      {(hasRev || (goals.length > 0 && !attempts.length)) && (
        <div
          data-testid="goal-review-footer"
          className="border-t bg-sidebar px-4 py-2 text-xs text-soft"
        >
          {hasRev ? (
            <M.Status tone={revPass ? "good" : revFail ? "wrong" : revSkipped ? "none" : "needs"}>
              {revPass
                ? "Review panel: Met"
                : revFail
                  ? "Review panel: Failed"
                  : revSkipped
                    ? "Review panel: Skipped — waiting for automated checks to pass"
                    : "Review panel: Pending — runs after automated goals pass"}
            </M.Status>
          ) : run.status === "paused" ? (
            "Run paused before first evaluation — resolve the alert above to resume."
          ) : (
            "Manifest goals loaded — workers start verifying on Attempt #1."
          )}
        </div>
      )}
    </section>
  );
}

export function describeResearchHypothesis(
  h?: ResearchProgress["hypotheses"][number],
): readonly [M.Tone, string] {
  if (!h) return ["none", "Open"];
  if (h.oscillating) return ["needs", "Oscillating"];
  if (h.status === "stalled") return ["needs", "Stalled"];
  if (h.status === "settled") {
    if (h.latestDecision === "support") return ["good", "Supported"];
    if (h.latestDecision === "refute") return ["wrong", "Refuted"];
    return ["good", "Settled"];
  }
  if (h.latestDecision === "support") return ["good", "Supported"];
  if (h.latestDecision === "refute") return ["wrong", "Refuted"];
  return h.roundsCount > 0 ? ["working", "Investigating"] : ["none", "Open"];
}

export const ANSWER_GRADE_META: Record<Api.AnswerGrade, readonly [M.Tone, string, number]> = {
  unanswered: ["none", "Unanswered", 0],
  minimal: ["needs", "Minimal", 1],
  solid: ["working", "Solid", 2],
  thorough: ["good", "Thorough", 3],
  verified: ["good", "Verified", 4],
};

export function formatResearchDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "0m";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function AnswerGradeBadge({
  grade,
  targetGrade,
}: {
  grade: Api.AnswerGrade;
  targetGrade?: Api.AnswerGrade;
}) {
  const [tone, label, rank] = ANSWER_GRADE_META[grade] ?? ANSWER_GRADE_META.unanswered;
  const targetLabel = targetGrade ? ANSWER_GRADE_META[targetGrade]?.[1] : undefined;
  const bar = M.toneBar[tone === "none" ? "working" : tone];
  const badgeCls =
    tone === "good"
      ? "border-good-edge bg-good-tint text-good"
      : tone === "working"
        ? "border-working-edge bg-working-tint text-working"
        : tone === "needs"
          ? "border-needs-edge bg-needs-tint text-needs"
          : "border-border bg-sidebar text-quiet";
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <span
        role="img"
        data-testid={`answer-grade-${grade}`}
        className="inline-flex items-center gap-1.5"
        aria-label={`Answer grade ${label} (${rank} of 4)`}
      >
        <span className="inline-flex gap-0.5" aria-hidden="true">
          {[1, 2, 3, 4].map((i) => (
            <span
              key={i}
              className={`size-[6px] rounded-[1.5px] ${i <= rank ? bar : "bg-muted"}`}
            />
          ))}
        </span>
        <P.Badge variant="outline" className={`h-5 px-1.5 font-mono text-[10.5px] ${badgeCls}`}>
          {label}
        </P.Badge>
      </span>
      {targetLabel && (
        <span className="font-mono text-[10px] text-quiet">target {targetLabel}</span>
      )}
    </span>
  );
}

export function ResearchSummaryMain({
  ctx,
  client,
}: {
  ctx: PluginRunSlotContext;
  client: ThermiteClient;
}) {
  const { run } = ctx;
  const res = run.research;
  const structuredQuestions = run.researchQuestions ?? [];
  const clock = run.researchProgressClock;
  const handoffRef = run.handoffRef?.trim() || undefined;
  const reportId = res?.evidence.reportItemId;
  const [open, setOpen] = useState(false);
  const [copiedHandoff, setCopiedHandoff] = useState(false);
  const [rep, setRep] = useState<{
    loading: boolean;
    title?: string;
    content?: string;
    err?: string;
  }>({
    loading: false,
  });
  useEffect(() => {
    void [run.runId, reportId];
    setOpen(false);
    setCopiedHandoff(false);
    setRep({ loading: false });
  }, [run.runId, reportId]);
  if (!res && structuredQuestions.length === 0 && !clock && !handoffRef) {
    return <GenericRunSummaryFallback ctx={ctx} />;
  }
  const toggleReport = () => {
    if (open) return setOpen(false);
    if (!reportId) return;
    setOpen(true);
    if (rep.content || rep.loading) return;
    setRep({ loading: true });
    void client.call("kb.item_get", { itemId: String(reportId) }).then(
      (o) => setRep({ loading: false, title: o.item.title, content: o.item.content || "(empty)" }),
      (e) => setRep({ loading: false, err: e instanceof Error ? e.message : String(e) }),
    );
  };
  const copyHandoffRef = () => {
    if (!handoffRef) return;
    void M.copyText(handoffRef).then((ok) => {
      if (ok) setCopiedHandoff(true);
    });
  };
  const ev = res?.evidence ?? {
    verifiedQuotes: 0,
    rejectedQuotes: 0,
    sourcesArchived: 0,
    seedsBlocked: 0,
  };
  const hypotheses = res?.hypotheses ?? [];
  const hypById = new Map(hypotheses.map((h) => [h.hypothesisId, h]));
  const hasStructuredGrades = structuredQuestions.length > 0;
  const gradedMetCount = structuredQuestions.filter((q) => {
    const curRank = ANSWER_GRADE_META[q.grade ?? "unanswered"][2];
    const tgtRank = ANSWER_GRADE_META[q.targetGrade ?? "solid"][2];
    return curRank >= tgtRank && curRank > 0;
  }).length;
  const supported = hypotheses.filter(
    (h) => h.latestDecision === "support" && !h.oscillating && h.status !== "stalled",
  ).length;
  const settledCount = hypotheses.filter((h) => h.status === "settled").length;
  const totalQ = hasStructuredGrades
    ? structuredQuestions.length
    : Math.max(res?.questions.length ?? 0, hypotheses.length);

  const hypRows: LRow[] = hasStructuredGrades
    ? structuredQuestions.map((q, i) => {
        const h = hypById.get(q.id) ?? hypotheses[i];
        const grade: Api.AnswerGrade = q.grade ?? "unanswered";
        const [gradeTone, gradeLabel] = ANSWER_GRADE_META[grade];
        const [tone, label] = h ? describeResearchHypothesis(h) : [gradeTone, gradeLabel];
        const sub = h
          ? h.latestSummary || "No synthesis recorded yet."
          : "Queued — awaiting seed fetch and Reviewer grading.";
        const kindTag =
          q.kind && q.kind !== "question"
            ? q.kind === "hypothesis"
              ? "Hypothesis"
              : "Claim"
            : undefined;
        return {
          key: q.id,
          cells: (
            <>
              <M.Status tone={tone}>{label}</M.Status>
              <span data-testid={`research-question-row-${q.id}`} className={MAIN}>
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-semibold text-foreground" title={q.text}>
                    <span className="font-mono font-normal text-quiet">{q.id} · </span>
                    {q.text}
                  </span>
                  {kindTag && (
                    <P.Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
                      {kindTag}
                    </P.Badge>
                  )}
                  {q.proposedBy && (
                    <P.Badge
                      variant="outline"
                      className="h-4.5 px-1.5 font-mono text-[10px] text-quiet"
                    >
                      proposed: {q.proposedBy}
                    </P.Badge>
                  )}
                </span>
                <span className="truncate text-[11.5px] text-quiet" title={sub}>
                  {sub}
                </span>
              </span>
              <AnswerGradeBadge grade={grade} targetGrade={q.targetGrade} />
              <span className={`text-right ${MONO} text-quiet`}>
                {h && h.roundsCount > 0 ? `${h.roundsCount}r` : "—"}
              </span>
            </>
          ),
        };
      })
    : Array.from({ length: totalQ }, (_, i) => {
        const h = hypotheses[i];
        const [tone, label] = describeResearchHypothesis(h);
        const id = h?.hypothesisId ?? `q-${i + 1}`;
        const qLabel =
          res?.questions[i] || (res?.questions.length === 1 ? res.questions[0] : undefined) || id;
        const sub = h
          ? h.latestSummary || "No synthesis recorded yet."
          : "Queued — awaiting seed fetch and evidence synthesis.";
        return {
          key: id,
          cells: (
            <>
              <M.Status tone={tone}>{label}</M.Status>
              <Cell lead={id} t={qLabel} sub={sub} />
              <CertaintyBars c={h?.latestCertainty} tone={tone} />
              <span className={`text-right ${MONO} text-quiet`}>
                {h && h.roundsCount > 0 ? `${h.roundsCount}r` : "—"}
              </span>
            </>
          ),
        };
      });

  const srcRows: LRow[] = (res?.sources ?? []).map((src) => {
    const [tone, label] = SRC_ST[src.status];
    const q =
      src.status === "queued"
        ? "—"
        : src.verifiedQuotes > 0
          ? `${src.verifiedQuotes} verified`
          : "0";
    return {
      key: src.sourceId,
      cells: (
        <>
          <Cell
            t={src.title}
            sub={src.url}
            err={src.status === "blocked" ? src.reason : undefined}
          />
          <M.Status tone={tone}>{label}</M.Status>
          <span className="text-right font-mono text-xs text-soft tabular-nums">{q}</span>
          <span className={`hidden truncate text-right ${QUIET} sm:block`}>
            {src.sha256Short || (src.status === "queued" ? "pending" : "—")}
          </span>
        </>
      ),
    };
  });

  const minDurationMet = Boolean(
    clock?.minDurationMs && clock.activeElapsedMs >= clock.minDurationMs,
  );
  const heroHeadline = hasStructuredGrades
    ? `${gradedMetCount} / ${totalQ} questions at target grade`
    : `${supported} / ${totalQ} questions supported`;

  return (
    <div className="flex flex-col gap-4" data-testid="summary-research">
      <section aria-label="Research synthesis" className={PANEL}>
        <Hero
          k="Research objective"
          h={heroHeadline}
          s={res?.topic || run.objective}
          m={
            <>
              <span className="text-[13px] font-semibold text-soft tabular-nums">
                · {ev.verifiedQuotes} verified quotes · {ev.sourcesArchived} sources
                {settledCount > 0 && settledCount !== supported ? ` · ${settledCount} settled` : ""}
              </span>
              {ev.rejectedQuotes > 0 && (
                <span
                  data-testid="research-rejected-quotes"
                  className="text-[13px] font-semibold text-wrong tabular-nums"
                >
                  · {ev.rejectedQuotes} rejected
                </span>
              )}
            </>
          }
          a={
            <M.Act
              type="button"
              icon={FileTextIcon}
              disabled={!reportId}
              data-testid="btn-read-report"
              onClick={toggleReport}
              className="h-7.5 px-2.5 text-xs"
            >
              {open ? "Hide report" : "Read report"}
            </M.Act>
          }
        />
        {clock && (
          <div
            data-testid="research-clock-bar"
            className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] tabular-nums">
              <span className="font-semibold text-foreground">
                Active {formatResearchDuration(clock.activeElapsedMs)}
              </span>
              {clock.minDurationMs !== undefined && clock.minDurationMs > 0 && (
                <span className={minDurationMet ? "text-good" : "text-soft"}>
                  Min runtime {formatResearchDuration(clock.minDurationMs)}
                  {minDurationMet ? " (met)" : ""}
                </span>
              )}
              {clock.noProgressCooldownMs !== undefined && clock.noProgressCooldownMs > 0 && (
                <span className="text-quiet">
                  Cooldown {formatResearchDuration(clock.noProgressCooldownMs)}
                </span>
              )}
            </div>
            {clock.wrapUpRequestedAt !== undefined && (
              <M.Status tone="working">Wrap-up requested</M.Status>
            )}
          </div>
        )}
        {handoffRef && (
          <div
            data-testid="research-handoff-bar"
            className="flex flex-wrap items-center justify-between gap-2 border-b bg-sidebar px-4 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <M.Status tone="good">Handoff recorded</M.Status>
              <code className="truncate rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                {handoffRef}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <M.Act
                type="button"
                icon={copiedHandoff ? CheckIcon : CopyIcon}
                data-testid="btn-copy-handoff"
                onClick={copyHandoffRef}
                className="h-6 px-2 text-[11.5px]"
              >
                {copiedHandoff ? "Copied ref" : "Copy ref"}
              </M.Act>
              <M.TextLink
                href={`#/explorer?run=${encodeURIComponent(run.runId)}`}
                data-testid="link-handoff-explorer"
                className="text-xs font-medium"
              >
                Open in Explorer
              </M.TextLink>
            </div>
          </div>
        )}
        {open && (
          <div
            data-testid="research-report-panel"
            className="border-b bg-sidebar px-4 py-3.5 text-xs"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <strong className="text-[13px] font-semibold text-foreground">
                {rep.title || "Research report"}
              </strong>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close report"
                className={CLOSE_CLS}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            {rep.loading ? (
              <M.Loading what="Loading research report" />
            ) : rep.err ? (
              <M.Wrong said={rep.err} />
            ) : (
              <div className="min-w-0 overflow-x-auto text-sm text-foreground">
                <Markdown mode="static" parseIncompleteMarkdown={false}>
                  {rep.content ?? ""}
                </Markdown>
              </div>
            )}
          </div>
        )}
        <Ledger
          g={G_HYP}
          heads={[
            "Status",
            "Question & finding",
            hasStructuredGrades ? "AnswerGrade" : "Certainty",
            ">Rounds",
          ]}
          empty="No research questions or hypotheses recorded yet."
          rows={hypRows}
        />
      </section>
      <section
        aria-label="Archived sources and citations"
        data-testid="research-sources-section"
        className={PANEL}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2.5">
          <strong className="text-[13.5px] font-semibold text-foreground">
            Archived sources &amp; citations
          </strong>
          <span className={`${MONO} text-quiet`}>
            {ev.sourcesArchived} archived · {ev.seedsBlocked} blocked
          </span>
        </div>
        <Ledger
          g={G_SRC}
          heads={["Source title & URL", "Status", ">Quotes", ">Digest"]}
          empty="No archived or queued sources recorded yet."
          rows={srcRows}
        />
      </section>
    </div>
  );
}

export function GenericRunSummaryFallback({ ctx }: { ctx: PluginRunSlotContext }) {
  const { run, attempts, onSelectAttempt } = ctx;
  const cp = run.campaignProgress;
  const [metrics, items] = [cp?.metrics ? Object.entries(cp.metrics) : [], cp?.items ?? []];
  const c = { good: 0, working: 0, needs: 0, wrong: 0, none: 0 };
  for (const a of attempts) {
    if (
      a.promoted ||
      a.status === "promoted" ||
      a.verdictOutcome === "pass" ||
      a.verdictOutcome === "improve"
    )
      c.good += 1;
    else if (a.status === "held") c.needs += 1;
    else if (
      a.status === "invalidated" ||
      a.verdictOutcome === "invalid" ||
      a.verdictOutcome === "fail"
    )
      c.wrong += 1;
    else if (ACTIVE_ST.has(a.status)) c.working += 1;
    else c.none += 1;
  }
  const share = (["good", "working", "needs", "wrong", "none"] as const).map((tone) => ({
    tone,
    count: c[tone],
  }));
  const facts = metrics.map(([label, val]) => ({
    label,
    value: <span className="font-mono text-xs tabular-nums">{String(val)}</span>,
  }));
  return (
    <section
      aria-label="Campaign progress summary"
      data-testid="generic-run-summary-fallback"
      className={PANEL}
    >
      <Hero
        k={cp ? `${cp.modeLabel} · ${cp.pluginId}@${cp.pluginVersion}` : formatRunMode(run.mode)}
        h={cp?.summary || run.progressSummary || run.objective || "Run progress"}
        s={cp && run.objective && run.objective !== cp.summary ? run.objective : undefined}
      />
      {facts.length > 0 && (
        <div className="border-b px-4 py-3">
          <M.Facts facts={facts} />
        </div>
      )}
      {items.length > 0 && (
        <div className="divide-y border-b">
          {items.map((it) => (
            <M.HairlineRow
              key={it.id}
              onClick={
                it.attemptId ? () => it.attemptId && onSelectAttempt(it.attemptId) : undefined
              }
              className="justify-between px-4 py-2.5 text-xs"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                <M.Status tone={ITEM_TONE[it.state]}>{it.state}</M.Status>
                <span className="min-w-0">
                  <span className="block truncate font-medium text-foreground">{it.label}</span>
                  {it.detail && <span className={`block truncate ${QUIET}`}>{it.detail}</span>}
                </span>
              </span>
              {(it.value || it.target) && (
                <span className="shrink-0 text-right font-mono text-xs tabular-nums">
                  {it.value && <span className="font-semibold text-foreground">{it.value}</span>}
                  {it.target && <span className="ml-1.5 text-quiet">/ {it.target}</span>}
                </span>
              )}
            </M.HairlineRow>
          ))}
        </div>
      )}
      <div className="px-4 py-3">
        {attempts.length > 0 ? (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-soft">
              <span>Verdict distribution</span>
              <span className={`${MONO} text-quiet`}>
                {c.good} passed · {c.none} neutral · {c.wrong} failed/invalid
              </span>
            </div>
            <M.ShareBar parts={share} label="Verdict distribution" />
          </div>
        ) : (
          <div className="text-xs text-quiet">Awaiting first evaluated attempt.</div>
        )}
      </div>
    </section>
  );
}

let builtinsRegistered = false;
export function registerBuiltInRunSummaryViews(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  const reg = (
    mode: string,
    render: (ctx: PluginRunSlotContext, client: ThermiteClient) => ReactNode,
  ) =>
    registerSlot({
      id: `thermite-core:run.summary.main:${mode}`,
      pluginName: "thermite-core",
      slot: "run.summary.main",
      campaignMode: mode,
      order: 1000,
      render: (ctx) => (ctx.runContext ? render(ctx.runContext, ctx.client) : null),
    });
  reg("hill_climb", (ctx) => <HillClimbSummaryMain ctx={ctx} />);
  reg("goal", (ctx, client) => <GoalSummaryMain ctx={ctx} client={client} />);
  reg("research", (ctx, client) => <ResearchSummaryMain ctx={ctx} client={client} />);
}

registerBuiltInRunSummaryViews();
