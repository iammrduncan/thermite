import { useIsMobile } from "@iammrduncan/magnesium/hooks/use-mobile";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import type { ThermiteClient } from "@thermite/core/client";
import { isCampaignWorkerCodeWebOptIn } from "@thermite/core/plugin";
import {
  ActivityIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpenIcon,
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  DownloadIcon,
  FlagIcon,
  GitBranchIcon,
  GitForkIcon,
  HistoryIcon,
  ListOrderedIcon,
  LoaderCircleIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import {
  type FormEvent,
  Fragment,
  lazy,
  memo,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  classifyRunRefreshDomain,
  formatAgentRoleLabel,
  type RunRefreshDomain,
} from "./agentThreadReducer.ts";
import * as Api from "./api.ts";
import {
  isActiveRuntimePrepareStatus,
  runStartupKey,
  runtimePrepareFailureKey,
  shouldShowRunInitializingScreen,
} from "./bootstrap-helpers.ts";
import { LiveTracePanel, type SteeringDraftProps } from "./LiveTracePanel.tsx";
import * as MP from "./ModelPicker.tsx";
import {
  PluginErrorBoundary,
  type PluginRunSlotContext,
  type PluginSlotSpec,
  type RunViewControllerOutcome,
  registerRunViewController,
  type UiDiffCompareTo,
  type UiInspectorTab,
  type UiNavigationCommand,
  type UiRunTab,
  type UiRunViewSnapshot,
  updateRunViewSnapshot,
  usePluginSlots,
} from "./plugin-bridge.ts";
import type { RunConfigFocusSection } from "./RunConfigSheet.tsx";
import {
  formatGoalFrontierStage,
  GenericRunSummaryFallback,
  HillClimbSummaryMain,
  registerBuiltInRunSummaryViews,
} from "./RunSummaryViews.tsx";
import { WrapUpDialog } from "./research-wrapup.tsx";
import { evaluateNoiseBreakers, NON_BLOCKING_NEED_KINDS } from "./run-breakers.ts";
import {
  buildCloneCampaignPayload,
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
  ElapsedTime,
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
import { type RunLiveStore, useRunLiveStore } from "./useRunLiveStream.ts";

const BootstrapView = lazy(() =>
  import("./BootstrapView.tsx").then((m) => ({ default: m.BootstrapView })),
);
const RunConfigSheet = lazy(() =>
  import("./RunConfigSheet.tsx").then((m) => ({ default: m.RunConfigSheet })),
);

const ATTEMPTS_PAGE_LIMIT = 50;
const SSE_REFRESH_COALESCE_MS = 1_800;

interface SteeringDraftState {
  laneId: string;
  ruleKind: DirectiveKind;
  text: string;
  keepAsRule: boolean;
  sending: boolean;
  statusBadge: M.SteeringStatusBadge | null;
  error: string | null;
  sessionSteers: readonly SteerLogEntry[];
}

const INITIAL_STEERING_DRAFT: SteeringDraftState = Object.freeze({
  laneId: "",
  ruleKind: "focus",
  text: "",
  keepAsRule: false,
  sending: false,
  statusBadge: null,
  error: null,
  sessionSteers: Object.freeze([]),
});

interface SteeringDraftStore {
  getSnapshot: () => SteeringDraftState;
  subscribe: (fn: () => void) => () => void;
  patch: (partial: Partial<SteeringDraftState>) => void;
  update: (fn: (prev: SteeringDraftState) => SteeringDraftState) => void;
  reset: () => void;
}

function createSteeringDraftStore(): SteeringDraftStore {
  let state: SteeringDraftState = INITIAL_STEERING_DRAFT;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const fn of listeners) fn();
  };
  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    patch: (partial) => {
      state = { ...state, ...partial };
      emit();
    },
    update: (fn) => {
      const next = fn(state);
      if (next !== state) {
        state = next;
        emit();
      }
    },
    reset: () => {
      if (state === INITIAL_STEERING_DRAFT) return;
      state = INITIAL_STEERING_DRAFT;
      emit();
    },
  };
}

function useSteeringDraftStore(store: SteeringDraftStore): SteeringDraftState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

const RUN_TABS = [
  { id: "summary", label: "Summary" },
  { id: "live", label: "Live trace" },
  { id: "attempts", label: "Attempts" },
  { id: "results", label: "Results" },
  { id: "journal", label: "Journal" },
] as const;

export type JournalFilter = "all" | "records" | "workers" | "advisors" | "research";

/**
 * Returns true when `run.extensions?.web` explicitly enables non-air-gapped external web tools
 * for `worker_code` (Key 2 of the Core Trust-Wall break-glass; supports both role-first and
 * entry-first `roleOverrides` shapes).
 */
export function hasNonAirGappedWebWorkers(
  extensions: Api.RunDetail["extensions"] | undefined,
): boolean {
  return isCampaignWorkerCodeWebOptIn(extensions?.web);
}

export const JOURNAL_FILTERS: readonly { id: JournalFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "records", label: "Records" },
  { id: "workers", label: "Workers" },
  { id: "advisors", label: "Advisors" },
  { id: "research", label: "Research" },
];

export function journalWriterBucket(hit: Api.KbHit): JournalFilter | "other" {
  const slot = (hit.slot || "").trim().toLowerCase();
  if (slot === "research" || slot.startsWith("research")) return "research";
  if (slot === "records" || hit.kind === "verdict") return "records";
  if (slot === "worker" || slot.startsWith("worker") || slot.startsWith("lane")) return "workers";
  if (
    slot === "advisor" ||
    slot === "teacher" ||
    slot === "auditor" ||
    slot === "reviewer" ||
    slot === "combiner" ||
    slot === "planner" ||
    slot === "strategist" ||
    slot.startsWith("advisor")
  ) {
    return "advisors";
  }
  return "other";
}

type RunTab = (typeof RUN_TABS)[number]["id"];
type InspectorTab = "trace" | "diff" | "queue" | "steer";
type DirectiveKind = "focus" | "avoid" | "constraint";

function parseRunTabParam(raw?: string): RunTab | null {
  const clean = raw?.trim().toLowerCase();
  if (!clean) return null;
  return RUN_TABS.some((t) => t.id === clean) ? (clean as RunTab) : null;
}

export function buildInspectorTabs(
  opts: Readonly<{
    tab: RunTab;
    selectedAttemptSeq?: number;
    activeIdeasCount: number;
  }>,
): readonly M.Tab[] {
  const diffTab: M.Tab = {
    id: "diff",
    label: opts.selectedAttemptSeq !== undefined ? `Diff #${opts.selectedAttemptSeq}` : "Diff",
    title:
      opts.selectedAttemptSeq !== undefined
        ? `Attempt #${opts.selectedAttemptSeq} diff`
        : "Attempt diff",
  };
  const queueTab: M.Tab = {
    id: "queue",
    label: "Queue",
    count: opts.activeIdeasCount,
    title: "Priority Idea Queue",
  };
  const steerTab: M.Tab = {
    id: "steer",
    label: "Steer & rules",
    title: "Steer & rules",
  };
  if (opts.tab === "live") return [diffTab, queueTab, steerTab];
  return [{ id: "trace", label: "Trace", title: "Live trace" }, diffTab, queueTab, steerTab];
}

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

