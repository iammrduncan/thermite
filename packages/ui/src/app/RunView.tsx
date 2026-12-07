import { useIsMobile } from "@iammrduncan/magnesium/hooks/use-mobile";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ActivityIcon,
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CopyIcon,
  GitBranchIcon,
  GitForkIcon,
  HistoryIcon,
  LoaderCircleIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  RadioIcon,
  RefreshCwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import {
  type FormEvent,
  Fragment,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { shouldTriggerRunRefresh } from "./agentThreadReducer.ts";
import * as Api from "./api.ts";
import { BootstrapView } from "./BootstrapView.tsx";
import { runtimePrepareFailureKey, shouldShowRuntimePrepareScreen } from "./bootstrap-helpers.ts";
import { LiveTracePanel, type SteeringDraftProps } from "./LiveTracePanel.tsx";
import * as MP from "./ModelPicker.tsx";
import {
  PluginErrorBoundary,
  type PluginRunSlotContext,
  type PluginSlotSpec,
  usePluginSlots,
} from "./plugin-bridge.ts";
import { RunConfigSheet } from "./RunConfigSheet.tsx";
import {
  formatGoalFrontierStage,
  GenericRunSummaryFallback,
  HillClimbSummaryMain,
  registerBuiltInRunSummaryViews,
} from "./RunSummaryViews.tsx";
import { evaluateNoiseBreakers } from "./run-breakers.ts";
import {
  buildCloneCampaignPayload,
  type ConfigFocusSection,
  canGrantEditRun,
  detectConfigError,
  detectPendingCampaignRevision,
  type PendingCampaignRevisionInfo,
  parseConfigQueryParam,
  saveCloneCampaignDraft,
} from "./run-config-errors.ts";
import {
  capitalizeStatus,
  deltaTone,
  formatCostUsd,
  formatDeltaPct,
  formatMetricValue,
  formatNumber,
  formatRunMode,
  formatTokens,
  formatUsageCompact,
  formatUsageTooltip,
  notifyRunsChanged,
  shortId,
  useAsync,
} from "./ui.tsx";
import { useRunLiveStore } from "./useRunLiveStream.ts";

const RUN_TABS = [
  { id: "summary", label: "Summary" },
  { id: "live", label: "Live trace" },
  { id: "attempts", label: "Attempts" },
  { id: "results", label: "Results" },
  { id: "journal", label: "Journal" },
] as const;

type JournalFilter = "all" | "records" | "workers" | "planner" | "advisors" | "research";

const JOURNAL_FILTERS: readonly { id: JournalFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "records", label: "Records" },
  { id: "workers", label: "Workers" },
  { id: "planner", label: "Planner" },
  { id: "advisors", label: "Advisors" },
  { id: "research", label: "Research" },
];

function journalWriterBucket(hit: Api.KbHit): JournalFilter | "other" {
  const slot = (hit.slot || "").trim().toLowerCase();
  if (slot === "research" || slot.startsWith("research")) return "research";
  if (slot === "records" || hit.kind === "verdict") return "records";
  if (slot === "planner") return "planner";
  if (slot === "worker" || slot.startsWith("worker") || slot.startsWith("lane")) return "workers";
  if (
    slot === "advisor" ||
    slot === "teacher" ||
    slot === "auditor" ||
    slot === "strategist" ||
    slot === "reviewer" ||
    slot === "combiner" ||
    slot.startsWith("advisor")
  ) {
    return "advisors";
  }
  return "other";
}

type RunTab = (typeof RUN_TABS)[number]["id"];
type InspectorTab = "trace" | "diff" | "steer";
type DirectiveKind = "focus" | "avoid" | "constraint";

interface IndexedAttempt extends Api.AttemptSummary {
  seq: number;
}

interface DiffCacheEntry {
  loading: boolean;
  data?: Api.AttemptDiffResult;
  error?: string;
}

interface SteerLogEntry {
  id: string;
  who: string;
  target: string;
  kind?: string;
  text: string;
  at: string;
}

const APPLY_OPTS: readonly { value: Api.ModelApplyMode; label: string }[] = [
  { value: "next_attempt", label: "Next attempt (default)" },
  { value: "apply_now", label: "Cancel turn & apply now" },
];
const MODEL_ERR_RE =
  /^(?:model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort)$/;
const MODEL_BTN_CLS =
  "inline-flex h-7.5 max-w-[160px] cursor-pointer items-center gap-1.5 rounded-md border bg-background px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring sm:max-w-[185px]";

function buildModelPatch(
  prev: Api.RunModelConfig | undefined,
  next: Api.RunModelConfig,
): Api.RunModelConfigPatch {
  const roles: Partial<Record<Api.ModelRole, Api.ModelSpec | null>> = {};
  for (const k of ["worker", "planner", "advisor", "research"] as const) {
    if (next.roles?.[k]?.modelId) roles[k] = next.roles[k];
    else if (prev?.roles?.[k]) roles[k] = null;
  }
  const fb = next.fallback?.modelId
    ? { fallback: next.fallback }
    : prev?.fallback
      ? { fallback: null }
      : {};
  const prevAdv = prev?.advisors;
  const nextAdv = next.advisors;
  let advisors: Api.AdvisorModelsConfigPatch | null | undefined;
  if (nextAdv || prevAdv) {
    const patchAdv: {
      teachers?: readonly Api.ModelSpec[] | null;
      combiner?: Api.ModelSpec | null;
      combinerEnabled?: boolean | null;
      auditor?: Api.ModelSpec | null;
      strategist?: Api.ModelSpec | null;
      reviewer?: Api.ModelSpec | null;
    } = {};
    if (nextAdv?.teachers && nextAdv.teachers.length > 0) {
      patchAdv.teachers = nextAdv.teachers;
    } else if (prevAdv?.teachers && prevAdv.teachers.length > 0) {
      patchAdv.teachers = null;
    }
    if (nextAdv?.combiner?.modelId) patchAdv.combiner = nextAdv.combiner;
    else if (prevAdv?.combiner) patchAdv.combiner = null;
    if (nextAdv?.combinerEnabled !== undefined) patchAdv.combinerEnabled = nextAdv.combinerEnabled;
    else if (prevAdv?.combinerEnabled !== undefined) patchAdv.combinerEnabled = null;
    for (const k of ["auditor", "strategist", "reviewer"] as const) {
      if (nextAdv?.[k]?.modelId) patchAdv[k] = nextAdv[k];
      else if (prevAdv?.[k]) patchAdv[k] = null;
    }
    if (Object.keys(patchAdv).length > 0) advisors = patchAdv;
  }
  return {
    ...(next.default && { default: next.default }),
    ...fb,
    ...(Object.keys(roles).length && { roles }),
    ...(advisors !== undefined && { advisors }),
  };
}

function findModelErrorNeed(needs: readonly Api.NeedSummary[]): Api.NeedSummary | undefined {
  return needs.find(
    (n) =>
      n.kind === "model_error" ||
      (n.kind === "custom" &&
        /model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort|no enabled.*provider|provider auth failed|rejected by|\bmodel\b/i.test(
          n.summary,
        )) ||
      /model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort|no enabled.*provider|provider auth failed|rejected by/i.test(
        n.summary,
      ),
  );
}

function detectModelError(
  run: Api.RunDetail | null,
  needs: readonly Api.NeedSummary[],
  events: readonly Api.EventListItem[],
  msgs: readonly Api.LiveMessage[],
  hasProv: boolean,
) {
  if (!run || run.status === "closed" || run.status === "completed") return null;
  const need = findModelErrorNeed(needs);
  if (!hasProv)
    return {
      code: "no_provider",
      summary: need?.summary || "No enabled provider in Setup. Connect one to resume agent turns.",
      isAuth: false,
      needId: need?.needId,
    };
  if (run.status !== "paused") return null;
  const pEv = [...events]
    .sort((a, b) => b.seq - a.seq)
    .find((e) => e.type === "run.status_changed" && e.payload.status === "paused");
  const evR = typeof pEv?.payload.reason === "string" ? pEv.payload.reason : "";
  const live = [...msgs]
    .reverse()
    .map((m) => (m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null))
    .find(
      (d) =>
        d?.type === "control.blocked" &&
        typeof d.reason === "string" &&
        MODEL_ERR_RE.test(d.reason),
    );
  const code =
    (MODEL_ERR_RE.test(evR) ? evR : "") ||
    (typeof live?.reason === "string" ? live.reason : "") ||
    (need ? "model_not_found" : "");
  if (!code) return null;
  const summary =
    need?.summary ||
    (typeof live?.summary === "string" ? live.summary : "") ||
    `Run paused (${code}). Switch to an available model to continue without restarting.`;
  return { code, summary, isAuth: code === "provider_auth", needId: need?.needId };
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
  const machines: Api.MachineResourceAllocation[] = [];
  if (Array.isArray(raw.machines)) {
    for (const item of raw.machines) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const mid = str(rec.machineId);
      if (!mid) continue;
      const mCpu = num(rec.cpuCores);
      const mRam = num(rec.memoryMb);
      const mGpu = num(rec.gpuCount);
      const mVram = num(rec.gpuMemoryMb);
      const deviceIds = Array.isArray(rec.deviceIds)
        ? rec.deviceIds.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
      machines.push({
        machineId: mid,
        ...(mCpu !== undefined ? { cpuCores: mCpu } : {}),
        ...(mRam !== undefined ? { memoryMb: mRam } : {}),
        ...(mGpu !== undefined ? { gpuCount: mGpu } : {}),
        ...(mVram !== undefined ? { gpuMemoryMb: mVram } : {}),
        ...(deviceIds && deviceIds.length > 0 ? { deviceIds } : {}),
      });
    }
  }
  if (
    cpuCores === undefined &&
    memoryMb === undefined &&
    gpuCount === undefined &&
    gpuMemoryMb === undefined &&
    machineId === undefined &&
    machines.length === 0
  ) {
    return null;
  }
  return {
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
    ...(machines.length > 0 ? { machines } : {}),
  };
}