function findModelErrorNeed(needs: readonly Api.NeedSummary[]): Api.NeedSummary | undefined {
  return needs.find(
    (n) =>
      n.kind === "model_error" ||
      (n.kind === "custom" &&
        /model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort|no enabled.*provider|provider auth failed|invalid_grant|token_expired|token refresh failed|refresh_token_reused|rejected by|\bmodel\b/i.test(
          n.summary,
        )) ||
      /model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort|no enabled.*provider|provider auth failed|invalid_grant|token_expired|token refresh failed|refresh_token_reused|rejected by/i.test(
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
      providerId: undefined as string | undefined,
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
  const liveModel =
    live?.model && typeof live.model === "object" ? (live.model as Record<string, unknown>) : null;
  const liveProvId =
    typeof liveModel?.providerId === "string" && liveModel.providerId.trim()
      ? liveModel.providerId.trim()
      : undefined;
  const cfgModels =
    run.config &&
    typeof run.config === "object" &&
    "models" in run.config &&
    run.config.models &&
    typeof run.config.models === "object"
      ? (run.config.models as { default?: { providerId?: string } })
      : null;
  const cfgProvId =
    typeof cfgModels?.default?.providerId === "string" && cfgModels.default.providerId.trim()
      ? cfgModels.default.providerId.trim()
      : undefined;
  const isAuth =
    code === "provider_auth" ||
    /provider auth failed|invalid_grant|token_expired|token refresh failed|refresh_token_reused/i.test(
      summary,
    );
  return {
    code,
    summary,
    isAuth,
    needId: need?.needId,
    providerId: liveProvId ?? cfgProvId,
  };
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

export function isGoalCheckNotTargeted(
  c: Readonly<{ notTargeted?: boolean; detail?: string }>,
): boolean {
  return c.notTargeted === true || c.detail?.trim() === "Not targeted in this attempt";
}

export function isGoalTargetPassedAttempt(
  a: Pick<Api.AttemptSummary, "goalChecks" | "frontierStage" | "stepResults">,
): boolean {
  if (!a.goalChecks || a.goalChecks.length === 0) return false;
  const isBuildOrCheckFail =
    a.frontierStage === "build_fail" ||
    a.frontierStage === "build_ok_check_fail" ||
    Boolean(
      a.stepResults?.some((s) => (s.kind === "build" || s.kind === "check") && s.outcome !== "ok"),
    );
  if (isBuildOrCheckFail) return false;
  const evaluated = a.goalChecks.filter((c) => !isGoalCheckNotTargeted(c));
  const notTargetedCount = a.goalChecks.length - evaluated.length;
  return notTargetedCount > 0 && evaluated.length > 0 && evaluated.every((c) => c.passed);
}

export function attemptVisual(
  a: Api.AttemptSummary,
  championAttemptId?: string,
  mode?: string,
  frontierAttemptId?: string,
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
    const isFrontierAtt = Boolean(
      a.isFrontier || (frontierAttemptId && a.attemptId === frontierAttemptId),
    );
    if (a.promoted || a.status === "promoted" || a.verdictOutcome === "pass") {
      return { tone: "good", label: "Passed", chartStatus: "promoted" };
    }
    if (isFrontierAtt && a.verdictOutcome !== "invalid") {
      return { tone: "good", label: "Frontier", chartStatus: "promoted" };
    }
    if (a.verdictOutcome === "fail") {
      if (isGoalTargetPassedAttempt(a)) {
        return { tone: "good", label: "Target passed", chartStatus: "promoted" };
      }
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

export function deltaColorClass(delta: number | undefined, _direction?: "min" | "max"): string {
  const t = deltaTone(delta);
  if (t === "good") return "text-good";
  if (t === "wrong") return "text-wrong";
  return "text-quiet";
}

export type AttemptStatusFilter =
  "all" | "frontier" | "partial" | "failed" | "aborted" | "promoted" | "held" | "regressed";

const GOAL_ATTEMPT_FILTERS: readonly { value: AttemptStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "frontier", label: "Frontier" },
  { value: "partial", label: "Partial" },
  { value: "failed", label: "Failed" },
  { value: "aborted", label: "Aborted" },
];

const HILL_ATTEMPT_FILTERS: readonly { value: AttemptStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "promoted", label: "Promoted" },
  { value: "held", label: "Held" },
  { value: "regressed", label: "Regressed" },
  { value: "aborted", label: "Aborted" },
];

export function filterAttemptsByStatus<T extends Api.AttemptSummary>(
  attempts: readonly T[],
  filter: AttemptStatusFilter,
  ctx?: Readonly<{
    championAttemptId?: string;
    frontierAttemptId?: string;
    metricDirection?: "min" | "max";
  }>,
): T[] {
  if (filter === "all") return [...attempts];
  return attempts.filter((a) => {
    const isFrontier = Boolean(
      a.isFrontier || (ctx?.frontierAttemptId && a.attemptId === ctx.frontierAttemptId),
    );
    const isPromoted = Boolean(
      a.promoted ||
        a.status === "promoted" ||
        (ctx?.championAttemptId && a.attemptId === ctx.championAttemptId),
    );
    if (filter === "frontier") return isFrontier || isPromoted;
    if (filter === "promoted") return isPromoted;
    if (filter === "held") return a.status === "held";
    if (filter === "aborted") return a.status === "aborted";
    if (filter === "partial") {
      if (isGoalTargetPassedAttempt(a)) return true;
      if (
        a.frontierStage === "check_ok_partial_goals" ||
        a.frontierStage === "build_ok_check_fail"
      ) {
        return true;
      }
      if (a.goalChecks && a.goalChecks.length > 0) {
        const passed = a.goalChecks.filter((c) => c.passed).length;
        return passed > 0 && passed < a.goalChecks.length;
      }
      return false;
    }
    if (filter === "regressed") {
      if (a.verdictOutcome === "regress") return true;
      return deltaTone(a.metricDelta) === "wrong";
    }
    if (filter === "failed") {
      if (a.status === "invalidated" || a.status === "declined") return true;
      if (isFrontier || isPromoted || isGoalTargetPassedAttempt(a)) return false;
      return (
        a.verdictOutcome === "fail" ||
        a.verdictOutcome === "invalid" ||
        a.frontierStage === "build_fail"
      );
    }
    return true;
  });
}

export const RUN_CONFIG_PREVIEW_SECTIONS: readonly RunConfigFocusSection[] = [
  "paths",
  "commands",
  "runtime",
  "limits",
  "yaml",
  "history",
  "compute",
  "git",
];

export function allowedAttemptFiltersForMode(mode?: string): readonly AttemptStatusFilter[] {
  return (mode === "goal" ? GOAL_ATTEMPT_FILTERS : HILL_ATTEMPT_FILTERS).map((opt) => opt.value);
}

export interface RunViewNavigationState {
  readonly runId: string;
  readonly campaignId?: string;
  readonly campaignName?: string;
  readonly mode?: string;
  readonly status?: string;
  readonly hasRepository: boolean;
  readonly isBootstrapMode: boolean;
  readonly runLoaded: boolean;
  readonly activeTab: RunTab;
  readonly availableTabs: readonly UiRunTab[];
  readonly inspectorOpen: boolean;
  readonly activeInspectorTab: InspectorTab;
  readonly availableInspectorTabs: readonly UiInspectorTab[];
  readonly attempts: readonly { readonly attemptId: string; readonly seq: number }[];
  readonly selectedAttemptId?: string;
  readonly selectedAttemptSeq?: number;
  readonly diffCompareTo: Api.AttemptDiffCompareTo;
  readonly configOpen: boolean;
  readonly configSection: RunConfigFocusSection | null;
  readonly attemptsFilter: AttemptStatusFilter;
  readonly journalFilter: JournalFilter;
}

export interface RunViewReadOnlySetters {
  readonly setTab: (tab: RunTab) => void;
  readonly setInspectorOpen: (open: boolean) => void;
  readonly setInspectorTab: (tab: InspectorTab) => void;
  readonly setSelectedAttemptId: (attemptId: string) => void;
  readonly setDiffCompareTo: (compareTo: Api.AttemptDiffCompareTo) => void;
  readonly loadDiff: (attemptId: string, compareTo: Api.AttemptDiffCompareTo) => void;
  readonly setAttemptsFilter: (filter: AttemptStatusFilter) => void;
  readonly setJournalFilter: (filter: JournalFilter) => void;
  readonly setConfigOpen: (open: boolean) => void;
  readonly setConfigFocusSection: (section: RunConfigFocusSection | null) => void;
}

const normalizeDiffCompareTo = (compareTo: UiDiffCompareTo): Api.AttemptDiffCompareTo =>
  compareTo === "base" || compareTo === "epoch_base" ? "epoch_base" : "parent";

export function buildRunViewSnapshot(state: RunViewNavigationState): UiRunViewSnapshot {
  return {
    runId: state.runId,
    ...(state.campaignId ? { campaignId: state.campaignId } : {}),
    ...(state.campaignName ? { campaignName: state.campaignName } : {}),
    ...(state.mode ? { mode: state.mode } : {}),
    ...(state.status ? { status: state.status } : {}),
    activeTab: state.activeTab,
    availableTabs: [...state.availableTabs],
    inspectorOpen: state.inspectorOpen,
    inspectorTab: state.activeInspectorTab,
    availableInspectorTabs: [...state.availableInspectorTabs],
    ...(state.selectedAttemptId ? { selectedAttemptId: state.selectedAttemptId } : {}),
    ...(state.selectedAttemptSeq !== undefined
      ? { selectedAttemptSeq: state.selectedAttemptSeq }
      : {}),
    diffCompareTo: state.diffCompareTo,
    configOpen: state.configOpen,
    ...(state.configOpen && state.configSection ? { configSection: state.configSection } : {}),
    filters: {
      ...(state.hasRepository ? { attempts: state.attemptsFilter } : {}),
      journal: state.journalFilter,
    },
  };
}

/**
 * Pure read-only intra-RunView navigation dispatcher.
 * Structurally isolated at module scope so it can never close over mutating run callbacks.
 */
export function dispatchRunViewNavigation(
  state: RunViewNavigationState,
  setters: RunViewReadOnlySetters,
  command: UiNavigationCommand,
): RunViewControllerOutcome {
  const fail = (error: string): RunViewControllerOutcome => ({ ok: false, error });
  const ok = (patch: Partial<RunViewNavigationState>): RunViewControllerOutcome => ({
    ok: true,
    nextRun: buildRunViewSnapshot({ ...state, ...patch }),
  });

  switch (command.kind) {
    case "run.select_tab": {
      if (!state.availableTabs.includes(command.tab)) {
        return fail(`Tab "${command.tab}" is not available for this run.`);
      }
      setters.setTab(command.tab);
      const nextInspectorTabs: UiInspectorTab[] =
        command.tab === "live" ? ["diff", "queue", "steer"] : ["trace", "diff", "queue", "steer"];
      const nextInspectorTab: InspectorTab =
        command.tab === "live" && state.activeInspectorTab === "trace"
          ? "diff"
          : state.activeInspectorTab;
      if (nextInspectorTab !== state.activeInspectorTab) setters.setInspectorTab(nextInspectorTab);
      return ok({
        activeTab: command.tab,
        activeInspectorTab: nextInspectorTab,
        availableInspectorTabs: nextInspectorTabs,
      });
    }
    case "run.set_inspector": {
      if (command.tab !== undefined) {
        if (!state.availableInspectorTabs.includes(command.tab)) {
          return fail(
            `Inspector tab "${command.tab}" is not available on the "${state.activeTab}" tab.`,
          );
        }
        setters.setInspectorTab(command.tab);
      }
      setters.setInspectorOpen(command.open);
      const nextTab = command.tab ?? state.activeInspectorTab;
      if (command.open && nextTab === "diff" && state.selectedAttemptId && state.hasRepository) {
        setters.loadDiff(state.selectedAttemptId, state.diffCompareTo);
      }
      return ok({ inspectorOpen: command.open, activeInspectorTab: nextTab });
    }
    case "run.select_attempt": {
      if (!state.hasRepository)
        return fail("Attempts are not available for runs without a repository.");
      const trimmedId = command.attemptId?.trim();
      const byId = trimmedId
        ? (state.attempts.find((a) => a.attemptId === trimmedId) ??
          (() => {
            const m = state.attempts.filter((a) => a.attemptId.startsWith(trimmedId));
            return m.length === 1 ? m[0] : undefined;
          })())
        : undefined;
      const bySeq =
        command.seq !== undefined ? state.attempts.find((a) => a.seq === command.seq) : undefined;
      if (
        trimmedId &&
        command.seq !== undefined &&
        (!byId || !bySeq || byId.attemptId !== bySeq.attemptId)
      ) {
        return fail(`Attempt "${trimmedId}" (#${command.seq}) was not found or mismatched.`);
      }
      const target = trimmedId ? byId : bySeq;
      if (!target) {
        return fail(
          trimmedId
            ? `Attempt "${trimmedId}" was not found in this run.`
            : `Attempt #${command.seq} was not found in this run.`,
        );
      }
      const nextCompareTo =
        command.compareTo !== undefined
          ? normalizeDiffCompareTo(command.compareTo)
          : state.diffCompareTo;
      setters.setSelectedAttemptId(target.attemptId);
      if (command.compareTo !== undefined) setters.setDiffCompareTo(nextCompareTo);
      const openDiff = command.openDiff === true;
      if (openDiff) {
        setters.setInspectorTab("diff");
        setters.setInspectorOpen(true);
        setters.loadDiff(target.attemptId, nextCompareTo);
      } else if (state.inspectorOpen && state.activeInspectorTab === "diff") {
        setters.loadDiff(target.attemptId, nextCompareTo);
      }
      return ok({
        selectedAttemptId: target.attemptId,
        selectedAttemptSeq: target.seq,
        diffCompareTo: nextCompareTo,
        inspectorOpen: openDiff ? true : state.inspectorOpen,
        activeInspectorTab: openDiff ? "diff" : state.activeInspectorTab,
      });
    }
    case "run.set_filter": {
      if (command.surface === "attempts") {
        if (!state.hasRepository) {
          return fail("Attempts filter is not available for runs without a repository.");
        }
        const allowed = allowedAttemptFiltersForMode(state.mode);
        if (!allowed.includes(command.filter as AttemptStatusFilter)) {
          return fail(
            `Invalid attempts filter "${command.filter}". Allowed: ${allowed.join(", ")}.`,
          );
        }
        const nextFilter = command.filter as AttemptStatusFilter;
        setters.setAttemptsFilter(nextFilter);
        return ok({ attemptsFilter: nextFilter });
      }
      const allowedJournal = JOURNAL_FILTERS.map((f) => f.id);
      if (!allowedJournal.includes(command.filter as JournalFilter)) {
        return fail(
          `Invalid journal filter "${command.filter}". Allowed: ${allowedJournal.join(", ")}.`,
        );
      }
      const nextJournal = command.filter as JournalFilter;
      setters.setJournalFilter(nextJournal);
      return ok({ journalFilter: nextJournal });
    }
    case "run.open_config_preview": {
      if (
        command.section !== undefined &&
        !RUN_CONFIG_PREVIEW_SECTIONS.includes(command.section as RunConfigFocusSection)
      ) {
        return fail(
          `Invalid config section "${command.section}". Allowed: ${RUN_CONFIG_PREVIEW_SECTIONS.join(", ")}.`,
        );
      }
      if (command.open) {
        if (!state.runLoaded || state.isBootstrapMode) {
          return fail(
            "Configuration preview is not available while the run is loading or bootstrapping.",
          );
        }
        const nextSection = (command.section as RunConfigFocusSection | undefined) ?? null;
        setters.setConfigFocusSection(nextSection);
        setters.setConfigOpen(true);
        return ok({ configOpen: true, configSection: nextSection });
      }
      setters.setConfigOpen(false);
      setters.setConfigFocusSection(null);
      return ok({ configOpen: false, configSection: null });
    }
  }
}

export interface AttemptsGridCardProps {
  attempts: readonly IndexedAttempt[];
  selectedAttemptId?: string;
  championAttemptId?: string;
  frontierAttemptId?: string;
  seqById?: ReadonlyMap<string, number>;
  mode?: string;
  metricDirection?: "min" | "max";
  totalGoals?: number;
  maxEpoch?: number;
  maxVisible?: number;
  totalCount?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onViewAll?: () => void;
  onSelect: (attemptId: string) => void;
  title?: string;
  hint?: string;
  scrollable?: boolean;
  statusFilter?: AttemptStatusFilter;
  onStatusFilterChange?: (next: AttemptStatusFilter) => void;
}

const AttemptsGridCardInner = memo(function AttemptsGridCardInner({
  attempts,
  selectedAttemptId,
  championAttemptId,
  frontierAttemptId,
  seqById,
  mode,
  metricDirection,
  totalGoals,
  maxEpoch = 1,
  maxVisible,
  totalCount,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onViewAll,
  onSelect,
  title = "Champion lineage & recent attempts",
  hint = "Select row to inspect diff & verdict",
  scrollable = false,
  statusFilter: controlledStatusFilter,
  onStatusFilterChange,
}: AttemptsGridCardProps) {
  const [localStatusFilter, setLocalStatusFilter] = useState<AttemptStatusFilter>("all");
  const statusFilter = controlledStatusFilter ?? localStatusFilter;
  const setStatusFilter = onStatusFilterChange ?? setLocalStatusFilter;
  const resolvedSeqById = useMemo(
    () => seqById ?? new Map(attempts.map((a) => [a.attemptId, a.seq])),
    [attempts, seqById],
  );
  const isGoal = mode === "goal";
  const isHill = !mode || mode === "hill_climb";
  const filterOptions = isGoal ? GOAL_ATTEMPT_FILTERS : HILL_ATTEMPT_FILTERS;
  const filteredAttempts = useMemo(
    () =>
      filterAttemptsByStatus(attempts, statusFilter, {
        championAttemptId,
        frontierAttemptId,
        metricDirection,
      }),
    [attempts, statusFilter, championAttemptId, frontierAttemptId, metricDirection],
  );
  const visibleAttempts = useMemo(
    () => (maxVisible && maxVisible > 0 ? filteredAttempts.slice(0, maxVisible) : filteredAttempts),
    [filteredAttempts, maxVisible],
  );
  const effectiveTotal = Math.max(totalCount ?? attempts.length, attempts.length);
  const hasMoreAttempts = Boolean(
    maxVisible && (filteredAttempts.length > maxVisible || (hasMore && statusFilter === "all")),
  );
  const distinctModels = useMemo(
    () => new Set(visibleAttempts.map((a) => a.model?.modelId).filter(Boolean)),
    [visibleAttempts],
  );
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const shouldVirtualize = scrollable && visibleAttempts.length > 50;
  const virt = M.useVirtualList(listScrollRef, {
    count: visibleAttempts.length,
    estimateSize: 54,
    overscan: 10,
    enabled: shouldVirtualize,
  });
  const renderedAttempts = shouldVirtualize
    ? visibleAttempts.slice(virt.startIndex, virt.endIndex + 1)
    : visibleAttempts;
  const indexOffset = shouldVirtualize ? virt.startIndex : 0;

  return (
    <section
      aria-label={title}
      className={`@container overflow-hidden rounded-md border bg-card ${scrollable ? "flex min-h-0 flex-col" : ""}`}
    >
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-card px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <strong className="text-[13.5px] font-semibold text-foreground">{title}</strong>
          <span className="text-xs text-quiet">{hint}</span>
        </div>
        {maxVisible && onViewAll ? (
          <button
            type="button"
            onClick={onViewAll}
            className="cursor-pointer text-xs font-medium text-brand-accent hover:underline"
          >
            View all {effectiveTotal} →
          </button>
        ) : (
          attempts.length > 0 && (
            <div data-testid="attempts-filter-bar" className="max-w-full">
              <M.Segmented
                small
                label="Filter attempts by status"
                options={filterOptions}
                chosen={statusFilter}
                onChoose={setStatusFilter}
              />
            </div>
          )
        )}
      </div>

      {!attempts.length ? (
        <div className="px-4 py-6 text-center text-xs text-quiet">
          No attempts recorded for this run yet.
        </div>
      ) : !visibleAttempts.length ? (
        <div
          data-testid="attempts-filter-empty"
          className="flex flex-wrap items-center justify-center gap-2 px-4 py-6 text-center text-xs text-quiet"
        >
          <span>No attempts match this filter.</span>
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setStatusFilter("all")}
          >
            Show all
          </P.Button>
        </div>
      ) : (
        <div
          ref={shouldVirtualize ? listScrollRef : undefined}
          onScroll={shouldVirtualize ? virt.onScroll : undefined}
          className={
            scrollable
              ? "min-h-0 flex-1 md:max-h-[calc(100vh-230px)] md:overflow-y-auto"
              : undefined
          }
        >
          <div
            className={`grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-2 border-b bg-surface-header px-3 py-2 text-[11.5px] font-semibold text-quiet @[620px]:grid-cols-[44px_minmax(0,1fr)_140px_72px_68px] ${
              scrollable ? "sticky top-0 z-10" : ""
            }`}
          >
            <span>#</span>
            <span>Change summary</span>
            <span className="text-right @[620px]:text-left">Status</span>
            <span className="hidden text-right @[620px]:block">
              {isGoal ? "Goals met" : isHill ? "Delta" : "Result"}
            </span>
            <span className="hidden text-right @[620px]:block">Lane</span>
          </div>

          <div className="divide-y">
            {shouldVirtualize && virt.offsetTop > 0 && (
              <div aria-hidden="true" style={{ height: `${virt.offsetTop}px` }} />
            )}
            {renderedAttempts.map((a, localIdx) => {
              const idx = indexOffset + localIdx;
              const vis = attemptVisual(a, championAttemptId, mode, frontierAttemptId);
              const selected = a.attemptId === selectedAttemptId;
              const isFrontier = Boolean(
                a.isFrontier || (frontierAttemptId && a.attemptId === frontierAttemptId),
              );
              const goalPassed = a.goalChecks?.filter((c) => c.passed).length;
              const goalTot = a.goalChecks?.length;
              const older = visibleAttempts[idx + 1];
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
                  className={`font-semibold whitespace-nowrap tabular-nums ${deltaColorClass(a.metricDelta, metricDirection)}`}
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
                    className={`grid w-full cursor-pointer grid-cols-[40px_minmax(0,1fr)_auto] items-start gap-2 px-3 py-2 text-left text-[13px] outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @[620px]:grid-cols-[44px_minmax(0,1fr)_140px_72px_68px] @[620px]:items-center ${
                      selected
                        ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "bg-transparent"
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
                    <span className="flex min-w-0 flex-col items-end gap-0.5 @[620px]:items-start">
                      <M.Status tone={vis.tone}>{vis.label}</M.Status>
                      <span className="@[620px]:hidden">{resultNode}</span>
                    </span>
                    <span className="hidden text-right @[620px]:block">{resultNode}</span>
                    <span className="hidden truncate text-right font-mono text-xs text-quiet @[620px]:block">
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
                    <div className="flex h-6 items-center justify-center bg-surface-header/60 px-3 font-mono text-[11px] text-quiet">
                      — Switched to {MP.formatModelShort(a.model.modelId, a.model.effort)} —
                    </div>
                  )}
                </Fragment>
              );
            })}
            {shouldVirtualize && virt.offsetBottom > 0 && (
              <div aria-hidden="true" style={{ height: `${virt.offsetBottom}px` }} />
            )}
          </div>
          {hasMoreAttempts && onViewAll && (
            <div className="border-t bg-surface-header/60 px-3.5 py-2 text-center">
              <button
                type="button"
                onClick={onViewAll}
                className="cursor-pointer text-xs font-medium text-brand-accent hover:underline"
              >
                Show all {Math.max(filteredAttempts.length, effectiveTotal)} attempts in Attempts
                tab →
              </button>
            </div>
          )}
          {!maxVisible && hasMore && onLoadMore && (
            <div className="border-t bg-surface-header/60 px-3.5 py-2 text-center">
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="btn-load-more-attempts"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore
                  ? "Loading older attempts…"
                  : `Load older attempts (${attempts.length} of ${effectiveTotal})`}
              </P.Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
});

export function AttemptsGridCard(props: AttemptsGridCardProps) {
  return <AttemptsGridCardInner {...props} />;
}

function shortDigest(digest?: string): string {
  if (!digest) return "";
  if (digest.length <= 18) return digest;
  return `${digest.slice(0, 12)}…${digest.slice(-4)}`;
}

const RUN_STARTUP_STAGES = [
  { id: "compute", label: "Wait for compute" },
  { id: "mirror", label: "Mirror repository" },
  { id: "runtime", label: "Prepare runtime & artifacts" },
  { id: "baseline", label: "Run epoch baseline" },
  { id: "workers", label: "Launch workers" },
] as const;

function startupStageHeading(
  stage: NonNullable<Api.RunDetail["startup"]>["stage"] | undefined,
): string {
  switch (stage) {
    case "mirroring_repo":
      return "Initializing run · Mirroring repository";
    case "preparing_runtime":
      return "Initializing run · Preparing runtime & artifacts";
    case "running_baseline":
      return "Initializing run · Running epoch baseline";
    case "ready":
      return "Run ready";
    default:
      return "Initializing run · Waiting for compute";
  }
}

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

/**
 * Pure selection resolver unifying `#/runs/:id?attempt=<id>` deep-link selection and default
 * attempt fallback so initial deep links are never clobbered by a second effect.
 */
export function resolveAttemptSelection(
  input: Readonly<{
    attempts: readonly Api.AttemptSummary[];
    attemptsNewestFirst: readonly Api.AttemptSummary[];
    currentSelectedId: string;
    initialAttemptId?: string;
    deepLinkAppliedKey: string;
    runId: string;
    championAttemptId?: string;
  }>,
): {
  nextSelectedId: string | null;
  applyDeepLinkKey: string | null;
} {
  if (!input.attempts.length) {
    return {
      nextSelectedId: input.currentSelectedId ? "" : null,
      applyDeepLinkKey: null,
    };
  }
  const target = input.initialAttemptId?.trim();
  const key = target ? `${input.runId}:${target}` : "";
  if (target && input.deepLinkAppliedKey !== key) {
    const match =
      input.attempts.find((a) => a.attemptId === target) ??
      input.attempts.find((a) => a.attemptId.startsWith(target));
    if (match) {
      return { nextSelectedId: match.attemptId, applyDeepLinkKey: key };
    }
  }
  if (
    input.currentSelectedId &&
    input.attempts.some((a) => a.attemptId === input.currentSelectedId)
  ) {
    return { nextSelectedId: null, applyDeepLinkKey: null };
  }
  const preferred =
    (input.championAttemptId
      ? input.attempts.find((a) => a.attemptId === input.championAttemptId)
      : undefined) ??
    input.attemptsNewestFirst.find((a) => a.status === "held") ??
    input.attemptsNewestFirst[0];
  return {
    nextSelectedId: preferred ? preferred.attemptId : null,
    applyDeepLinkKey: null,
  };
}

/**
 * Classifies run header status when open Needs exist so non-blocking review Needs
 * (`audit_hold`, `audit_timeout`, `goal_stalled`, `research_oscillation`) on an active running run
 * surface as calm "Running · Needs review" rather than falsely labelling it "Blocked" (HIGH-05).
 */
export function classifyRunNeedStatus(
  runStatus: string | undefined,
  openNeeds: readonly Pick<Api.NeedSummary, "kind" | "advisory">[],
  wrapUpRequestedAt?: number,
): { isBlocked: boolean; needsReview: boolean; label: string; tone: M.Tone } {
  const activeStatus = runStatus ?? "";
  const isTerminal = activeStatus === "closed" || activeStatus === "completed";
  if (activeStatus === "running" && wrapUpRequestedAt !== undefined) {
    return {
      isBlocked: false,
      needsReview: false,
      label: "Wrapping up",
      tone: "working",
    };
  }
  if (isTerminal || openNeeds.length === 0) {
    return {
      isBlocked: false,
      needsReview: false,
      label: capitalizeStatus(activeStatus),
      tone: Api.runTone(activeStatus),
    };
  }
  const hasBlockingNeed = openNeeds.some(
    (n) => n.advisory !== true && !NON_BLOCKING_NEED_KINDS.has(n.kind),
  );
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

export interface SetFrontierEligibility {
  readonly eligible: boolean;
  readonly isCurrentFrontier: boolean;
  readonly reason?: string;
}

/**
 * Eligibility predicate for the single Goal `Set as frontier` CTA in `AttemptDiffPanel` (REQ-095).
 * Pins/advances/reverts the Goal working base without triggering `goal_achieved`; disabled with a
 * clear explanation on failed-build, aborted, held, invalidated, stale-epoch, or unverified attempts.
 */
export function getSetFrontierEligibility(
  run: Pick<Api.RunDetail, "mode" | "status" | "judgeEpoch" | "goalFrontier">,
  attempt: Pick<
    Api.AttemptRow,
    | "attemptId"
    | "status"
    | "verdictOutcome"
    | "judgeEpoch"
    | "isFrontier"
    | "frontierStage"
    | "stepResults"
    | "goalChecks"
  >,
  busy = false,
): SetFrontierEligibility {
  const isCurrentFrontier = Boolean(
    attempt.isFrontier ||
      (run.goalFrontier?.frontierAttemptId &&
        run.goalFrontier.frontierAttemptId === attempt.attemptId),
  );
  if (run.mode !== "goal") {
    return {
      eligible: false,
      isCurrentFrontier,
      reason: "Goal frontier pinning is only available in Goal mode.",
    };
  }
  if (isCurrentFrontier) {
    return {
      eligible: false,
      isCurrentFrontier: true,
      reason: "This attempt is already pinned as the active Goal frontier.",
    };
  }
  if (run.status === "completed" || run.status === "closed") {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Run is finished — Goal frontier cannot be modified.",
    };
  }
  if (busy) {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Another action is currently in progress.",
    };
  }
  if (attempt.status === "aborted") {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Aborted attempts cannot be set as the Goal frontier.",
    };
  }
  if (attempt.status === "invalidated" || attempt.status === "declined") {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Invalidated or declined attempts cannot be set as the Goal frontier.",
    };
  }
  if (attempt.status === "held") {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Resolve the open audit hold before setting this attempt as frontier.",
    };
  }
  if (attempt.status !== "judged" && attempt.status !== "promoted") {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Wait for Judge verification before setting an unverified attempt as frontier.",
    };
  }
  if (
    attempt.judgeEpoch !== undefined &&
    run.judgeEpoch !== undefined &&
    attempt.judgeEpoch !== run.judgeEpoch
  ) {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Attempts from an older Judge Epoch cannot be pinned as the active frontier.",
    };
  }
  const hasBuildFailStep = Boolean(
    attempt.stepResults?.some((s) => s.kind === "build" && s.outcome !== "ok"),
  );
  if (attempt.verdictOutcome === "invalid" || hasBuildFailStep) {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Failed or broken-build attempts cannot be set as the Goal frontier.",
    };
  }
  const hasVerifiedProgress =
    attempt.verdictOutcome === "pass" ||
    attempt.frontierStage !== undefined ||
    Boolean(attempt.goalChecks?.some((g) => g.passed)) ||
    Boolean(attempt.stepResults?.some((s) => s.kind === "build" && s.outcome === "ok"));
  if (!hasVerifiedProgress) {
    return {
      eligible: false,
      isCurrentFrontier: false,
      reason: "Failed or unverified attempts without a passing build cannot be set as frontier.",
    };
  }
  return { eligible: true, isCurrentFrontier: false };
}

export function RunInitializingView({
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
  const startup = run.startup;
  const [fallbackStartMs] = useState(() => Date.now());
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
  const allReady = startup?.stage === "ready" && !isPrepFailed;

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

    const isStartupLogPayload = (subject: string, obj: Record<string, unknown> | null): boolean => {
      const t = typeof obj?.type === "string" ? obj.type : "";
      if (subject.includes(".job") || t.includes("prepare_runtime")) return true;
      if (t === "run.startup_updated") return true;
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
        if (isStartupLogPayload(m.subject, obj)) {
          appendChunk(m.data, liveSeq);
        }
        if (
          t === "run.startup_updated" ||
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
          if (isStartupLogPayload(entry.subject, obj)) {
            appendChunk(entry.data, entry.seq);
          }
        }
      },
    );

    let pollInFlight = false;
    const poll = window.setInterval(() => {
      if (document.hidden || pollInFlight) return;
      pollInFlight = true;
      lastRefreshAt = Date.now();
      void Promise.resolve(onRefreshRef.current()).finally(() => {
        pollInFlight = false;
      });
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

  const startedAtMs =
    startup?.startedAt ?? prep?.startedAt ?? (Date.parse(run.createdAt) || fallbackStartMs);
  const showArtifactStage =
    stage === "prepare_artifacts" || prepArtifacts.length > 0 || mounts.length > 0;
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
  const elapsedEndMs =
    isPrepFailed || allReady ? (prep?.updatedAt ?? startup?.updatedAt) : undefined;
  const elapsedNode = (
    <ElapsedTime
      startedAtMs={startedAtMs}
      active={!isPrepFailed && !allReady}
      endAtMs={elapsedEndMs}
    />
  );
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

  const startupStageIdx =
    startup?.stage === "ready"
      ? 5
      : startup?.stage === "running_baseline"
        ? 3
        : startup?.stage === "preparing_runtime"
          ? 2
          : startup?.stage === "mirroring_repo"
            ? 1
            : 0;

  const stepFlowItems: M.StepFlowItem[] = RUN_STARTUP_STAGES.map((st, idx) => {
    const status: M.StepFlowStatus = allReady
      ? "done"
      : idx < startupStageIdx
        ? "done"
        : idx === startupStageIdx
          ? isPrepFailed
            ? "failed"
            : "active"
          : "pending";
    let detail: string = status === "done" ? "Complete" : status === "failed" ? "Failed" : "Queued";
    let progressPct: number | undefined;
    if (status === "failed") {
      detail = prep?.detail ? prep.detail.slice(0, 64) : "Prepare failed";
    } else if (status === "active") {
      if (st.id === "runtime") {
        const verifying = artifactRows.some((a) => a.stage === "verifying");
        if (verifying) {
          detail = "Verifying SHA-256";
          progressPct = 100;
        } else if (artPct !== undefined) {
          detail = activeArtRate ? `${artPct}% · ${activeArtRate}` : `${artPct}% staged`;
          progressPct = artPct;
        } else {
          detail = startup?.detail || prep?.detail || "Verifying OCI & mounts";
        }
      } else {
        detail =
          startup?.detail ||
          (st.id === "compute"
            ? "Reserving runner & devices"
            : st.id === "mirror"
              ? "Cloning mirror & judge snapshot"
              : st.id === "baseline"
                ? "Measuring epoch baseline"
                : "Launching worker lanes");
      }
    } else if (status === "done") {
      detail =
        st.id === "compute"
          ? run.assignedMachineName || "Machine leased"
          : st.id === "mirror"
            ? "Mirror synced"
            : st.id === "runtime"
              ? prep?.imageDigest
                ? shortDigest(prep.imageDigest)
                : totalArtBytes > 0
                  ? `${formatArtifactBytes(totalArtBytes)} · verified`
                  : "Verified"
              : st.id === "baseline"
                ? "Baseline pinned"
                : "Workers active";
    }
    return {
      id: st.id,
      label: st.label,
      status,
      detail,
      meta:
        status === "active"
          ? elapsedNode
          : status === "failed"
            ? "ERR"
            : status === "done"
              ? "OK"
              : "—",
      ...(progressPct !== undefined ? { progressPct } : {}),
      testId: `startup-stage-${st.id}`,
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
        data-testid="run-initializing-screen"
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
                    : startupStageHeading(startup?.stage)}
                  {prep?.machineId || run.assignedMachineName ? (
                    <>
                      {" "}
                      on{" "}
                      <span className="font-mono">
                        {prep?.machineId || run.assignedMachineName}
                      </span>
                    </>
                  ) : null}
                </h2>
                <P.Badge
                  variant="outline"
                  data-testid="runtime-prepare-elapsed"
                  className="font-mono text-xs tabular-nums"
                >
                  {elapsedNode}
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
                  : "Holding the run workspace while compute lease, repository mirror, runtime & read-only artifacts, and epoch baseline complete so workers are moving when the workspace opens."}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {!isPrepFailed && (
                <M.Act
                  look="text"
                  data-testid="startup-open-workspace-btn"
                  onClick={onOpenRun}
                  className="h-auto text-xs"
                >
                  Open workspace
                </M.Act>
              )}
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
          </div>

          <div className="border-t pt-3.5">
            <M.StepFlow
              label="Run initialization stages"
              data-testid="run-initializing-step-flow"
              steps={stepFlowItems}
            />
          </div>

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
                      Edit config
                    </M.Act>
                  )}
                  <M.Act
                    look="text"
                    data-testid="prepare-open-run-btn"
                    onClick={onOpenRun}
                    className="h-7.5 px-2 text-xs"
                  >
                    Open workspace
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
            {!isPrepFailed && (startup?.detail || prep?.detail) && (
              <div className="text-quiet">{startup?.detail || prep?.detail}</div>
            )}
          </div>
        </section>

        <section className="overflow-hidden rounded-md border bg-card">
          <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
            <span className="text-xs font-semibold text-foreground">
              Initialization &amp; <span className="font-mono">prepare_runtime</span> log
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
              : startup?.detail ||
                prep?.detail ||
                "Waiting for runner initialization and prepare_runtime output…"}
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
  onSetFrontier,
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
  onSetFrontier?: (a: IndexedAttempt) => void;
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
  const vis = attemptVisual(
    attempt,
    run.championAttemptId,
    run.mode,
    run.goalFrontier?.frontierAttemptId,
  );
  const canPromote = canManuallyPromoteAttempt(run, attempt, busy);
  const frontierElig = getSetFrontierEligibility(run, attempt, busy);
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
          {isFrontier && vis.label !== "Frontier" && (
            <span
              data-testid="attempt-detail-frontier"
              className="inline-flex h-5 flex-none items-center rounded-sm border border-border bg-brand-accent-tint px-1.5 font-mono text-[10.5px] font-semibold text-brand-accent"
            >
              Frontier
            </span>
          )}
          {attempt.metricDelta !== undefined && (
            <span
              className={`text-xs font-semibold tabular-nums ${deltaColorClass(attempt.metricDelta, run.metricDirection)}`}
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
            <strong className="text-foreground">Judge verdict:</strong> {(() => {
              if (
                run.mode === "goal" &&
                attempt.goalChecks &&
                isGoalTargetPassedAttempt(attempt) &&
                (!attempt.verdictSummary ||
                  attempt.verdictSummary.startsWith("Goal checks failed:"))
              ) {
                const passedCount = attempt.goalChecks.filter((c) => c.passed).length;
                const notTargetedCount = attempt.goalChecks.filter((c) =>
                  isGoalCheckNotTargeted(c),
                ).length;
                return `Targeted goals passed (${passedCount}/${attempt.goalChecks.length} met; ${notTargetedCount} not targeted in this attempt)`;
              }
              return attempt.verdictSummary || capitalizeStatus(attempt.verdictOutcome ?? "");
            })()}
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

      {attempt.goalChecks &&
        attempt.goalChecks.length > 0 &&
        (() => {
          const evaluatedChecks = attempt.goalChecks.filter((c) => !isGoalCheckNotTargeted(c));
          const notTargetedCount = attempt.goalChecks.length - evaluatedChecks.length;
          const passedEvaluated = evaluatedChecks.filter((c) => c.passed).length;
          const totalPassed = attempt.goalChecks.filter((c) => c.passed).length;
          return (
            <div
              data-testid="attempt-goal-checks"
              className="divide-y overflow-hidden rounded-md border bg-card"
            >
              <div className="bg-surface-header px-3 py-1.5 text-[11.5px] font-semibold text-quiet">
                {notTargetedCount > 0
                  ? `Goal checks (${passedEvaluated}/${evaluatedChecks.length} checked passed · ${notTargetedCount} not targeted)`
                  : `Goal checks (${totalPassed}/${attempt.goalChecks.length} passed)`}
              </div>
              {attempt.goalChecks.map((gc) => {
                const notTargeted = isGoalCheckNotTargeted(gc);
                const carried = Boolean(
                  gc.carriedForward || gc.detail?.trim() === "Carried forward (unaffected by diff)",
                );
                const statusTone: M.Tone = gc.passed ? "good" : notTargeted ? "none" : "wrong";
                const statusLabel = gc.passed
                  ? carried
                    ? "Carried"
                    : "Pass"
                  : notTargeted
                    ? "Not targeted"
                    : "Fail";
                const showDetail = Boolean(
                  gc.detail &&
                    !(notTargeted && gc.detail.trim() === "Not targeted in this attempt"),
                );
                return (
                  <div key={gc.goalId} className="flex flex-col gap-1.5 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="min-w-0 truncate font-mono text-foreground"
                        title={gc.command}
                      >
                        {gc.goalId}
                      </span>
                      <span className="flex shrink-0 items-center gap-2 font-mono text-[11.5px] tabular-nums">
                        {gc.actual !== undefined && gc.target !== undefined && gc.op ? (
                          <span className="text-quiet">
                            {formatNumber(gc.actual)} {gc.op} {formatNumber(gc.target)}
                          </span>
                        ) : null}
                        <M.Status tone={statusTone}>{statusLabel}</M.Status>
                      </span>
                    </div>
                    {showDetail && (
                      <pre
                        data-testid={`goal-check-detail-${gc.goalId}`}
                        className={`m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-sidebar px-2.5 py-1.5 font-mono text-[11px] leading-relaxed ${
                          gc.passed || notTargeted
                            ? "border-border text-soft"
                            : "border-wrong-edge text-wrong"
                        }`}
                      >
                        {gc.detail}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })()}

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
        {run.mode === "goal" && (
          <span
            className="inline-flex"
            title={
              frontierElig.eligible
                ? "Pin this attempt as the Goal working frontier (never terminates the run)"
                : frontierElig.reason
            }
          >
            <M.Act
              icon={FlagIcon}
              data-testid="btn-set-frontier"
              disabled={!frontierElig.eligible || !onSetFrontier}
              title={
                frontierElig.eligible
                  ? "Pin this attempt as the Goal working frontier (never terminates the run)"
                  : frontierElig.reason
              }
              onClick={() => onSetFrontier?.(attempt)}
              className="h-7.5 px-2.5 text-xs"
            >
              {frontierElig.isCurrentFrontier ? "Active frontier" : "Set as frontier"}
            </M.Act>
          </span>
        )}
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
            look="plain"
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

const IDEA_PRIORITY_ASC: readonly Api.IdeaPriority[] = ["low", "normal", "high", "urgent"];

export const IDEA_PRIORITY_LABEL: Readonly<Record<Api.IdeaPriority, string>> = {
  urgent: "Urgent",
  high: "High",
  normal: "Normal",
  low: "Low",
};

export const IDEA_PRIORITY_TONE: Readonly<Record<Api.IdeaPriority, M.Tone>> = {
  urgent: "wrong",
  high: "needs",
  normal: "working",
  low: "none",
};

const PRODUCER_LABEL: Readonly<Record<string, string>> = {
  teacher: "Teacher",
  owner: "Owner",
  reviewer: "Reviewer",
  auditor: "Auditor",
  worker: "Worker",
  mcp: "MCP",
  thermy: "Thermy",
  system: "System",
};

export function formatIdeaProducer(kind: string): string {
  return PRODUCER_LABEL[kind.toLowerCase()] ?? capitalizeStatus(kind);
}

export function stepIdeaPriority(
  current: Api.IdeaPriority,
  direction: "up" | "down",
): Api.IdeaPriority | null {
  const idx = IDEA_PRIORITY_ASC.indexOf(current);
  if (idx < 0) return null;
  const next = direction === "up" ? idx + 1 : idx - 1;
  return IDEA_PRIORITY_ASC[next] ?? null;
}

export function IdeaQueuePanel({
  run,
  ideas,
  loading = false,
  busyId = "",
  error = "",
  initialComposerOpen = false,
  onEnqueue,
  onReprioritize,
  onDismiss,
}: {
  run: Pick<Api.RunDetail, "runId" | "mode" | "status" | "goals">;
  ideas: readonly Api.IdeaItem[];
  loading?: boolean;
  busyId?: string;
  error?: string;
  initialComposerOpen?: boolean;
  onEnqueue: (draft: {
    title: string;
    body?: string;
    priority: Api.IdeaPriority;
    targetGoalIds?: readonly string[];
  }) => Promise<boolean>;
  onReprioritize: (ideaId: string, priority: Api.IdeaPriority) => void;
  onDismiss: (ideaId: string) => void;
}) {
  const formId = useId();
  const [prioFilter, setPrioFilter] = useState<"all" | Api.IdeaPriority>("all");
  const [composerOpen, setComposerOpen] = useState(initialComposerOpen);
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [priority, setPriority] = useState<Api.IdeaPriority>("high");
  const [selectedGoals, setSelectedGoals] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [formErr, setFormErr] = useState("");

  const isTerminal = run.status === "completed" || run.status === "closed";
  const goals = run.goals ?? [];
  const activeIdeas = useMemo(
    () => ideas.filter((i) => i.status === "queued" || i.status === "claimed"),
    [ideas],
  );
  const historyIdeas = useMemo(
    () => ideas.filter((i) => i.status !== "queued" && i.status !== "claimed"),
    [ideas],
  );
  const visibleIdeas = useMemo(
    () =>
      prioFilter === "all" ? activeIdeas : activeIdeas.filter((i) => i.priority === prioFilter),
    [activeIdeas, prioFilter],
  );

  const toggleGoal = (gid: string) => {
    setSelectedGoals((prev) =>
      prev.includes(gid) ? prev.filter((item) => item !== gid) : [...prev, gid],
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || submitting) return;
    setSubmitting(true);
    setFormErr("");
    try {
      const ok = await onEnqueue({
        title: cleanTitle,
        ...(notes.trim() ? { body: notes.trim() } : {}),
        priority,
        ...(selectedGoals.length > 0 ? { targetGoalIds: selectedGoals } : {}),
      });
      if (ok) {
        setTitle("");
        setNotes("");
        setSelectedGoals([]);
        setComposerOpen(false);
      }
    } catch (err) {
      setFormErr(Api.errMsg(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="idea-queue-panel" className="flex min-w-0 flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <strong className="text-[13px] font-semibold text-foreground">
              Priority Idea Queue
            </strong>
            <P.Badge variant="outline" className="font-mono text-[10.5px] tabular-nums">
              {activeIdeas.length} active
            </P.Badge>
          </div>
          <div className="font-mono text-[11px] text-quiet">Atomic lane claims · Dedupe on</div>
        </div>
        {!isTerminal && (
          <M.Act
            type="button"
            icon={PlusIcon}
            data-testid="btn-toggle-enqueue-idea"
            onClick={() => setComposerOpen((v) => !v)}
            className="h-7 px-2.5 text-xs"
          >
            {composerOpen ? "Hide form" : "Enqueue idea"}
          </M.Act>
        )}
      </div>

      <M.Segmented
        small
        label="Filter ideas by priority"
        chosen={prioFilter}
        onChoose={(v) => setPrioFilter(v as "all" | Api.IdeaPriority)}
        options={[
          { value: "all", label: "All" },
          { value: "urgent", label: "Urgent" },
          { value: "high", label: "High" },
          { value: "normal", label: "Normal" },
          { value: "low", label: "Low" },
        ]}
      />

      {composerOpen && !isTerminal && (
        <form
          data-testid="idea-enqueue-form"
          onSubmit={(e) => void handleSubmit(e)}
          className="flex flex-col gap-2.5 rounded-md border bg-sidebar/50 p-3"
        >
          <M.TextInput
            id={`${formId}-title`}
            aria-label="Idea title"
            required
            placeholder="Describe a hypothesis or fix for the next idle lane..."
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="h-9 max-w-none bg-background text-base sm:h-8 sm:text-xs"
          />
          <M.TextArea
            id={`${formId}-notes`}
            aria-label="Idea notes"
            rows={2}
            placeholder="Optional notes, file hints, or acceptance context..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="max-w-none bg-background text-base sm:text-xs"
          />
          {goals.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="idea-goal-chips">
              <span className="font-mono text-[11px] text-quiet">Target goalId:</span>
              {goals.map((g) => {
                const pressed = selectedGoals.includes(g.id);
                return (
                  <button
                    key={g.id}
                    type="button"
                    aria-pressed={pressed}
                    data-testid={`idea-goal-chip-${g.id}`}
                    onClick={() => toggleGoal(g.id)}
                    className={`inline-flex h-6 cursor-pointer items-center rounded-sm border px-2 font-mono text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      pressed
                        ? "border-brand-accent bg-brand-accent-tint font-semibold text-brand-accent"
                        : "border-border bg-background text-soft hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    {g.id}
                  </button>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="w-[124px]">
              <M.Select
                id={`${formId}-priority`}
                aria-label="Idea priority"
                data-testid="idea-priority-select"
                value={priority}
                onChange={(e) => setPriority(e.target.value as Api.IdeaPriority)}
                className="max-w-none [&_select]:h-8 [&_select]:bg-background [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="urgent">Urgent</P.NativeSelectOption>
                <P.NativeSelectOption value="high">High</P.NativeSelectOption>
                <P.NativeSelectOption value="normal">Normal</P.NativeSelectOption>
                <P.NativeSelectOption value="low">Low</P.NativeSelectOption>
              </M.Select>
            </div>
            <div className="flex items-center gap-1.5">
              <M.Act
                type="button"
                onClick={() => setComposerOpen(false)}
                className="h-7.5 px-2.5 text-xs"
              >
                Cancel
              </M.Act>
              <M.Act
                look="plain"
                type="submit"
                disabled={submitting || !title.trim()}
                className="h-7.5 px-3 text-xs"
              >
                {submitting ? "Enqueuing..." : "Enqueue"}
              </M.Act>
            </div>
          </div>
          {formErr && <M.FormError>{formErr}</M.FormError>}
        </form>
      )}

      {error && <M.Wrong said={error} />}

      {loading && ideas.length === 0 ? (
        <M.Loading what="Loading priority idea queue" />
      ) : visibleIdeas.length === 0 ? (
        <M.Callout tone="neutral" className="px-3 py-2.5">
          <div className="flex flex-col gap-0.5 text-xs">
            <strong className="text-foreground">
              {activeIdeas.length === 0 ? "No ideas queued yet" : "No ideas match this priority"}
            </strong>
            <span className="text-quiet">
              {activeIdeas.length === 0
                ? "Enqueue a hypothesis or let Teacher / Reviewer populate the queue as the run progresses."
                : "Switch back to All or enqueue a new idea."}
            </span>
          </div>
        </M.Callout>
      ) : (
        <div className="divide-y overflow-hidden rounded-md border bg-card">
          {visibleIdeas.map((idea) => {
            const upPrio = stepIdeaPriority(idea.priority, "up");
            const downPrio = stepIdeaPriority(idea.priority, "down");
            const isQueued = idea.status === "queued";
            const rowBusy = busyId === idea.ideaId;
            const goalIds =
              idea.payload.mode === "goal" && idea.payload.targetGoalIds
                ? idea.payload.targetGoalIds
                : [];
            return (
              <div
                key={idea.ideaId}
                data-testid={`idea-row-${idea.ideaId}`}
                className="flex items-start justify-between gap-2 px-3 py-2.5 text-xs"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <M.Status tone={IDEA_PRIORITY_TONE[idea.priority]}>
                      {IDEA_PRIORITY_LABEL[idea.priority]}
                    </M.Status>
                    <span className="min-w-0 break-words font-semibold text-foreground">
                      {idea.title}
                    </span>
                  </div>
                  {idea.body && (
                    <p className="m-0 line-clamp-2 whitespace-pre-wrap break-words text-[11.5px] text-soft">
                      {idea.body}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <P.Badge
                      variant="outline"
                      data-testid={`idea-producer-${idea.ideaId}`}
                      className="h-4.5 px-1.5 font-mono text-[10px]"
                    >
                      {formatIdeaProducer(idea.provenance.producerKind)}
                    </P.Badge>
                    {idea.provenance.novel && (
                      <P.Badge
                        variant="outline"
                        className="h-4.5 border-good-edge bg-good-tint px-1.5 font-mono text-[10px] text-good"
                      >
                        Novel
                      </P.Badge>
                    )}
                    {goalIds.map((gid) => (
                      <P.Badge
                        key={gid}
                        variant="outline"
                        className="h-4.5 bg-sidebar px-1.5 font-mono text-[10px] text-soft"
                      >
                        {gid}
                      </P.Badge>
                    ))}
                    {idea.status === "claimed" && idea.claimedByLaneId ? (
                      <P.Badge
                        variant="outline"
                        data-testid={`idea-claimed-${idea.ideaId}`}
                        className="h-4.5 border-working-edge bg-working-tint px-1.5 font-mono text-[10px] text-working"
                      >
                        {idea.claimedByLaneId}
                      </P.Badge>
                    ) : (
                      <span className="font-mono text-[11px] text-quiet">
                        {capitalizeStatus(idea.status)}
                      </span>
                    )}
                    {idea.endorsements > 1 && (
                      <span className="font-mono text-[10.5px] text-quiet tabular-nums">
                        +{idea.endorsements}
                      </span>
                    )}
                  </div>
                </div>
                {!isTerminal && (
                  <div className="flex flex-none items-center gap-0.5">
                    <button
                      type="button"
                      data-testid={`idea-up-${idea.ideaId}`}
                      disabled={!isQueued || !upPrio || rowBusy}
                      aria-label={`Raise priority for ${idea.title}`}
                      title={
                        !isQueued
                          ? "Only queued ideas can be reprioritized"
                          : upPrio
                            ? `Raise priority to ${IDEA_PRIORITY_LABEL[upPrio]}`
                            : "Already at highest priority"
                      }
                      onClick={() => upPrio && onReprioritize(idea.ideaId, upPrio)}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-border bg-background text-soft outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ArrowUpIcon className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-testid={`idea-down-${idea.ideaId}`}
                      disabled={!isQueued || !downPrio || rowBusy}
                      aria-label={`Lower priority for ${idea.title}`}
                      title={
                        !isQueued
                          ? "Only queued ideas can be reprioritized"
                          : downPrio
                            ? `Lower priority to ${IDEA_PRIORITY_LABEL[downPrio]}`
                            : "Already at lowest priority"
                      }
                      onClick={() => downPrio && onReprioritize(idea.ideaId, downPrio)}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-border bg-background text-soft outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ArrowDownIcon className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-testid={`idea-dismiss-${idea.ideaId}`}
                      disabled={!isQueued || rowBusy}
                      aria-label={`Dismiss idea ${idea.title}`}
                      title={isQueued ? "Dismiss idea" : "Claimed ideas cannot be dismissed"}
                      onClick={() => onDismiss(idea.ideaId)}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-wrong-tint hover:text-wrong focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {historyIdeas.length > 0 && (
        <M.Fold title={`Completed & dismissed (${historyIdeas.length})`}>
          <div className="flex flex-col gap-1.5 text-xs">
            {historyIdeas.slice(0, 20).map((idea) => (
              <div
                key={idea.ideaId}
                className="flex items-start justify-between gap-2 rounded-sm border bg-sidebar/40 px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-soft">{idea.title}</div>
                  <div className="font-mono text-[10.5px] text-quiet">
                    {formatIdeaProducer(idea.provenance.producerKind)} ·{" "}
                    {capitalizeStatus(idea.status)}
                    {idea.dismissedReason ? ` · ${idea.dismissedReason}` : ""}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </M.Fold>
      )}
    </div>
  );
}

export function SteerPanel({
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
              className="max-w-none [&_select]:h-9 [&_select]:text-base sm:[&_select]:h-8 sm:[&_select]:text-xs"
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
              className="max-w-none [&_select]:h-9 [&_select]:text-base sm:[&_select]:h-8 sm:[&_select]:text-xs"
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

function RunJournalTab({
  runId,
  client,
  filter: controlledFilter,
  onFilterChange,
}: {
  runId: string;
  client: ThermiteClient;
  filter?: JournalFilter;
  onFilterChange?: (next: JournalFilter) => void;
}) {
  const [localFilter, setLocalFilter] = useState<JournalFilter>("all");
  const filter = controlledFilter ?? localFilter;
  const setFilter = onFilterChange ?? setLocalFilter;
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
      <div className="@container mx-auto flex max-w-[1160px] flex-col gap-4 px-5 py-5">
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
          <div className="grid grid-cols-1 items-start gap-4 @[780px]:grid-cols-[320px_minmax(0,1fr)]">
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
                        : "bg-transparent"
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

export function formatRunGitModeLabel(mode?: Api.RunGitMode): string {
  switch (mode) {
    case "remote_push":
      return "Remote push";
    case "internal_mirror":
      return "Internal mirror";
    case "internal_managed":
      return "Internal managed";
    default:
      return "Remote push";
  }
}

export function runGitModeTone(mode?: Api.RunGitMode): M.Tone {
  switch (mode) {
    case "remote_push":
      return "good";
    case "internal_mirror":
      return "needs";
    case "internal_managed":
      return "good";
    default:
      return "none";
  }
}

export function buildRunCloneUrl(runId: string, origin?: string): string {
  const base =
    origin !== undefined
      ? origin.replace(/\/+$/, "")
      : typeof window !== "undefined" && window.location?.origin
        ? window.location.origin.replace(/\/+$/, "")
        : "";
  return `${base}/git/runs/${encodeURIComponent(runId)}.git`;
}

export function RunGitSyncPopoverPanel({
  runId,
  run,
  client,
  gitCredentials = [],
  canWriteRun = true,
  copiedKey,
  hideHeading = false,
  onCopy,
  onEditSyncMode,
  onPushed,
  origin,
}: {
  runId: string;
  run: Pick<Api.RunDetail, "gitMode" | "gitOnChampion" | "gitBranch" | "gitSync">;
  client: ThermiteClient;
  gitCredentials?: readonly Api.GitCredentialSummary[];
  canWriteRun?: boolean;
  copiedKey?: string;
  hideHeading?: boolean;
  onCopy: (key: string, text: string) => void;
  onEditSyncMode?: () => void;
  onPushed?: () => void;
  origin?: string;
}) {
  const id = useId();
  const [targetRemoteUrl, setTargetRemoteUrl] = useState("");
  const [pushBranch, setPushBranch] = useState(run.gitBranch ?? "");
  const [credId, setCredId] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState("");
  const [pushResult, setPushResult] = useState<Api.PushRunToRemoteResult | null>(null);

  const onChampionMode = run.gitOnChampion ?? "none";
  const repoGitMode = run.gitMode;
  const isInternalMode = repoGitMode === "internal_mirror" || repoGitMode === "internal_managed";
  const gitTone: M.Tone = run.gitSync
    ? run.gitSync.ok
      ? "good"
      : "wrong"
    : repoGitMode
      ? runGitModeTone(repoGitMode)
      : onChampionMode !== "none"
        ? "good"
        : "none";
  const cloneUrl = buildRunCloneUrl(runId, origin);
  const cloneCmd = `git clone ${cloneUrl}`;
  const trimmedTarget = targetRemoteUrl.trim();
  const targetValidation = trimmedTarget ? Api.validateSafeRepoUrl(trimmedTarget) : null;
  const targetError = targetValidation && !targetValidation.ok ? targetValidation.error : "";

  const handlePushToRemote = (e: FormEvent) => {
    e.preventDefault();
    if (!canWriteRun || pushBusy || !trimmedTarget) return;
    if (targetError) {
      setPushError(targetError);
      return;
    }
    setPushBusy(true);
    setPushError("");
    setPushResult(null);
    void Api.pushRunToRemote(
      {
        runId,
        targetRemoteUrl: trimmedTarget,
        ...(pushBranch.trim() ? { branch: pushBranch.trim() } : {}),
        ...(credId ? { gitCredentialId: credId } : {}),
      },
      client,
    )
      .then((res) => {
        if (!res.ok) {
          setPushError(res.error || "Push to remote failed.");
        } else {
          setPushResult(res);
          onPushed?.();
        }
      })
      .catch((err) => setPushError(Api.errMsg(err)))
      .finally(() => setPushBusy(false));
  };

  return (
    <div data-testid="git-sync-popover-panel" className="flex min-w-0 flex-col gap-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {hideHeading ? (
          <span className="text-xs font-medium text-soft">Repository mode</span>
        ) : (
          <strong className="text-[13px] font-semibold text-foreground">Git &amp; Mirror</strong>
        )}
        <span data-testid="git-sync-mode-status">
          <M.Status tone={gitTone}>
            {repoGitMode
              ? formatRunGitModeLabel(repoGitMode)
              : run.gitSync
                ? run.gitSync.ok
                  ? "Synced"
                  : "Sync failed"
                : onChampionMode === "none"
                  ? "Disabled"
                  : "Configured"}
          </M.Status>
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 text-soft">
        <span>
          Champion sync: <strong className="font-mono text-foreground">{onChampionMode}</strong>
        </span>
        {repoGitMode && (
          <P.Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
            {repoGitMode}
          </P.Badge>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1 break-words rounded-sm border bg-sidebar px-2.5 py-2 font-mono text-[11.5px] text-quiet">
        <div>Branch: {run.gitBranch ?? "—"}</div>
        {run.gitSync?.ref && <div>Ref: {run.gitSync.ref}</div>}
        {run.gitSync?.syncedAt && (
          <div>
            Last sync: {Api.formatRelativeAge(new Date(run.gitSync.syncedAt).toISOString())}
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
        {run.gitSync?.error && <div className="text-wrong">Error: {run.gitSync.error}</div>}
      </div>

      <div
        data-testid="git-sync-clone-box"
        className="flex flex-col gap-1.5 rounded-sm border border-border bg-sidebar/50 px-2.5 py-2"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">Control Git clone URL</span>
          <M.Act
            type="button"
            icon={copiedKey === "git-clone" ? CheckIcon : CopyIcon}
            data-testid="btn-copy-clone-url"
            onClick={() => onCopy("git-clone", cloneCmd)}
            className="h-6 px-2 text-[11px]"
          >
            {copiedKey === "git-clone" ? "Copied" : "Copy"}
          </M.Act>
        </div>
        <code className="break-all rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
          {cloneUrl}
        </code>
        <span className="text-[11px] text-quiet">
          Authenticate with a <span className="font-mono">runs:read</span> Bearer/Basic token or use{" "}
          <span className="font-mono">thermite pull {runId}</span>.
        </span>
      </div>

      {isInternalMode && (
        <form
          onSubmit={handlePushToRemote}
          data-testid="git-push-to-remote-form"
          className="flex flex-col gap-2 rounded-sm border border-border bg-sidebar/40 p-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <strong className="text-xs font-semibold text-foreground">Push to remote</strong>
            <span className="text-[10.5px] text-quiet">Export internal commits</span>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-remote-url`} className="text-[11px] font-medium text-soft">
              Target remote URL
            </label>
            <M.TextInput
              id={`${id}-remote-url`}
              data-testid="input-push-remote-url"
              placeholder="https://github.com/org/fork.git"
              value={targetRemoteUrl}
              disabled={pushBusy || !canWriteRun}
              aria-invalid={Boolean(targetError)}
              onChange={(e) => {
                setTargetRemoteUrl(e.target.value);
                if (pushError) setPushError("");
              }}
              className="h-9 max-w-none bg-background font-mono text-base sm:h-8 sm:text-xs"
            />
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-branch`} className="text-[11px] font-medium text-soft">
                Branch (optional)
              </label>
              <M.TextInput
                id={`${id}-branch`}
                data-testid="input-push-branch"
                placeholder="thermite/champion"
                value={pushBranch}
                disabled={pushBusy || !canWriteRun}
                onChange={(e) => setPushBranch(e.target.value)}
                className="h-9 max-w-none bg-background font-mono text-base sm:h-8 sm:text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-cred`} className="text-[11px] font-medium text-soft">
                Credential (optional)
              </label>
              <M.Select
                id={`${id}-cred`}
                data-testid="select-push-credential"
                value={credId}
                disabled={pushBusy || !canWriteRun}
                onChange={(e) => setCredId(e.target.value)}
                className="max-w-none [&_select]:h-9 [&_select]:bg-background [&_select]:text-base sm:[&_select]:h-8 sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="">Auto-match by host</P.NativeSelectOption>
                {gitCredentials.map((c) => (
                  <P.NativeSelectOption key={c.id} value={c.id}>
                    {c.name} ({c.host})
                  </P.NativeSelectOption>
                ))}
              </M.Select>
            </div>
          </div>
          {(targetError || pushError) && <M.FormError>{targetError || pushError}</M.FormError>}
          {pushResult?.ok && (
            <p data-testid="push-remote-success" className="font-mono text-[11px] text-good">
              Pushed {pushResult.commit ? pushResult.commit.slice(0, 8) : "commits"}
              {pushResult.ref ? ` -> ${pushResult.ref}` : ""}
            </p>
          )}
          <div className="flex items-center justify-end gap-1.5">
            <M.Act
              type="submit"
              look="plain"
              data-testid="btn-push-to-remote"
              disabled={!canWriteRun || pushBusy || !trimmedTarget || Boolean(targetError)}
              className="h-7 px-2.5 text-xs"
            >
              {pushBusy ? "Pushing..." : "Push to remote"}
            </M.Act>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <M.Act
          type="button"
          icon={copiedKey === "git-pull" ? CheckIcon : CopyIcon}
          onClick={() => onCopy("git-pull", `thermite pull ${runId}`)}
          className="h-7 px-2.5 text-xs"
        >
          {copiedKey === "git-pull" ? "Copied pull cmd" : "Copy pull cmd"}
        </M.Act>
        {onEditSyncMode && (
          <M.Act type="button" onClick={onEditSyncMode} className="h-7 px-2.5 text-xs">
            Edit sync mode
          </M.Act>
        )}
        <M.Act href="#/setup/git" className="h-7 px-2.5 text-xs">
          Configure Git
        </M.Act>
      </div>
    </div>
  );
}

function isDuplicateQuestionProposalSummary(summary: string, proposalText: string): boolean {
  const s = summary.trim().toLowerCase();
  const p = proposalText.trim().toLowerCase();
  if (!s || !p) return false;
  if (s === p || s.includes(p)) return true;
  if (/^propos(?:e|ed)\s+(?:research\s+)?(?:question|hypothesis|claim)\b/.test(s)) {
    const colonIdx = s.indexOf(":");
    const body = (colonIdx >= 0 ? s.slice(colonIdx + 1) : s).trim();
    const bodyWords = body.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
    if (bodyWords.length === 0) return true;
    const pWords = new Set(p.split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
    const overlap = bodyWords.filter((w) => pWords.has(w)).length;
    if (overlap / bodyWords.length >= 0.65) return true;
  }
  return false;
}

export function RunNeedCard({
  need,
  note,
  onNoteChange,
  busy = false,
  onResolve,
  onWrapUp,
}: {
  need: Api.NeedSummary;
  note: string;
  onNoteChange: (next: string) => void;
  busy?: boolean;
  onResolve: (resolution: Api.NeedResolution) => void;
  onWrapUp?: () => void;
}) {
  const isQuestionProposal = need.kind === "research_question_proposal";
  const isWorkerBlocked = need.kind === "worker_blocked";
  const advisoryWorkerBlocked = isWorkerBlocked && need.advisory === true;
  const isResearchOscillation = need.kind === "research_oscillation";
  const advisoryOscillation = isResearchOscillation && need.advisory === true;
  const oscillationHypothesisId = need.scope?.hypothesisId;
  const blocker = need.blocker;
  const blockerLaneId = blocker?.laneId ?? need.scope?.laneId;
  const blockerGoalId = blocker?.goalId ?? need.scope?.goalId;
  const proposal = need.questionProposal;
  const showRationale = Boolean(
    isQuestionProposal &&
      proposal &&
      need.summary.trim() &&
      !isDuplicateQuestionProposalSummary(need.summary, proposal.text),
  );
  const questionBody =
    isQuestionProposal && proposal ? (
      <div data-testid={`need-question-proposal-${need.needId}`} className="flex flex-col gap-1.5">
        <div className="rounded-sm border border-border bg-sidebar px-2.5 py-2 text-xs text-foreground">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[11px] text-quiet">{proposal.id}</span>
            {proposal.kind && proposal.kind !== "question" && (
              <P.Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
                {proposal.kind}
              </P.Badge>
            )}
            {proposal.targetGrade && (
              <P.Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
                target: {proposal.targetGrade}
              </P.Badge>
            )}
            {proposal.proposedBy && (
              <span className="font-mono text-[10.5px] text-quiet">
                proposed by {proposal.proposedBy}
              </span>
            )}
          </div>
          <p className="mt-1 font-medium text-foreground">{proposal.text}</p>
        </div>
        {showRationale && <p className="text-xs text-soft">{need.summary}</p>}
      </div>
    ) : (
      need.summary
    );

  const blockerNote =
    isWorkerBlocked && blocker ? (
      <div
        data-testid={`need-blocker-meta-${need.needId}`}
        className="mt-0.5 flex flex-col gap-1 text-xs text-soft"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11.5px] tabular-nums">
          <span>category: {blocker.category}</span>
          {blocker.deviceLabel && (
            <>
              <span aria-hidden="true" className="text-quiet">
                ·
              </span>
              <span>{blocker.deviceLabel}</span>
            </>
          )}
          <span aria-hidden="true" className="text-quiet">
            ·
          </span>
          <span className="font-semibold text-foreground">
            {blocker.judgeJobsWasted === 0
              ? "0 Judge jobs wasted"
              : `${blocker.judgeJobsWasted} Judge ${blocker.judgeJobsWasted === 1 ? "job" : "jobs"}`}
          </span>
        </div>
        {blocker.evidence && (
          <div className="break-words font-mono text-[11px] text-quiet">{blocker.evidence}</div>
        )}
      </div>
    ) : undefined;

  return (
    <M.NeedCard
      who={
        <>
          <span className="font-semibold">
            {isQuestionProposal
              ? "Proposed research question"
              : isWorkerBlocked
                ? "Worker blocked"
                : isResearchOscillation
                  ? "Research oscillating"
                  : need.kind}
          </span>
          {isResearchOscillation && oscillationHypothesisId && (
            <span className="font-mono text-quiet"> · {oscillationHypothesisId}</span>
          )}
          {isResearchOscillation && (
            <P.Badge
              variant="outline"
              data-testid={`need-oscillation-mode-${need.needId}`}
              className="ml-1.5 h-4.5 px-1.5 font-mono text-[10px] font-normal text-soft"
            >
              {advisoryOscillation ? "Non-blocking" : "Hypothesis stalled"}
            </P.Badge>
          )}
          {isWorkerBlocked && advisoryWorkerBlocked && (
            <P.Badge
              variant="outline"
              data-testid={`need-blocker-mode-${need.needId}`}
              className="ml-1.5 h-4.5 px-1.5 font-mono text-[10px] font-normal text-soft"
            >
              Non-blocking
            </P.Badge>
          )}
          {isWorkerBlocked && blockerLaneId && (
            <span className="text-quiet"> · {blockerLaneId}</span>
          )}
          {isWorkerBlocked && blockerGoalId && (
            <span className="text-quiet"> · {blockerGoalId}</span>
          )}
          <span className="text-quiet"> · {need.needId}</span>
        </>
      }
      question={questionBody}
      note={blockerNote}
      footer={
        <M.TextInput
          aria-label={`Optional note for ${need.needId}`}
          placeholder={
            isWorkerBlocked
              ? "Optional resolution note or redirect instruction..."
              : "Optional decision note..."
          }
          value={note}
          onChange={(e) => onNoteChange(e.target.value)}
          className="h-9 max-w-none bg-background text-base sm:h-8 sm:text-xs"
        />
      }
    >
      {Api.getNeedResolutionActions(need.kind, {
        goalId: blockerGoalId,
        advisory: need.advisory === true,
      }).map((actSpec) => (
        <M.Act
          key={actSpec.resolution}
          look={actSpec.look}
          disabled={busy}
          title={actSpec.description}
          data-testid={`need-action-${need.needId}-${actSpec.resolution}`}
          onClick={() => onResolve(actSpec.resolution)}
          className="h-7.5 px-2.5 text-xs"
        >
          {actSpec.label}
        </M.Act>
      ))}
      {isResearchOscillation && onWrapUp && (
        <M.Act
          look="plain"
          icon={FlagIcon}
          disabled={busy}
          title="Stop spawning new rounds and synthesize the final research report now."
          data-testid={`need-action-${need.needId}-wrap-up`}
          onClick={onWrapUp}
          className="h-7.5 px-2.5 text-xs"
        >
          Wrap up &amp; synthesize
        </M.Act>
      )}
    </M.NeedCard>
  );
}

registerBuiltInRunSummaryViews();

export function matchesRunSlot(
  slot: PluginSlotSpec,
  runContext: PluginRunSlotContext | undefined,
): boolean {
  if (!slot.matches) return true;
  if (!runContext) return false;
  try {
    return Boolean(slot.matches(runContext));
  } catch {
    return false;
  }
}

function SummarySlotHost({
  slot,
  client,
  runContext,
  renderDefault,
}: {
  slot: PluginSlotSpec;
  client: ThermiteClient;
  runContext: PluginRunSlotContext;
  renderDefault?: () => ReactNode;
}) {
  return (
    <>
      {slot.render({
        client,
        pluginId: slot.id,
        runContext,
        ...(renderDefault ? { renderDefault } : {}),
      })}
    </>
  );
}

export function RunSummaryMainSlot({
  client,
  runContext,
}: {
  client: ThermiteClient;
  runContext: PluginRunSlotContext;
}) {
  const summarySlots = usePluginSlots("run.summary.main");
  const matching = summarySlots.filter(
    (s) => s.campaignMode === runContext.run.mode && matchesRunSlot(s, runContext),
  );
  const winning = matching[0];
  const builtin = matching.find((s) => s.pluginName === "thermite-core");
  const fallbackNode =
    winning && winning.pluginName !== "thermite-core" && builtin ? (
      <SummarySlotHost slot={builtin} client={client} runContext={runContext} />
    ) : (
      <GenericRunSummaryFallback ctx={runContext} />
    );
  if (!winning) return <GenericRunSummaryFallback ctx={runContext} />;
  return (
    <PluginErrorBoundary
      key={`${runContext.run.runId}:${winning.id}`}
      pluginName={winning.pluginName}
      fallback={fallbackNode}
    >
      <SummarySlotHost
        slot={winning}
        client={client}
        runContext={runContext}
        renderDefault={winning.pluginName !== "thermite-core" ? () => fallbackNode : undefined}
      />
    </PluginErrorBoundary>
  );
}

function HeaderActionSlotBody({
  slot,
  client,
  runId,
  runContext,
  grant,
  onNavigate,
}: {
  slot: PluginSlotSpec;
  client: ThermiteClient;
  runId: string;
  runContext: PluginRunSlotContext;
  grant?: Api.CorePolicyGrant | null;
  onNavigate?: (hash: string) => void;
}) {
  return (
    <>
      {slot.render({
        client,
        pluginId: slot.id,
        runId,
        runContext,
        grant: grant ?? null,
        navigate: (hash) => {
          if (onNavigate) onNavigate(hash);
          else window.location.hash = hash;
        },
      })}
    </>
  );
}

export function RunHeaderActionMenuItems({
  client,
  runId,
  runContext,
  grant,
  onNavigate,
}: {
  client: ThermiteClient;
  runId: string;
  runContext: PluginRunSlotContext | undefined;
  grant?: Api.CorePolicyGrant | null;
  onNavigate?: (hash: string) => void;
}) {
  const headerActionSlots = usePluginSlots("run.header.action");
  if (!runContext) return null;
  const matchingActionSlots = headerActionSlots.filter((slot) => matchesRunSlot(slot, runContext));
  if (matchingActionSlots.length === 0) return null;
  return (
    <>
      {matchingActionSlots.map((slot) => (
        <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
          <HeaderActionSlotBody
            slot={slot}
            client={client}
            runId={runId}
            runContext={runContext}
            grant={grant}
            onNavigate={onNavigate}
          />
        </PluginErrorBoundary>
      ))}
    </>
  );
}

export function isDistillSftPluginEnabled(
  plugins: ReadonlyArray<{ name: string; enabled: boolean }> | null | undefined,
): boolean {
  return Boolean(plugins?.some((p) => p.name === "distill-sft" && p.enabled));
}

export function ResultsDatasetExportRow({ distillSftEnabled }: { distillSftEnabled: boolean }) {
  const [open, setOpen] = useState(false);
  if (distillSftEnabled) return null;

  return (
    <>
      <section
        aria-label="Training dataset export"
        data-testid="results-sft-export-row"
        className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card px-4 py-3"
      >
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">Training dataset export</p>
          <p className="text-xs text-quiet">
            Judge-verified SFT traces and DPO preference pairs (JSONL / Parquet) with redaction.
          </p>
        </div>
        <M.Act
          type="button"
          icon={DownloadIcon}
          data-testid="results-sft-export-btn"
          onClick={() => setOpen(true)}
          className="h-8 px-2.5 text-xs"
        >
          Export SFT / DPO training dataset
        </M.Act>
      </section>

      <M.ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title="Export SFT / DPO training dataset"
        description="Judge-verified dataset distillation for fine-tuning and preference optimization."
      >
        <div className="flex flex-col gap-4 text-sm text-soft">
          <p>
            Export Judge-verified SFT trajectories and DPO preference pairs directly from campaign
            results in <strong className="font-semibold text-foreground">JSONL</strong> or{" "}
            <strong className="font-semibold text-foreground">Parquet</strong> format, with
            automatic secret and PII redaction before download.
          </p>
          <p>
            SFT / DPO training dataset export is available in{" "}
            <strong className="font-semibold text-foreground">
              Thermite Pro (&lt; $10M revenue)
            </strong>{" "}
            and <strong className="font-semibold text-foreground">Enterprise</strong>.
          </p>
          <M.Acts>
            <M.Act type="button" onClick={() => setOpen(false)}>
              Close
            </M.Act>
          </M.Acts>
        </div>
      </M.ResponsiveDialog>
    </>
  );
}

const LiveTraceSteeringHost = memo(function LiveTraceSteeringHost({
  runId,
  runStatus,
  isBlocked,
  knownLanes,
  activeRulesCount,
  liveStore,
  steeringStore,
  steerInputRef,
  onSubmitSteering,
  onOpenDiff,
  onOpenRules,
  onTriggerTeacher,
}: {
  runId: string;
  runStatus: Api.RunStatus;
  isBlocked: boolean;
  knownLanes: readonly string[];
  activeRulesCount: number;
  liveStore: RunLiveStore;
  steeringStore: SteeringDraftStore;
  steerInputRef: RefObject<HTMLTextAreaElement | null>;
  onSubmitSteering: () => Promise<void>;
  onOpenDiff: (attemptId: string) => void;
  onOpenRules: () => void;
  onTriggerTeacher?: (topic?: string) => Promise<Api.TriggerTeacherResult>;
}) {
  const draft = useSteeringDraftStore(steeringStore);
  const steeringDraft = useMemo<SteeringDraftProps>(
    () => ({
      text: draft.text,
      onTextChange: (next) =>
        steeringStore.patch({ text: next, ...(draft.error ? { error: null } : {}) }),
      laneId: draft.laneId,
      onLaneChange: (laneId) => steeringStore.patch({ laneId }),
      keepAsRule: draft.keepAsRule,
      onKeepAsRuleChange: (keepAsRule) => steeringStore.patch({ keepAsRule }),
      ruleKind: draft.ruleKind,
      onRuleKindChange: (ruleKind) => steeringStore.patch({ ruleKind }),
      sending: draft.sending,
      statusBadge: draft.statusBadge,
      error: draft.error,
      onSubmit: () => {
        void onSubmitSteering();
      },
      inputRef: steerInputRef,
    }),
    [draft, steeringStore, onSubmitSteering, steerInputRef],
  );

  return (
    <LiveTracePanel
      runId={runId}
      runStatus={runStatus}
      isBlocked={isBlocked}
      knownLanes={knownLanes}
      activeRulesCount={activeRulesCount}
      liveStore={liveStore}
      steering={steeringDraft}
      includeTeacherLane
      onOpenDiff={onOpenDiff}
      onOpenRules={onOpenRules}
      onTriggerTeacher={onTriggerTeacher}
    />
  );
});

const SteerPanelHost = memo(function SteerPanelHost({
  run,
  lanes,
  steeringStore,
  steerInputRef,
  onSubmitSteering,
  onRemoveRule,
  removingId,
  eventSteers,
}: {
  run: Api.RunDetail;
  lanes: readonly string[];
  steeringStore: SteeringDraftStore;
  steerInputRef: RefObject<HTMLTextAreaElement | null>;
  onSubmitSteering: () => Promise<void>;
  onRemoveRule: (directiveId: string) => void;
  removingId: string;
  eventSteers: readonly SteerLogEntry[];
}) {
  const draft = useSteeringDraftStore(steeringStore);
  const steerLog = useMemo(
    () => [...draft.sessionSteers, ...eventSteers].slice(0, 20),
    [draft.sessionSteers, eventSteers],
  );
  const handleFormSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      void onSubmitSteering();
    },
    [onSubmitSteering],
  );
  return (
    <SteerPanel
      run={run}
      lanes={lanes}
      steerLane={draft.laneId}
      setSteerLane={(laneId) => steeringStore.patch({ laneId })}
      steerKind={draft.ruleKind}
      setSteerKind={(ruleKind) => steeringStore.patch({ ruleKind })}
      steerText={draft.text}
      setSteerText={(text) =>
        steeringStore.patch({ text, ...(draft.error ? { error: null } : {}) })
      }
      keepAsRule={draft.keepAsRule}
      setKeepAsRule={(keepAsRule) => steeringStore.patch({ keepAsRule })}
      sending={draft.sending}
      statusBadge={draft.statusBadge}
      error={draft.error}
      onSubmit={handleFormSubmit}
      onRemoveRule={onRemoveRule}
      removingId={removingId}
      steerLog={steerLog}
      inputRef={steerInputRef}
    />
  );
});

export function RunView({
  runId,
  client,
  grant,
  initialConfigSection,
  initialAttemptId,
  initialTab,
  onNavigate,
  onRunsChanged: _onRunsChanged,
}: {
  runId: string;
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  initialConfigSection?: string;
  initialAttemptId?: string;
  initialTab?: string;
  onNavigate?: (hash: string) => void;
  onRunsChanged?: () => void;
}) {
  const isMobile = useIsMobile();
  const summarySlots = usePluginSlots("run.summary.main");
  const cachedSummary = useMemo(() => Api.peekCachedRunSummary(client, runId), [client, runId]);
  const [tab, setTab] = useState<RunTab>(() => parseRunTabParam(initialTab) ?? "summary");
  const [modelOpen, setModelOpen] = useState(false);
  const [modelDraft, setModelDraft] = useState<Api.RunModelConfig>({});
  const [applyMode, setApplyMode] = useState<Api.ModelApplyMode>("next_attempt");
  const [modelRefreshSeq, setModelRefreshSeq] = useState(0);
  const prevModelsRef = useRef<Api.RunModelConfig | undefined>(undefined);
  const [configOpen, setConfigOpen] = useState(false);
  const [configFocusSection, setConfigFocusSection] = useState<RunConfigFocusSection | null>(null);
  const [localPendingRev, setLocalPendingRev] = useState<PendingCampaignRevisionInfo | null>(null);
  const [dismissedFailedPrepKey, setDismissedFailedPrepKey] = useState("");
  const [dismissedStartupKey, setDismissedStartupKey] = useState("");
  const deepLinkAppliedRef = useRef("");
  const attemptDeepLinkRef = useRef("");
  const [inspectorOpen, setInspectorOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 1280,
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
  const [attemptsFilter, setAttemptsFilter] = useState<AttemptStatusFilter>("all");
  const [journalFilter, setJournalFilter] = useState<JournalFilter>("all");
  const [diffs, setDiffs] = useState<Record<string, DiffCacheEntry>>({});
  const [actErr, setActErr] = useState("");
  const [busy, setBusy] = useState("");
  const [ideaBusyId, setIdeaBusyId] = useState("");
  const [ideaErr, setIdeaErr] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmWrapUp, setConfirmWrapUp] = useState(false);
  const [needNotes, setNeedNotes] = useState<Record<string, string>>({});
  const [blockedLiveMsgs, setBlockedLiveMsgs] = useState<Api.LiveMessage[]>([]);
  const [copiedKey, setCopiedKey] = useState("");
  const [attemptReason, setAttemptReason] = useState("");
  const [rulesPopoverOpen, setRulesPopoverOpen] = useState(false);
  const [removingDirId, setRemovingDirId] = useState("");

  // Isolated run-scoped steering store so composer typing never re-renders RunView / charts / grids.
  const [steeringStore] = useState<SteeringDraftStore>(() => createSteeringDraftStore());
  const steerInputRef = useRef<HTMLTextAreaElement>(null);
  const steerBadgeTimerRef = useRef<number | null>(null);
  const diffRequestedRef = useRef(new Set<string>());

  // 1. Primary run summary (1 RTT) — unblocks Workbench chrome, Ops Rail & Summary shell immediately.
  const runView = useAsync(
    (signal) => Api.getRun(client, runId, { view: "summary", signal }),
    runId,
  );

  // 2. Paginated compact attempts stream (non-blocking).
  const [attemptsState, setAttemptsState] = useState<{
    runId: string;
    items: readonly Api.AttemptSummary[];
    total: number;
    hasMore: boolean;
    loading: boolean;
    loadingMore: boolean;
  }>({
    runId,
    items: [],
    total: 0,
    hasMore: false,
    loading: true,
    loadingMore: false,
  });
  const attemptsAbortRef = useRef<AbortController | null>(null);
  const attemptsReqSeqRef = useRef(0);

  const fetchAttemptsPage = useCallback(
    async (opts?: { append?: boolean; offset?: number }) => {
      const append = opts?.append === true;
      const offset = opts?.offset ?? 0;
      if (!append) {
        attemptsAbortRef.current?.abort();
      }
      const ctrl = new AbortController();
      if (!append) attemptsAbortRef.current = ctrl;
      const seq = ++attemptsReqSeqRef.current;
      setAttemptsState((prev) => ({
        ...prev,
        runId,
        loading: !append && (prev.runId !== runId || prev.items.length === 0),
        loadingMore: append,
      }));
      try {
        const res = await client.call(
          "attempts.list",
          {
            runId,
            order: "desc",
            limit: ATTEMPTS_PAGE_LIMIT,
            offset,
            compact: true,
          },
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted || (!append && seq !== attemptsReqSeqRef.current)) return;
        setAttemptsState((prev) => {
          const base = append && prev.runId === runId ? prev.items : [];
          let merged: readonly Api.AttemptSummary[];
          if (append) {
            const seen = new Set(base.map((item) => item.attemptId));
            merged = [...base, ...res.attempts.filter((item) => !seen.has(item.attemptId))];
          } else if (prev.runId === runId && prev.items.length > res.attempts.length) {
            // Preserve already-paginated older attempts on head refresh.
            const freshIds = new Set(res.attempts.map((item) => item.attemptId));
            const olderTail = prev.items.filter((item) => !freshIds.has(item.attemptId));
            merged = [...res.attempts, ...olderTail];
          } else {
            merged = res.attempts;
          }
          const total = Math.max(res.total ?? merged.length, merged.length);
          const hasMore = res.hasMore ?? merged.length < total;
          return {
            runId,
            items: merged,
            total,
            hasMore,
            loading: false,
            loadingMore: false,
          };
        });
      } catch {
        if (ctrl.signal.aborted) return;
        setAttemptsState((prev) => ({
          ...prev,
          loading: false,
          loadingMore: false,
        }));
      }
    },
    [client, runId],
  );

  useEffect(() => {
    setAttemptsState({
      runId,
      items: [],
      total: 0,
      hasMore: false,
      loading: true,
      loadingMore: false,
    });
    void fetchAttemptsPage();
    return () => {
      attemptsAbortRef.current?.abort();
    };
  }, [runId, fetchAttemptsPage]);

  const loadMoreAttempts = useCallback(() => {
    if (attemptsState.loadingMore || !attemptsState.hasMore) return;
    void fetchAttemptsPage({ append: true, offset: attemptsState.items.length });
  }, [
    attemptsState.hasMore,
    attemptsState.items.length,
    attemptsState.loadingMore,
    fetchAttemptsPage,
  ]);

  // 3. Independent run-scoped needs & events (non-blocking).
  const needsView = useAsync(
    (signal) =>
      Api.listNeeds(client, { runId, status: "open" }, { signal })
        .then((res) => res.needs.filter((item) => item.runId === runId))
        .catch(() => [] as Api.NeedSummary[]),
    runId,
  );
  const eventsView = useAsync(
    (signal) =>
      Api.listEvents({ runId, limit: 50 }, client, { signal })
        .then((res) => res.events)
        .catch(() => [] as Api.EventListItem[]),
    runId,
  );

  // 4. Shared SWR-cached metadata (loaded lazily in background, never blocking run open or refetched on SSE).
  const metaView = useAsync(async (signal) => {
    const [pv, cat, gitCreds, pluginsRes] = await Promise.all([
      Api.listProviders({ signal }, client).catch(() => ({
        providers: [] as Api.ProviderRecord[],
      })),
      Api.getProviderCatalog({ signal }, client).catch(() => ({
        providers: [] as Api.ProviderCatalogItem[],
      })),
      Api.listGitCredentials({ signal }, client).catch(() => ({
        credentials: [] as Api.GitCredentialSummary[],
      })),
      Api.listPlugins(client, {}, { signal }).catch(() => ({ plugins: [] as Api.PluginSummary[] })),
    ]);
    return {
      providers: pv.providers,
      catalog: cat.providers,
      gitCredentials: gitCreds.credentials,
      plugins: pluginsRes.plugins,
    };
  }, "run-view-meta");

  const run = runView.data ?? null;
  const runStartup = run?.startup;
  const isBootstrapMode =
    run?.status === "bootstrapping" || run?.status === "awaiting_confirmation";
  const isRunInitializing =
    !isBootstrapMode &&
    shouldShowRunInitializingScreen(run, {
      ...(dismissedFailedPrepKey ? { dismissedFailedPrepKey } : {}),
      ...(dismissedStartupKey ? { dismissedStartupKey } : {}),
    });
  const isPrepFailed = isRunInitializing && run?.runtimePrepare?.status === "failed";

  // 5. Deferred Priority Idea Queue (loaded only when Queue inspector tab is opened).
  const activeInspectorTab: InspectorTab =
    tab === "live" && inspectorTab === "trace" ? "diff" : inspectorTab;
  const queueOpen = inspectorOpen && activeInspectorTab === "queue";
  const [ideasState, setIdeasState] = useState<{
    runId: string;
    ideas: readonly Api.IdeaItem[];
    loading: boolean;
    loaded: boolean;
  }>({ runId, ideas: [], loading: false, loaded: false });
  const ideasAbortRef = useRef<AbortController | null>(null);
  const ideasReqSeqRef = useRef(0);

  const fetchIdeas = useCallback(async () => {
    ideasAbortRef.current?.abort();
    const ctrl = new AbortController();
    ideasAbortRef.current = ctrl;
    const seq = ++ideasReqSeqRef.current;
    setIdeasState((prev) => ({
      runId,
      ideas: prev.runId === runId ? prev.ideas : [],
      loading: prev.runId !== runId || !prev.loaded,
      loaded: prev.runId === runId ? prev.loaded : false,
    }));
    try {
      const res = await Api.listIdeas({ runId, order: "priority", limit: 100 }, client);
      if (ctrl.signal.aborted || seq !== ideasReqSeqRef.current) return;
      setIdeasState({ runId, ideas: res.ideas, loading: false, loaded: true });
    } catch {
      if (ctrl.signal.aborted || seq !== ideasReqSeqRef.current) return;
      setIdeasState((prev) => ({ ...prev, loading: false }));
    }
  }, [client, runId]);

  useEffect(() => {
    setIdeasState({ runId, ideas: [], loading: false, loaded: false });
    return () => {
      ideasAbortRef.current?.abort();
    };
  }, [runId]);

  useEffect(() => {
    if (!queueOpen) return;
    if (ideasState.runId === runId && (ideasState.loaded || ideasState.loading)) return;
    void fetchIdeas();
  }, [queueOpen, runId, ideasState.runId, ideasState.loaded, ideasState.loading, fetchIdeas]);

  const openNeeds = needsView.data ?? [];
  const persistedEvents = eventsView.data ?? [];
  const providers = metaView.data?.providers ?? [];
  const ideas = ideasState.runId === runId ? ideasState.ideas : [];
  const gitCredentials = metaView.data?.gitCredentials ?? [];
  const distillSftEnabled = isDistillSftPluginEnabled(metaView.data?.plugins);
  const activeIdeasCount = useMemo(() => {
    if (ideasState.runId === runId && ideasState.loaded) {
      return ideas.filter((i) => i.status === "queued" || i.status === "claimed").length;
    }
    return run?.queuedIdeasCount ?? 0;
  }, [ideas, ideasState.loaded, ideasState.runId, run?.queuedIdeasCount, runId]);
  const enabledProviders = useMemo(() => providers.filter((p) => p.enabled), [providers]);
  const catalog = metaView.data?.catalog;

  const refreshRunOnly = useCallback(async () => {
    await Promise.all([runView.refresh(), needsView.refresh()]);
  }, [runView, needsView]);

  const refreshDynamic = useCallback(async () => {
    await Promise.all([
      runView.refresh(),
      fetchAttemptsPage(),
      needsView.refresh(),
      eventsView.refresh(),
      ...(queueOpen ? [fetchIdeas()] : []),
    ]);
  }, [runView, fetchAttemptsPage, needsView, eventsView, queueOpen, fetchIdeas]);

  const liveRefreshRef = useRef<{
    lastAt: number;
    timer: number | null;
    domains: Set<RunRefreshDomain>;
  }>({
    lastAt: 0,
    timer: null,
    domains: new Set(),
  });
  const refreshHandlersRef = useRef({
    run: runView.refresh,
    attempts: fetchAttemptsPage,
    needs: needsView.refresh,
    events: eventsView.refresh,
    ideas: fetchIdeas,
    queueOpen,
  });
  refreshHandlersRef.current = {
    run: runView.refresh,
    attempts: fetchAttemptsPage,
    needs: needsView.refresh,
    events: eventsView.refresh,
    ideas: fetchIdeas,
    queueOpen,
  };

  const flushScopedLiveRefresh = useCallback(() => {
    const tr = liveRefreshRef.current;
    if (tr.domains.size === 0) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const domains = [...tr.domains];
    tr.domains.clear();
    tr.lastAt = Date.now();
    const h = refreshHandlersRef.current;
    const tasks: Promise<unknown>[] = [];
    const wantRun =
      domains.includes("run") || domains.includes("attempts") || domains.includes("ideas");
    if (wantRun) tasks.push(h.run());
    if (domains.includes("attempts")) tasks.push(h.attempts());
    if (domains.includes("needs")) tasks.push(h.needs());
    if (domains.includes("run")) tasks.push(h.events());
    if (domains.includes("ideas") && h.queueOpen) tasks.push(h.ideas());
    void Promise.all(tasks);
  }, []);

  const scheduleLiveRefresh = useCallback(
    (domain: RunRefreshDomain = "run") => {
      if (domain === "none") return;
      const tr = liveRefreshRef.current;
      tr.domains.add(domain);
      if (typeof document !== "undefined" && document.hidden) return;
      const elapsed = Date.now() - tr.lastAt;
      if (elapsed >= SSE_REFRESH_COALESCE_MS) {
        if (tr.timer !== null) {
          window.clearTimeout(tr.timer);
          tr.timer = null;
        }
        flushScopedLiveRefresh();
      } else if (tr.timer === null) {
        tr.timer = window.setTimeout(() => {
          tr.timer = null;
          flushScopedLiveRefresh();
        }, SSE_REFRESH_COALESCE_MS - elapsed);
      }
    },
    [flushScopedLiveRefresh],
  );

  useEffect(() => {
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        flushScopedLiveRefresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [flushScopedLiveRefresh]);

  const handleControlBlocked = useCallback(
    (msg: Api.LiveMessage) => {
      setBlockedLiveMsgs((prev) => [...prev.slice(-19), msg]);
      scheduleLiveRefresh("run");
      scheduleLiveRefresh("needs");
    },
    [scheduleLiveRefresh],
  );
  const handleLiveReconnect = useCallback(() => void refreshDynamic(), [refreshDynamic]);

  const liveStore = useRunLiveStore({
    runId,
    client,
    enabled: Boolean(run) && !isBootstrapMode && !isRunInitializing,
    persistedEvents,
    persistedRunId: run?.runId,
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
      const pendingDomains = new Set<RunRefreshDomain>();
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i];
        if (!ev || ev.subject.startsWith("domain.")) continue;
        if (seen.has(ev.id)) break;
        seen.add(ev.id);
        const domain = classifyRunRefreshDomain(ev);
        if (domain !== "none") pendingDomains.add(domain);
      }
      if (seen.size > 2500) seen = new Set(liveIds());
      for (const domain of pendingDomains) scheduleLiveRefresh(domain);
    });
    return () => {
      unsub();
      if (liveRefreshRef.current.timer !== null) {
        window.clearTimeout(liveRefreshRef.current.timer);
        liveRefreshRef.current.timer = null;
      }
      liveRefreshRef.current.domains.clear();
    };
  }, [liveStore, scheduleLiveRefresh]);

  useEffect(() => {
    if (!runId) return;
    setTab("summary");
    setBlockedLiveMsgs([]);
    setNeedNotes({});
    setSelectedAttemptId("");
    setDiffCompareTo("parent");
    setAttemptsFilter("all");
    setJournalFilter("all");
    setDiffs({});
    steeringStore.reset();
    setRulesPopoverOpen(false);
    setActErr("");
    setConfirmClose(false);
    setConfigOpen(false);
    setConfigFocusSection(null);
    setLocalPendingRev(null);
    setDismissedFailedPrepKey("");
    setDismissedStartupKey("");
    deepLinkAppliedRef.current = "";
    attemptDeepLinkRef.current = "";
    diffRequestedRef.current.clear();
  }, [runId, steeringStore]);

  // Support `#/runs/<runId>?tab=summary|live|attempts|results|journal` deep links
  useEffect(() => {
    if (!runId) return;
    const parsedTab = parseRunTabParam(initialTab);
    if (parsedTab) {
      setTab(parsedTab);
    }
  }, [runId, initialTab]);

  const openConfigSheet = useCallback((section?: RunConfigFocusSection) => {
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
      setInspectorTab((cur) => (cur === "trace" ? "diff" : cur));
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
    const raw = attemptsState.runId === runId ? attemptsState.items : [];
    // `attempts.list` is fetched newest-first (`order: "desc"`), so reverse first to preserve
    // oldest-first creation order on identical/missing timestamps.
    const sorted = [...raw].reverse().sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
      const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return 0;
    });
    const baseSeq = Math.max(0, attemptsState.total - sorted.length);
    return sorted.map((item, idx) => ({ ...item, seq: baseSeq + idx + 1 }));
  }, [attemptsState.items, attemptsState.runId, attemptsState.total, runId]);
  const totalAttemptsCount = Math.max(
    attemptsState.runId === runId ? attemptsState.total : 0,
    chronologicalAttempts.length,
    run?.attemptsCount ?? 0,
  );

  const attemptSeqById = useMemo(
    () => new Map(chronologicalAttempts.map((a) => [a.attemptId, a.seq])),
    [chronologicalAttempts],
  );

  const attemptsNewestFirst = useMemo(
    () => [...chronologicalAttempts].reverse(),
    [chronologicalAttempts],
  );

  // Support `#/runs/<runId>?attempt=<attemptId>` deep links and default attempt selection
  // in a single unified effect so deep links are never clobbered by fallback selection.
  useEffect(() => {
    const res = resolveAttemptSelection({
      attempts: chronologicalAttempts,
      attemptsNewestFirst,
      currentSelectedId: selectedAttemptId,
      initialAttemptId,
      deepLinkAppliedKey: attemptDeepLinkRef.current,
      runId,
      championAttemptId: run?.championAttemptId,
    });
    if (res.applyDeepLinkKey) {
      attemptDeepLinkRef.current = res.applyDeepLinkKey;
      if (res.nextSelectedId !== null) setSelectedAttemptId(res.nextSelectedId);
      setTab("attempts");
      setInspectorTab("diff");
      setInspectorOpen(true);
      return;
    }
    if (res.nextSelectedId !== null && res.nextSelectedId !== selectedAttemptId) {
      setSelectedAttemptId(res.nextSelectedId);
    }
  }, [
    chronologicalAttempts,
    attemptsNewestFirst,
    initialAttemptId,
    runId,
    run?.championAttemptId,
    selectedAttemptId,
  ]);

  const selectedAttempt = useMemo(() => {
    const byId = chronologicalAttempts.find((a) => a.attemptId === selectedAttemptId);
    if (byId) return byId;
    const target = initialAttemptId?.trim();
    if (target) {
      const deepMatch =
        chronologicalAttempts.find((a) => a.attemptId === target) ??
        chronologicalAttempts.find((a) => a.attemptId.startsWith(target));
      if (deepMatch) return deepMatch;
    }
    return attemptsNewestFirst[0];
  }, [chronologicalAttempts, attemptsNewestFirst, selectedAttemptId, initialAttemptId]);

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
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  };

  const life = (k: "runs.pause" | "runs.resume" | "runs.close") =>
    act(k, () => client.call(k, { runId }));

  const handleWrapUpConfirm = (opts: { mode: Api.ResearchWrapUpMode; reason?: string }) =>
    act("runs.wrap_up", () =>
      client.call("runs.wrap_up", {
        runId,
        mode: opts.mode,
        ...(opts.reason ? { reason: opts.reason } : {}),
      }),
    )();

  const toggleLive = (next: boolean) => {
    setBusy("live");
    setActErr("");
    void client
      .call("runs.update_config", { runId, patch: { live: next } })
      .then(
        () => {
          notifyRunsChanged();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  };

  const resolveNeed = (need: Api.NeedSummary, resolution: Api.NeedResolution) =>
    act(`need:${need.needId}`, () => {
      const note = needNotes[need.needId]?.trim();
      return client.call("needs.resolve", {
        needId: need.needId,
        runId: need.runId,
        resolution,
        ...(note ? { note } : {}),
      });
    });

  const handleSetFrontier = (a: IndexedAttempt, customReason?: string) => {
    act(`frontier:${a.attemptId}`, () =>
      Api.setRunFrontier(
        {
          runId,
          attemptId: a.attemptId,
          ...(customReason?.trim() ? { reason: customReason.trim() } : {}),
        },
        client,
      ),
    )();
  };

  const handleEnqueueIdea = async (draft: {
    title: string;
    body?: string;
    priority: Api.IdeaPriority;
    targetGoalIds?: readonly string[];
  }): Promise<boolean> => {
    setIdeaErr("");
    try {
      await Api.enqueueIdea(
        {
          runId,
          title: draft.title,
          ...(draft.body ? { body: draft.body } : {}),
          priority: draft.priority,
          ...(draft.targetGoalIds && draft.targetGoalIds.length > 0
            ? { targetGoalIds: [...draft.targetGoalIds] }
            : {}),
        },
        client,
      );
      await Promise.all([fetchIdeas(), runView.refresh()]);
      return true;
    } catch (e) {
      setIdeaErr(Api.errMsg(e));
      return false;
    }
  };

  const handleReprioritizeIdea = (ideaId: string, priority: Api.IdeaPriority) => {
    setIdeaBusyId(ideaId);
    setIdeaErr("");
    void Api.updateIdea({ runId, ideaId, priority }, client)
      .then(
        () => fetchIdeas(),
        (e) => setIdeaErr(Api.errMsg(e)),
      )
      .finally(() => setIdeaBusyId(""));
  };

  const handleDismissIdea = (ideaId: string) => {
    setIdeaBusyId(ideaId);
    setIdeaErr("");
    void Api.dismissIdea({ runId, ideaId, reason: "Dismissed from Run Workspace" }, client)
      .then(
        () => Promise.all([fetchIdeas(), runView.refresh()]),
        (e) => setIdeaErr(Api.errMsg(e)),
      )
      .finally(() => setIdeaBusyId(""));
  };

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

  const flashSteerBadge = useCallback(
    (badge: M.SteeringStatusBadge) => {
      steeringStore.patch({ statusBadge: badge });
      if (steerBadgeTimerRef.current !== null) {
        window.clearTimeout(steerBadgeTimerRef.current);
      }
      steerBadgeTimerRef.current = window.setTimeout(() => {
        steeringStore.patch({ statusBadge: null });
        steerBadgeTimerRef.current = null;
      }, 8000);
    },
    [steeringStore],
  );

  const submitSteering = useCallback(async () => {
    const snap = steeringStore.getSnapshot();
    const clean = snap.text.trim();
    if (!clean || snap.sending) return;
    steeringStore.patch({ sending: true, error: null });
    setActErr("");
    try {
      const targetLane = snap.laneId.trim();
      if (snap.keepAsRule) {
        await Api.addRunDirective(runId, {
          kind: snap.ruleKind,
          instruction: clean,
          ...(targetLane ? { laneId: targetLane } : {}),
        });
        liveStore.appendLocal({
          subject: `t.run.${runId}.live.terminal`,
          data: {
            ...(targetLane ? { laneId: targetLane } : {}),
            data: `[${snap.ruleKind.toUpperCase()}] ${clean}`,
            actor: "operator",
            delivery: "rule",
          },
          at: Date.now(),
        });
        steeringStore.update((prev) => ({
          ...prev,
          text: "",
          keepAsRule: false,
          sessionSteers: [
            {
              id: `steer-${Date.now()}`,
              who: "owner",
              target: targetLane || "All lanes",
              kind: snap.ruleKind,
              text: clean,
              at: "just now",
            },
            ...prev.sessionSteers.slice(0, 19),
          ],
        }));
        flashSteerBadge({ tone: "working", label: "Saved rule" });
        notifyRunsChanged();
      } else {
        const res = await Api.sendTerminalInput(runId, clean, targetLane || undefined);
        const delivery = res.delivery ?? "queued";
        steeringStore.update((prev) => ({
          ...prev,
          text: "",
          sessionSteers: [
            {
              id: `steer-${Date.now()}`,
              who: "owner",
              target: targetLane || "All lanes",
              kind: delivery,
              text: clean,
              at: "just now",
            },
            ...prev.sessionSteers.slice(0, 19),
          ],
        }));
        flashSteerBadge(
          delivery === "live"
            ? { tone: "good", label: "Live" }
            : { tone: "needs", label: "Queued" },
        );
      }
    } catch (e) {
      steeringStore.patch({ error: Api.errMsg(e) });
    } finally {
      steeringStore.patch({ sending: false });
    }
  }, [flashSteerBadge, liveStore, runId, steeringStore]);

  const handleRemoveRule = useCallback(
    (directiveId: string) => {
      setRemovingDirId(directiveId);
      setActErr("");
      void Api.removeRunDirective(runId, directiveId)
        .then(
          () => {
            notifyRunsChanged();
          },
          (e) => setActErr(Api.errMsg(e)),
        )
        .finally(() => setRemovingDirId(""));
    },
    [runId],
  );

  const wrapUpRequestedAt = run?.researchProgressClock?.wrapUpRequestedAt;
  const wrapUpMode = run?.researchProgressClock?.wrapUpMode;
  const needStatus = useMemo(
    () => classifyRunNeedStatus(run?.status, openNeeds, wrapUpRequestedAt),
    [run?.status, openNeeds, wrapUpRequestedAt],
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

  const eventSteerLog = useMemo<SteerLogEntry[]>(() => {
    const fromEvents: SteerLogEntry[] = [];
    for (const ev of persistedEvents) {
      if (ev.type !== "advisor.completed") continue;
      const dirs = Array.isArray(ev.payload.directives) ? ev.payload.directives : [];
      const rawRole = typeof ev.payload.role === "string" ? ev.payload.role : "advisor";
      const role = formatAgentRoleLabel(rawRole);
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
    return fromEvents.slice(0, 20);
  }, [persistedEvents]);

  const resources = run ? readRunResources(run) : null;
  const allocated = Api.formatResourceAllocation(resources);
  const gitMode = run?.gitOnChampion ?? "none";
  const repoGitMode = run?.gitMode;
  const showGitControls =
    hasRepository || repoGitMode === "internal_mirror" || repoGitMode === "internal_managed";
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
  const laneCount = run?.lanes ? run.lanes.length : 0;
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
            : laneCount === 0
              ? "Starting workers…"
              : `${laneCount} ${laneCount === 1 ? "worker" : "workers"}`;
  const activeLanesSub = activeLaneJob
    ? `${activeLaneJob.laneId} running ${shortId(activeLaneJob.activeJobId ?? "")}`
    : allocated || "Auto host limits";

  const selectedDiffEntry = selectedAttempt
    ? diffs[`${runId}:${selectedAttempt.attemptId}:${diffCompareTo}`]
    : undefined;

  const inspectorTabs = useMemo<readonly M.Tab[]>(
    () =>
      buildInspectorTabs({
        tab,
        selectedAttemptSeq: selectedAttempt?.seq,
        activeIdeasCount,
      }),
    [activeIdeasCount, selectedAttempt?.seq, tab],
  );
  const availableRunTabs = useMemo<readonly UiRunTab[]>(
    () => visibleRunTabs.map((t) => t.id as UiRunTab),
    [visibleRunTabs],
  );
  const availableInspectorTabs = useMemo<readonly UiInspectorTab[]>(
    () => inspectorTabs.map((t) => t.id as UiInspectorTab),
    [inspectorTabs],
  );

  const loadedRun = run?.runId === runId ? run : null;
  const runNavState = useMemo<RunViewNavigationState>(
    () => ({
      runId,
      ...(loadedRun?.campaignId ? { campaignId: loadedRun.campaignId } : {}),
      ...(loadedRun?.campaignName ? { campaignName: loadedRun.campaignName } : {}),
      ...(loadedRun?.mode ? { mode: loadedRun.mode } : {}),
      ...(loadedRun?.status ? { status: loadedRun.status } : {}),
      hasRepository,
      isBootstrapMode,
      runLoaded: Boolean(loadedRun),
      activeTab: effectiveTab,
      availableTabs: availableRunTabs,
      inspectorOpen,
      activeInspectorTab,
      availableInspectorTabs,
      attempts: loadedRun ? chronologicalAttempts : [],
      ...(loadedRun && selectedAttempt ? { selectedAttemptId: selectedAttempt.attemptId } : {}),
      ...(loadedRun && selectedAttempt ? { selectedAttemptSeq: selectedAttempt.seq } : {}),
      diffCompareTo,
      configOpen,
      configSection: configFocusSection,
      attemptsFilter,
      journalFilter,
    }),
    [
      activeInspectorTab,
      attemptsFilter,
      availableInspectorTabs,
      availableRunTabs,
      chronologicalAttempts,
      configFocusSection,
      configOpen,
      diffCompareTo,
      effectiveTab,
      hasRepository,
      inspectorOpen,
      isBootstrapMode,
      journalFilter,
      loadedRun,
      runId,
      selectedAttempt,
    ],
  );
  const runViewSnapshot = useMemo(() => buildRunViewSnapshot(runNavState), [runNavState]);
  const readOnlySetters: RunViewReadOnlySetters = {
    setTab,
    setInspectorOpen,
    setInspectorTab,
    setSelectedAttemptId,
    setDiffCompareTo,
    loadDiff,
    setAttemptsFilter,
    setJournalFilter,
    setConfigOpen,
    setConfigFocusSection,
  };
  const navBridgeRef = useRef({ runNavState, runViewSnapshot, readOnlySetters });
  navBridgeRef.current = { runNavState, runViewSnapshot, readOnlySetters };

  useEffect(() => {
    return registerRunViewController({
      snapshot: navBridgeRef.current.runViewSnapshot,
      dispatch: (command) =>
        dispatchRunViewNavigation(
          navBridgeRef.current.runNavState,
          navBridgeRef.current.readOnlySetters,
          command,
        ),
    });
  }, []);

  useEffect(() => {
    updateRunViewSnapshot(runViewSnapshot);
  }, [runViewSnapshot]);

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
      <div
        data-testid="run-inspector-header"
        className="flex min-h-[42px] flex-none items-center justify-between gap-1.5 border-b bg-background px-3"
      >
        <div className="no-scrollbar min-w-0 flex-1 overflow-x-auto overflow-y-hidden [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[41px] [&_[role=tab]]:text-xs [&_[role=tablist]]:flex-nowrap [&_[role=tablist]]:gap-x-3 [&_[role=tablist]]:border-b-0">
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
            includeTeacherLane={Boolean(run)}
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
                  onSetFrontier={(a) =>
                    handleSetFrontier(a, tab === "attempts" ? attemptReason : undefined)
                  }
                />
              </>
            )}

            {activeInspectorTab === "queue" && (
              <IdeaQueuePanel
                run={run}
                ideas={ideas}
                loading={ideasState.loading}
                busyId={ideaBusyId}
                error={ideaErr}
                onEnqueue={handleEnqueueIdea}
                onReprioritize={handleReprioritizeIdea}
                onDismiss={handleDismissIdea}
              />
            )}

            {activeInspectorTab === "steer" && (
              <SteerPanelHost
                run={run}
                lanes={knownLanes}
                steeringStore={steeringStore}
                steerInputRef={steerInputRef}
                onSubmitSteering={submitSteering}
                onRemoveRule={handleRemoveRule}
                removingId={removingDirId}
                eventSteers={eventSteerLog}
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
        !metaView.data || enabledProviders.length > 0,
      ),
    [run, openNeeds, persistedEvents, blockedLiveMsgs, metaView.data, enabledProviders.length],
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
  const canWrapUpResearchRun = Boolean(
    run &&
      run.mode === "research" &&
      canWriteRun &&
      (run.status === "running" || run.status === "paused"),
  );
  const isResearchWrappingUp = Boolean(
    run && run.mode === "research" && run.status === "running" && wrapUpRequestedAt !== undefined,
  );
  const isResearchSynthesizingImmediate = Boolean(
    isResearchWrappingUp && wrapUpMode === "immediate",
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

  const handleToggleArchive = act("runs.archive", async () => {
    if (!run) return;
    await Api.setRunArchived(client, runId, !run.archivedAt);
  });

  const handleTriggerTeacher = useCallback(
    async (topic?: string): Promise<Api.TriggerTeacherResult> => {
      const res = await Api.triggerTeacher({ runId, ...(topic ? { topic } : {}) }, client);
      if (res.triggered) scheduleLiveRefresh("run");
      return res;
    },
    [client, runId, scheduleLiveRefresh],
  );

  useEffect(() => {
    const onRunsChanged = () => {
      void refreshDynamic();
    };
    window.addEventListener("thermite:runs-changed", onRunsChanged);
    return () => window.removeEventListener("thermite:runs-changed", onRunsChanged);
  }, [refreshDynamic]);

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
    },
    [],
  );
  const [cfgDef, activeMod] = [run?.models?.default, run?.activeModel];
  const workerTarget = run?.models?.roles?.worker
    ? { ...cfgDef, ...run.models.roles.worker }
    : cfgDef;
  const topProv =
    enabledProviders.find((p) => p.id === (cfgDef?.providerId ?? activeMod?.providerId)) ??
    enabledProviders.find((p) => p.kind === (cfgDef?.providerKind ?? activeMod?.providerKind)) ??
    MP.defaultProviderFor(enabledProviders);
  const topModelId = cfgDef?.modelId || activeMod?.modelId || MP.defaultModelFor(topProv, catalog);
  const topRolesN = MP.countRoleOverrides(run?.models);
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
        patch: { models: MP.buildRunModelConfigPatch(run.models, nextCfg) },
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
  const ctaLabel = modelError
    ? "Save & resume"
    : applyMode === "apply_now"
      ? "Cancel turn & apply now"
      : "Apply on next attempt";
  const modelEditorBody = !enabledProviders.length ? (
    <div className="flex flex-col gap-3 text-xs">
      <p className="text-soft">No enabled provider in Setup. Connect one to resume agent turns.</p>
      <M.Act look="main" href="#/setup" className="h-8 text-xs">
        Open Setup › Providers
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
            },
          }
        : undefined,
    [run, chronologicalAttempts, openNeeds, selectedAttempt, selectAttemptForDiff],
  );
  const headerActionMenuItems = run ? (
    <RunHeaderActionMenuItems
      client={client}
      runId={runId}
      runContext={runSlotCtx}
      grant={grant}
      onNavigate={onNavigate}
    />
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
        className="min-w-[244px] rounded-md border border-edge px-0 py-1.5 ring-0"
      >
        <P.DropdownMenuItem
          data-testid="menu-item-model"
          onSelect={() => openModelEditor(Boolean(modelError))}
          className="h-9 gap-2 rounded-none px-3.5 text-xs font-medium [&_svg]:size-3.5 [&_svg]:text-quiet"
        >
          {topProv ? (
            <ProviderMark entry={MP.providerMarkEntry(topProv, catalog)} size={14} />
          ) : (
            <SlidersHorizontalIcon aria-hidden="true" />
          )}
          <span>Model</span>
          <span className="ml-auto max-w-[132px] truncate font-mono text-[11px] font-normal text-quiet">
            {topModelId || "default"}
          </span>
        </P.DropdownMenuItem>
        {canWriteRun && (
          <P.DropdownMenuItem
            data-testid="menu-item-live-switch"
            disabled={Boolean(busy)}
            onSelect={(e) => {
              e.preventDefault();
              toggleLive(!run.live);
            }}
            className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
          >
            <RadioIcon aria-hidden="true" />
            <span>Live stream</span>
            <span className="ml-auto inline-flex items-center gap-1.5">
              {run.live && (
                <button
                  type="button"
                  title={
                    copiedKey === "live-url" ? "Copied live stream URL" : "Copy live stream URL"
                  }
                  aria-label="Copy live stream URL"
                  onClick={(e) => {
                    e.stopPropagation();
                    copyWithFeedback(
                      "live-url",
                      `${window.location.origin}/v1/runs/${encodeURIComponent(runId)}/live`,
                    );
                  }}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-good transition-colors hover:bg-chosen"
                >
                  {copiedKey === "live-url" ? (
                    <CheckIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <CopyIcon className="size-3" aria-hidden="true" />
                  )}
                </button>
              )}
              <P.Switch
                size="sm"
                checked={run.live}
                disabled={Boolean(busy)}
                onCheckedChange={toggleLive}
                onClick={(e) => e.stopPropagation()}
                aria-label="Toggle live broadcast stream"
              />
            </span>
          </P.DropdownMenuItem>
        )}
        <P.DropdownMenuItem
          data-testid="menu-item-explorer"
          onSelect={() => {
            window.location.hash = `#/explorer?run=${encodeURIComponent(runId)}`;
          }}
          className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
        >
          <ActivityIcon aria-hidden="true" />
          <span>Open in Explorer</span>
        </P.DropdownMenuItem>
        <P.DropdownMenuSeparator />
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
        {showGitControls && (
          <P.DropdownMenuItem
            data-testid="menu-item-git-sync"
            onSelect={() => openConfigSheet("git")}
            className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
          >
            <GitBranchIcon aria-hidden="true" />
            <span>
              Git &amp; Mirror
              {repoGitMode ? ` · ${formatRunGitModeLabel(repoGitMode)}` : ""}
            </span>
          </P.DropdownMenuItem>
        )}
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
        {headerActionMenuItems}
        {canWriteRun && (
          <>
            <P.DropdownMenuSeparator />
            <P.DropdownMenuItem
              data-testid={run.archivedAt ? "menu-item-unarchive-run" : "menu-item-archive-run"}
              disabled={Boolean(busy)}
              onSelect={handleToggleArchive}
              className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
            >
              {run.archivedAt ? (
                <ArchiveRestoreIcon aria-hidden="true" />
              ) : (
                <ArchiveIcon aria-hidden="true" />
              )}
              <span>{run.archivedAt ? "Unarchive" : "Archive"}</span>
            </P.DropdownMenuItem>
            {canWrapUpResearchRun && (
              <P.DropdownMenuItem
                data-testid="menu-item-wrap-up-run"
                disabled={Boolean(busy) || isResearchSynthesizingImmediate}
                onSelect={() => setConfirmWrapUp(true)}
                className="h-9 gap-2 rounded-none px-3.5 text-xs font-medium [&_svg]:size-3.5 [&_svg]:text-quiet"
              >
                {isResearchSynthesizingImmediate ? (
                  <LoaderCircleIcon className="animate-spin" aria-hidden="true" />
                ) : (
                  <FlagIcon aria-hidden="true" />
                )}
                <span>
                  {isResearchSynthesizingImmediate
                    ? "Synthesizing…"
                    : isResearchWrappingUp
                      ? "Synthesize now"
                      : "Wrap up & synthesize"}
                </span>
              </P.DropdownMenuItem>
            )}
            {run.status !== "closed" && (
              <P.DropdownMenuItem
                data-testid="menu-item-close-run"
                disabled={Boolean(busy)}
                onSelect={() => setConfirmClose(true)}
                className="h-9 gap-2 rounded-none px-3.5 text-xs text-wrong focus:bg-wrong-tint focus:text-wrong [&_svg]:size-3.5 [&_svg]:text-wrong"
              >
                <XIcon aria-hidden="true" />
                <span>Close run</span>
              </P.DropdownMenuItem>
            )}
          </>
        )}
      </P.DropdownMenuContent>
    </P.DropdownMenu>
  ) : null;

  const matchingSummarySlots = useMemo(
    () =>
      run
        ? summarySlots.filter((s) => s.campaignMode === run.mode && matchesRunSlot(s, runSlotCtx))
        : [],
    [summarySlots, run, runSlotCtx],
  );
  const winningSummarySlot = matchingSummarySlots[0];
  const builtinSummarySlot = matchingSummarySlots.find((s) => s.pluginName === "thermite-core");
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
    setDismissedStartupKey("");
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
                <M.Act
                  look="main"
                  href={
                    modelError.isAuth && modelError.providerId
                      ? `#/setup/providers?reauth=${encodeURIComponent(modelError.providerId)}`
                      : "#/setup"
                  }
                  className={actSm}
                >
                  {modelError.isAuth ? "Sign in again in Setup" : "Setup › Providers"}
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
                look={modelError ? "plain" : "main"}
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
  const isFocusedSetupScreen = isBootstrapMode || isRunInitializing;
  const activeRuntimeDigest =
    run?.runtimeImageDigest ?? run?.runtimePrepare?.imageDigest ?? undefined;
  const showSingleTopBar = Boolean(run && !isFocusedSetupScreen);
  const showMidRunPrepareNotice = Boolean(
    run &&
      !isFocusedSetupScreen &&
      (!runStartup || runStartup.stage === "ready") &&
      run.status === "running" &&
      isActiveRuntimePrepareStatus(run.runtimePrepare?.status),
  );
  const showStartupPeekBanner = Boolean(
    run && !isFocusedSetupScreen && runStartup && runStartup.stage !== "ready",
  );
  const nonAirGappedWebIndicator =
    run && hasNonAirGappedWebWorkers(run.extensions) ? (
      <span
        data-testid="run-non-airgapped-web-indicator"
        title="Code workers on this run have non-air-gapped external web access enabled via explicit owner opt-in."
        className="inline-flex shrink-0 items-center gap-1.5 rounded-sm border border-needs-edge bg-needs-tint px-1.5 py-0.5 font-mono text-[10.5px] font-medium whitespace-nowrap text-needs"
      >
        <M.Dot tone="needs" className="size-1.5" />
        Workers: web
      </span>
    ) : null;

  return (
    <M.Workbench>
      {showSingleTopBar && run ? (
        <>
          <div data-testid="run-single-topbar" className="flex-none">
            <M.WorkbenchSubbar
              className="h-auto min-h-[48px] flex-wrap py-1 lg:h-[48px] lg:flex-nowrap lg:py-0"
              tabs={
                <M.Tabs
                  bare
                  label="Run views"
                  tabs={visibleRunTabs.map((t) =>
                    t.id === "attempts" && totalAttemptsCount > 0
                      ? { ...t, count: totalAttemptsCount }
                      : t,
                  )}
                  chosen={effectiveTab}
                  onChoose={(id) => setTab(id as RunTab)}
                />
              }
              end={
                <div className="flex items-center gap-1.5" data-testid="run-single-topbar-actions">
                  <button
                    type="button"
                    aria-pressed={inspectorOpen && activeInspectorTab === "queue"}
                    data-testid="subbar-queue-btn"
                    onClick={() => {
                      if (inspectorOpen && activeInspectorTab === "queue") {
                        setInspectorOpen(false);
                      } else {
                        setInspectorTab("queue");
                        setInspectorOpen(true);
                      }
                    }}
                    title="Open Priority Idea Queue in side inspector"
                    className={`inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      inspectorOpen && activeInspectorTab === "queue"
                        ? "border-border bg-muted text-foreground"
                        : "border-edge bg-background text-soft hover:bg-chosen hover:text-foreground"
                    }`}
                  >
                    <ListOrderedIcon className="size-3.5" aria-hidden="true" />
                    <span>Queue</span>
                    <span className="font-mono text-[11px] text-quiet tabular-nums">
                      ({activeIdeasCount})
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={inspectorOpen}
                    data-testid="inspector-toggle"
                    onClick={() => setInspectorOpen((v) => !v)}
                    className={`inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      inspectorOpen
                        ? "border-border bg-muted text-foreground"
                        : "border-edge bg-background text-soft hover:bg-chosen hover:text-foreground"
                    }`}
                  >
                    <PanelRightIcon className="size-3.5" aria-hidden="true" />
                    <span>Inspector</span>
                  </button>
                  {effectiveTab === "live" && rulesPopover}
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
                  {run.status === "paused" && canWriteRun && (
                    <M.Act
                      icon={PlayIcon}
                      disabled={Boolean(busy)}
                      onClick={life("runs.resume")}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Resume
                    </M.Act>
                  )}
                  {runOverflowMenu}
                </div>
              }
            />
          </div>
          {(pendingConfigRev || (pendingSwitch && workerTarget?.modelId && activeMod?.modelId)) && (
            <div className="flex flex-col gap-2 px-4 pt-2 md:px-5">
              {pendingConfigRev && (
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
                      {pendingConfigRev.judgeEpoch > 1
                        ? ` · Epoch ${pendingConfigRev.judgeEpoch}`
                        : ""}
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
            </div>
          )}
        </>
      ) : (
        <M.WorkbenchBar
          crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
          title={
            <span title={`${run?.campaignName || cachedSummary?.campaignName || runId} (${runId})`}>
              {run?.campaignName || cachedSummary?.campaignName || runId}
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
                {isRunInitializing ? (
                  isPrepFailed ? (
                    <M.Status tone="wrong" data-testid="runtime-prepare-status">
                      Prepare failed
                    </M.Status>
                  ) : (
                    <M.Status tone="working" data-testid="runtime-prepare-status">
                      Initializing run
                    </M.Status>
                  )
                ) : (
                  <M.Status tone={needStatus.tone} data-testid="run-header-status">
                    {needStatus.label}
                  </M.Status>
                )}
                {run.archivedAt && (
                  <span data-testid="run-archived-chip" className="inline-flex">
                    <M.Chip tone="none">Archived</M.Chip>
                  </span>
                )}
                {nonAirGappedWebIndicator}
              </span>
            ) : undefined
          }
          actions={
            run && isRunInitializing && !isPrepFailed ? (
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
            ) : undefined
          }
        />
      )}

      {showSingleTopBar && run && (
        <section
          aria-label="Run summary metrics"
          data-testid="run-ops-rail"
          className="flex min-h-[36px] flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b bg-sidebar px-4 py-1.5 text-xs text-soft md:px-5"
        >
          <span
            data-testid="ops-rail-identity"
            className="inline-flex min-w-0 items-center gap-2"
            title={`${run.campaignName || runId} (${runId}) · ${run.assignedMachineName ?? "auto"}${run.assignedDeviceLabel ? ` > ${run.assignedDeviceLabel}` : ""}`}
          >
            <strong className="truncate font-semibold text-foreground">
              {run.campaignName || runId}
            </strong>
            <M.Status tone={needStatus.tone} data-testid="run-header-status">
              {needStatus.label}
            </M.Status>
            {run.archivedAt && (
              <span data-testid="run-archived-chip" className="inline-flex">
                <M.Chip tone="none">Archived</M.Chip>
              </span>
            )}
            {nonAirGappedWebIndicator}
          </span>
          <span aria-hidden="true" className="hidden h-3.5 w-px bg-border sm:inline-block" />
          <button
            type="button"
            data-testid="ops-rail-scale-chip"
            onClick={() => openConfigSheet("compute")}
            title="Live lane and pool scaling (Section 5: Models & Compute)"
            className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-transparent px-1.5 py-0.5 font-mono text-foreground tabular-nums transition-colors hover:border-border hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SlidersHorizontalIcon className="size-3 shrink-0 text-quiet" aria-hidden="true" />
            <span className="truncate">
              {run.poolUtilization
                ? `${run.poolUtilization.activeWorkerLanes ?? laneCount}/${run.poolUtilization.workerLanes ?? laneCount} lanes · W ${run.poolUtilization.workerSlotsUsed ?? 0}/${run.poolUtilization.workerSlotsTotal ?? 0} · J ${run.poolUtilization.judgeSlotsUsed ?? 0}/${run.poolUtilization.judgeSlotsTotal ?? 0}`
                : !hasRepository && run.mode === "research"
                  ? "Control-hosted"
                  : `${activeLanesVal} · ${activeLanesSub}`}
            </span>
            {(run.judgeEpoch ?? 1) > 1 && (
              <span className="flex-none text-[11px] font-semibold text-needs">
                · Epoch {run.judgeEpoch}
              </span>
            )}
          </button>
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
          {(activeRuntimeDigest || run.runtime) && (
            <>
              <span aria-hidden="true" className="hidden h-3.5 w-px bg-border 2xl:inline-block" />
              <span
                data-testid="ops-rail-runtime-chip"
                className="hidden items-center gap-1.5 font-mono text-[11px] text-quiet 2xl:inline-flex"
                title={activeRuntimeDigest || run.runtime?.image || "Container runtime"}
              >
                <M.Dot tone="good" className="size-1.5" />
                <span>
                  {activeRuntimeDigest
                    ? shortDigest(activeRuntimeDigest)
                    : run.runtime?.image || "container"}
                </span>
                <span>· --network=none</span>
              </span>
            </>
          )}
          {winningSummarySlot && winningSummarySlot.pluginName !== "thermite-core" && (
            <span className="ml-auto hidden font-mono text-[11px] text-quiet sm:inline">
              slot: {winningSummarySlot.pluginName}
            </span>
          )}
        </section>
      )}

      {runView.loading && !run && (
        <div className="flex flex-col gap-3 p-6">
          <P.Skeleton className="h-9 w-72" />
          <P.Skeleton className="h-44 w-full" />
          <P.Skeleton className="h-56 w-full" />
        </div>
      )}
      {runView.error && (
        <div className="p-6">
          <M.Failure said={runView.error} again={() => void runView.reload()} />
        </div>
      )}

      {!runView.loading && !runView.error && run && isBootstrapMode && (
        <>
          {alertBanners && <div className="shrink-0 px-5 pt-3">{alertBanners}</div>}
          <Suspense
            fallback={
              <div className="p-6">
                <P.Skeleton className="h-48 w-full" />
              </div>
            }
          >
            <BootstrapView
              run={run}
              client={client}
              providers={providers}
              catalog={catalog}
              onRefresh={() => {
                void refreshRunOnly();
              }}
              onOpenModelPicker={() => openModelEditor(false)}
              onCancelRun={() => setConfirmClose(true)}
              onNavigate={onNavigate}
              busyAction={busy}
            />
          </Suspense>
        </>
      )}

      {!runView.loading && !runView.error && run && isRunInitializing && (
        <>
          {alertBanners && <div className="shrink-0 px-5 pt-3">{alertBanners}</div>}
          <RunInitializingView
            run={run}
            openNeeds={openNeeds}
            canWriteRun={canWriteRun}
            busy={busy}
            onRefresh={() => {
              void refreshRunOnly();
            }}
            onRetryPrepare={handleRetryPrepare}
            onEditRuntimeConfig={() => openConfigSheet("runtime")}
            onOpenRun={() => {
              if (isPrepFailed) {
                setDismissedFailedPrepKey(runtimePrepareFailureKey(runId, run.runtimePrepare));
              } else {
                setDismissedStartupKey(runStartupKey(runId, runStartup, run.judgeEpoch));
              }
            }}
          />
        </>
      )}

      {!runView.loading && !runView.error && run && !isFocusedSetupScreen && (
        <M.BesideHost panel={inspectorPanel}>
          {effectiveTab !== "summary" && alertBanners && (
            <div className="shrink-0 px-4 pt-3 md:px-5">{alertBanners}</div>
          )}

          {effectiveTab === "summary" && (
            <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="flex flex-col gap-4">
                {alertBanners}
                {showStartupPeekBanner && runStartup && (
                  <M.Callout
                    tone="neutral"
                    data-testid="startup-peek-banner"
                    className="px-3.5 py-2"
                    action={
                      <M.Act
                        look="text"
                        onClick={() => setDismissedStartupKey("")}
                        className="h-auto text-xs"
                      >
                        View init progress
                      </M.Act>
                    }
                  >
                    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-soft">
                      <M.Dot tone="working" className="size-1.5 shrink-0" />
                      <strong className="font-semibold text-foreground">
                        {startupStageHeading(runStartup.stage)}
                      </strong>
                      {runStartup.detail && (
                        <span className="font-mono text-[11.5px] text-quiet">
                          · {runStartup.detail}
                        </span>
                      )}
                    </span>
                  </M.Callout>
                )}
                {showMidRunPrepareNotice && run.runtimePrepare && (
                  <M.Callout
                    tone="neutral"
                    data-testid="midrun-prepare-notice"
                    className="px-3.5 py-2"
                  >
                    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-soft">
                      <M.Dot tone="working" className="size-1.5 shrink-0" />
                      <strong className="font-semibold text-foreground">
                        Background runtime check in progress
                      </strong>
                      <span className="font-mono text-[11.5px] text-quiet">
                        · {run.runtimePrepare.detail || run.runtimePrepare.stage || "preparing"}
                      </span>
                    </span>
                  </M.Callout>
                )}
                {visibleNeeds.length > 0 && (
                  <section aria-label="Needs you" className="flex flex-col gap-2.5">
                    {visibleNeeds.map((need) => (
                      <RunNeedCard
                        key={need.needId}
                        need={need}
                        note={needNotes[need.needId] ?? ""}
                        onNoteChange={(val) => setNeedNotes((p) => ({ ...p, [need.needId]: val }))}
                        busy={Boolean(busy)}
                        onResolve={(resolution) => resolveNeed(need, resolution)()}
                        onWrapUp={
                          canWrapUpResearchRun && !isResearchSynthesizingImmediate
                            ? () => setConfirmWrapUp(true)
                            : undefined
                        }
                      />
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
                      renderDefault={
                        winningSummarySlot.pluginName !== "thermite-core"
                          ? () => summaryFallbackNode
                          : undefined
                      }
                    />
                  </PluginErrorBoundary>
                ) : runSlotCtx ? (
                  <GenericRunSummaryFallback ctx={runSlotCtx} />
                ) : null}

                {run.mode !== "research" &&
                  (attemptsState.loading && attemptsNewestFirst.length === 0 ? (
                    <div className="flex flex-col gap-2 rounded-md border bg-card p-4">
                      <P.Skeleton className="h-5 w-48" />
                      <P.Skeleton className="h-10 w-full" />
                      <P.Skeleton className="h-10 w-full" />
                      <P.Skeleton className="h-10 w-full" />
                    </div>
                  ) : (
                    <AttemptsGridCard
                      title={
                        run.mode === "hill_climb"
                          ? "Champion lineage & recent attempts"
                          : run.mode === "goal"
                            ? "Latest attempts"
                            : "Recent attempts"
                      }
                      hint={
                        run.mode === "goal"
                          ? "Select row to inspect diff & goal checks"
                          : "Select row to inspect diff & verdict"
                      }
                      attempts={attemptsNewestFirst}
                      totalCount={totalAttemptsCount}
                      hasMore={attemptsState.hasMore}
                      selectedAttemptId={inspectorOpen ? selectedAttempt?.attemptId : undefined}
                      championAttemptId={run.championAttemptId}
                      frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                      seqById={attemptSeqById}
                      mode={run.mode}
                      metricDirection={run.metricDirection}
                      totalGoals={run.goals?.length ?? run.goalSummary?.total}
                      maxEpoch={maxEpoch}
                      maxVisible={run.mode === "goal" ? 5 : 20}
                      onViewAll={() => setTab("attempts")}
                      statusFilter={run.mode === "goal" ? undefined : attemptsFilter}
                      onStatusFilterChange={run.mode === "goal" ? undefined : setAttemptsFilter}
                      onSelect={selectAttemptForDiff}
                    />
                  ))}
              </div>
            </div>
          )}

          {effectiveTab === "live" && (
            <div
              data-testid="live-trace-pane"
              data-mg-surface="pane"
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            >
              <LiveTraceSteeringHost
                runId={runId}
                runStatus={run.status}
                isBlocked={isBlocked}
                knownLanes={knownLanes}
                activeRulesCount={activeDirectives.length}
                liveStore={liveStore}
                steeringStore={steeringStore}
                steerInputRef={steerInputRef}
                onSubmitSteering={submitSteering}
                onOpenDiff={selectAttemptForDiff}
                onOpenRules={() => setRulesPopoverOpen(true)}
                onTriggerTeacher={canWriteRun ? handleTriggerTeacher : undefined}
              />
            </div>
          )}

          {effectiveTab === "attempts" && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4 md:overflow-hidden md:p-5">
              {attemptsState.loading && attemptsNewestFirst.length === 0 ? (
                <div className="flex flex-col gap-2 rounded-md border bg-card p-4">
                  <P.Skeleton className="h-5 w-48" />
                  <P.Skeleton className="h-10 w-full" />
                  <P.Skeleton className="h-10 w-full" />
                  <P.Skeleton className="h-10 w-full" />
                </div>
              ) : (
                <AttemptsGridCard
                  title={`All attempts (${totalAttemptsCount})`}
                  attempts={attemptsNewestFirst}
                  totalCount={totalAttemptsCount}
                  hasMore={attemptsState.hasMore}
                  loadingMore={attemptsState.loadingMore}
                  onLoadMore={loadMoreAttempts}
                  selectedAttemptId={inspectorOpen ? selectedAttempt?.attemptId : undefined}
                  championAttemptId={run.championAttemptId}
                  frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                  seqById={attemptSeqById}
                  mode={run.mode}
                  metricDirection={run.metricDirection}
                  totalGoals={run.goals?.length ?? run.goalSummary?.total}
                  maxEpoch={maxEpoch}
                  scrollable
                  statusFilter={attemptsFilter}
                  onStatusFilterChange={setAttemptsFilter}
                  onSelect={selectAttemptForDiff}
                />
              )}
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

                <ResultsDatasetExportRow distillSftEnabled={distillSftEnabled} />

                {run.mode === "hill_climb" && promoted.length > 0 && (
                  <AttemptsGridCard
                    title={`Promoted lineage (${promoted.length})`}
                    hint="Select row to open diff in Attempts"
                    attempts={[...promoted].reverse()}
                    selectedAttemptId={inspectorOpen ? selectedAttempt?.attemptId : undefined}
                    championAttemptId={run.championAttemptId}
                    frontierAttemptId={run.goalFrontier?.frontierAttemptId}
                    seqById={attemptSeqById}
                    mode={run.mode}
                    metricDirection={run.metricDirection}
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

          {effectiveTab === "journal" && (
            <RunJournalTab
              runId={runId}
              client={client}
              filter={journalFilter}
              onFilterChange={setJournalFilter}
            />
          )}
        </M.BesideHost>
      )}

      <M.ResponsiveDialog open={modelOpen} onOpenChange={setModelOpen} title="Run model">
        {modelEditorBody}
      </M.ResponsiveDialog>

      {run && !isBootstrapMode && configOpen && (
        <Suspense fallback={null}>
          <RunConfigSheet
            open={configOpen}
            onOpenChange={(open) => {
              setConfigOpen(open);
              if (!open) setConfigFocusSection(null);
            }}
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
            gitPanel={
              showGitControls ? (
                <RunGitSyncPopoverPanel
                  runId={runId}
                  run={run}
                  client={client}
                  gitCredentials={gitCredentials}
                  canWriteRun={canWriteRun}
                  copiedKey={copiedKey}
                  hideHeading
                  onCopy={copyWithFeedback}
                  onPushed={() => void refreshDynamic()}
                />
              ) : undefined
            }
            onSaved={handleConfigSaved}
            onNavigate={onNavigate}
          />
        </Suspense>
      )}

      {run && run.mode === "research" && (
        <WrapUpDialog
          open={confirmWrapUp}
          onOpenChange={setConfirmWrapUp}
          run={run}
          busy={Boolean(busy)}
          onConfirm={handleWrapUpConfirm}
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