export function attemptVisual(
  a: Api.AttemptSummary,
  championAttemptId?: string,
  mode?: string,
): { tone: M.Tone; label: string; chartStatus: M.StepChartStatus } {
  const isHill = !mode || mode === "hill_climb";
  if (isHill && championAttemptId && a.attemptId === championAttemptId) {
    return { tone: "good", label: "Champion", chartStatus: "promoted" };
  }
  if (a.status === "held") {
    return { tone: "needs", label: "Held", chartStatus: "held" };
  }
  if (a.status === "invalidated") {
    return { tone: "wrong", label: "Invalidated", chartStatus: "invalid" };
  }
  if (a.status === "declined") {
    return { tone: "none", label: "Declined", chartStatus: "neutral" };
  }
  if (a.status === "aborted") {
    const reason = (a.abortedReason ?? "").toLowerCase();
    if (
      a.jobOutcome === "timeout" ||
      reason.startsWith("timeout") ||
      reason.includes("timed out")
    ) {
      return { tone: "needs", label: "Aborted (Timeout)", chartStatus: "neutral" };
    }
    if (
      a.jobOutcome === "crash_infra" ||
      reason.startsWith("crash_infra") ||
      reason.includes("infra")
    ) {
      return { tone: "wrong", label: "Aborted (Infra error)", chartStatus: "invalid" };
    }
    if (a.jobOutcome === "cancelled" || reason.startsWith("cancel")) {
      return { tone: "none", label: "Aborted (Cancelled)", chartStatus: "neutral" };
    }
    return { tone: "none", label: "Aborted", chartStatus: "neutral" };
  }
  if (mode === "goal") {
    if (a.promoted || a.status === "promoted" || a.verdictOutcome === "pass") {
      return { tone: "good", label: "Passed", chartStatus: "promoted" };
    }
    if (a.verdictOutcome === "fail") {
      return { tone: "wrong", label: "Failed", chartStatus: "regressed" };
    }
  }
  if (a.promoted || a.status === "promoted") {
    return { tone: "good", label: "Promoted", chartStatus: "promoted" };
  }
  if (a.verdictOutcome === "invalid") {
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

function formatDurationShort(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatAttemptBaseLabel(
  a: Pick<Api.AttemptSummary, "parentId" | "baseCommitRef">,
  seqById: ReadonlyMap<string, number>,
  includeHeadFallback: boolean,
): string | null {
  if (a.parentId) {
    const parentSeq = seqById.get(a.parentId);
    return parentSeq !== undefined ? `base #${parentSeq}` : `base ${a.parentId.slice(0, 8)}`;
  }
  if (a.baseCommitRef) return `HEAD (${a.baseCommitRef.slice(0, 7)})`;
  return includeHeadFallback ? "HEAD" : null;
}

function deltaColorClass(delta: number | undefined): string {
  const t = deltaTone(delta);
  if (t === "good") return "text-good";
  if (t === "wrong") return "text-wrong";
  return "text-quiet";
}

export function AttemptsGridCard({
  attempts,
  selectedAttemptId,
  championAttemptId,
  frontierAttemptId,
  seqById,
  mode,
  totalGoals,
  maxEpoch = 1,
  onSelect,
  title = "Champion lineage & recent attempts",
  hint = "Select row to inspect diff & verdict",
  scrollable = false,
}: {
  attempts: readonly IndexedAttempt[];
  selectedAttemptId?: string;
  championAttemptId?: string;
  frontierAttemptId?: string;
  seqById?: ReadonlyMap<string, number>;
  mode?: string;
  totalGoals?: number;
  maxEpoch?: number;
  onSelect: (attemptId: string) => void;
  title?: string;
  hint?: string;
  scrollable?: boolean;
}) {
  const distinctModels = new Set(attempts.map((a) => a.model?.modelId).filter(Boolean));
  const resolvedSeqById = useMemo(
    () => seqById ?? new Map(attempts.map((a) => [a.attemptId, a.seq])),
    [attempts, seqById],
  );
  const isGoal = mode === "goal";
  const isHill = !mode || mode === "hill_climb";
  return (
    <section
      aria-label={title}
      className={`overflow-hidden rounded-md border bg-card ${scrollable ? "flex min-h-0 flex-col" : ""}`}
    >
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2.5">
        <strong className="text-[13.5px] font-semibold text-foreground">{title}</strong>
        <span className="text-xs text-quiet">{hint}</span>
      </div>

      {!attempts.length ? (
        <div className="px-4 py-6 text-center text-xs text-quiet">
          No attempts recorded for this run yet.
        </div>
      ) : (
        <div
          className={
            scrollable
              ? "min-h-0 flex-1 md:max-h-[calc(100vh-230px)] md:overflow-y-auto"
              : undefined
          }
        >
          <div
            className={`grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-2 border-b bg-surface-header px-3 py-2 text-[11.5px] font-semibold text-quiet sm:grid-cols-[48px_minmax(0,1fr)_160px_76px_72px] ${
              scrollable ? "sticky top-0 z-10" : ""
            }`}
          >
            <span>#</span>
            <span>Change summary</span>
            <span className="text-right sm:text-left">Status</span>
            <span className="hidden text-right sm:block">
              {isGoal ? "Goals met" : isHill ? "Delta" : "Result"}
            </span>
            <span className="hidden text-right sm:block">Lane</span>
          </div>

          <div className="divide-y">
            {attempts.map((a, idx) => {
              const vis = attemptVisual(a, championAttemptId, mode);
              const selected = a.attemptId === selectedAttemptId;
              const isFrontier = Boolean(
                a.isFrontier || (frontierAttemptId && a.attemptId === frontierAttemptId),
              );
              const goalPassed = a.goalChecks?.filter((c) => c.passed).length;
              const goalTot = a.goalChecks?.length;
              const older = attempts[idx + 1];
              const curEpoch = a.judgeEpoch ?? 1;
              const olderEpoch = older?.judgeEpoch ?? 1;
              const showEpochDivider = maxEpoch > 1 && Boolean(older) && curEpoch !== olderEpoch;
              const showDivider =
                !showEpochDivider &&
                distinctModels.size > 1 &&
                Boolean(
                  a.model?.modelId &&
                    older?.model?.modelId &&
                    a.model.modelId !== older.model.modelId,
                );
              const baseLabel = formatAttemptBaseLabel(a, resolvedSeqById, isGoal);
              const modelShort = a.model?.modelId
                ? MP.formatModelShort(a.model.modelId, a.model.effort)
                : null;
              const usageCompact = formatUsageCompact(a.usage);
              const durationShort = formatDurationShort(a.durationMs);
              const subMeta = [baseLabel, modelShort, usageCompact, durationShort]
                .filter(Boolean)
                .join(" · ");
              const resultNode = isGoal ? (
                <span
                  className={`font-mono text-xs font-semibold whitespace-nowrap tabular-nums ${
                    goalTot && goalPassed === goalTot
                      ? "text-good"
                      : goalTot
                        ? "text-soft"
                        : a.verdictOutcome === "pass"
                          ? "text-good"
                          : "text-quiet"
                  }`}
                >
                  {goalTot
                    ? `${goalPassed}/${goalTot}`
                    : a.verdictOutcome === "pass" && totalGoals
                      ? `${totalGoals}/${totalGoals}`
                      : "—"}
                </span>
              ) : isHill || a.metricDelta !== undefined ? (
                <span
                  className={`font-semibold whitespace-nowrap tabular-nums ${deltaColorClass(a.metricDelta)}`}
                >
                  {formatDeltaPct(a.metricDelta)}
                </span>
              ) : (
                <span className="font-mono text-xs text-quiet whitespace-nowrap">
                  {a.verdictOutcome ? capitalizeStatus(a.verdictOutcome) : "—"}
                </span>
              );
              return (
                <Fragment key={a.attemptId}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onSelect(a.attemptId)}
                    className={`grid w-full cursor-pointer grid-cols-[40px_minmax(0,1fr)_auto] items-start gap-2 px-3 py-2 text-left text-[13px] outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:grid-cols-[48px_minmax(0,1fr)_160px_76px_72px] sm:items-center ${
                      selected
                        ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "bg-background"
                    }`}
                  >
                    <span className="font-mono text-xs text-quiet tabular-nums">#{a.seq}</span>
                    <span className="min-w-0">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="min-w-0 truncate font-medium text-foreground"
                          title={a.summary || a.attemptId}
                        >
                          {a.summary || a.attemptId}
                        </span>
                        {isFrontier && (
                          <span
                            data-testid={`attempt-frontier-${a.attemptId}`}
                            className="inline-flex h-4.5 flex-none items-center rounded-sm border border-border bg-brand-accent-tint px-1.5 font-mono text-[10px] font-semibold text-brand-accent"
                          >
                            Frontier
                          </span>
                        )}
                      </span>
                      {subMeta && (
                        <span
                          className="block truncate font-mono text-[11px] font-normal text-quiet tabular-nums"
                          title={a.usage ? formatUsageTooltip(a.usage) : undefined}
                        >
                          {subMeta}
                        </span>
                      )}
                    </span>
                    <span className="flex min-w-0 flex-col items-end gap-0.5 sm:items-start">
                      <M.Status tone={vis.tone}>{vis.label}</M.Status>
                      <span className="sm:hidden">{resultNode}</span>
                    </span>
                    <span className="hidden text-right sm:block">{resultNode}</span>
                    <span className="hidden truncate text-right font-mono text-xs text-quiet sm:block">
                      {a.laneId}
                    </span>
                  </button>
                  {showEpochDivider && (
                    <div
                      data-testid={`epoch-divider-${curEpoch}`}
                      className="flex h-6 items-center justify-center border-y border-working-edge bg-working-tint px-3 font-mono text-[11px] font-medium text-working"
                    >
                      — Config rev {a.campaignRevision ?? "?"} · Judge Epoch {curEpoch}{" "}
                      (re-baselined) —
                    </div>
                  )}
                  {showDivider && a.model?.modelId && (
                    <div className="flex h-6 items-center justify-center bg-surface-header px-3 font-mono text-[11px] text-quiet">
                      — Switched to {MP.formatModelShort(a.model.modelId, a.model.effort)} —
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function shortDigest(digest?: string): string {
  if (!digest) return "";
  if (digest.length <= 18) return digest;
  return `${digest.slice(0, 12)}…${digest.slice(-4)}`;
}

const RUNTIME_PREPARE_STAGES = [
  { id: "prepare_image", label: "Prepare image online" },
  { id: "allocate_device", label: "Allocate device" },
  { id: "verify_wall", label: "Offline wall ready" },
] as const;

const RUNTIME_PREPARE_STAGES_WITH_ARTIFACTS = [
  { id: "prepare_artifacts", label: "Stage & verify artifacts" },
  { id: "prepare_image", label: "Prepare image online" },
  { id: "allocate_device", label: "Allocate device" },
  { id: "verify_wall", label: "Offline wall ready" },
] as const;

function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.round(bytes)} B`;
}

function formatTransferRate(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return "";
  if (bps >= 1024 ** 2) return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function artifactStageMeta(stage: Api.RuntimePrepareArtifactStage): {
  tone: M.Tone;
  label: string;
} {
  switch (stage) {
    case "downloading":
      return { tone: "working", label: "Downloading" };
    case "verifying":
      return { tone: "working", label: "Verifying SHA-256" };
    case "cached":
      return { tone: "good", label: "Verified · cached" };
    case "failed":
      return { tone: "wrong", label: "Failed" };
    default:
      return { tone: "none", label: "Pending" };
  }
}

function formatElapsedMmSs(startedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

interface PrepareLogLine {
  readonly id: number;
  readonly text: string;
  readonly stream?: "stdout" | "stderr";
}

function isPrepareBlockingNeed(need: Api.NeedSummary): boolean {
  return (
    /artifact_sync|prepare_runtime|runtime_prepare/i.test(need.needId) ||
    /artifact_sync|prepare_runtime|runtime_prepare/i.test(need.kind) ||
    /prepare_runtime|artifact.*(?:sync|stage|staging|checksum|sha-?256)|runtime.*prepare/i.test(
      need.summary,
    )
  );
}

const NON_BLOCKING_NEED_KINDS: ReadonlySet<string> = new Set([
  "audit_hold",
  "audit_timeout",
  "low_confidence",
  "research_oscillation",
]);

/**
 * Classifies run header status when open Needs exist so non-blocking review Needs
 * (`audit_hold`, `audit_timeout`, `research_oscillation`) on an active running run
 * surface as calm "Running · Needs review" rather than falsely labelling it "Blocked" (HIGH-05).
 */
export function classifyRunNeedStatus(
  runStatus: string | undefined,
  openNeeds: readonly Pick<Api.NeedSummary, "kind">[],
): { isBlocked: boolean; needsReview: boolean; label: string; tone: M.Tone } {
  const activeStatus = runStatus ?? "";
  const isTerminal = activeStatus === "closed" || activeStatus === "completed";
  if (isTerminal || openNeeds.length === 0) {
    return {
      isBlocked: false,
      needsReview: false,
      label: capitalizeStatus(activeStatus),
      tone: Api.runTone(activeStatus),
    };
  }
  const hasBlockingNeed = openNeeds.some((n) => !NON_BLOCKING_NEED_KINDS.has(n.kind));
  if (activeStatus === "running" && !hasBlockingNeed) {
    return {
      isBlocked: false,
      needsReview: true,
      label: "Running · Needs review",
      tone: "needs",
    };
  }
  return {
    isBlocked: true,
    needsReview: false,
    label: "Blocked",
    tone: "needs",
  };
}

/**
 * Eligibility predicate for the manual Promote CTA in AttemptDiffPanel (HIGH-05 / Gate 5 #4).
 * Enables manual promotion on judged Hill-Climb and passing Goal attempts (including those
 * approved out of `audit_hold`).
 */
export function canManuallyPromoteAttempt(
  run: Pick<Api.RunDetail, "mode" | "status" | "championAttemptId" | "judgeEpoch">,
  attempt: Pick<
    Api.AttemptRow,
    "attemptId" | "status" | "promoted" | "verdictOutcome" | "judgeEpoch"
  >,
  busy = false,
): boolean {
  if (busy) return false;
  if (run.mode !== "hill_climb" && run.mode !== "goal") return false;
  if (run.status === "closed" || run.status === "completed") return false;
  if (attempt.promoted || attempt.attemptId === run.championAttemptId) return false;
  if (attempt.status !== "judged") return false;
  if (
    attempt.judgeEpoch !== undefined &&
    run.judgeEpoch !== undefined &&
    attempt.judgeEpoch !== run.judgeEpoch
  ) {
    return false;
  }
  if (run.mode === "goal" && attempt.verdictOutcome && attempt.verdictOutcome !== "pass") {
    return false;
  }
  return true;
}

const PREPARE_STAGE_FAIL_LABEL: Readonly<Record<string, string>> = {
  prepare_artifacts: "Artifact sync failed",
  prepare_image: "Image prepare failed",
  allocate_device: "Device allocation failed",
  verify_wall: "Wall verification failed",
};

function RuntimePreparingView({
  run,
  openNeeds,
  canWriteRun,
  busy,
  onRefresh,
  onRetryPrepare,
  onEditRuntimeConfig,
  onOpenRun,
}: {
  run: Api.RunDetail;
  openNeeds: readonly Api.NeedSummary[];
  canWriteRun: boolean;
  busy: string;
  onRefresh: () => void;
  onRetryPrepare: () => void;
  onEditRuntimeConfig: () => void;
  onOpenRun: () => void;
}) {
  const prep = run.runtimePrepare;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("connecting");
  const [logLines, setLogLines] = useState<PrepareLogLine[]>([]);
  const [copiedLog, setCopiedLog] = useState(false);
  const logLineSeqRef = useRef(0);
  const logRef = useRef<HTMLPreElement>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const rt = run.runtime;
  const mounts = rt?.mounts ?? [];
  const prepArtifacts = prep?.artifacts ?? [];
  const stage = prep?.stage ?? (prepArtifacts.length > 0 ? "prepare_artifacts" : "prepare_image");
  const isPrepFailed = prep?.status === "failed";
  const allReady = stage === "ready" && !isPrepFailed;

  useEffect(() => {
    if (isPrepFailed || allReady) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isPrepFailed, allReady]);

  useEffect(() => {
    let active = true;
    let lastRefreshAt = 0;
    let pendingRefreshTimer: number | null = null;
    const seenSeqs = new Set<number>();
    setLogLines([]);

    const triggerRefresh = () => {
      if (!active) return;
      const now = Date.now();
      const elapsed = now - lastRefreshAt;
      if (elapsed >= 1000) {
        lastRefreshAt = now;
        onRefreshRef.current();
      } else if (pendingRefreshTimer === null) {
        pendingRefreshTimer = window.setTimeout(() => {
          pendingRefreshTimer = null;
          if (!active) return;
          lastRefreshAt = Date.now();
          onRefreshRef.current();
        }, 1000 - elapsed);
      }
    };

    const appendChunk = (data: unknown, seq?: number) => {
      if (seq !== undefined && Number.isFinite(seq)) {
        if (seenSeqs.has(seq)) return;
        seenSeqs.add(seq);
      }
      if (!data || typeof data !== "object") return;
      const rec = data as Record<string, unknown>;
      const rawText =
        typeof rec.data === "string"
          ? rec.data
          : typeof rec.detail === "string"
            ? rec.detail
            : typeof rec.summary === "string"
              ? rec.summary
              : typeof rec.message === "string"
                ? rec.message
                : "";
      if (!rawText) return;
      const stream: "stdout" | "stderr" | undefined =
        rec.stream === "stderr"
          ? "stderr"
          : rec.stream === "stdout"
            ? "stdout"
            : rec.status === "failed" ||
                rec.type === "control.blocked" ||
                rec.type === "control.error"
              ? "stderr"
              : undefined;
      const parts = rawText
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .map((text): PrepareLogLine => {
          logLineSeqRef.current += 1;
          return stream
            ? { id: logLineSeqRef.current, text, stream }
            : { id: logLineSeqRef.current, text };
        });
      if (!parts.length) return;
      setLogLines((prev) => [...prev, ...parts].slice(-200));
    };

    const isPrepareLogPayload = (subject: string, obj: Record<string, unknown> | null): boolean => {
      const t = typeof obj?.type === "string" ? obj.type : "";
      if (subject.includes(".job") || t.includes("prepare_runtime")) return true;
      if (t === "run.runtime_prepare_updated" && obj?.status === "failed") return true;
      return false;
    };

    const unsub = Api.subscribeRunLive(
      run.runId,
      (m) => {
        if (!active) return;
        const obj =
          m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null;
        const t = typeof obj?.type === "string" ? obj.type : "";
        const liveSeq =
          typeof m.seq === "number"
            ? m.seq
            : typeof obj?.liveSeq === "number"
              ? obj.liveSeq
              : undefined;
        if (isPrepareLogPayload(m.subject, obj)) {
          appendChunk(m.data, liveSeq);
        }
        if (
          t === "run.runtime_prepare_updated" ||
          t === "run.status_changed" ||
          t === "need.opened" ||
          t === "need.resolved" ||
          (typeof obj?.data === "string" && obj.data.includes("[prepare_runtime]"))
        ) {
          triggerRefresh();
        }
      },
      setLiveStatus,
      (snap) => {
        if (!active) return;
        for (const entry of snap.entries) {
          const obj =
            entry.data && typeof entry.data === "object"
              ? (entry.data as Record<string, unknown>)
              : null;
          if (isPrepareLogPayload(entry.subject, obj)) {
            appendChunk(entry.data, entry.seq);
          }
        }
      },
    );

    const poll = window.setInterval(() => {
      lastRefreshAt = Date.now();
      onRefreshRef.current();
    }, 4000);
    return () => {
      active = false;
      if (pendingRefreshTimer !== null) window.clearTimeout(pendingRefreshTimer);
      unsub();
      window.clearInterval(poll);
    };
  }, [run.runId]);

  useEffect(() => {
    if (!isPrepFailed || !prep?.detail) return;
    const detail = prep.detail;
    setLogLines((prev) => {
      if (prev.length > 0) return prev;
      logLineSeqRef.current += 1;
      return [{ id: logLineSeqRef.current, text: detail, stream: "stderr" }];
    });
  }, [isPrepFailed, prep?.detail]);

  const logCount = logLines.length;
  useEffect(() => {
    if (logCount > 0 && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logCount]);

  const startedAtMs = prep?.startedAt ?? (Date.parse(run.createdAt) || nowMs);
  const showArtifactStage =
    stage === "prepare_artifacts" || prepArtifacts.length > 0 || mounts.length > 0;
  const activeStages = showArtifactStage
    ? RUNTIME_PREPARE_STAGES_WITH_ARTIFACTS
    : RUNTIME_PREPARE_STAGES;
  const stageIdx = showArtifactStage
    ? stage === "ready" || stage === "verify_wall"
      ? 3
      : stage === "allocate_device"
        ? 2
        : stage === "prepare_image"
          ? 1
          : 0
    : stage === "ready" || stage === "verify_wall"
      ? 2
      : stage === "allocate_device"
        ? 1
        : 0;
  const artifactRows: readonly Api.RuntimePrepareArtifactProgress[] =
    prepArtifacts.length > 0
      ? prepArtifacts
      : mounts.map((m) => ({
          artifact: m.artifact,
          ...(m.provider ? { provider: m.provider } : {}),
          stage: "pending" as const,
          bytesDone: 0,
          bytesTotal: 0,
          ...(m.digest ? { digest: m.digest } : {}),
        }));
  const storageTargetLabel =
    prep?.storageTarget === "runner_host"
      ? "Runner host cache"
      : prep?.storageTarget === "container_volume"
        ? "Container volume"
        : "";
  const runtimeSource = rt?.image
    ? rt.image
    : rt?.dockerfile
      ? `Dockerfile (${rt.dockerfile})`
      : rt?.dockerfileInline
        ? "runtime.dockerfile_inline (Judge Snapshot)"
        : prep?.image || "Runner default container";

  const totalArtBytes = artifactRows.reduce((sum, a) => sum + (a.bytesTotal ?? 0), 0);
  const doneArtBytes = artifactRows.reduce(
    (sum, a) =>
      sum + (a.stage === "cached" ? (a.bytesTotal ?? a.bytesDone ?? 0) : (a.bytesDone ?? 0)),
    0,
  );
  const artPct =
    totalArtBytes > 0
      ? Math.min(100, Math.round((doneArtBytes / totalArtBytes) * 100))
      : artifactRows.length > 0 && artifactRows.every((a) => a.stage === "cached")
        ? 100
        : undefined;
  const activeArtRate = formatTransferRate(
    artifactRows.find((a) => a.stage === "downloading" && (a.rateBps ?? 0) > 0)?.rateBps,
  );
  const elapsedEndMs = isPrepFailed || allReady ? (prep?.updatedAt ?? nowMs) : nowMs;
  const elapsedLabel = formatElapsedMmSs(startedAtMs, elapsedEndMs);
  const prepareBlockingNeed = openNeeds.find(
    (n) => (!n.status || n.status === "open") && isPrepareBlockingNeed(n),
  );
  const errorDetail =
    prep?.detail?.trim() ||
    prepareBlockingNeed?.summary?.trim() ||
    "Runtime preparation failed on the runner. Inspect the log tail below, adjust runtime config if needed, or retry.";
  const extraNeedSummary =
    prep?.detail?.trim() &&
    prepareBlockingNeed?.summary?.trim() &&
    prepareBlockingNeed.summary.trim() !== prep.detail.trim() &&
    !prep.detail.includes(prepareBlockingNeed.summary.trim())
      ? prepareBlockingNeed.summary.trim()
      : "";

  const stepFlowItems: M.StepFlowItem[] = activeStages.map((st, idx) => {
    const status: M.StepFlowStatus = allReady
      ? "done"
      : idx < stageIdx
        ? "done"
        : idx === stageIdx
          ? isPrepFailed
            ? "failed"
            : "active"
          : "pending";
    let detail: string = status === "done" ? "Complete" : status === "failed" ? "Failed" : "Queued";
    let progressPct: number | undefined;
    if (status === "failed") {
      detail = prep?.detail
        ? prep.detail.slice(0, 64)
        : (PREPARE_STAGE_FAIL_LABEL[st.id] ?? "Failed");
    } else if (st.id === "prepare_artifacts") {
      if (status === "done") {
        detail =
          totalArtBytes > 0
            ? `${formatArtifactBytes(totalArtBytes)} · verified`
            : `${artifactRows.length} verified`;
      } else if (status === "active") {
        const verifying = artifactRows.some((a) => a.stage === "verifying");
        if (verifying) {
          detail = "Verifying SHA-256";
          progressPct = 100;
        } else if (artPct !== undefined) {
          detail = activeArtRate ? `${artPct}% · ${activeArtRate}` : `${artPct}%`;
          progressPct = artPct;
        } else {
          detail = "Resolving manifest";
        }
      }
    } else if (status === "active") {
      detail =
        st.id === "prepare_image"
          ? "Pulling / building image"
          : st.id === "allocate_device"
            ? "Binding runner devices"
            : "Checking egress block";
    } else if (status === "done") {
      detail =
        st.id === "prepare_image"
          ? prep?.imageDigest
            ? shortDigest(prep.imageDigest)
            : "Image ready"
          : st.id === "allocate_device"
            ? "Devices reserved"
            : "Wall verified";
    }
    return {
      id: st.id,
      label: st.label,
      status,
      detail,
      meta:
        status === "active"
          ? elapsedLabel
          : status === "failed"
            ? "ERR"
            : status === "done"
              ? "OK"
              : "—",
      ...(progressPct !== undefined ? { progressPct } : {}),
      testId: `prepare-stage-${st.id}`,
    };
  });

  const handleCopyLog = () => {
    const text = logLines.map((l) => l.text).join("\n");
    if (!text) return;
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedLog(true);
      window.setTimeout(() => setCopiedLog(false), 2000);
    });
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div
        data-testid="runtime-preparing-screen"
        className="mx-auto flex max-w-[960px] flex-col gap-5 px-5 py-6"
      >
        <section className="flex flex-col gap-4 rounded-md border bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                {isPrepFailed ? (
                  <CircleAlertIcon
                    className="size-4 shrink-0 text-wrong"
                    aria-hidden="true"
                    data-testid="runtime-prepare-failed-icon"
                  />
                ) : allReady ? (
                  <CheckIcon className="size-4 shrink-0 text-good" aria-hidden="true" />
                ) : (
                  <LoaderCircleIcon
                    className="size-4 shrink-0 animate-spin text-brand-accent"
                    aria-hidden="true"
                  />
                )}
                <h2 className="text-base font-semibold text-foreground">
                  {isPrepFailed
                    ? stage === "prepare_artifacts"
                      ? "Artifact staging failed"
                      : "Runtime prepare failed"
                    : allReady
                      ? "Runtime ready"
                      : stage === "prepare_artifacts"
                        ? "Staging & verifying artifacts"
                        : "Preparing runtime image"}
                  {prep?.machineId ? (
                    <>
                      {" "}
                      on <span className="font-mono">{prep.machineId}</span>
                    </>
                  ) : null}
                </h2>
                <P.Badge
                  variant="outline"
                  data-testid="runtime-prepare-elapsed"
                  className="font-mono text-xs tabular-nums"
                >
                  {elapsedLabel}
                </P.Badge>
                {storageTargetLabel && (
                  <P.Badge
                    variant="outline"
                    data-testid="runtime-prepare-storage-target"
                    className="font-mono text-[11px]"
                  >
                    {storageTargetLabel}
                  </P.Badge>
                )}
              </div>
              <p className="text-xs text-quiet">
                {isPrepFailed
                  ? "Preparation stopped before execution. You remain on this screen with the live runner log preserved so you can inspect the failure and retry in place."
                  : showArtifactStage
                    ? "Stages and verifies read-only artifacts and the runtime image before attempts start (or after a Tier 3 runtime edit). Offline execution stays blocked until digests are verified."
                    : "Runs once per OCI digest before Attempt 1 (or after a Tier 3 runtime edit), then caches locally on the runner. Attempts stay blocked until the digest is pinned and the offline wall is verified."}
              </p>
            </div>
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-quiet">
              <M.Dot
                tone={liveStatus === "open" ? "good" : liveStatus === "error" ? "wrong" : "needs"}
                className="size-1.5"
              />
              {liveStatus === "open"
                ? "LIVE"
                : liveStatus === "error"
                  ? "RECONNECTING"
                  : "CONNECTING"}
            </span>
          </div>

          {/* Connected Magnesium Instrument Track (3 stages normally, 4 when artifact mounts exist) */}
          <div className="border-t pt-3.5">
            <M.StepFlow
              label="Runtime preparation stages"
              data-testid="runtime-prepare-step-flow"
              steps={stepFlowItems}
            />
          </div>

          {/* Inline failure diagnostics & single set of recovery actions */}
          {isPrepFailed && (
            <M.Callout
              tone="wrong"
              data-testid="prepare-error-callout"
              eyebrow={`prepare_runtime failed · stage: ${stage}`}
              title={
                stage === "prepare_artifacts"
                  ? "Artifact staging failed"
                  : "Runtime preparation failed"
              }
              action={
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                  {canWriteRun && (
                    <M.Act
                      look="main"
                      data-testid="prepare-retry-btn"
                      disabled={Boolean(busy)}
                      onClick={onRetryPrepare}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      {busy === "retry-prepare" ? "Retrying…" : "Retry prepare"}
                    </M.Act>
                  )}
                  {canWriteRun && (
                    <M.Act
                      data-testid="prepare-edit-config-btn"
                      disabled={Boolean(busy)}
                      onClick={onEditRuntimeConfig}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Edit runtime config
                    </M.Act>
                  )}
                  <M.Act
                    look="text"
                    data-testid="prepare-open-run-btn"
                    onClick={onOpenRun}
                    className="h-7.5 px-2 text-xs"
                  >
                    Open run
                  </M.Act>
                </div>
              }
            >
              <div className="flex flex-col gap-1">
                <span>{errorDetail}</span>
                {extraNeedSummary && <span className="text-quiet">{extraNeedSummary}</span>}
              </div>
            </M.Callout>
          )}

          {/* Per-artifact staging & SHA-256 verification progress */}
          {showArtifactStage && artifactRows.length > 0 && (
            <div className="flex flex-col gap-2" data-testid="runtime-prepare-artifacts">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  Staged read-only artifacts ({artifactRows.length})
                </span>
                {storageTargetLabel && (
                  <span className="font-mono text-[11px] text-quiet">
                    Storage: {storageTargetLabel} · mounted :ro
                  </span>
                )}
              </div>
              <M.HairlineList>
                {artifactRows.map((item) => {
                  const meta = artifactStageMeta(item.stage);
                  const bytesDone = item.bytesDone ?? 0;
                  const bytesTotal = item.bytesTotal ?? 0;
                  const pct =
                    item.stage === "cached"
                      ? 100
                      : bytesTotal > 0
                        ? Math.min(100, Math.round((bytesDone / bytesTotal) * 100))
                        : 0;
                  const rate = formatTransferRate(item.rateBps);
                  const hasBytes = bytesTotal > 0 || bytesDone > 0;
                  return (
                    <div
                      key={`${item.provider ?? "core"}-${item.artifact}`}
                      data-testid={`prepare-artifact-row-${item.artifact}`}
                      className="flex flex-col gap-1.5 px-3 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="truncate font-mono font-semibold text-foreground">
                            {item.artifact}
                          </span>
                          {item.provider && (
                            <span className="rounded-sm border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] text-quiet">
                              {item.provider}
                            </span>
                          )}
                          {item.digest && (
                            <span
                              title={item.digest}
                              className="inline-flex items-center gap-1 font-mono text-[11px] text-good"
                            >
                              <CheckIcon className="size-3" aria-hidden="true" />
                              {shortDigest(item.digest)}
                            </span>
                          )}
                        </div>
                        <M.Status tone={meta.tone}>{meta.label}</M.Status>
                      </div>

                      {(hasBytes || item.stage === "downloading" || item.stage === "verifying") && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <M.UtilBar
                            pct={pct}
                            widthClass="w-[140px]"
                            tone={meta.tone}
                            label={
                              bytesTotal > 0
                                ? `${formatArtifactBytes(bytesDone)} / ${formatArtifactBytes(bytesTotal)}`
                                : hasBytes
                                  ? formatArtifactBytes(bytesDone)
                                  : `${pct}%`
                            }
                          />
                          {rate && (
                            <span className="font-mono text-[11px] text-quiet tabular-nums">
                              {rate}
                            </span>
                          )}
                        </div>
                      )}

                      {item.detail && (
                        <div
                          className={
                            item.stage === "failed"
                              ? "text-[11.5px] text-wrong"
                              : "text-[11.5px] text-quiet"
                          }
                        >
                          {item.detail}
                        </div>
                      )}
                    </div>
                  );
                })}
              </M.HairlineList>
            </div>
          )}

          {/* Compact runtime summary */}
          <div className="flex flex-col gap-1 rounded-md border bg-sidebar px-3.5 py-2.5 text-xs text-soft">
            <div>
              <strong className="font-semibold text-foreground">Runtime:</strong>{" "}
              <span className="font-mono text-foreground">{runtimeSource}</span>
              {prep?.imageDigest && (
                <span className="ml-1.5 font-mono text-quiet" title={prep.imageDigest}>
                  ({shortDigest(prep.imageDigest)})
                </span>
              )}
            </div>
            {mounts.length > 0 && (
              <div>
                <strong className="font-semibold text-foreground">Read-only mounts:</strong>{" "}
                <span className="font-mono">
                  {mounts
                    .map((m) => `${m.artifact} → ${m.target}:ro${m.env ? ` (${m.env})` : ""}`)
                    .join(" · ")}
                </span>
              </div>
            )}
            <div>
              <strong className="font-semibold text-foreground">Wall limits:</strong>{" "}
              <span className="font-mono">
                tmpfs {rt?.tmpfsMb ?? Api.DEFAULT_RUNTIME_TMPFS_MB} MiB (
                {rt?.tmpfsExec ? "exec" : "noexec"}) ·{" "}
                {rt?.maxProcs ?? Api.DEFAULT_RUNTIME_MAX_PROCS} pids · --network=none
              </span>
            </div>
            {!isPrepFailed && prep?.detail && <div className="text-quiet">{prep.detail}</div>}
          </div>
        </section>

        {/* Live prepare_runtime log tail */}
        <section className="overflow-hidden rounded-md border bg-card">
          <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
            <span className="text-xs font-semibold text-foreground">
              Runner <span className="font-mono">prepare_runtime</span> log
            </span>
            <div className="flex items-center gap-2.5">
              <span
                data-testid="runtime-prepare-log-status"
                className={`font-mono text-[11px] tabular-nums ${
                  isPrepFailed
                    ? "font-semibold text-wrong"
                    : allReady
                      ? "font-semibold text-good"
                      : "text-quiet"
                }`}
              >
                {(() => {
                  const state = isPrepFailed ? "failed" : allReady ? "ready" : "streaming";
                  return logLines.length > 0
                    ? `${logLines.length} ${logLines.length === 1 ? "line" : "lines"} · ${state}`
                    : state[0]?.toUpperCase() + state.slice(1);
                })()}
              </span>
              {logLines.length > 0 && (
                <button
                  type="button"
                  onClick={handleCopyLog}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-sm font-sans text-[11px] font-medium text-soft outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {copiedLog ? "Copied" : "Copy log"}
                </button>
              )}
            </div>
          </div>
          <pre
            ref={logRef}
            data-testid="runtime-prepare-log"
            className="m-0 max-h-[300px] overflow-auto bg-background px-3.5 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-soft"
          >
            {logLines.length > 0
              ? logLines.map((line, i) => (
                  <span
                    key={line.id}
                    data-log-stream={line.stream ?? "stdout"}
                    className={line.stream === "stderr" ? "text-wrong" : undefined}
                  >
                    {line.text}
                    {i < logLines.length - 1 ? "\n" : ""}
                  </span>
                ))
              : prep?.detail ||
                "Waiting for runner prepare_runtime output (pulling or building image digest)…"}
          </pre>
        </section>
      </div>
    </div>
  );
}

export function buildAttemptExplorerHash(
  runId: string,
  attemptId: string,
  stepId?: string | null,
): string {
  const qs = new URLSearchParams({
    run: runId,
    attempt: attemptId,
    source: "attempt_log",
  });
  if (stepId) qs.set("step", stepId);
  return `#/explorer?${qs.toString()}`;
}

export interface AttemptLogsState {
  readonly loading: boolean;
  readonly loadingMore?: boolean;
  readonly data?: Api.AttemptsLogsResult;
  readonly error?: string;
}

function formatAttemptLogBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 2) {
    const mib = bytes / 1024 ** 2;
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024;
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

function formatAttemptLogTime(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function AttemptDiffPanel({
  attempt,
  run,
  client,
  onNavigate,
  seqById,
  diffEntry,
  compareTo,
  onChangeCompareTo,
  busy,
  onRejudge,
  onInvalidate,
  onPromote,
  maxHeight = "max-h-[380px]",
  initialSubTab = "diff",
  initialLogsState,
  initialStepFilter = null,
}: {
  attempt: IndexedAttempt | undefined;
  run: Api.RunDetail;
  client?: ThermiteClient;
  onNavigate?: (hash: string) => void;
  seqById?: ReadonlyMap<string, number>;
  diffEntry: DiffCacheEntry | undefined;
  compareTo: Api.AttemptDiffCompareTo;
  onChangeCompareTo: (next: Api.AttemptDiffCompareTo) => void;
  busy: boolean;
  onRejudge: (a: IndexedAttempt) => void;
  onInvalidate: (a: IndexedAttempt) => void;
  onPromote: (a: IndexedAttempt) => void;
  maxHeight?: string;
  initialSubTab?: "diff" | "logs";
  initialLogsState?: AttemptLogsState;
  initialStepFilter?: string | null;
}) {
  const [subTab, setSubTab] = useState<"diff" | "logs">(initialSubTab);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(initialStepFilter);
  const [logStream, setLogStream] = useState<"all" | "stdout" | "stderr">("all");
  const [logsState, setLogsState] = useState<AttemptLogsState | null>(initialLogsState ?? null);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [logsReloadSeq, setLogsReloadSeq] = useState(0);
  const prevAttemptIdRef = useRef<string | undefined>(attempt?.attemptId);
  const seededLogsRef = useRef<boolean>(Boolean(initialLogsState));
  const logsReqSeqRef = useRef(0);

  useEffect(() => {
    if (prevAttemptIdRef.current === attempt?.attemptId) return;
    prevAttemptIdRef.current = attempt?.attemptId;
    seededLogsRef.current = false;
    setSelectedStepId(null);
    setLogStream("all");
    setLogsState(null);
  }, [attempt?.attemptId]);

  useEffect(() => {
    void logsReloadSeq;
    if (subTab !== "logs" || !attempt) return;
    if (seededLogsRef.current) {
      seededLogsRef.current = false;
      return;
    }
    const seq = ++logsReqSeqRef.current;
    let active = true;
    setLogsState((prev) => ({
      loading: true,
      ...(prev?.data ? { data: prev.data } : {}),
    }));
    void Api.getAttemptLogs(
      {
        runId: run.runId,
        attemptId: attempt.attemptId,
        ...(selectedStepId ? { stepId: selectedStepId } : {}),
        ...(logStream !== "all" ? { stream: logStream } : {}),
        limit: 200,
      },
      client,
    ).then(
      (data) => {
        if (!active || seq !== logsReqSeqRef.current) return;
        setLogsState({ loading: false, data });
      },
      (e) => {
        if (!active || seq !== logsReqSeqRef.current) return;
        setLogsState({ loading: false, error: Api.errMsg(e) });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, client, logStream, logsReloadSeq, run.runId, selectedStepId, subTab]);

  if (!attempt) {
    return (
      <M.Nothing>
        Select an attempt from the chart or table to inspect its diff, logs, and verdict.
      </M.Nothing>
    );
  }
  const vis = attemptVisual(attempt, run.championAttemptId, run.mode);
  const canPromote = canManuallyPromoteAttempt(run, attempt, busy);
  const diff = diffEntry?.data;
  const usageCompact = formatUsageCompact(attempt.usage);
  const stepResults = attempt.stepResults ?? [];
  const isFrontier = Boolean(
    attempt.isFrontier ||
      (run.goalFrontier?.frontierAttemptId &&
        run.goalFrontier.frontierAttemptId === attempt.attemptId),
  );
  const parentSeq = attempt.parentId ? seqById?.get(attempt.parentId) : undefined;
  const baseLabel = formatAttemptBaseLabel(
    attempt,
    seqById ?? new Map(),
    run.mode === "goal" || run.mode === "hill_climb",
  );
  const durationShort = formatDurationShort(attempt.durationMs);
  const frontierStageLabel = formatGoalFrontierStage(attempt.frontierStage);
  const showJobError = Boolean(
    attempt.jobError &&
      !stepResults.some((step) => step.error?.trim() === attempt.jobError?.trim()),
  );
  const resolvedBaseSha =
    compareTo === "epoch_base"
      ? (run.goalFrontier?.epochBaseCommitRef ?? null)
      : (diff?.parentCommitRef ?? attempt.baseCommitRef ?? diff?.parentRef ?? null);
  const explorerHref = buildAttemptExplorerHash(run.runId, attempt.attemptId, selectedStepId);
  const logsData = logsState?.data;
  const logEntries = logsData?.entries ?? [];
  const isLogsTruncated = Boolean(
    logsData?.streams.some((s) => s.truncated) || logEntries.some((e) => e.truncated),
  );

  const handleOpenInExplorer = () => {
    if (onNavigate) onNavigate(explorerHref);
    else window.location.hash = explorerHref;
  };

  const handleLoadMoreLogs = () => {
    if (!logsData?.nextCursor || logsState?.loadingMore) return;
    const seq = ++logsReqSeqRef.current;
    setLogsState((prev) => (prev ? { ...prev, loadingMore: true } : prev));
    void Api.getAttemptLogs(
      {
        runId: run.runId,
        attemptId: attempt.attemptId,
        ...(selectedStepId ? { stepId: selectedStepId } : {}),
        ...(logStream !== "all" ? { stream: logStream } : {}),
        limit: 200,
        cursor: logsData.nextCursor,
      },
      client,
    ).then(
      (more) => {
        if (seq !== logsReqSeqRef.current) return;
        setLogsState((prev) => {
          const existing = prev?.data?.entries ?? [];
          const seen = new Set(existing.map((e) => e.id));
          const extra = more.entries.filter((e) => !seen.has(e.id));
          return {
            loading: false,
            loadingMore: false,
            data: { ...more, entries: [...existing, ...extra] },
          };
        });
      },
      (e) => {
        if (seq !== logsReqSeqRef.current) return;
        setLogsState((prev) => ({
          loading: false,
          loadingMore: false,
          ...(prev?.data ? { data: prev.data } : {}),
          error: Api.errMsg(e),
        }));
      },
    );
  };

  const handleCopyLogs = () => {
    if (logEntries.length === 0) return;
    const text = logEntries
      .map(
        (line) =>
          `[${formatAttemptLogTime(line.atMs)}] [${line.stream}${line.stepId ? `:${line.stepId}` : ""}] ${line.message}`,
      )
      .join("\n");
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedLogs(true);
      setTimeout(() => setCopiedLogs(false), 1800);
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono text-sm text-foreground tabular-nums">#{attempt.seq}</strong>
          <M.Status tone={vis.tone}>{vis.label}</M.Status>
          {isFrontier && (
            <span
              data-testid="attempt-detail-frontier"
              className="inline-flex h-5 flex-none items-center rounded-sm border border-border bg-brand-accent-tint px-1.5 font-mono text-[10.5px] font-semibold text-brand-accent"
            >
              Frontier
            </span>
          )}
          {attempt.metricDelta !== undefined && (
            <span
              className={`text-xs font-semibold tabular-nums ${deltaColorClass(attempt.metricDelta)}`}
            >
              {formatDeltaPct(attempt.metricDelta)}
            </span>
          )}
          <span className="ml-auto inline-flex min-w-0 max-w-full">
            <M.CopyId id={attempt.commitRef} label="commit ref" />
          </span>
        </div>
        <div className="text-[13px] font-semibold text-foreground">
          {attempt.summary || attempt.attemptId}
        </div>
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-quiet">
          <span>{attempt.laneId}</span>
          {baseLabel && (
            <>
              <span>·</span>
              <span data-testid="attempt-detail-base">{baseLabel}</span>
            </>
          )}
          {frontierStageLabel && (
            <>
              <span>·</span>
              <span>{frontierStageLabel}</span>
            </>
          )}
          {durationShort && (
            <>
              <span>·</span>
              <span className="tabular-nums">{durationShort}</span>
            </>
          )}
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
          {attempt.model?.modelId && (
            <>
              <span>·</span>
              <span>{MP.formatModelShort(attempt.model.modelId, attempt.model.effort)}</span>
            </>
          )}
          {usageCompact && attempt.usage && (
            <>
              <span>·</span>
              <span className="tabular-nums" title={formatUsageTooltip(attempt.usage)}>
                {usageCompact}
              </span>
            </>
          )}
          {attempt.runtimeImageDigest && (
            <>
              <span>·</span>
              <span className="tabular-nums" title={attempt.runtimeImageDigest}>
                {shortDigest(attempt.runtimeImageDigest)}
              </span>
            </>
          )}
        </div>
      </div>

      {attempt.status === "aborted" && attempt.abortedReason && (
        <M.Callout
          tone={vis.tone === "wrong" ? "wrong" : vis.tone === "needs" ? "needs" : "neutral"}
          data-testid="attempt-aborted-reason"
          className="px-3 py-2"
        >
          <div className="flex flex-col gap-1 text-xs">
            <strong className="text-foreground">Aborted reason</strong>
            <pre className="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
              {attempt.abortedReason}
            </pre>
          </div>
        </M.Callout>
      )}

      {(attempt.verdictSummary || attempt.verdictOutcome || attempt.judgePlugin) && (
        <M.Callout tone="neutral" className="px-3 py-2">
          <span className="text-xs">
            <strong className="text-foreground">Judge verdict:</strong>{" "}
            {attempt.verdictSummary || capitalizeStatus(attempt.verdictOutcome ?? "")}
            {attempt.judgePlugin ? (
              <span className="ml-1 font-mono text-[11px] text-quiet">({attempt.judgePlugin})</span>
            ) : null}
          </span>
        </M.Callout>
      )}

      {showJobError && attempt.jobError && (
        <div
          data-testid="attempt-job-error"
          className="overflow-hidden rounded-md border border-wrong-edge bg-card"
        >
          <div className="border-b bg-surface-header px-3 py-1.5 text-[11.5px] font-semibold text-wrong">
            Job error
          </div>
          <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words bg-sidebar px-3 py-2 font-mono text-[11px] leading-relaxed text-wrong">
            {attempt.jobError}
          </pre>
        </div>
      )}

      {stepResults.length > 0 && (
        <div
          data-testid="attempt-step-results"
          className="divide-y overflow-hidden rounded-md border bg-card"
        >
          <div className="flex items-center justify-between gap-2 bg-surface-header px-3 py-1.5 text-[11.5px] font-semibold text-quiet">
            <span>Shared-workspace steps ({stepResults.length})</span>
            <span className="font-mono font-normal">Click step to filter logs</span>
          </div>
          {stepResults.map((step) => {
            const stepTone: M.Tone =
              step.outcome === "ok"
                ? "good"
                : step.outcome === "skipped"
                  ? "none"
                  : step.outcome === "timeout"
                    ? "needs"
                    : "wrong";
            const stepLabel =
              step.outcome === "ok"
                ? "Pass"
                : step.outcome === "skipped"
                  ? "Skipped"
                  : step.outcome === "crash_infra"
                    ? "Infra"
                    : capitalizeStatus(step.outcome);
            const isStepSelected = selectedStepId === step.id;
            return (
              <div
                key={`${step.kind}:${step.id}`}
                className={`flex flex-col gap-1.5 px-3 py-2 text-xs transition-colors ${
                  isStepSelected ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]" : ""
                }`}
              >
                <button
                  type="button"
                  data-testid={`attempt-step-btn-${step.id}`}
                  aria-pressed={isStepSelected}
                  onClick={() => {
                    seededLogsRef.current = false;
                    setSelectedStepId((cur) => (cur === step.id ? null : step.id));
                    setSubTab("logs");
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex h-4.5 flex-none items-center rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10px] font-semibold text-soft">
                      {step.kind}
                    </span>
                    <span className="truncate font-mono text-foreground">{step.id}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                    {typeof step.exitCode === "number" && step.exitCode !== 0 && (
                      <span className="text-wrong">exit {step.exitCode}</span>
                    )}
                    {typeof step.durationMs === "number" && (
                      <span className="text-quiet">{(step.durationMs / 1000).toFixed(1)}s</span>
                    )}
                    <M.Status tone={stepTone}>{stepLabel}</M.Status>
                  </span>
                </button>
                {step.detail && (
                  <div className="whitespace-pre-wrap break-words font-mono text-[11px] text-quiet">
                    {step.detail}
                  </div>
                )}
                {step.error && (
                  <pre
                    data-testid={`step-error-${step.id}`}
                    className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-wrong-edge bg-sidebar px-2.5 py-2 font-mono text-[11px] leading-relaxed text-wrong"
                  >
                    {step.error}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}

      {attempt.goalChecks && attempt.goalChecks.length > 0 && (
        <div
          data-testid="attempt-goal-checks"
          className="divide-y overflow-hidden rounded-md border bg-card"
        >
          <div className="bg-surface-header px-3 py-1.5 text-[11.5px] font-semibold text-quiet">
            Goal checks ({attempt.goalChecks.filter((c) => c.passed).length}/
            {attempt.goalChecks.length} passed)
          </div>
          {attempt.goalChecks.map((gc) => (
            <div key={gc.goalId} className="flex flex-col gap-1.5 px-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-foreground" title={gc.command}>
                  {gc.goalId}
                </span>
                <span className="flex shrink-0 items-center gap-2 font-mono text-[11.5px] tabular-nums">
                  {gc.actual !== undefined && gc.target !== undefined && gc.op ? (
                    <span className="text-quiet">
                      {formatNumber(gc.actual)} {gc.op} {formatNumber(gc.target)}
                    </span>
                  ) : null}
                  <M.Status tone={gc.passed ? "good" : "wrong"}>
                    {gc.passed ? "Pass" : "Fail"}
                  </M.Status>
                </span>
              </div>
              {gc.detail && (
                <pre
                  data-testid={`goal-check-detail-${gc.goalId}`}
                  className={`m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-sidebar px-2.5 py-1.5 font-mono text-[11px] leading-relaxed ${
                    gc.passed ? "border-border text-soft" : "border-wrong-edge text-wrong"
                  }`}
                >
                  {gc.detail}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <M.Segmented
          small
          label="Attempt detail view"
          chosen={subTab}
          onChoose={(v) => setSubTab(v as "diff" | "logs")}
          options={[
            { value: "diff", label: "Diff" },
            { value: "logs", label: "Logs" },
          ]}
        />
        <P.Button
          variant="outline"
          size="xs"
          data-testid="btn-open-attempt-in-explorer"
          onClick={handleOpenInExplorer}
        >
          Open in Explorer
          <ArrowRightIcon className="size-3" aria-hidden="true" />
        </P.Button>
      </div>

      {subTab === "diff" ? (
        run.hasRepository !== false ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <M.Segmented
                small
                label="Diff comparison base"
                chosen={compareTo}
                onChoose={(v) => onChangeCompareTo(v as Api.AttemptDiffCompareTo)}
                options={[
                  { value: "parent", label: "Incremental vs Parent" },
                  { value: "epoch_base", label: "Cumulative vs Epoch Base" },
                ]}
              />
              <span
                data-testid="attempt-diff-lineage"
                className="font-mono text-[11px] text-quiet tabular-nums"
              >
                {compareTo === "epoch_base"
                  ? "Epoch base"
                  : parentSeq !== undefined
                    ? `Parent #${parentSeq}`
                    : "Parent"}
                : {resolvedBaseSha ? resolvedBaseSha.slice(0, 10) : "HEAD"}..
                {attempt.commitRef.slice(0, 10)}
              </span>
            </div>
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
          </div>
        ) : (
          <M.Nothing>
            This run has no Git repository configured. Switch to Logs to inspect captured output.
          </M.Nothing>
        )
      ) : (
        <div data-testid="attempt-logs-panel" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <M.Segmented
                small
                label="Log stream filter"
                chosen={logStream}
                onChoose={(v) => {
                  seededLogsRef.current = false;
                  setLogStream(v as "all" | "stdout" | "stderr");
                }}
                options={[
                  { value: "all", label: "All" },
                  { value: "stdout", label: "stdout" },
                  { value: "stderr", label: "stderr" },
                ]}
              />
              {selectedStepId && (
                <span className="inline-flex h-6 items-center gap-1 rounded-sm border border-border bg-sidebar px-2 font-mono text-[11px] text-foreground">
                  <span>step:{selectedStepId}</span>
                  <button
                    type="button"
                    aria-label="Show all steps"
                    onClick={() => {
                      seededLogsRef.current = false;
                      setSelectedStepId(null);
                    }}
                    className="text-quiet hover:text-foreground"
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
            {logEntries.length > 0 && (
              <P.Button variant="outline" size="xs" onClick={handleCopyLogs}>
                {copiedLogs ? (
                  <>
                    <CheckIcon className="size-3 text-good" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <CopyIcon className="size-3" aria-hidden="true" />
                    Copy
                  </>
                )}
              </P.Button>
            )}
          </div>

          {isLogsTruncated && logsData && (
            <M.Callout tone="needs" data-testid="attempt-logs-truncated" className="px-3 py-2">
              <span className="text-xs">
                <strong className="text-foreground">
                  Job log truncated at {formatAttemptLogBytes(logsData.maxJobLogBytes)} per-job cap
                  · Retention {logsData.retentionDays}d
                </strong>{" "}
                — earliest 75% and latest 25% kept.
              </span>
            </M.Callout>
          )}

          {logsState?.loading && logEntries.length === 0 ? (
            <M.Loading what="Loading persisted attempt logs" />
          ) : logsState?.error && logEntries.length === 0 ? (
            <M.Callout
              tone="wrong"
              title="Unable to load attempt logs"
              action={
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => setLogsReloadSeq((n) => n + 1)}
                >
                  Retry
                </P.Button>
              }
            >
              {logsState.error}
            </M.Callout>
          ) : logEntries.length === 0 ? (
            <M.Empty
              action={
                selectedStepId || logStream !== "all" ? (
                  <P.Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      seededLogsRef.current = false;
                      setSelectedStepId(null);
                      setLogStream("all");
                    }}
                  >
                    Show all attempt logs
                  </P.Button>
                ) : undefined
              }
            >
              {selectedStepId || logStream !== "all"
                ? `No persisted log lines match${selectedStepId ? ` step "${selectedStepId}"` : ""}${logStream !== "all" ? ` (${logStream})` : ""}.`
                : "No persisted logs captured for this attempt yet."}
            </M.Empty>
          ) : (
            <div className="overflow-hidden rounded-md border bg-card">
              <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3 py-1.5 font-mono text-[11px] text-quiet">
                <span>
                  attempts.logs · {selectedStepId ?? "all steps"}
                  {logStream !== "all" ? ` · ${logStream}` : ""}
                </span>
                <span className="tabular-nums">
                  {logEntries.length} {logEntries.length === 1 ? "line" : "lines"}
                </span>
              </div>
              <div
                data-testid="attempt-logs-viewer"
                className={`${maxHeight} divide-y overflow-auto bg-background font-mono text-[11px] leading-relaxed`}
              >
                {logEntries.map((line) => {
                  const isErr = line.stream === "stderr" || line.level === "error";
                  const isWarn = !isErr && line.level === "warn";
                  const isSynthetic = line.meta?.synthetic === "truncation_marker";
                  return (
                    <div
                      key={line.id}
                      data-log-stream={line.stream}
                      className={`flex items-start gap-2 px-2.5 py-1 ${
                        isSynthetic ? "bg-needs-card text-needs" : ""
                      }`}
                    >
                      <span className="w-14 shrink-0 text-quiet tabular-nums">
                        {formatAttemptLogTime(line.atMs)}
                      </span>
                      <span
                        className={`w-12 shrink-0 ${
                          isErr ? "font-semibold text-wrong" : "text-quiet"
                        }`}
                      >
                        {line.stream}
                      </span>
                      <span
                        className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${
                          isErr ? "text-wrong" : isWarn ? "text-needs" : "text-foreground"
                        }`}
                      >
                        {line.message}
                      </span>
                    </div>
                  );
                })}
              </div>
              {logsData?.nextCursor && (
                <div className="flex justify-center border-t bg-surface-header/40 px-3 py-2">
                  <P.Button
                    variant="outline"
                    size="xs"
                    disabled={logsState?.loadingMore}
                    onClick={handleLoadMoreLogs}
                  >
                    {logsState?.loadingMore ? "Loading…" : "Load more lines"}
                  </P.Button>
                </div>
              )}
            </div>
          )}
        </div>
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
          <M.Act
            look="main"
            data-testid="btn-promote-attempt"
            onClick={() => onPromote(attempt)}
            className="h-7.5 px-2.5 text-xs"
          >
            {run.mode === "goal" ? "Promote" : "Promote champion"}
          </M.Act>
        )}
      </div>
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
  statusBadge,
  error,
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
  statusBadge?: M.SteeringStatusBadge | null;
  error?: string | null;
  onSubmit: (e: FormEvent) => void;
  onRemoveRule: (directiveId: string) => void;
  removingId: string;
  steerLog: readonly SteerLogEntry[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const directives = run.directives ?? [];
  const steerId = useId();
  const isTerminal = run.status === "completed" || run.status === "closed";
  return (
    <div className="flex flex-col gap-5">
      {isTerminal ? (
        <M.Callout tone="neutral" className="px-3 py-2">
          <span className="text-xs text-quiet">Run is {run.status} — steering is unavailable.</span>
        </M.Callout>
      ) : (
        <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-foreground">
              Send steering directive
            </span>
            {statusBadge && (
              <span className="inline-flex items-center gap-1 rounded-sm border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-foreground">
                <M.Dot tone={statusBadge.tone} className="size-1.5" />
                {statusBadge.label}
              </span>
            )}
          </div>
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
              disabled={!keepAsRule}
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
            className="max-w-none text-base md:text-sm"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-2 text-xs text-soft">
              <P.Checkbox
                id={`${steerId}-keep-rule`}
                checked={keepAsRule}
                onCheckedChange={(v) => setKeepAsRule(v === true)}
              />
              <label htmlFor={`${steerId}-keep-rule`} className="cursor-pointer select-none">
                Keep as active rule
              </label>
            </div>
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
          {error && (
            <M.Callout tone="wrong" className="px-2.5 py-2">
              <span className="text-xs font-medium text-wrong">{error}</span>
            </M.Callout>
          )}
        </form>
      )}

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

function RunJournalTab({ runId, client }: { runId: string; client: ThermiteClient }) {
  const [filter, setFilter] = useState<JournalFilter>("all");
  const [selectedId, setSelectedId] = useState("");
  const [itemCache, setItemCache] = useState<
    Record<string, { loading: boolean; data?: Api.KbItemDetail; error?: string }>
  >({});

  const journal = useAsync(
    async () => (await client.call("kb.search", { query: "", runId, limit: 50 })).hits,
    runId,
  );
  const hits = journal.data ?? [];

  const filtered = useMemo(
    () => (filter === "all" ? hits : hits.filter((hit) => journalWriterBucket(hit) === filter)),
    [hits, filter],
  );

  const loadItem = useCallback((itemId: string) => {
    setSelectedId(itemId);
    setItemCache((prev) => {
      if (prev[itemId]?.data || prev[itemId]?.loading) return prev;
      void Api.getKbItem(itemId).then(
        (res) => setItemCache((cur) => ({ ...cur, [itemId]: { loading: false, data: res.item } })),
        (err) =>
          setItemCache((cur) => ({ ...cur, [itemId]: { loading: false, error: Api.errMsg(err) } })),
      );
      return { ...prev, [itemId]: { loading: true } };
    });
  }, []);

  useEffect(() => {
    if (!filtered.length) return;
    if (!selectedId || !filtered.some((h) => h.itemId === selectedId)) {
      const first = filtered[0];
      if (first) loadItem(first.itemId);
    }
  }, [filtered, selectedId, loadItem]);

  const activeEntry = selectedId ? itemCache[selectedId] : undefined;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1160px] flex-col gap-4 px-5 py-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {JOURNAL_FILTERS.map((f) => {
              const count =
                f.id === "all"
                  ? hits.length
                  : hits.filter((h) => journalWriterBucket(h) === f.id).length;
              const active = filter === f.id;
              return (
                <P.Button
                  key={f.id}
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-pressed={active}
                  onClick={() => setFilter(f.id)}
                  className={
                    active
                      ? "border-brand-accent bg-brand-accent-tint text-brand-accent hover:bg-brand-accent-tint"
                      : "bg-background text-soft hover:text-foreground"
                  }
                >
                  {f.label} ({count})
                </P.Button>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <M.Act
              type="button"
              icon={RefreshCwIcon}
              disabled={journal.loading}
              onClick={() => void journal.refresh()}
              className="h-7.5 px-2.5 text-xs"
            >
              Refresh
            </M.Act>
            <M.Act icon={BookOpenIcon} href="#/knowledge" className="h-7.5 px-2.5 text-xs">
              Open Knowledge Base →
            </M.Act>
          </div>
        </div>

        {journal.loading && <M.Loading what="Loading run journal" />}
        {journal.error && <M.Failure said={journal.error} again={() => void journal.reload()} />}

        {!journal.loading && !journal.error && filtered.length === 0 && (
          <M.Empty
            action={
              <M.Act href="#/knowledge" icon={BookOpenIcon}>
                Browse Knowledge Base
              </M.Act>
            }
          >
            {hits.length === 0
              ? "No journal entries recorded for this run yet. Verdicts, advisor findings, and worker notes appear here automatically."
              : `No ${filter} entries recorded for this run yet.`}
          </M.Empty>
        )}

        {!journal.loading && !journal.error && filtered.length > 0 && (
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
            <div className="divide-y overflow-hidden rounded-md border bg-card">
              {filtered.map((hit) => {
                const selected = hit.itemId === selectedId;
                return (
                  <button
                    key={hit.itemId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => loadItem(hit.itemId)}
                    className={`flex w-full cursor-pointer flex-col gap-1 px-3.5 py-2.5 text-left text-xs outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                      selected
                        ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "bg-background"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <strong className="min-w-0 truncate text-[13px] font-semibold text-foreground">
                        {hit.title}
                      </strong>
                      <P.Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                        {hit.kind}
                      </P.Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-quiet">
                      {hit.slot && <span>{hit.slot}</span>}
                      {hit.outcome && (
                        <>
                          <span>·</span>
                          <span>{hit.outcome}</span>
                        </>
                      )}
                    </div>
                    {hit.snippet && (
                      <p className="line-clamp-2 text-[11.5px] text-soft">{hit.snippet}</p>
                    )}
                  </button>
                );
              })}
            </div>

            <section className="flex min-w-0 flex-col gap-3 rounded-md border bg-card p-5">
              {activeEntry?.loading ? (
                <M.Loading what="Loading journal entry" />
              ) : activeEntry?.error ? (
                <M.Wrong said={activeEntry.error} />
              ) : activeEntry?.data ? (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b pb-3">
                    <div className="min-w-0">
                      <h3 className="text-base font-semibold text-foreground">
                        {activeEntry.data.title}
                      </h3>
                      <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-quiet">
                        <span>slot: {activeEntry.data.slot}</span>
                        <span>·</span>
                        <span>kind: {activeEntry.data.kind}</span>
                        {activeEntry.data.outcome && (
                          <>
                            <span>·</span>
                            <span>outcome: {activeEntry.data.outcome}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>v{activeEntry.data.version}</span>
                        {activeEntry.data.updatedAt && (
                          <>
                            <span>·</span>
                            <span>{Api.formatRelativeAge(activeEntry.data.updatedAt)}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <M.CopyId id={activeEntry.data.itemId} label="item ID" />
                  </div>
                  <pre className="m-0 overflow-x-auto rounded-md border bg-sidebar/50 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                    {activeEntry.data.content || "(empty content)"}
                  </pre>
                  {activeEntry.data.versions && activeEntry.data.versions.length > 1 && (
                    <M.Fold title={`Version history (${activeEntry.data.versions.length})`}>
                      <div className="flex flex-col gap-2">
                        {activeEntry.data.versions.map((v) => (
                          <div
                            key={v.version}
                            className="rounded-md border bg-background p-2.5 text-xs"
                          >
                            <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[11px] text-quiet">
                              <span>
                                v{v.version} · {v.by}
                              </span>
                              <span>{Api.formatRelativeAge(v.at)}</span>
                            </div>
                            <div className="font-medium text-foreground">{v.title}</div>
                          </div>
                        ))}
                      </div>
                    </M.Fold>
                  )}
                </>
              ) : (
                <M.Nothing>Select an entry from the journal to read its full contents.</M.Nothing>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

registerBuiltInRunSummaryViews();

function SummarySlotHost({
  slot,
  client,
  runContext,
}: {
  slot: PluginSlotSpec;
  client: ThermiteClient;
  runContext: PluginRunSlotContext;
}) {
  return <>{slot.render({ client, pluginId: slot.id, runContext })}</>;
}

export function RunView({
  runId,
  client,
  grant,
  initialConfigSection,
  initialAttemptId,
  onNavigate,
  onRunsChanged,
}: {
  runId: string;
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  initialConfigSection?: string;
  initialAttemptId?: string;
  onNavigate?: (hash: string) => void;
  onRunsChanged?: () => void;
}) {
  const isMobile = useIsMobile();
  const summarySlots = usePluginSlots("run.summary.main");
  const [tab, setTab] = useState<RunTab>("summary");
  const [modelOpen, setModelOpen] = useState(false);
  const [modelDraft, setModelDraft] = useState<Api.RunModelConfig>({});
  const [applyMode, setApplyMode] = useState<Api.ModelApplyMode>("next_attempt");
  const [modelRefreshSeq, setModelRefreshSeq] = useState(0);
  const prevModelsRef = useRef<Api.RunModelConfig | undefined>(undefined);
  const [configOpen, setConfigOpen] = useState(false);
  const [configFocusSection, setConfigFocusSection] = useState<ConfigFocusSection | null>(null);
  const [localPendingRev, setLocalPendingRev] = useState<PendingCampaignRevisionInfo | null>(null);
  const [dismissedFailedPrepKey, setDismissedFailedPrepKey] = useState("");
  const deepLinkAppliedRef = useRef("");
  const attemptDeepLinkRef = useRef("");
  const [inspectorOpen, setInspectorOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  useEffect(() => {
    void runId;
    if (isMobile) {
      setInspectorOpen(false);
    }
  }, [isMobile, runId]);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("trace");
  const [selectedAttemptId, setSelectedAttemptId] = useState("");
  const [diffCompareTo, setDiffCompareTo] = useState<Api.AttemptDiffCompareTo>("parent");
  const [diffs, setDiffs] = useState<Record<string, DiffCacheEntry>>({});
  const [actErr, setActErr] = useState("");
  const [busy, setBusy] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [needNotes, setNeedNotes] = useState<Record<string, string>>({});
  const [blockedLiveMsgs, setBlockedLiveMsgs] = useState<Api.LiveMessage[]>([]);
  const [copiedKey, setCopiedKey] = useState("");
  const [attemptReason, setAttemptReason] = useState("");
  const [rulesPopoverOpen, setRulesPopoverOpen] = useState(false);

  // Unified run-scoped steering draft (survives Agent <-> Events and tab switches; resets on runId)
  const [steerLane, setSteerLane] = useState("");
  const [steerKind, setSteerKind] = useState<DirectiveKind>("focus");
  const [steerText, setSteerText] = useState("");
  const [keepAsRule, setKeepAsRule] = useState(false);
  const [steerSending, setSteerSending] = useState(false);
  const [steerStatusBadge, setSteerStatusBadge] = useState<M.SteeringStatusBadge | null>(null);
  const [steerError, setSteerError] = useState<string | null>(null);
  const [removingDirId, setRemovingDirId] = useState("");
  const [sessionSteers, setSessionSteers] = useState<SteerLogEntry[]>([]);

  const steerInputRef = useRef<HTMLTextAreaElement>(null);
  const steerBadgeTimerRef = useRef<number | null>(null);
  const diffRequestedRef = useRef(new Set<string>());

  const view = useAsync(async () => {
    const [run, a, n, ev, pv, cat] = await Promise.all([
      client.call("runs.get", { runId }),
      client.call("attempts.list", { runId, order: "desc" }),
      client.call("needs.list", { status: "open" }).catch(() => ({ needs: [] })),
      Api.listEvents({ runId, limit: 80 }).catch(() => ({ events: [] })),
      Api.listProviders().catch(() => ({ providers: [] as Api.ProviderRecord[] })),
      Api.getProviderCatalog().catch(() => ({ providers: [] as Api.ProviderCatalogItem[] })),
    ]);
    return {
      run,
      attempts: a.attempts,
      openNeeds: n.needs.filter((item) => item.runId === runId),
      events: ev.events,
      providers: pv.providers,
      catalog: cat.providers,
    };
  }, runId);

  const run = view.data?.run ?? null;
  const isBootstrapMode =
    run?.status === "bootstrapping" || run?.status === "awaiting_confirmation";
  const rawAttempts = view.data?.attempts ?? [];
  const latestAttemptEpoch = rawAttempts.reduce((m, a) => Math.max(m, a.judgeEpoch ?? 1), 0);
  const isRuntimePreparing =
    !isBootstrapMode &&
    shouldShowRuntimePrepareScreen(run, rawAttempts.length, {
      ...(rawAttempts.length > 0 ? { latestAttemptEpoch } : {}),
      ...(dismissedFailedPrepKey ? { dismissedFailedPrepKey } : {}),
    });
  const isPrepFailed = isRuntimePreparing && run?.runtimePrepare?.status === "failed";

  const openNeeds = view.data?.openNeeds ?? [];
  const persistedEvents = view.data?.events ?? [];
  const providers = view.data?.providers ?? [];
  const enabledProviders = useMemo(() => providers.filter((p) => p.enabled), [providers]);
  const catalog = view.data?.catalog;

  const liveRefreshRef = useRef<{ lastAt: number; timer: number | null }>({
    lastAt: 0,
    timer: null,
  });
  const viewRefreshRef = useRef(view.refresh);
  viewRefreshRef.current = view.refresh;

  const scheduleLiveRefresh = useCallback(() => {
    const tr = liveRefreshRef.current;
    const elapsed = Date.now() - tr.lastAt;
    if (elapsed >= 500) {
      tr.lastAt = Date.now();
      void viewRefreshRef.current();
    } else if (tr.timer === null) {
      tr.timer = window.setTimeout(() => {
        tr.timer = null;
        tr.lastAt = Date.now();
        void viewRefreshRef.current();
      }, 500 - elapsed);
    }
  }, []);

  const handleControlBlocked = useCallback(
    (msg: Api.LiveMessage) => {
      setBlockedLiveMsgs((prev) => [...prev.slice(-19), msg]);
      scheduleLiveRefresh();
    },
    [scheduleLiveRefresh],
  );
  const handleLiveReconnect = useCallback(() => void view.refresh(), [view]);

  const liveStore = useRunLiveStore({
    runId,
    enabled: Boolean(run) && !isBootstrapMode && !isRuntimePreparing,
    persistedEvents,
    persistedRunId: view.data?.run.runId,
    onControlBlocked: handleControlBlocked,
    onReconnect: handleLiveReconnect,
  });

  useEffect(() => {
    const liveIds = () =>
      liveStore
        .getSnapshot()
        .events.filter((e) => !e.subject.startsWith("domain."))
        .map((e) => e.id);
    let seen = new Set(liveIds());
    const unsub = liveStore.subscribe(() => {
      const evs = liveStore.getSnapshot().events;
      if (evs.length === 0) {
        seen.clear();
        return;
      }
      let refresh = false;
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i];
        if (!ev || ev.subject.startsWith("domain.")) continue;
        if (seen.has(ev.id)) break;
        seen.add(ev.id);
        if (shouldTriggerRunRefresh(ev)) refresh = true;
      }
      if (seen.size > 2500) seen = new Set(liveIds());
      if (refresh) scheduleLiveRefresh();
    });
    return () => {
      unsub();
      if (liveRefreshRef.current.timer !== null) {
        window.clearTimeout(liveRefreshRef.current.timer);
        liveRefreshRef.current.timer = null;
      }
    };
  }, [liveStore, scheduleLiveRefresh]);

  useEffect(() => {
    if (!runId) return;
    setTab("summary");
    setBlockedLiveMsgs([]);
    setNeedNotes({});
    setSelectedAttemptId("");
    setDiffCompareTo("parent");
    setDiffs({});
    setSessionSteers([]);
    setSteerLane("");
    setSteerKind("focus");
    setSteerText("");
    setKeepAsRule(false);
    setSteerStatusBadge(null);
    setSteerError(null);
    setRulesPopoverOpen(false);
    setActErr("");
    setConfirmClose(false);
    setConfigOpen(false);
    setConfigFocusSection(null);
    setLocalPendingRev(null);
    setDismissedFailedPrepKey("");
    deepLinkAppliedRef.current = "";
    attemptDeepLinkRef.current = "";
    diffRequestedRef.current.clear();
  }, [runId]);

  const openConfigSheet = useCallback((section?: ConfigFocusSection) => {
    setConfigFocusSection(section ?? null);
    setConfigOpen(true);
  }, []);

  // Support `#/runs/<runId>?config=paths|commands|limits|yaml|history` deep links
  useEffect(() => {
    const parsedSection = parseConfigQueryParam(initialConfigSection);
    if (!parsedSection || !run || isBootstrapMode) return;
    const key = `${runId}:${parsedSection}`;
    if (deepLinkAppliedRef.current === key) return;
    deepLinkAppliedRef.current = key;
    openConfigSheet(parsedSection);
  }, [initialConfigSection, isBootstrapMode, openConfigSheet, run, runId]);

  useEffect(() => {
    if (tab === "live") {
      setInspectorTab("diff");
    } else {
      setRulesPopoverOpen(false);
    }
  }, [tab]);

  useEffect(() => {
    return () => {
      if (steerBadgeTimerRef.current !== null) {
        window.clearTimeout(steerBadgeTimerRef.current);
      }
    };
  }, []);

  const chronologicalAttempts = useMemo<IndexedAttempt[]>(() => {
    const raw = view.data?.attempts ?? [];
    // `attempts.list` is fetched newest-first (`order: "desc"`), so reverse first to preserve
    // oldest-first creation order on identical/missing timestamps.
    const sorted = [...raw].reverse().sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
      const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return 0;
    });
    return sorted.map((item, idx) => ({ ...item, seq: idx + 1 }));
  }, [view.data?.attempts]);

  const attemptSeqById = useMemo(
    () => new Map(chronologicalAttempts.map((a) => [a.attemptId, a.seq])),
    [chronologicalAttempts],
  );

  const attemptsNewestFirst = useMemo(
    () => [...chronologicalAttempts].reverse(),
    [chronologicalAttempts],
  );

  // Support `#/runs/<runId>?attempt=<attemptId>` deep links from Explorer.
  useEffect(() => {
    const target = initialAttemptId?.trim();
    if (!target || !chronologicalAttempts.length) return;
    const key = `${runId}:${target}`;
    if (attemptDeepLinkRef.current === key) return;
    const match =
      chronologicalAttempts.find((a) => a.attemptId === target) ??
      chronologicalAttempts.find((a) => a.attemptId.startsWith(target));
    if (!match) return;
    attemptDeepLinkRef.current = key;
    setSelectedAttemptId(match.attemptId);
    setTab("attempts");
    setInspectorTab("diff");
    setInspectorOpen(true);
  }, [chronologicalAttempts, initialAttemptId, runId]);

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
    (attemptId: string, compareTo: Api.AttemptDiffCompareTo = "parent") => {
      const cacheKey = `${runId}:${attemptId}:${compareTo}`;
      if (diffRequestedRef.current.has(cacheKey)) return;
      diffRequestedRef.current.add(cacheKey);
      setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: true } }));
      void Api.getAttemptDiff(runId, attemptId, compareTo).then(
        (data) => setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, data } })),
        (err) =>
          setDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, error: Api.errMsg(err) } })),
      );
    },
    [runId],
  );

  useEffect(() => {
    if (!selectedAttempt || run?.runId !== runId || run?.hasRepository === false) return;
    if (inspectorOpen && (tab === "live" || inspectorTab === "diff")) {
      loadDiff(selectedAttempt.attemptId, diffCompareTo);
    }
  }, [
    selectedAttempt,
    run?.runId,
    run?.hasRepository,
    runId,
    tab,
    inspectorOpen,
    inspectorTab,
    diffCompareTo,
    loadDiff,
  ]);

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
      loadDiff(attemptId, diffCompareTo);
    },
    [diffCompareTo, loadDiff],
  );

  const openSteerInspector = useCallback(() => {
    if (tab === "live") {
      setRulesPopoverOpen(true);
      return;
    }
    setInspectorTab("steer");
    setInspectorOpen(true);
    window.requestAnimationFrame(() => {
      window.setTimeout(() => steerInputRef.current?.focus(), 30);
    });
  }, [tab]);

  const flashSteerBadge = useCallback((badge: M.SteeringStatusBadge) => {
    setSteerStatusBadge(badge);
    if (steerBadgeTimerRef.current !== null) {
      window.clearTimeout(steerBadgeTimerRef.current);
    }
    steerBadgeTimerRef.current = window.setTimeout(() => {
      setSteerStatusBadge(null);
      steerBadgeTimerRef.current = null;
    }, 8000);
  }, []);

  const submitSteering = useCallback(async () => {
    const clean = steerText.trim();
    if (!clean || steerSending) return;
    setSteerSending(true);
    setSteerError(null);
    setActErr("");
    try {
      const targetLane = steerLane.trim();
      if (keepAsRule) {
        await Api.addRunDirective(runId, {
          kind: steerKind,
          instruction: clean,
          ...(targetLane ? { laneId: targetLane } : {}),
        });
        liveStore.appendLocal({
          subject: `t.run.${runId}.live.terminal`,
          data: {
            ...(targetLane ? { laneId: targetLane } : {}),
            data: `[${steerKind.toUpperCase()}] ${clean}`,
            actor: "operator",
            delivery: "rule",
          },
          at: Date.now(),
        });
        setSessionSteers((prev) => [
          {
            id: `steer-${Date.now()}`,
            who: "owner",
            target: targetLane || "All lanes",
            kind: steerKind,
            text: clean,
            at: "just now",
          },
          ...prev.slice(0, 19),
        ]);
        setSteerText("");
        setKeepAsRule(false);
        flashSteerBadge({ tone: "working", label: "Saved rule" });
        notifyRunsChanged();
        onRunsChanged?.();
        await view.refresh();
      } else {
        const res = await Api.sendTerminalInput(runId, clean, targetLane || undefined);
        const delivery = res.delivery ?? "queued";
        setSessionSteers((prev) => [
          {
            id: `steer-${Date.now()}`,
            who: "owner",
            target: targetLane || "All lanes",
            kind: delivery,
            text: clean,
            at: "just now",
          },
          ...prev.slice(0, 19),
        ]);
        setSteerText("");
        flashSteerBadge(
          delivery === "live"
            ? { tone: "good", label: "Live" }
            : { tone: "needs", label: "Queued" },
        );
      }
    } catch (e) {
      setSteerError(Api.errMsg(e));
    } finally {
      setSteerSending(false);
    }
  }, [
    flashSteerBadge,
    keepAsRule,
    liveStore,
    onRunsChanged,
    runId,
    steerKind,
    steerLane,
    steerSending,
    steerText,
    view,
  ]);

  const handleSteerForm = (e: FormEvent) => {
    e.preventDefault();
    void submitSteering();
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

  const needStatus = useMemo(
    () => classifyRunNeedStatus(run?.status, openNeeds),
    [run?.status, openNeeds],
  );
  const isBlocked = needStatus.isBlocked;
  const hasRepository = run?.hasRepository !== false;
  const effectiveTab: RunTab = !hasRepository && tab === "attempts" ? "summary" : tab;
  useEffect(() => {
    if (!hasRepository && tab === "attempts") setTab("summary");
  }, [hasRepository, tab]);
  const visibleRunTabs = useMemo(
    () => RUN_TABS.filter((t) => t.id !== "attempts" || hasRepository),
    [hasRepository],
  );
  const promoted = useMemo(
    () => chronologicalAttempts.filter((a) => a.promoted || a.status === "promoted"),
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

  const maxEpoch = useMemo(() => {
    let max = run?.judgeEpoch ?? 1;
    for (const a of chronologicalAttempts) {
      if ((a.judgeEpoch ?? 1) > max) max = a.judgeEpoch ?? 1;
    }
    return max;
  }, [chronologicalAttempts, run?.judgeEpoch]);

  const knownLanes = useMemo(() => {
    const set = new Set<string>();
    for (const l of run?.lanes ?? []) set.add(l.laneId);
    for (const h of run?.research?.hypotheses ?? []) {
      if (h.hypothesisId) set.add(h.hypothesisId);
    }
    for (const a of chronologicalAttempts) {
      if (a.laneId) set.add(a.laneId);
    }
    return [...set];
  }, [run?.lanes, run?.research?.hypotheses, chronologicalAttempts]);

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
  const breakerStatus = useMemo(
    () =>
      evaluateNoiseBreakers({
        run,
        openNeeds,
        events: persistedEvents,
        liveMessages: blockedLiveMsgs,
        invalidCount,
      }),
    [run, openNeeds, persistedEvents, blockedLiveMsgs, invalidCount],
  );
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
    ? diffs[`${runId}:${selectedAttempt.attemptId}:${diffCompareTo}`]
    : undefined;

  const activeInspectorTab: InspectorTab = tab === "live" ? "diff" : inspectorTab;
  const inspectorTabs = useMemo<readonly M.Tab[]>(() => {
    const diffTab: M.Tab = {
      id: "diff",
      label: selectedAttempt ? `Attempt #${selectedAttempt.seq} diff` : "Attempt diff",
    };
    if (tab === "live") return [diffTab];
    return [{ id: "trace", label: "Live trace" }, diffTab, { id: "steer", label: "Steer & rules" }];
  }, [selectedAttempt, tab]);

  const steeringDraft = useMemo<SteeringDraftProps>(
    () => ({
      text: steerText,
      onTextChange: (next) => {
        setSteerText(next);
        if (steerError) setSteerError(null);
      },
      laneId: steerLane,
      onLaneChange: setSteerLane,
      keepAsRule,
      onKeepAsRuleChange: setKeepAsRule,
      ruleKind: steerKind,
      onRuleKindChange: setSteerKind,
      sending: steerSending,
      statusBadge: steerStatusBadge,
      error: steerError,
      onSubmit: () => {
        void submitSteering();
      },
      inputRef: steerInputRef,
    }),
    [
      keepAsRule,
      steerError,
      steerKind,
      steerLane,
      steerSending,
      steerStatusBadge,
      steerText,
      submitSteering,
    ],
  );

  const inspectorPanel = run ? (
    <M.BesidePanel
      open={inspectorOpen}
      onClose={() => setInspectorOpen(false)}
      label="Run inspector"
      description="Inspect live traces, attempt diffs, and steering directives"
      storageKey="run-inspector"
      defaultWidth="390px"
      minWidth={320}
      maxWidth={800}
    >
      <div className="flex min-h-[42px] flex-none items-center justify-between gap-2 border-b bg-background px-3">
        <div className="min-w-0 flex-1 overflow-x-auto [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[41px] [&_[role=tab]]:text-xs [&_[role=tablist]]:flex-nowrap [&_[role=tablist]]:gap-x-3.5 [&_[role=tablist]]:border-b-0">
          <M.Tabs
            bare
            label="Inspector views"
            tabs={inspectorTabs}
            chosen={activeInspectorTab}
            onChoose={(id) => {
              const next = id as InspectorTab;
              setInspectorTab(next);
              if (next === "diff" && selectedAttempt)
                loadDiff(selectedAttempt.attemptId, diffCompareTo);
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

      {activeInspectorTab === "trace" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <LiveTracePanel
            runId={runId}
            runStatus={run.status}
            isBlocked={isBlocked}
            knownLanes={knownLanes}
            activeRulesCount={run.directives?.length ?? 0}
            liveStore={liveStore}
            readOnly
            onOpenDiff={selectAttemptForDiff}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
          <div className="flex min-w-0 flex-col gap-3.5">
            {activeInspectorTab === "diff" && (
              <>
                {tab === "attempts" && (
                  <M.TextInput
                    aria-label="Action reason or note"
                    placeholder="Optional reason or note for rejudge / invalidate / promote..."
                    value={attemptReason}
                    onChange={(e) => setAttemptReason(e.target.value)}
                    className="h-9 max-w-none text-base sm:h-8 sm:text-xs"
                  />
                )}
                <AttemptDiffPanel
                  attempt={selectedAttempt}
                  run={run}
                  client={client}
                  onNavigate={onNavigate}
                  seqById={attemptSeqById}
                  diffEntry={selectedDiffEntry}
                  compareTo={diffCompareTo}
                  onChangeCompareTo={(next) => {
                    setDiffCompareTo(next);
                    if (selectedAttempt) loadDiff(selectedAttempt.attemptId, next);
                  }}
                  busy={Boolean(busy)}
                  onRejudge={(a) =>
                    handleRejudge(a, tab === "attempts" ? attemptReason : undefined)
                  }
                  onInvalidate={(a) =>
                    handleInvalidate(a, tab === "attempts" ? attemptReason : undefined)
                  }
                  onPromote={(a) =>
                    handlePromote(a, tab === "attempts" ? attemptReason : undefined)
                  }
                />
              </>
            )}

            {activeInspectorTab === "steer" && (
              <SteerPanel
                run={run}
                lanes={knownLanes}
                steerLane={steerLane}
                setSteerLane={setSteerLane}
                steerKind={steerKind}
                setSteerKind={setSteerKind}
                steerText={steerText}
                setSteerText={(v) => {
                  setSteerText(v);
                  if (steerError) setSteerError(null);
                }}
                keepAsRule={keepAsRule}
                setKeepAsRule={setKeepAsRule}
                sending={steerSending}
                statusBadge={steerStatusBadge}
                error={steerError}
                onSubmit={handleSteerForm}
                onRemoveRule={handleRemoveRule}
                removingId={removingDirId}
                steerLog={steerLog}
                inputRef={steerInputRef}
              />
            )}
          </div>
        </div>
      )}
    </M.BesidePanel>
  ) : null;

  const runUsage = run?.usage;
  const hasRunUsage = Boolean(
    runUsage && (runUsage.calls > 0 || runUsage.inputTokens > 0 || runUsage.outputTokens > 0),
  );
  const runTotalTokens = runUsage
    ? Math.max(0, runUsage.inputTokens) + Math.max(0, runUsage.outputTokens)
    : 0;

  const modelError = useMemo(
    () =>
      detectModelError(
        run,
        openNeeds,
        persistedEvents,
        blockedLiveMsgs,
        !view.data || enabledProviders.length > 0,
      ),
    [run, openNeeds, persistedEvents, blockedLiveMsgs, view.data, enabledProviders.length],
  );
  const configError = useMemo(
    () => detectConfigError(run, openNeeds, persistedEvents, blockedLiveMsgs),
    [run, openNeeds, persistedEvents, blockedLiveMsgs],
  );
  const visibleNeeds = useMemo(
    () =>
      openNeeds.filter((n) => n.needId !== modelError?.needId && n.needId !== configError?.needId),
    [openNeeds, modelError?.needId, configError?.needId],
  );
  const canWriteRun = useMemo(
    () => (grant ? canGrantEditRun(grant, runId, run?.campaignId) : true),
    [grant, runId, run?.campaignId],
  );
  const pendingConfigRev = useMemo(() => {
    const detected = detectPendingCampaignRevision(run, chronologicalAttempts, persistedEvents);
    if (detected) return detected;
    if (localPendingRev && run?.status === "running") {
      if (
        typeof run.activeCampaignRevision === "number" &&
        run.activeCampaignRevision >= localPendingRev.revision
      ) {
        return null;
      }
      const hasPersistedUpdate = persistedEvents.some(
        (e) =>
          e.type === "run.campaign_updated" &&
          typeof e.payload.revision === "number" &&
          e.payload.revision >= localPendingRev.revision,
      );
      if (hasPersistedUpdate) return null;
      const latestAttRev = chronologicalAttempts.reduce(
        (m, a) => Math.max(m, a.campaignRevision ?? 0),
        0,
      );
      if (latestAttRev < localPendingRev.revision) return localPendingRev;
    }
    return null;
  }, [run, chronologicalAttempts, persistedEvents, localPendingRev]);

  const handleCloneRun = useCallback(() => {
    setBusy("clone");
    setActErr("");
    void client
      .call("runs.get_campaign", { runId, includeHistory: false })
      .then(
        (camp) => {
          saveCloneCampaignDraft(
            buildCloneCampaignPayload(camp.yaml, {
              sourceName: camp.campaignName || run?.campaignName,
              repoUrl: camp.repoUrl,
              sourceRunId: runId,
            }),
          );
          if (onNavigate) onNavigate("#/campaigns/new");
          else window.location.hash = "#/campaigns/new";
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  }, [client, onNavigate, run?.campaignName, runId]);

  const handleConfigSaved = useCallback(
    (res: Api.UpdateRunCampaignResult, usedApplyMode: Api.ModelApplyMode) => {
      if (
        usedApplyMode === "next_attempt" &&
        res.status === "running" &&
        res.changed &&
        !res.epochBumped
      ) {
        setLocalPendingRev({
          revision: res.revision,
          judgeEpoch: res.judgeEpoch,
          changedFields: res.changedFields,
          activeRevision: res.previousRevision,
        });
      } else {
        setLocalPendingRev(null);
      }
      notifyRunsChanged();
      onRunsChanged?.();
      void view.refresh();
    },
    [onRunsChanged, view],
  );
  const [cfgDef, activeMod] = [run?.models?.default, run?.activeModel];
  const workerTarget = run?.models?.roles?.worker?.modelId ? run.models.roles.worker : cfgDef;
  const topProv =
    enabledProviders.find((p) => p.id === (cfgDef?.providerId ?? activeMod?.providerId)) ??
    enabledProviders.find((p) => p.kind === (cfgDef?.providerKind ?? activeMod?.providerKind)) ??
    MP.defaultProviderFor(enabledProviders);
  const topModelId = cfgDef?.modelId || activeMod?.modelId || MP.defaultModelFor(topProv, catalog);
  const [topEffort, topRolesN] = [
    MP.formatEffort(cfgDef?.effort ?? activeMod?.effort),
    MP.countRoleOverrides(run?.models),
  ];
  const pendingSwitch = Boolean(
    run?.status === "running" &&
      workerTarget?.modelId &&
      activeMod?.modelId &&
      (workerTarget.modelId !== activeMod.modelId ||
        (workerTarget.providerId &&
          activeMod.providerId &&
          workerTarget.providerId !== activeMod.providerId) ||
        MP.formatEffort(workerTarget.effort) !== MP.formatEffort(activeMod.effort)),
  );
  const openModelEditor = (forceRefresh = false) => {
    const base =
      cfgDef ??
      (activeMod && {
        providerId: activeMod.providerId,
        providerKind: activeMod.providerKind,
        modelId: activeMod.modelId,
        effort: activeMod.effort as Api.ReasoningEffort | undefined,
      });
    setModelDraft({
      ...(run?.models ?? {}),
      default: {
        ...(topProv && { providerId: topProv.id, providerKind: topProv.kind }),
        ...(topModelId && { modelId: topModelId }),
        ...base,
      },
    });
    setApplyMode("next_attempt");
    setModelOpen(true);
    setModelRefreshSeq((n) => (forceRefresh ? n + 1 : 0));
  };
  const applyModelUpdate = (
    nextCfg: Api.RunModelConfig,
    mode: Api.ModelApplyMode,
    resume = false,
  ) => {
    if (!run) return;
    prevModelsRef.current = run.models;
    if (nextCfg.default?.providerId && nextCfg.default?.modelId)
      MP.recordRecentModel(nextCfg.default.providerId, nextCfg.default.modelId);
    act("model", async () => {
      await client.call("runs.update_config", {
        runId,
        patch: { models: buildModelPatch(run.models, nextCfg) },
        applyMode: mode,
      });
      if (resume) {
        if (modelError?.needId) {
          await client
            .call("needs.resolve", { needId: modelError.needId, runId, resolution: "resume" })
            .catch(() => {
              // Need may already be resolved or dismissed concurrently; runs.resume below is authoritative.
              return undefined;
            });
        }
        await client.call("runs.resume", { runId });
      }
      setModelOpen(false);
    })();
  };
  const undoPendingSwitch = () => {
    const fallback: Api.RunModelConfig = activeMod
      ? {
          default: {
            ...(activeMod.providerId && { providerId: activeMod.providerId }),
            ...(activeMod.providerKind && { providerKind: activeMod.providerKind }),
            modelId: activeMod.modelId,
            effort: (activeMod.effort as Api.ReasoningEffort | undefined) ?? "default",
          },
        }
      : {};
    applyModelUpdate(prevModelsRef.current ?? fallback, "next_attempt");
  };
  const actSm = "h-7.5 px-3 text-xs";
  const modelTriggerBtn = (
    <button
      type="button"
      onClick={isMobile ? () => openModelEditor(Boolean(modelError)) : undefined}
      title={topModelId ? `${topProv?.name ?? "Provider"} / ${topModelId}` : "Select model"}
      className={`${MODEL_BTN_CLS} ${modelError ? "border-wrong-edge text-wrong" : "border-edge"}`}
    >
      {view.data && !enabledProviders.length ? (
        <>
          <M.Dot tone="wrong" className="size-1.5 shrink-0" />
          <span className="truncate">No provider</span>
        </>
      ) : (
        <>
          {topProv && <ProviderMark entry={MP.providerMarkEntry(topProv, catalog)} size={14} />}
          <span className="truncate font-mono">
            {topModelId || "Model"}
            {topEffort ? ` · ${topEffort}` : ""}
            {topRolesN > 0 ? ` +${topRolesN}` : ""}
          </span>
          {(modelError || pendingSwitch) && (
            <M.Dot tone={modelError ? "wrong" : "working"} className="size-1.5 shrink-0" />
          )}
        </>
      )}
      <ChevronDownIcon className="size-3 shrink-0 text-quiet" aria-hidden="true" />
    </button>
  );
  const ctaLabel = modelError
    ? "Save & resume"
    : applyMode === "apply_now"
      ? "Cancel turn & apply now"
      : "Apply on next attempt";
  const modelEditorBody = !enabledProviders.length ? (
    <div className="flex flex-col gap-3 text-xs">
      <p className="text-soft">No enabled provider in Setup. Connect one to resume agent turns.</p>
      <M.Act look="main" href="#/setup" className="h-8 text-xs">
        Open Setup › Providers →
      </M.Act>
    </div>
  ) : (
    <div className="flex flex-col gap-3">
      {modelError && (
        <M.Callout tone="wrong" className="px-2.5 py-2">
          <span className="text-xs text-wrong">{modelError.summary}</span>
        </M.Callout>
      )}
      <MP.ModelPicker
        compact
        providers={enabledProviders}
        catalog={catalog}
        value={modelDraft}
        onChange={setModelDraft}
        disabled={busy === "model"}
        refreshSeq={modelRefreshSeq}
      />
      {!modelError && (
        <div className="flex flex-col gap-1.5 border-t pt-2.5">
          <span className="text-[11.5px] font-medium text-quiet">Apply mode</span>
          <M.Segmented
            small
            label="Apply mode"
            options={APPLY_OPTS}
            chosen={applyMode}
            onChoose={setApplyMode}
          />
        </div>
      )}
      <div className="flex justify-end border-t pt-2.5">
        <M.Act
          look="main"
          disabled={busy === "model" || !modelDraft.default?.modelId}
          onClick={() =>
            applyModelUpdate(
              modelDraft,
              modelError ? "next_attempt" : applyMode,
              Boolean(modelError),
            )
          }
          className={actSm}
        >
          {ctaLabel}
        </M.Act>
      </div>
    </div>
  );

  const activeDirectives = run?.directives ?? [];
  const rulesPopover = run ? (
    <P.Popover open={rulesPopoverOpen} onOpenChange={setRulesPopoverOpen}>
      <P.PopoverTrigger asChild>
        <button
          type="button"
          data-testid="topbar-rules-btn"
          aria-expanded={rulesPopoverOpen}
          className={`inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
            rulesPopoverOpen
              ? "border-border bg-muted text-foreground"
              : "border-transparent bg-transparent text-soft hover:bg-chosen hover:text-foreground"
          }`}
        >
          <span>Rules</span>
          {activeDirectives.length > 0 && (
            <span
              data-testid="topbar-rules-count"
              className="rounded-sm border bg-sidebar px-1 font-mono text-[10.5px] font-semibold text-foreground tabular-nums"
            >
              {activeDirectives.length}
            </span>
          )}
        </button>
      </P.PopoverTrigger>
      <P.PopoverContent
        align="end"
        data-testid="rules-popover"
        className="w-[340px] max-w-[calc(100vw-24px)] gap-0 overflow-hidden p-0 text-xs"
      >
        <div className="flex items-center justify-between gap-2 border-b bg-sidebar px-3 py-2">
          <strong className="text-[12.5px] font-semibold text-foreground tabular-nums">
            Active prompt rules ({activeDirectives.length})
          </strong>
          <button
            type="button"
            onClick={() => setRulesPopoverOpen(false)}
            aria-label="Close active rules"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
        <div className="max-h-[280px] overflow-y-auto p-2.5">
          {activeDirectives.length === 0 ? (
            <p className="py-2 text-xs text-quiet">
              No active prompt rules for this run. Check &ldquo;Keep as active rule&rdquo; in the
              composer below to pin one.
            </p>
          ) : (
            <M.HairlineList>
              {activeDirectives.map((d) => (
                <div
                  key={d.id}
                  data-testid="rules-popover-item"
                  className="flex items-start gap-2 px-2 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-quiet">
                      <span className="font-semibold text-brand-accent">[{d.kind}]</span>
                      {d.laneId && <span>{d.laneId}</span>}
                      {d.pathPattern && <span>{d.pathPattern}</span>}
                    </div>
                    <div className="mt-0.5 break-words text-foreground">{d.instruction}</div>
                  </div>
                  <button
                    type="button"
                    disabled={removingDirId === d.id}
                    onClick={() => handleRemoveRule(d.id)}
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
        <div className="border-t bg-sidebar px-3 py-1.5 text-[11px] text-quiet">
          Injected into upcoming turn prompts until dismissed.
        </div>
      </P.PopoverContent>
    </P.Popover>
  ) : null;

  const configMenuTitle = pendingConfigRev
    ? `Config revision ${pendingConfigRev.revision} is queued and will apply after the current attempt finishes on rev ${pendingConfigRev.activeRevision}`
    : "Inspect or edit run configuration";
  const queuedConfigTag = pendingConfigRev ? (
    <span
      data-testid="config-queued-label"
      className="ml-auto inline-flex h-5 items-center rounded-sm border border-working-edge bg-working-tint px-1.5 font-mono text-[10.5px] font-medium text-working tabular-nums"
    >
      Queued rev {pendingConfigRev.revision}
    </span>
  ) : null;

  const runOverflowMenu = run ? (
    <P.DropdownMenu>
      <P.DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="run-more-menu"
          aria-label="Run actions"
          title="Config and run actions"
          className="relative inline-flex size-7.5 cursor-pointer items-center justify-center rounded-md border border-edge bg-background text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontalIcon className="size-4" aria-hidden="true" />
        </button>
      </P.DropdownMenuTrigger>
      <P.DropdownMenuContent
        align="end"
        className="min-w-[216px] rounded-md border border-edge px-0 py-1.5 ring-0"
      >
        <P.DropdownMenuItem
          data-testid="menu-item-config"
          title={configMenuTitle}
          onSelect={() => openConfigSheet("paths")}
          className="h-9 gap-2 rounded-none px-3.5 text-xs font-medium [&_svg]:size-3.5 [&_svg]:text-quiet"
        >
          <SlidersHorizontalIcon aria-hidden="true" />
          <span>Config</span>
          {queuedConfigTag}
        </P.DropdownMenuItem>
        <P.DropdownMenuItem
          data-testid="menu-item-history"
          onSelect={() => openConfigSheet("history")}
          className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
        >
          <HistoryIcon aria-hidden="true" />
          <span>Revision history</span>
        </P.DropdownMenuItem>
        {canWriteRun && (
          <P.DropdownMenuItem
            data-testid="menu-item-clone"
            disabled={Boolean(busy)}
            onSelect={handleCloneRun}
            className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
          >
            <GitForkIcon aria-hidden="true" />
            <span>Clone as new run</span>
          </P.DropdownMenuItem>
        )}
        {isMobile && (
          <>
            <P.DropdownMenuSeparator />
            {hasRepository && (
              <P.DropdownMenuItem
                onSelect={() => openConfigSheet("limits")}
                className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
              >
                <GitBranchIcon aria-hidden="true" />
                <span>git-sync: {gitMode}</span>
              </P.DropdownMenuItem>
            )}
            {canWriteRun && (
              <P.DropdownMenuItem
                disabled={Boolean(busy)}
                onSelect={() => toggleLive(!run.live)}
                className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
              >
                <RadioIcon aria-hidden="true" />
                <span>{run.live ? "Stop live broadcast" : "Start live broadcast"}</span>
              </P.DropdownMenuItem>
            )}
            <P.DropdownMenuItem
              onSelect={() => {
                window.location.hash = `#/explorer?run=${encodeURIComponent(runId)}`;
              }}
              className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
            >
              <ActivityIcon aria-hidden="true" />
              <span>Open in Explorer</span>
            </P.DropdownMenuItem>
          </>
        )}
        {run.status !== "closed" && canWriteRun && (
          <>
            <P.DropdownMenuSeparator />
            <P.DropdownMenuItem
              data-testid="menu-item-close-run"
              disabled={Boolean(busy)}
              onSelect={() => setConfirmClose(true)}
              className="h-9 gap-2 rounded-none px-3.5 text-xs text-wrong focus:bg-wrong-tint focus:text-wrong [&_svg]:size-3.5 [&_svg]:text-wrong"
            >
              <XIcon aria-hidden="true" />
              <span>Close run</span>
            </P.DropdownMenuItem>
          </>
        )}
      </P.DropdownMenuContent>
    </P.DropdownMenu>
  ) : null;

  const mobileLiveOverflowMenu = run ? (
    <P.DropdownMenu>
      <P.DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="run-more-menu"
          aria-label="Run actions"
          title="Config and run actions"
          className="relative inline-flex size-7.5 cursor-pointer items-center justify-center rounded-md border border-edge bg-background text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontalIcon className="size-4" aria-hidden="true" />
        </button>
      </P.DropdownMenuTrigger>
      <P.DropdownMenuContent align="end" className="min-w-[200px]">
        <P.DropdownMenuItem
          data-testid="menu-item-config"
          title={configMenuTitle}
          onSelect={() => openConfigSheet("paths")}
        >
          <SlidersHorizontalIcon className="size-3.5 text-quiet" aria-hidden="true" />
          <span>Config</span>
          {queuedConfigTag}
        </P.DropdownMenuItem>
        <P.DropdownMenuItem onSelect={() => openConfigSheet("history")}>
          <HistoryIcon className="size-3.5 text-quiet" aria-hidden="true" />
          <span>Revision history</span>
        </P.DropdownMenuItem>
        {canWriteRun && (
          <P.DropdownMenuItem disabled={Boolean(busy)} onSelect={handleCloneRun}>
            <GitForkIcon className="size-3.5 text-quiet" aria-hidden="true" />
            <span>Clone as new run</span>
          </P.DropdownMenuItem>
        )}
        <P.DropdownMenuSeparator />
        <P.DropdownMenuItem onSelect={() => openModelEditor(Boolean(modelError))}>
          Model ({topModelId || "default"})
        </P.DropdownMenuItem>
        {run.status === "running" && canWriteRun && (
          <P.DropdownMenuItem disabled={Boolean(busy)} onSelect={life("runs.pause")}>
            Pause run
          </P.DropdownMenuItem>
        )}
        {run.status === "paused" && canWriteRun && (
          <P.DropdownMenuItem disabled={Boolean(busy)} onSelect={life("runs.resume")}>
            Resume run
          </P.DropdownMenuItem>
        )}
        {canWriteRun && (
          <P.DropdownMenuItem disabled={Boolean(busy)} onSelect={() => toggleLive(!run.live)}>
            {run.live ? "Stop live broadcast" : "Start live broadcast"}
          </P.DropdownMenuItem>
        )}
        <P.DropdownMenuItem
          onSelect={() => {
            setInspectorTab("diff");
            setInspectorOpen(true);
            if (selectedAttempt) loadDiff(selectedAttempt.attemptId, diffCompareTo);
          }}
        >
          Inspect diff
        </P.DropdownMenuItem>
        <P.DropdownMenuItem
          onSelect={() => {
            window.location.hash = `#/explorer?run=${encodeURIComponent(runId)}`;
          }}
        >
          Open in Explorer
        </P.DropdownMenuItem>
        {run.status !== "closed" && canWriteRun && (
          <>
            <P.DropdownMenuSeparator />
            <P.DropdownMenuItem
              disabled={Boolean(busy)}
              onSelect={() => setConfirmClose(true)}
              className="text-wrong focus:bg-wrong-tint focus:text-wrong"
            >
              Close run
            </P.DropdownMenuItem>
          </>
        )}
      </P.DropdownMenuContent>
    </P.DropdownMenu>
  ) : null;

  const matchingSummarySlots = useMemo(
    () => (run ? summarySlots.filter((s) => s.campaignMode === run.mode) : []),
    [summarySlots, run],
  );
  const winningSummarySlot = matchingSummarySlots[0];
  const builtinSummarySlot = matchingSummarySlots.find((s) => s.pluginName === "thermite-core");
  const runSlotCtx = useMemo<PluginRunSlotContext | undefined>(
    () =>
      run
        ? {
            run,
            attempts: chronologicalAttempts,
            openNeeds,
            ...(selectedAttempt ? { selectedAttemptId: selectedAttempt.attemptId } : {}),
            onSelectAttempt: selectAttemptForDiff,
            onRefresh: () => {
              notifyRunsChanged();
              onRunsChanged?.();
              void view.refresh();
            },
          }
        : undefined,
    [
      run,
      chronologicalAttempts,
      openNeeds,
      selectedAttempt,
      selectAttemptForDiff,
      onRunsChanged,
      view,
    ],
  );
  const summaryFallbackNode = useMemo(() => {
    if (!runSlotCtx) return null;
    if (
      winningSummarySlot &&
      winningSummarySlot.pluginName !== "thermite-core" &&
      builtinSummarySlot
    ) {
      return <SummarySlotHost slot={builtinSummarySlot} client={client} runContext={runSlotCtx} />;
    }
    return <GenericRunSummaryFallback ctx={runSlotCtx} />;
  }, [runSlotCtx, winningSummarySlot, builtinSummarySlot, client]);

  const resumeFromError = act("runs.resume", async () => {
    if (modelError?.needId) {
      await client
        .call("needs.resolve", { needId: modelError.needId, runId, resolution: "resume" })
        .catch(() => {
          // Need may already be resolved concurrently; still attempt runs.resume below.
        });
    }
    await client.call("runs.resume", { runId });
  });

  const handleRetryPrepare = act("retry-prepare", async () => {
    setDismissedFailedPrepKey("");
    const blockingNeeds = openNeeds.filter(
      (n) => (!n.status || n.status === "open") && isPrepareBlockingNeed(n),
    );
    for (const need of blockingNeeds) {
      await client
        .call("needs.resolve", {
          needId: need.needId,
          runId: need.runId,
          resolution: "resume",
          note: "Retrying runtime preparation",
        })
        .catch(() => {
          // Need may already be resolved concurrently; still attempt runs.resume below.
        });
    }
    await client.call("runs.resume", { runId });
  });

  const hasAlerts = Boolean(modelError || (configError && !isBootstrapMode) || actErr);
  const alertBanners = hasAlerts ? (
    <div className="flex flex-col gap-2.5" data-testid="run-alert-banners">
      {modelError && (
        <div data-testid="model-error-banner">
          <M.Wrong said={modelError.summary}>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {(modelError.isAuth || !enabledProviders.length) && (
                <M.Act look="main" href="#/setup" className={actSm}>
                  Setup › Providers →
                </M.Act>
              )}
              {enabledProviders.length > 0 && (
                <M.Act
                  look={modelError.isAuth ? "plain" : "main"}
                  onClick={() => openModelEditor(true)}
                  className={actSm}
                >
                  Change model
                </M.Act>
              )}
              {run?.status === "paused" && canWriteRun && (
                <M.Act
                  icon={PlayIcon}
                  disabled={Boolean(busy)}
                  onClick={resumeFromError}
                  className={actSm}
                >
                  Resume
                </M.Act>
              )}
            </div>
          </M.Wrong>
        </div>
      )}
      {configError && !isBootstrapMode && (
        <div data-testid="config-error-banner">
          <M.Wrong said={configError.summary}>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <M.Act
                look="main"
                data-testid="config-error-cta"
                onClick={() => openConfigSheet(configError.focusSection)}
                className={actSm}
              >
                {configError.ctaLabel}
              </M.Act>
            </div>
          </M.Wrong>
        </div>
      )}
      {actErr && <M.Wrong said={actErr} />}
    </div>
  ) : null;

  const breakerLabel = run?.mode === "hill_climb" ? "Noise & Breakers" : "Breakers";
  const breakerTone: M.Tone = breakerStatus.tripped
    ? "wrong"
    : breakerStatus.deltaTone !== "none"
      ? breakerStatus.deltaTone
      : "good";
  const isFocusedSetupScreen = isBootstrapMode || isRuntimePreparing;
  const activeRuntimeDigest =
    run?.runtimeImageDigest ?? run?.runtimePrepare?.imageDigest ?? undefined;
  const activeRuntimeCacheHit = run?.runtimePrepare?.cacheHit;

  return (
    <M.Workbench>
      <M.WorkbenchBar
        crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
        title={
          <span title={`${run?.campaignName || runId} (${runId})`}>
            {run?.campaignName || runId}
          </span>
        }
        state={
          run ? (
            <span
              className="inline-flex shrink-0 items-center gap-2"
              title={`${runId} · ${run.assignedMachineName ?? "auto"}${run.assignedDeviceLabel ? ` > ${run.assignedDeviceLabel}` : ""}`}
            >
              <span className="hidden font-mono text-xs text-quiet 2xl:inline" title={runId}>
                {shortId(runId, 14)}
              </span>
              {isRuntimePreparing ? (
                isPrepFailed ? (
                  <M.Status tone="wrong" data-testid="runtime-prepare-status">
                    Prepare failed
                  </M.Status>
                ) : (
                  <M.Status tone="working" data-testid="runtime-prepare-status">
                    Preparing runtime
                  </M.Status>
                )
              ) : (
                <M.Status tone={needStatus.tone} data-testid="run-header-status">
                  {needStatus.label}
                </M.Status>
              )}
              <span
                className="hidden max-w-[210px] truncate font-mono text-xs text-quiet 2xl:inline"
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
            isRuntimePreparing ? (
              isPrepFailed ? undefined : (
                <>
                  {run.status === "running" && canWriteRun && (
                    <M.Act
                      icon={PauseIcon}
                      disabled={Boolean(busy)}
                      onClick={life("runs.pause")}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Pause
                    </M.Act>
                  )}
                  {canWriteRun && (
                    <M.Act
                      look="red"
                      disabled={Boolean(busy)}
                      onClick={() => setConfirmClose(true)}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Cancel
                    </M.Act>
                  )}
                </>
              )
            ) : isMobile && tab === "live" ? (
              <>
                {rulesPopover}
                {mobileLiveOverflowMenu}
              </>
            ) : (
              <>
                {isMobile ? (
                  modelTriggerBtn
                ) : (
                  <P.Popover
                    open={modelOpen}
                    onOpenChange={(open) =>
                      open ? openModelEditor(Boolean(modelError)) : setModelOpen(false)
                    }
                  >
                    <P.PopoverTrigger asChild>{modelTriggerBtn}</P.PopoverTrigger>
                    <P.PopoverContent
                      align="end"
                      className="max-h-[75vh] w-[380px] gap-3 overflow-y-auto p-3.5 text-xs sm:w-[400px]"
                    >
                      <strong className="text-[13px] font-semibold text-foreground">
                        Run model
                      </strong>
                      {modelEditorBody}
                    </P.PopoverContent>
                  </P.Popover>
                )}

                {!isMobile && hasRepository && (
                  <P.Popover>
                    <P.PopoverTrigger asChild>
                      <button
                        type="button"
                        data-testid="git-sync-trigger"
                        className="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-edge bg-background px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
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
                        <M.Act
                          type="button"
                          onClick={() => openConfigSheet("limits")}
                          className="h-7 px-2.5 text-xs"
                        >
                          Edit sync mode
                        </M.Act>
                        <M.Act href="#/setup/git" className="h-7 px-2.5 text-xs">
                          Configure Git
                        </M.Act>
                      </div>
                    </P.PopoverContent>
                  </P.Popover>
                )}

                {!isMobile && (
                  <div className="inline-flex h-7.5 items-center gap-1.5 rounded-md border border-edge bg-background px-2 text-xs font-medium text-foreground">
                    <P.Switch
                      size="sm"
                      checked={run.live}
                      disabled={Boolean(busy) || !canWriteRun}
                      onCheckedChange={toggleLive}
                      aria-label="Toggle live broadcast stream"
                    />
                    <span aria-hidden="true">Live</span>
                  </div>
                )}

                {run.status === "running" && canWriteRun && (
                  <M.Act
                    icon={PauseIcon}
                    disabled={Boolean(busy)}
                    onClick={life("runs.pause")}
                    className="h-7.5 px-2 text-xs"
                  >
                    Pause
                  </M.Act>
                )}
                {run.status === "paused" && canWriteRun && (
                  <M.Act
                    icon={PlayIcon}
                    disabled={Boolean(busy)}
                    onClick={life("runs.resume")}
                    className="h-7.5 px-2 text-xs"
                  >
                    Resume
                  </M.Act>
                )}

                {!isMobile && (
                  <M.Act
                    icon={ActivityIcon}
                    href={`#/explorer?run=${encodeURIComponent(runId)}`}
                    title="Open run in Explorer"
                    aria-label="Open run in Explorer"
                    className="h-7.5 px-2 text-xs"
                  >
                    <span className="hidden xl:inline">Explorer</span>
                  </M.Act>
                )}

                {tab === "live" ? (
                  rulesPopover
                ) : (
                  <M.Act look="main" onClick={openSteerInspector} className="h-7.5 px-2.5 text-xs">
                    Steer
                  </M.Act>
                )}

                {runOverflowMenu}
              </>
            )
          ) : undefined
        }
      >
        {pendingConfigRev && !isRuntimePreparing && (
          <M.Callout
            tone="neutral"
            data-testid="pending-config-banner"
            className="px-3 py-1.5"
            action={
              <M.Act
                look="text"
                onClick={() => openConfigSheet("history")}
                className="h-auto text-xs"
              >
                View config
              </M.Act>
            }
          >
            <span className="text-xs text-foreground">
              Next attempt →{" "}
              <strong className="font-mono">
                Config rev {pendingConfigRev.revision}
                {pendingConfigRev.judgeEpoch > 1 ? ` · Epoch ${pendingConfigRev.judgeEpoch}` : ""}
              </strong>
              {pendingConfigRev.changedFields.length > 0 && (
                <span className="font-mono text-quiet">
                  {" "}
                  ({pendingConfigRev.changedFields.slice(0, 3).join(", ")}
                  {pendingConfigRev.changedFields.length > 3
                    ? ` +${pendingConfigRev.changedFields.length - 3}`
                    : ""}
                  )
                </span>
              )}{" "}
              <span className="text-quiet">
                · finishing current attempt on rev {pendingConfigRev.activeRevision}
              </span>
            </span>
          </M.Callout>
        )}
        {pendingSwitch && workerTarget?.modelId && activeMod?.modelId && (
          <M.Callout
            tone="neutral"
            className="px-3 py-1.5"
            action={
              <M.Act
                look="text"
                disabled={busy === "model"}
                onClick={undoPendingSwitch}
                className="h-auto text-xs"
              >
                Undo
              </M.Act>
            }
          >
            <span className="text-xs text-foreground">
              Next attempt →{" "}
              <strong className="font-mono">
                {enabledProviders.find((p) => p.id === workerTarget.providerId)?.name ??
                  topProv?.name ??
                  workerTarget.providerKind ??
                  "Provider"}{" "}
                / {MP.formatModelShort(workerTarget.modelId, workerTarget.effort)}
              </strong>{" "}
              <span className="text-quiet">
                · finishing current attempt on{" "}
                <span className="font-mono">{activeMod.modelId}</span>
              </span>
            </span>
          </M.Callout>
        )}
        {run?.live && (
          <M.Callout
            tone="good"
            className={`${tab === "live" ? "hidden md:flex" : "flex"} px-3 py-1.5`}
            action={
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
            }
          >
            <span className="text-xs font-semibold text-good">
              Broadcasting sanitized stream on{" "}
              <span className="font-mono text-foreground">t.live.{runId}.&gt;</span>
            </span>
          </M.Callout>
        )}
      </M.WorkbenchBar>

      {!isFocusedSetupScreen && (
        <M.WorkbenchSubbar
          tabs={
            <M.Tabs
              bare
              label="Run views"
              tabs={visibleRunTabs.map((t) =>
                t.id === "attempts" && chronologicalAttempts.length > 0
                  ? { ...t, count: chronologicalAttempts.length }
                  : t,
              )}
              chosen={effectiveTab}
              onChoose={(id) => setTab(id as RunTab)}
            />
          }
          end={
            run ? (
              <div className="flex items-center gap-2">
                {effectiveTab !== "summary" && effectiveTab !== "attempts" && (
                  <span className="hidden font-mono text-xs text-quiet sm:inline">
                    {(hasRepository && run.gitBranch) || formatRunMode(run.mode)}
                  </span>
                )}
                <button
                  type="button"
                  aria-pressed={inspectorOpen}
                  data-testid="inspector-toggle"
                  onClick={() => setInspectorOpen((v) => !v)}
                  className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                    inspectorOpen
                      ? "border-border bg-muted text-foreground"
                      : "border-edge bg-background text-soft hover:bg-chosen hover:text-foreground"
                  }`}
                >
                  <PanelRightIcon className="size-3.5" aria-hidden="true" />
                  <span>Inspector</span>
                </button>
              </div>
            ) : undefined
          }
        />
      )}

      {run && !isFocusedSetupScreen && effectiveTab !== "live" && (
        <section
          aria-label="Run summary metrics"
          data-testid="run-ops-rail"
          className="flex min-h-[36px] flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b bg-sidebar px-4 py-1.5 text-xs text-soft md:px-5"
        >
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 truncate font-mono tabular-nums">
            <span className="truncate">
              {!hasRepository && run.mode === "research"
                ? "Control-hosted"
                : `${activeLanesVal} · ${activeLanesSub}`}
            </span>
            {(run.judgeEpoch ?? 1) > 1 && (
              <span className="flex-none text-[11px] font-semibold text-needs">
                · Epoch {run.judgeEpoch}
              </span>
            )}
          </span>
          <span aria-hidden="true" className="hidden h-3.5 w-px bg-border sm:inline-block" />
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <M.Status tone={breakerTone}>
              {breakerLabel}: {breakerStatus.value}
            </M.Status>
            <span
              className="hidden truncate font-mono text-[11px] text-quiet md:inline"
              title={breakerStatus.detail}
            >
              ({breakerStatus.sub})
            </span>
          </span>
          <span aria-hidden="true" className="hidden h-3.5 w-px bg-border sm:inline-block" />
          <span
            className="font-mono tabular-nums"
            title={hasRunUsage && runUsage ? formatUsageTooltip(runUsage) : undefined}
          >
            {hasRunUsage
              ? `${formatTokens(runTotalTokens)} tok${
                  runUsage && runUsage.costUsd !== null
                    ? ` · ${formatCostUsd(runUsage.costUsd)}`
                    : ""
                }`
              : "No usage yet"}
          </span>
          {winningSummarySlot && winningSummarySlot.pluginName !== "thermite-core" && (
            <span className="ml-auto hidden font-mono text-[11px] text-quiet sm:inline">
              slot: {winningSummarySlot.pluginName}
            </span>
          )}
        </section>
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

      {!view.loading && !view.error && run && isBootstrapMode && (
        <>
          {alertBanners && <div className="shrink-0 px-5 pt-3">{alertBanners}</div>}
          <BootstrapView
            run={run}
            client={client}
            providers={providers}
            catalog={catalog}
            onRefresh={() => {
              notifyRunsChanged();
              onRunsChanged?.();
              void view.refresh();
            }}
            onOpenModelPicker={() => openModelEditor(false)}
            onCancelRun={() => setConfirmClose(true)}
            onNavigate={onNavigate}
            busyAction={busy}
          />
        </>
      )}

      {!view.loading && !view.error && run && isRuntimePreparing && (
        <>
          {alertBanners && <div className="shrink-0 px-5 pt-3">{alertBanners}</div>}
          <RuntimePreparingView
            run={run}
            openNeeds={openNeeds}
            canWriteRun={canWriteRun}
            busy={busy}
            onRefresh={() => {
              notifyRunsChanged();
              onRunsChanged?.();
              void view.refresh();
            }}
            onRetryPrepare={handleRetryPrepare}
            onEditRuntimeConfig={() => openConfigSheet("runtime")}
            onOpenRun={() =>
              setDismissedFailedPrepKey(runtimePrepareFailureKey(runId, run.runtimePrepare))
            }
          />
        </>
      )}

      {!view.loading && !view.error && run && !isFocusedSetupScreen && (
        <M.BesideHost panel={inspectorPanel}>
          {effectiveTab !== "summary" && alertBanners && (
            <div className="shrink-0 px-4 pt-3 md:px-5">{alertBanners}</div>
          )}

          {effectiveTab === "summary" && (
            <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="flex flex-col gap-4">
                {alertBanners}
                {(activeRuntimeDigest || run.runtime) && (
                  <div
                    data-testid="runtime-provenance-strip"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-sidebar px-3.5 py-2 text-xs text-soft"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <M.Dot tone="good" className="size-1.5" />
                      <span className="font-semibold text-foreground">
                        {activeRuntimeCacheHit ? "Runtime cached" : "Runtime"}
                      </span>
                      {activeRuntimeDigest ? (
                        <span className="font-mono text-soft" title={activeRuntimeDigest}>
                          {shortDigest(activeRuntimeDigest)}
                          {activeRuntimeCacheHit ? " (cached)" : ""}
                        </span>
                      ) : run.runtime?.image ? (
                        <span className="truncate font-mono text-soft">{run.runtime.image}</span>
                      ) : run.runtime?.dockerfile ? (
                        <span className="font-mono text-soft">{run.runtime.dockerfile}</span>
                      ) : run.runtime?.dockerfileInline ? (
                        <span className="font-mono text-soft">inline Dockerfile</span>
                      ) : null}
                      {(run.assignedMachineName || run.assignedDeviceLabel) && (
                        <>
                          <span aria-hidden="true" className="text-quiet">
                            ·
                          </span>
                          <span className="font-mono text-soft">
                            {run.assignedMachineName ?? "auto"}
                            {run.assignedDeviceLabel ? ` › ${run.assignedDeviceLabel}` : ""}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true" className="text-quiet">
                        ·
                      </span>
                      <span className="font-mono text-quiet">
                        --network=none
                        {run.runtime?.mounts?.length
                          ? ` · ${run.runtime.mounts.length} :ro mount${run.runtime.mounts.length === 1 ? "" : "s"}`
                          : ""}
                      </span>
                    </div>
                  </div>
                )}
                {visibleNeeds.length > 0 && (
                  <section aria-label="Needs you" className="flex flex-col gap-2.5">
                    {visibleNeeds.map((need) => (
                      <M.NeedCard
                        key={need.needId}
                        who={
                          <>
                            <span className="font-semibold">{need.kind}</span>
                            <span className="text-quiet"> · {need.needId}</span>
                          </>
                        }
                        question={need.summary}
                        footer={
                          <M.TextInput
                            aria-label={`Optional note for ${need.needId}`}
                            placeholder="Optional decision note..."
                            value={needNotes[need.needId] ?? ""}
                            onChange={(e) =>
                              setNeedNotes((p) => ({ ...p, [need.needId]: e.target.value }))
                            }
                            className="h-9 max-w-none bg-background text-base sm:h-8 sm:text-xs"
                          />
                        }
                      >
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
                      </M.NeedCard>
                    ))}
                  </section>
                )}

                {winningSummarySlot && runSlotCtx ? (
                  <PluginErrorBoundary
                    key={`${run.runId}:${winningSummarySlot.id}`}
                    pluginName={winningSummarySlot.pluginName}
                    fallback={summaryFallbackNode}
                  >
                    <SummarySlotHost
                      slot={winningSummarySlot}
                      client={client}
                      runContext={runSlotCtx}
                    />
                  </PluginErrorBoundary>
                ) : runSlotCtx ? (
                  <GenericRunSummaryFallback ctx={runSlotCtx} />
                ) : null}

                {run.mode !== "research" && (
                  <AttemptsGridCard
                    title={
                      run.mode === "hill_climb"
                        ? "Champion lineage & recent attempts"
                        : "Recent attempts"
                    }
                    hint={
                      run.mode === "goal"
                        ? "Select row to inspect diff & goal checks"
                        : "Select row to inspect diff & verdict"
                    }
                    attempts={attemptsNewestFirst}
                    selectedAttemptId={selectedAttempt?.attemptId}
                    championAttemptId={run.championAttemptId}
                    frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                    seqById={attemptSeqById}
                    mode={run.mode}
                    totalGoals={run.goals?.length ?? run.goalSummary?.total}
                    maxEpoch={maxEpoch}
                    onSelect={selectAttemptForDiff}
                  />
                )}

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
                        <span className="font-mono text-brand-accent">
                          [{run.directives[0]?.kind}]
                        </span>{" "}
                        {run.directives[0]?.instruction}
                      </span>
                      <span className="flex-none font-medium text-brand-accent">Edit rules →</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 truncate">
                        No active steer directives — click Steer to guide the next step
                      </span>
                      <span className="flex-none font-medium text-brand-accent">Steer →</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {effectiveTab === "live" && (
            <LiveTracePanel
              runId={runId}
              runStatus={run.status}
              isBlocked={isBlocked}
              knownLanes={knownLanes}
              activeRulesCount={activeDirectives.length}
              liveStore={liveStore}
              steering={steeringDraft}
              onOpenDiff={selectAttemptForDiff}
              onOpenRules={() => setRulesPopoverOpen(true)}
            />
          )}

          {effectiveTab === "attempts" && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4 md:overflow-hidden md:p-5">
              <AttemptsGridCard
                title={`All attempts (${chronologicalAttempts.length})`}
                attempts={attemptsNewestFirst}
                selectedAttemptId={selectedAttempt?.attemptId}
                championAttemptId={run.championAttemptId}
                frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                seqById={attemptSeqById}
                mode={run.mode}
                totalGoals={run.goals?.length ?? run.goalSummary?.total}
                maxEpoch={maxEpoch}
                scrollable
                onSelect={selectAttemptForDiff}
              />
            </div>
          )}

          {effectiveTab === "results" && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex max-w-[1040px] flex-col gap-5 px-5 py-5">
                {run.mode === "hill_climb" && runSlotCtx && (
                  <HillClimbSummaryMain
                    height={200}
                    ctx={{
                      ...runSlotCtx,
                      onSelectAttempt: (id) => {
                        selectAttemptForDiff(id);
                        if (hasRepository) setTab("attempts");
                      },
                    }}
                  />
                )}

                <section aria-label="Run details" className="rounded-md border bg-card p-4">
                  <h2 className="mb-3 text-sm font-semibold text-foreground">
                    {run.mode === "hill_climb" ? "Champion & run details" : "Run details"}
                  </h2>
                  <M.Facts
                    facts={[
                      { label: "Run ID", value: <M.CopyId id={run.runId} label="run ID" /> },
                      {
                        label: "Campaign ID",
                        value: <M.CopyId id={run.campaignId} label="campaign ID" />,
                      },
                      ...(run.mode !== "hill_climb"
                        ? [
                            { label: "Mode", value: formatRunMode(run.mode) },
                            ...(run.progressSummary
                              ? [{ label: "Progress", value: run.progressSummary }]
                              : []),
                          ]
                        : []),
                      {
                        label: "Model",
                        value: topModelId ? (
                          <span className="inline-flex items-center gap-1.5 font-mono text-xs">
                            {topProv && (
                              <ProviderMark
                                entry={MP.providerMarkEntry(topProv, catalog)}
                                size={14}
                              />
                            )}
                            {topProv ? `${topProv.name} / ` : ""}
                            {MP.formatModelShort(topModelId, cfgDef?.effort ?? activeMod?.effort)}
                            {topRolesN > 0 ? ` (+${topRolesN} roles)` : ""}
                          </span>
                        ) : (
                          "Workspace default"
                        ),
                      },
                      {
                        label: "Allocated compute",
                        value:
                          !hasRepository &&
                          (run.modeRequirements?.devicePolicy ??
                            Api.resolveModeRuntimeRequirements(run.mode).devicePolicy) ===
                            "none" ? (
                            "Control-hosted"
                          ) : allocated ? (
                            <span className="font-mono text-xs tabular-nums">{allocated}</span>
                          ) : (
                            "Auto (host proportional)"
                          ),
                      },
                      ...(activeRuntimeDigest
                        ? [
                            {
                              label: "Runtime digest",
                              value: (
                                <M.CopyId id={activeRuntimeDigest} label="runtime image digest" />
                              ),
                            },
                          ]
                        : []),
                      {
                        label: "Input tokens",
                        value:
                          hasRunUsage && runUsage ? (
                            <span className="font-mono text-xs tabular-nums">
                              {runUsage.inputTokens.toLocaleString()}
                            </span>
                          ) : (
                            "—"
                          ),
                      },
                      {
                        label: "Output tokens",
                        value:
                          hasRunUsage && runUsage ? (
                            <span className="font-mono text-xs tabular-nums">
                              {runUsage.outputTokens.toLocaleString()}
                              {runUsage.reasoningTokens && runUsage.reasoningTokens > 0
                                ? ` (${runUsage.reasoningTokens.toLocaleString()} reasoning)`
                                : ""}
                            </span>
                          ) : (
                            "—"
                          ),
                      },
                      {
                        label: "Cached tokens (read / write)",
                        value:
                          hasRunUsage && runUsage ? (
                            <span className="font-mono text-xs tabular-nums">
                              {runUsage.cacheReadTokens.toLocaleString()} read /{" "}
                              {runUsage.cacheWriteTokens.toLocaleString()} write
                            </span>
                          ) : (
                            "—"
                          ),
                      },
                      {
                        label: "Estimated / reported cost",
                        value:
                          hasRunUsage && runUsage ? (
                            runUsage.costUsd !== null ? (
                              <span className="font-mono text-xs tabular-nums">
                                {formatCostUsd(runUsage.costUsd)}
                              </span>
                            ) : (
                              <span className="text-xs text-quiet">
                                Not reported (subscription or unmetered provider)
                              </span>
                            )
                          ) : (
                            "—"
                          ),
                      },
                      {
                        label: "Model calls",
                        value:
                          hasRunUsage && runUsage ? (
                            <span className="font-mono text-xs tabular-nums">
                              {runUsage.calls.toLocaleString()}
                            </span>
                          ) : (
                            "—"
                          ),
                      },
                      ...(hasRepository
                        ? [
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
                            ...(run.mode === "hill_climb"
                              ? [
                                  {
                                    label: "Champion commit",
                                    value: championAttempt ? (
                                      <M.CopyId
                                        id={championAttempt.commitRef}
                                        label="champion commit ref"
                                      />
                                    ) : (
                                      "None yet"
                                    ),
                                  },
                                ]
                              : []),
                            ...(run.mode === "goal" && run.goalFrontier?.frontierAttemptId
                              ? [
                                  {
                                    label: "Frontier commit",
                                    value: (() => {
                                      const fAtt = chronologicalAttempts.find(
                                        (a) => a.attemptId === run.goalFrontier?.frontierAttemptId,
                                      );
                                      return fAtt ? (
                                        <M.CopyId id={fAtt.commitRef} label="frontier commit ref" />
                                      ) : (
                                        run.goalFrontier.frontierAttemptId
                                      );
                                    })(),
                                  },
                                ]
                              : []),
                            {
                              label: "Pull locally",
                              value: (
                                <M.CopyId id={`thermite pull ${runId}`} label="pull command" />
                              ),
                            },
                          ]
                        : []),
                    ]}
                  />
                </section>

                {run.mode === "hill_climb" && promoted.length > 0 && (
                  <AttemptsGridCard
                    title={`Promoted lineage (${promoted.length})`}
                    hint="Select row to open diff in Attempts"
                    attempts={[...promoted].reverse()}
                    selectedAttemptId={selectedAttempt?.attemptId}
                    championAttemptId={run.championAttemptId}
                    frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                    seqById={attemptSeqById}
                    mode={run.mode}
                    onSelect={(id) => {
                      selectAttemptForDiff(id);
                      setTab("attempts");
                    }}
                  />
                )}

                <section
                  aria-label="Effective configuration"
                  className="flex flex-col gap-3 rounded-md border bg-card p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-foreground">
                        Effective configuration
                      </h2>
                      <p className="font-mono text-xs text-quiet">
                        rev {run.campaignRevision ?? 0} · Epoch {run.judgeEpoch ?? 1} ·{" "}
                        {formatRunMode(run.mode)}
                      </p>
                    </div>
                    <M.Act
                      type="button"
                      icon={SlidersHorizontalIcon}
                      data-testid="results-inspect-config-btn"
                      onClick={() => openConfigSheet("paths")}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Inspect / edit config
                    </M.Act>
                  </div>
                  <M.Fold title="Raw runtime config JSON">
                    <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
                      {JSON.stringify(run.config, null, 2)}
                    </pre>
                  </M.Fold>
                </section>
              </div>
            </div>
          )}

          {effectiveTab === "journal" && <RunJournalTab runId={runId} client={client} />}
        </M.BesideHost>
      )}

      {isMobile && (
        <M.ResponsiveDialog open={modelOpen} onOpenChange={setModelOpen} title="Run model">
          {modelEditorBody}
        </M.ResponsiveDialog>
      )}

      {run && !isBootstrapMode && (
        <RunConfigSheet
          open={configOpen}
          onOpenChange={setConfigOpen}
          runId={runId}
          run={run}
          client={client}
          grant={grant}
          events={persistedEvents}
          providers={providers}
          catalog={catalog}
          configError={configError}
          pendingConfigRev={pendingConfigRev}
          initialFocusSection={configFocusSection}
          onSaved={handleConfigSaved}
          onNavigate={onNavigate}
        />
      )}

      <M.Confirm
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title="Close this run?"
        text="Closing permanently stops all active lanes and prevents resuming this run. Completed attempts and champion commits stay saved."
        keep="Keep running"
        lose="Close run"
        onLose={life("runs.close")}
      />
    </M.Workbench>
  );
}
