import { useIsMobile } from "@iammrduncan/magnesium/hooks/use-mobile";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  BarChart3Icon,
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FilterIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ExplorerRouteQuery } from "../App.tsx";
import * as Api from "./api.ts";
import { isAbortError } from "./query-cache.ts";

export interface ExplorerViewProps {
  client: ThermiteClient;
  initialRunId?: string;
  initialQuery?: ExplorerRouteQuery;
  grant?: Api.CorePolicyGrant | null;
  onNavigate?: (hash: string) => void;
}

export type SourceTabId = "all" | Api.LogSource;
export type TimeRangeId = "15m" | "1h" | "6h" | "24h" | "7d" | "14d" | "30d" | "all" | "custom";
export type SortOrder = "desc" | "asc" | "duration";
export type Density = "compact" | "detailed";
export type InspectorTabId = "prompt_response" | "context" | "fields" | "json";

export interface FilterChip {
  readonly key: string;
  readonly value: string;
  readonly exclude: boolean;
}

export interface HydratedExplorerState {
  readonly sourceTab: SourceTabId;
  readonly chips: readonly FilterChip[];
  readonly queryText: string;
  readonly timeRange: TimeRangeId;
  readonly customRangeMs: Readonly<{ fromMs?: number; toMs?: number }> | null;
  readonly selectedRequestId: string | null;
  readonly selectedViewId: string | null;
}

export interface LlmDetailCacheEntry {
  readonly loading: boolean;
  readonly data?: Api.LlmRequestDetail;
  readonly error?: string;
}

export interface LogContextCacheEntry {
  readonly loading: boolean;
  readonly data?: Api.LogsContextResult;
  readonly error?: string;
}

const VALID_SOURCES = new Set<string>(Api.LOG_SOURCES);
const VALID_STREAMS = new Set<string>(Api.LOG_STREAMS);

export const SOURCE_TABS: readonly { id: SourceTabId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "attempt_log", label: "Attempt logs" },
  { id: "llm_request", label: "LLM requests" },
  { id: "agent_trace", label: "Agent traces" },
  { id: "prepare_log", label: "Prepare logs" },
  { id: "domain_event", label: "Events" },
  { id: "system_log", label: "System" },
];

const SOURCE_SHORT_LABEL: Record<Api.LogSource, string> = {
  attempt_log: "attempt",
  llm_request: "llm",
  agent_trace: "trace",
  prepare_log: "prepare",
  domain_event: "event",
  system_log: "system",
};

const SOURCE_FULL_LABEL: Record<Api.LogSource, string> = {
  attempt_log: "Attempt logs",
  llm_request: "LLM requests",
  agent_trace: "Agent traces",
  prepare_log: "Prepare logs",
  domain_event: "Events",
  system_log: "System",
};

const TIME_RANGE_OPTIONS: readonly { value: Exclude<TimeRangeId, "custom">; label: string }[] = [
  { value: "15m", label: "Last 15m" },
  { value: "1h", label: "Last 1h" },
  { value: "6h", label: "Last 6h" },
  { value: "24h", label: "Last 24h" },
  { value: "7d", label: "Last 7d" },
  { value: "14d", label: "Last 14d" },
  { value: "30d", label: "Last 30d" },
  { value: "all", label: "All time" },
];

const TIME_RANGE_MS: Record<Exclude<TimeRangeId, "all" | "custom">, number> = {
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "14d": 14 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const DENSITY_OPTIONS: readonly { value: Density; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "detailed", label: "Detailed" },
];

const STREAM_QUICK_FILTERS: readonly ("all" | Api.LogStream)[] = [
  "all",
  "stderr",
  "stdout",
  "llm",
  "trace",
  "event",
  "audit",
];

const LEVEL_QUICK_FILTERS: readonly ("all" | Api.LogLevel)[] = [
  "all",
  "error",
  "warn",
  "info",
  "debug",
];

const HISTOGRAM_STORAGE_KEY = "thermite:explorer-histogram";
const MAX_LIVE_ENTRIES = 2000;
const PAGE_LIMIT = 100;
const MAX_EXPLORER_CACHE_ENTRIES = 50;
const LIVE_TAIL_FLUSH_MS = 100;

function putLruRecord<T>(
  prev: Record<string, T>,
  key: string,
  value: T,
  requestedSet: Set<string>,
  maxEntries = MAX_EXPLORER_CACHE_ENTRIES,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (k !== key) next[k] = v;
  }
  next[key] = value;
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      const oldest = keys[i];
      if (oldest !== undefined) {
        delete next[oldest];
        requestedSet.delete(oldest);
      }
    }
  }
  return next;
}

function readHistogramOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(HISTOGRAM_STORAGE_KEY) !== "false";
  } catch {
    // Storage may be unavailable in restricted contexts; default to showing histogram.
    return true;
  }
}

function writeHistogramOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HISTOGRAM_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function isScopedGrant(grant?: Api.CorePolicyGrant | null): boolean {
  if (!grant?.scope) return false;
  return Boolean(
    (grant.scope.runIds && grant.scope.runIds.length > 0) ||
      (grant.scope.campaignIds && grant.scope.campaignIds.length > 0),
  );
}

function parseTimestampParam(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

export function hydrateExplorerQuery(
  query?: ExplorerRouteQuery,
  initialRunId?: string,
): HydratedExplorerState {
  const chips: FilterChip[] = [];
  const pushChip = (key: string, value?: string) => {
    const v = value?.trim();
    if (!v) return;
    if (
      chips.some((c) => c.key === key && c.value.toLowerCase() === v.toLowerCase() && !c.exclude)
    ) {
      return;
    }
    chips.push({ key, value: v, exclude: false });
  };

  let sourceTab: SourceTabId = "all";
  const rawSource = query?.source?.trim();
  if (rawSource && VALID_SOURCES.has(rawSource)) {
    sourceTab = rawSource as Api.LogSource;
  }

  pushChip("run", query?.run ?? initialRunId);
  pushChip("attempt", query?.attempt);
  pushChip("job", query?.job);
  pushChip("step", query?.step);
  if (query?.stream && VALID_STREAMS.has(query.stream)) {
    pushChip("stream", query.stream);
  }
  if (query?.level) {
    const parsedLevels = Api.parseLevelFilterValues(query.level);
    if (parsedLevels.length > 0) {
      pushChip("level", parsedLevels.join(","));
    }
  }
  pushChip("model", query?.model);
  pushChip("provider", query?.provider);

  const selectedRequestId = query?.request?.trim() || null;
  if (selectedRequestId && sourceTab === "all") {
    sourceTab = "llm_request";
  }

  const fromMs = parseTimestampParam(query?.from);
  const toMs = parseTimestampParam(query?.to);
  const hasCustomRange = fromMs !== undefined || toMs !== undefined;

  return {
    sourceTab,
    chips,
    queryText: query?.q?.trim() ?? "",
    timeRange: hasCustomRange ? "custom" : "all",
    customRangeMs: hasCustomRange
      ? {
          ...(fromMs !== undefined ? { fromMs } : {}),
          ...(toMs !== undefined ? { toMs } : {}),
        }
      : null,
    selectedRequestId,
    selectedViewId: query?.view?.trim() || null,
  };
}

function canonicalChipKey(rawKey: string): string {
  const norm = Api.normalizeLogFilterKey(rawKey);
  switch (norm) {
    case "runId":
      return "run";
    case "campaignId":
      return "campaign";
    case "attemptId":
      return "attempt";
    case "jobId":
      return "job";
    case "stepId":
      return "step";
    case "machineId":
      return "machine";
    case "laneId":
      return "lane";
    case "modelId":
      return "model";
    case "providerId":
      return "provider";
    case "requestId":
      return "request";
    default:
      return norm;
  }
}

export function buildLogsQueryParams(opts: {
  sourceTab: SourceTabId;
  chips: readonly FilterChip[];
  queryText: string;
  timeRange: TimeRangeId;
  customRangeMs?: Readonly<{ fromMs?: number; toMs?: number }> | null;
  sliceMs?: Readonly<{ fromMs: number; toMs: number }> | null;
  nowMs?: number;
}): Api.LogsFilter {
  const sources = new Set<Api.LogSource>();
  const streams = new Set<Api.LogStream>();
  const levels = new Set<Api.LogLevel>();
  const exclude: string[] = [];
  const freeParts: string[] = [];

  if (opts.sourceTab !== "all") {
    sources.add(opts.sourceTab);
  }

  let runId: string | undefined;
  let campaignId: string | undefined;
  let attemptId: string | undefined;
  let jobId: string | undefined;
  let stepId: string | undefined;
  let machineId: string | undefined;
  let laneId: string | undefined;
  let modelId: string | undefined;
  let providerId: string | undefined;
  let outcome: string | undefined;

  const applyChip = (rawKey: string, value: string, isExclude: boolean) => {
    const norm = Api.normalizeLogFilterKey(rawKey);
    if (isExclude) {
      const ck = canonicalChipKey(rawKey);
      const parts =
        norm === "level"
          ? Api.parseLevelFilterValues(value)
          : norm === "source" || norm === "stream"
            ? value
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean)
            : [value];
      for (const part of parts) {
        const spec = `${ck}:${part}`;
        if (exclude.length < 20 && !exclude.includes(spec)) exclude.push(spec);
      }
      return;
    }
    switch (norm) {
      case "source":
        for (const part of value.split(",")) {
          const t = part.trim();
          if (VALID_SOURCES.has(t)) sources.add(t as Api.LogSource);
        }
        break;
      case "stream":
        for (const part of value.split(",")) {
          const t = part.trim();
          if (VALID_STREAMS.has(t)) streams.add(t as Api.LogStream);
        }
        break;
      case "level":
        for (const lv of Api.parseLevelFilterValues(value)) {
          levels.add(lv);
        }
        break;
      case "runId":
        runId = value;
        break;
      case "campaignId":
        campaignId = value;
        break;
      case "attemptId":
        attemptId = value;
        break;
      case "jobId":
        jobId = value;
        break;
      case "stepId":
        stepId = value;
        break;
      case "machineId":
        machineId = value;
        break;
      case "laneId":
        laneId = value;
        break;
      case "modelId":
        modelId = value;
        break;
      case "providerId":
        providerId = value;
        break;
      case "outcome":
        outcome = value;
        break;
      default:
        freeParts.push(`${rawKey}:${value}`);
        break;
    }
  };

  for (const chip of opts.chips) {
    applyChip(chip.key, chip.value, chip.exclude);
  }

  const trimmed = opts.queryText.trim();
  if (trimmed) {
    const parsed = Api.parseLogQuery(trimmed);
    for (const chip of parsed.include) {
      applyChip(chip.key, chip.value, false);
    }
    for (const chip of parsed.exclude) {
      applyChip(chip.key, chip.value, true);
    }
    if (parsed.freeText) freeParts.push(parsed.freeText);
    for (const neg of parsed.excludedTerms) {
      freeParts.push(`-${neg}`);
    }
  }

  let fromMs: number | undefined;
  let toMs: number | undefined;
  if (opts.sliceMs) {
    fromMs = Math.max(0, Math.floor(opts.sliceMs.fromMs));
    toMs = Math.max(fromMs, Math.floor(opts.sliceMs.toMs));
  } else if (opts.timeRange === "custom" && opts.customRangeMs) {
    fromMs = opts.customRangeMs.fromMs;
    toMs = opts.customRangeMs.toMs;
  } else if (opts.timeRange !== "all" && opts.timeRange !== "custom") {
    const now = opts.nowMs ?? Date.now();
    fromMs = Math.max(0, Math.floor(now - TIME_RANGE_MS[opts.timeRange]));
  }

  const q = freeParts.join(" ").trim().slice(0, 500);

  return {
    ...(sources.size > 0 ? { sources: [...sources] } : {}),
    ...(streams.size > 0 ? { streams: [...streams] } : {}),
    ...(levels.size > 0 ? { levels: [...levels] } : {}),
    ...(runId ? { runId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(jobId ? { jobId } : {}),
    ...(stepId ? { stepId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(laneId ? { laneId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(outcome ? { outcome } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
    ...(q ? { q } : {}),
    ...(fromMs !== undefined ? { fromMs } : {}),
    ...(toMs !== undefined ? { toMs } : {}),
  };
}

export function matchesLogsFilter(entry: Api.LogEntry, filter: Api.LogsFilter): boolean {
  if (filter.sources?.length && !filter.sources.includes(entry.source)) return false;
  if (filter.streams?.length && !filter.streams.includes(entry.stream)) return false;
  if (filter.levels?.length && !filter.levels.includes(entry.level)) return false;
  if (filter.runId && entry.runId !== filter.runId) return false;
  if (filter.campaignId && entry.campaignId !== filter.campaignId) return false;
  if (filter.attemptId && !entry.attemptId?.startsWith(filter.attemptId)) return false;
  if (filter.jobId && entry.jobId !== filter.jobId) return false;
  if (filter.stepId && entry.stepId !== filter.stepId) return false;
  if (filter.machineId && entry.machineId !== filter.machineId) return false;
  if (filter.laneId && entry.laneId !== filter.laneId) return false;
  if (filter.modelId && entry.modelId !== filter.modelId) return false;
  if (filter.providerId && entry.providerId !== filter.providerId) return false;
  if (filter.outcome && entry.outcome !== filter.outcome) return false;
  if (filter.exclude?.length) {
    for (const raw of filter.exclude) {
      const parsed = Api.parseExcludeSpec(raw);
      if (!parsed) continue;
      const val = parsed.value.toLowerCase();
      const fieldVal =
        parsed.key === "source"
          ? entry.source
          : parsed.key === "stream"
            ? entry.stream
            : parsed.key === "level"
              ? entry.level
              : parsed.key === "runId"
                ? entry.runId
                : parsed.key === "attemptId"
                  ? entry.attemptId
                  : parsed.key === "jobId"
                    ? entry.jobId
                    : parsed.key === "stepId"
                      ? entry.stepId
                      : parsed.key === "machineId"
                        ? entry.machineId
                        : parsed.key === "laneId"
                          ? entry.laneId
                          : parsed.key === "modelId"
                            ? entry.modelId
                            : parsed.key === "providerId"
                              ? entry.providerId
                              : parsed.key === "outcome"
                                ? entry.outcome
                                : null;
      if (fieldVal && fieldVal.toLowerCase() === val) return false;
    }
  }
  if (filter.q) {
    const needle = filter.q.toLowerCase();
    const hay =
      `${entry.message} ${entry.stepId ?? ""} ${entry.modelId ?? ""} ${entry.outcome ?? ""}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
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

export function formatAttemptFacetLabel(
  attemptId: string,
  runLabel?: string | null,
): { display: string; sublabel?: string } {
  const compactId =
    attemptId.length <= 16 ? attemptId : `${attemptId.slice(0, 7)}…${attemptId.slice(-6)}`;
  const trimmedRun = runLabel?.trim();
  return trimmedRun ? { display: compactId, sublabel: trimmedRun } : { display: compactId };
}

export function buildSourceTabs(opts: {
  facetsData: Api.LogsFacetsResult | null;
  allSourceFacets?: Api.LogsFacetsResult | null;
  sourceTab: SourceTabId;
  scoped: boolean;
  totalMatched?: number;
}): readonly M.Tab[] {
  const { facetsData, allSourceFacets, sourceTab, scoped, totalMatched } = opts;
  const tabFacets = allSourceFacets ?? (sourceTab === "all" ? facetsData : null);
  const sourceCounts = new Map<string, number>();
  for (const b of tabFacets?.facets.source ?? facetsData?.facets.source ?? []) {
    sourceCounts.set(b.value, b.count);
  }
  const allCount =
    tabFacets?.totalMatched ??
    (sourceTab === "all" ? (facetsData?.totalMatched ?? totalMatched) : undefined);
  return SOURCE_TABS.filter((t) => !(scoped && t.id === "system_log")).map((t) => ({
    id: t.id,
    label: t.label,
    count: t.id === "all" ? allCount : sourceCounts.get(t.id),
  }));
}

function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 7)}…${id.slice(-6)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function fmtHMS(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtHMSms(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  return `${fmtHMS(ms)}.${pad3(d.getMilliseconds())}`;
}

function fmtBucketLabel(ms: number, includeDate: boolean): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return includeDate ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}` : hm;
}

function fmtNum(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString() : "0";
}

function fmtCost(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return "—";
  if (costUsd === 0) return "$0.0000";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(3)}`;
}

function metaNum(meta: Record<string, unknown> | undefined, key: string): number | null {
  const v = meta?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function entryHttpStatus(entry: Api.LogEntry): number | null {
  return metaNum(entry.meta, "httpStatus") ?? metaNum(entry.meta, "http_status");
}

export const DOMAIN_EVENT_LABELS: Readonly<Record<string, string>> = {
  "idea.enqueued": "Idea enqueued",
  "idea.updated": "Idea updated",
  "idea.claimed": "Idea claimed",
  "idea.renewed": "Idea lease renewed",
  "idea.released": "Idea released",
  "idea.completed": "Idea completed",
  "idea.dismissed": "Idea dismissed",
  "run.frontier_updated": "Frontier updated",
  "run.directive_added": "Directive added",
  "run.handoff_recorded": "Handoff recorded",
  "teacher.triggered": "Teacher triggered",
  "teacher.timed_out": "Teacher timed out",
  "research.question_proposed": "Research question proposed",
  "research.grade_updated": "Research grade updated",
  "research.wrap_up_requested": "Research wrap-up requested",
};

function entryDomainEventType(entry: Api.LogEntry): string {
  if (entry.source !== "domain_event") return "";
  const metaType =
    typeof entry.meta?.eventType === "string"
      ? entry.meta.eventType
      : typeof entry.meta?.type === "string"
        ? entry.meta.type
        : "";
  if (metaType) return metaType;
  const firstToken = entry.message.trim().split(/[\s:·—(]/, 1)[0] ?? "";
  return firstToken in DOMAIN_EVENT_LABELS ? firstToken : "";
}

export function formatDomainEventLabel(eventType: string): string {
  return DOMAIN_EVENT_LABELS[eventType] ?? eventType;
}

export function formatExplorerEntryMessage(entry: Api.LogEntry): string {
  if (entry.source !== "domain_event") return entry.message;
  const evType = entryDomainEventType(entry);
  if (!evType) return entry.message;
  const label = DOMAIN_EVENT_LABELS[evType];
  if (!label) return entry.message;
  const trimmed = entry.message.trim();
  if (!trimmed || trimmed === evType) return label;
  if (trimmed.startsWith(`${evType}:`) || trimmed.startsWith(`${evType} `)) {
    const rest = trimmed
      .slice(evType.length)
      .replace(/^[\s:—-]+/, "")
      .trim();
    return rest ? `${label}: ${rest}` : label;
  }
  if (trimmed.toLowerCase().startsWith(label.toLowerCase())) return trimmed;
  return `${label} · ${trimmed}`;
}

export function formatSourceStream(entry: Api.LogEntry): string {
  if (entry.source === "llm_request") {
    const status = entryHttpStatus(entry);
    return status !== null ? `llm·${status}` : "llm";
  }
  if (entry.source === "domain_event") {
    const evType = entryDomainEventType(entry);
    if (evType.startsWith("idea.")) return "event·idea";
    if (evType === "run.frontier_updated") return "event·frontier";
    if (evType === "run.directive_added") return "event·steer";
    if (evType === "run.handoff_recorded") return "event·handoff";
    if (evType.startsWith("teacher.")) return "event·teacher";
    if (evType.startsWith("research.")) return "event·research";
  }
  const base = SOURCE_SHORT_LABEL[entry.source] ?? entry.source;
  if (entry.source === "attempt_log" || entry.source === "prepare_log") {
    return `${base}·${entry.stream}`;
  }
  if (entry.source === "system_log" && entry.stream === "audit") {
    return "system·audit";
  }
  return base;
}

export function entryTone(entry: Api.LogEntry): M.Tone {
  const httpStatus = entryHttpStatus(entry);
  if (
    entry.stream === "stderr" ||
    entry.level === "error" ||
    (httpStatus !== null && httpStatus >= 500)
  ) {
    return "wrong";
  }
  if (entry.level === "warn" || httpStatus === 429) {
    return "needs";
  }
  const evType = entryDomainEventType(entry);
  if (
    evType === "teacher.timed_out" ||
    evType === "idea.released" ||
    evType === "research.question_proposed"
  ) {
    return "needs";
  }
  if (
    evType === "run.frontier_updated" ||
    evType === "run.handoff_recorded" ||
    evType === "idea.completed" ||
    evType === "research.grade_updated"
  ) {
    return "good";
  }
  if (
    evType === "idea.enqueued" ||
    evType === "idea.claimed" ||
    evType === "run.directive_added" ||
    evType === "teacher.triggered" ||
    evType === "research.wrap_up_requested"
  ) {
    return "working";
  }
  if (
    (entry.source === "llm_request" &&
      httpStatus !== null &&
      httpStatus >= 200 &&
      httpStatus < 300) ||
    entry.outcome === "improve" ||
    entry.outcome === "pass" ||
    entry.outcome === "promoted" ||
    entry.outcome === "ok"
  ) {
    return "good";
  }
  if (entry.source === "agent_trace" || entry.source === "llm_request") {
    return "working";
  }
  return "none";
}

function formatJsonValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

interface ParsedPromptMessage {
  readonly role: string;
  readonly meta?: string;
  readonly text: string;
}

interface ParsedToolCall {
  readonly name: string;
  readonly args: string;
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string") {
          parts.push(rec.text);
        } else if (rec.type === "tool_use" || rec.type === "tool_call") {
          const name = typeof rec.name === "string" ? rec.name : "tool";
          parts.push(`[tool_use:${name}] ${formatJsonValue(rec.input ?? rec.arguments ?? {})}`);
        } else if (rec.type === "tool_result") {
          parts.push(`[tool_result] ${extractContentText(rec.content)}`);
        } else {
          parts.push(formatJsonValue(rec));
        }
      }
    }
    return parts.join("\n");
  }
  return formatJsonValue(content);
}

function extractRequestMessages(body: Record<string, unknown> | null): {
  systemText: string | null;
  messages: readonly ParsedPromptMessage[];
} {
  if (!body) return { systemText: null, messages: [] };
  const rawSystem = body.system ?? body.systemSummary ?? body.instructions;
  const systemText = rawSystem ? extractContentText(rawSystem).trim() || null : null;
  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  const messages: ParsedPromptMessage[] = [];
  for (const item of rawMsgs) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const role = typeof rec.role === "string" && rec.role ? rec.role : "message";
    const meta =
      typeof rec.meta === "string"
        ? rec.meta
        : typeof rec.name === "string"
          ? rec.name
          : typeof rec.tool_call_id === "string"
            ? rec.tool_call_id
            : undefined;
    const text = extractContentText(rec.content ?? rec.text ?? "").trim();
    messages.push({ role, ...(meta ? { meta } : {}), text: text || "(empty)" });
  }
  return { systemText, messages };
}

function extractResponseSections(detail: Api.LlmRequestDetail): {
  text: string | null;
  reasoning: string | null;
  toolCalls: readonly ParsedToolCall[];
  errorText: string | null;
} {
  const body = detail.responseBody;
  const toolCalls: ParsedToolCall[] = [];
  const rawTools = body && Array.isArray(body.toolCalls) ? body.toolCalls : [];
  for (const tc of rawTools) {
    if (!tc || typeof tc !== "object") continue;
    const rec = tc as Record<string, unknown>;
    const fn =
      rec.function && typeof rec.function === "object"
        ? (rec.function as Record<string, unknown>)
        : null;
    const name =
      typeof rec.name === "string"
        ? rec.name
        : typeof fn?.name === "string"
          ? fn.name
          : "tool_call";
    const rawArgs = rec.args ?? rec.arguments ?? rec.input ?? fn?.arguments ?? "";
    const args = typeof rawArgs === "string" ? rawArgs : formatJsonValue(rawArgs);
    toolCalls.push({ name, args });
  }
  const textRaw = body?.text ?? body?.assistantResponse ?? body?.content;
  const text = textRaw ? extractContentText(textRaw).trim() || null : null;
  const reasoningRaw = body?.reasoning ?? body?.reasoningContent;
  const reasoning =
    typeof reasoningRaw === "string" && reasoningRaw.trim() ? reasoningRaw.trim() : null;
  const errorRaw = body?.error ?? detail.errorMessage;
  const errorText = errorRaw ? extractContentText(errorRaw).trim() || null : null;
  return { text, reasoning, toolCalls, errorText };
}

export function resolveInspectorTab(isLlm: boolean, rawTab: InspectorTabId): InspectorTabId {
  if (rawTab === "fields" || rawTab === "json") return rawTab;
  return isLlm ? "prompt_response" : "context";
}

export function shouldLoadInspectorContext(opts: {
  inspectorOpen: boolean;
  selectedEntry: Api.LogEntry | null;
  selectedRequestId: string | null;
  rawInspectorTab: InspectorTabId;
}): boolean {
  if (!opts.inspectorOpen || opts.selectedRequestId || !opts.selectedEntry) return false;
  return resolveInspectorTab(false, opts.rawInspectorTab) === "context";
}

export function LlmPromptResponsePanel({
  entry,
  detailEntry,
  onRetry,
}: {
  entry: Api.LogEntry;
  detailEntry: LlmDetailCacheEntry | undefined;
  onRetry?: () => void;
}) {
  const [copiedResp, setCopiedResp] = useState(false);

  if (detailEntry?.loading || (!detailEntry && Boolean(entry.requestId))) {
    return <M.Loading what="Loading scrubbed LLM prompt & response" />;
  }
  if (detailEntry?.error) {
    return (
      <M.Callout
        tone="wrong"
        title="Failed to load LLM request details"
        action={
          onRetry ? (
            <P.Button variant="outline" size="xs" onClick={onRetry}>
              Retry
            </P.Button>
          ) : undefined
        }
      >
        {detailEntry.error}
      </M.Callout>
    );
  }
  const detail = detailEntry?.data;
  if (!detail) {
    return (
      <M.Nothing>
        Select an LLM request row with a requestId to inspect its scrubbed prompt and response.
      </M.Nothing>
    );
  }

  const statusTone: M.Tone =
    detail.httpStatus !== null && detail.httpStatus >= 200 && detail.httpStatus < 300
      ? "good"
      : detail.httpStatus === 429
        ? "needs"
        : "wrong";
  const statusText =
    detail.httpStatus === null
      ? "Network / Abort error"
      : detail.httpStatus >= 200 && detail.httpStatus < 300
        ? `${detail.httpStatus} OK`
        : detail.httpStatus === 429
          ? `429 Rate Limited${detail.retryAttempt > 0 ? ` (retry #${detail.retryAttempt})` : ""}`
          : `HTTP ${detail.httpStatus}${detail.retryAttempt > 0 ? ` (retry #${detail.retryAttempt})` : ""}`;

  const isTruncated = detail.requestTruncated || detail.responseTruncated;
  const scrubNotice =
    detail.payloadMode === "metadata_only"
      ? "Authorization & API keys stripped before storage · Payload capture set to metadata_only"
      : isTruncated
        ? `Authorization & API keys stripped before storage · Truncated at ${formatCompactBytes(Api.DEFAULT_LLM_PAYLOAD_BYTES)}`
        : "Authorization & API keys stripped before storage";

  const { systemText, messages } = extractRequestMessages(detail.requestBody);
  const { text, reasoning, toolCalls, errorText } = extractResponseSections(detail);
  const responseDisplay = text ?? errorText ?? "—";
  const isErrorResponse =
    detail.httpStatus === null || detail.httpStatus < 200 || detail.httpStatus >= 300;

  const handleCopyResponse = () => {
    void M.copyText(responseDisplay).then((ok) => {
      if (!ok) return;
      setCopiedResp(true);
      setTimeout(() => setCopiedResp(false), 1800);
    });
  };

  return (
    <div data-testid="llm-prompt-response-panel" className="flex min-w-0 flex-col gap-4">
      <M.Callout
        tone={isTruncated ? "needs" : "neutral"}
        data-testid="llm-scrub-notice"
        className="px-3 py-2"
      >
        <span className="text-xs break-words">{scrubNotice}</span>
      </M.Callout>

      <div className="min-w-0 border-b pb-3.5 text-xs">
        <M.Facts
          facts={[
            {
              label: "Model",
              value: (
                <span className="block min-w-0 font-mono font-semibold break-words [overflow-wrap:anywhere] text-foreground">
                  {detail.modelId}
                </span>
              ),
            },
            {
              label: "Provider",
              value: (
                <span className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-1 font-mono break-words [overflow-wrap:anywhere] text-foreground">
                  <span className="break-words [overflow-wrap:anywhere]">{detail.providerId}</span>
                  <span className="text-quiet break-words [overflow-wrap:anywhere]">
                    ({detail.apiShape})
                  </span>
                </span>
              ),
            },
            {
              label: "TTFT",
              value: (
                <span className="font-mono tabular-nums">
                  {detail.ttftMs !== null ? `${fmtNum(detail.ttftMs)} ms` : "—"}
                </span>
              ),
            },
            {
              label: "Latency",
              value: <span className="font-mono tabular-nums">{fmtNum(detail.durationMs)} ms</span>,
            },
            ...(detail.serverCompletionMs && detail.serverCompletionMs > 0 && detail.tokensOut > 0
              ? [
                  {
                    label: "Server speed",
                    value: (
                      <span className="font-mono tabular-nums">
                        {fmtNum(Math.round(detail.tokensOut / (detail.serverCompletionMs / 1000)))}{" "}
                        tok/s ({fmtNum(Math.round(detail.serverCompletionMs))} ms)
                      </span>
                    ),
                  },
                ]
              : []),
            {
              label: "Tokens",
              value: (
                <span className="font-mono break-words tabular-nums">
                  {fmtNum(detail.tokensIn)} in / {fmtNum(detail.tokensOut)} out /{" "}
                  {fmtNum(detail.cacheReadTokens)} cache read
                </span>
              ),
            },
            {
              label: "Est. cost",
              value: <span className="font-mono tabular-nums">{fmtCost(detail.costUsd)}</span>,
            },
            {
              label: "HTTP status",
              value: <M.Status tone={statusTone}>{statusText}</M.Status>,
            },
            {
              label: "Run",
              value: (
                <span className="block min-w-0 font-mono break-words [overflow-wrap:anywhere]">
                  {detail.runId || entry.runId || "—"}
                </span>
              ),
            },
            {
              label: "Attempt",
              value: detail.attemptId ? (
                <M.CopyId id={detail.attemptId} label="attempt ID" />
              ) : (
                <span className="font-mono text-quiet">—</span>
              ),
            },
            {
              label: "Lane",
              value: (
                <span className="block min-w-0 font-mono break-words [overflow-wrap:anywhere]">
                  {detail.laneId || "—"} · {detail.role}
                </span>
              ),
            },
          ]}
        />
      </div>

      {/* System & Messages — single flat hairline container (no box inside a box) */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-foreground">
          <span>System &amp; Messages</span>
          <span className="font-mono font-normal text-quiet tabular-nums">
            {formatCompactBytes(detail.requestBytes)}
            {detail.requestTruncated ? " · truncated" : ""}
          </span>
        </div>
        {detail.payloadMode === "metadata_only" ? (
          <p className="text-xs text-quiet">
            Request payload omitted (<code>captureLlmPayloads: metadata_only</code>).
          </p>
        ) : !systemText && messages.length === 0 ? (
          <p className="text-xs text-quiet">No request messages recorded.</p>
        ) : (
          <div className="divide-y overflow-hidden rounded-md border bg-background">
            {systemText && (
              <div className="bg-sidebar/40 px-3 py-2">
                <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wide text-quiet">
                  system
                </div>
                <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-soft">
                  {systemText}
                </pre>
              </div>
            )}
            {messages.map((msg, idx) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: ordered prompt message list
                key={`${msg.role}-${idx}`}
                className="px-3 py-2"
              >
                <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px]">
                  <span className="font-semibold uppercase tracking-wide text-quiet">
                    {msg.role}
                  </span>
                  {msg.meta && <span className="truncate text-quiet">{msg.meta}</span>}
                </div>
                <pre className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
                  {msg.text}
                </pre>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Tool Calls */}
      <section className="flex flex-col gap-2 border-t pt-3.5">
        <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-foreground">
          <span>Tool Calls ({toolCalls.length})</span>
          <span className="font-mono font-normal text-quiet">{detail.stopReason || "—"}</span>
        </div>
        {toolCalls.length === 0 ? (
          <span className="font-mono text-[11px] text-quiet">
            None ({detail.stopReason || "end_turn"})
          </span>
        ) : (
          <div className="divide-y overflow-hidden rounded-md border bg-background font-mono text-[11px]">
            {toolCalls.map((tc, idx) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: ordered tool call emissions
                key={`${tc.name}-${idx}`}
                className="px-3 py-2"
              >
                <div className="mb-1 font-semibold text-brand-accent">{tc.name}</div>
                <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-soft">
                  {tc.args || "{}"}
                </pre>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Optional Reasoning */}
      {reasoning && (
        <section className="flex flex-col gap-2 border-t pt-3.5">
          <div className="text-[11.5px] font-semibold text-foreground">Reasoning</div>
          <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-sidebar/40 px-3 py-2 font-mono text-[11px] leading-relaxed text-soft">
            {reasoning}
          </pre>
        </section>
      )}

      {/* Assistant Response / Provider Error */}
      <section className="flex flex-col gap-2 border-t pt-3.5">
        <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-foreground">
          <span>{isErrorResponse ? "Provider Error Body" : "Assistant Response"}</span>
          <div className="flex items-center gap-2">
            <span className="font-mono font-normal text-quiet tabular-nums">
              {formatCompactBytes(detail.responseBytes)}
              {detail.responseTruncated ? " · truncated" : ""}
            </span>
            <P.Button variant="outline" size="xs" onClick={handleCopyResponse}>
              {copiedResp ? (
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
          </div>
        </div>
        <pre
          className={`m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-sidebar/40 px-3 py-2 font-mono text-[11px] leading-relaxed ${
            isErrorResponse ? "text-wrong" : "text-foreground"
          }`}
        >
          {responseDisplay}
        </pre>
      </section>
    </div>
  );
}

export function LogContextPanel({
  entry,
  contextEntry,
  onSelectEntry,
  onRetry,
}: {
  entry: Api.LogEntry;
  contextEntry: LogContextCacheEntry | undefined;
  onSelectEntry?: (id: string) => void;
  onRetry?: () => void;
}) {
  const [copiedCtx, setCopiedCtx] = useState(false);

  if (!contextEntry || contextEntry.loading) {
    return <M.Loading what="Loading surrounding context (±20)" />;
  }
  if (contextEntry?.error) {
    return (
      <M.Callout
        tone="wrong"
        title="Failed to load surrounding context"
        action={
          onRetry ? (
            <P.Button variant="outline" size="xs" onClick={onRetry}>
              Retry
            </P.Button>
          ) : undefined
        }
      >
        {contextEntry.error}
      </M.Callout>
    );
  }
  const ctx = contextEntry?.data;
  const lines = ctx?.lines ?? [];

  const plainText = lines
    .map((line) => `[${fmtHMSms(line.atMs)}] [${line.stream}] ${line.message}`)
    .join("\n");

  const handleCopy = () => {
    if (!plainText) return;
    void M.copyText(plainText).then((ok) => {
      if (!ok) return;
      setCopiedCtx(true);
      setTimeout(() => setCopiedCtx(false), 1800);
    });
  };

  const handleDownload = () => {
    if (!plainText) return;
    const blob = new Blob([`${plainText}\n`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `thermite-context-${entry.jobId ?? entry.id.replace(/[^a-zA-Z0-9._-]/g, "_")}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div data-testid="log-context-panel" className="flex flex-col gap-3">
      {ctx?.truncated && (
        <M.Callout tone="needs" data-testid="log-context-truncated" className="px-3 py-2">
          <span className="text-xs">
            Stream truncated ({formatCompactBytes(ctx.droppedBytes)} omitted under per-job head+tail
            cap)
          </span>
        </M.Callout>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2 text-[11.5px]">
          <span className="min-w-0 truncate font-mono font-semibold text-foreground">
            Context (±20) · {entry.jobId || ctx?.streamId || entry.source}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <P.Button
              variant="outline"
              size="xs"
              onClick={handleCopy}
              disabled={lines.length === 0}
            >
              {copiedCtx ? (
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
            <P.Button
              variant="outline"
              size="xs"
              onClick={handleDownload}
              disabled={lines.length === 0}
            >
              <DownloadIcon className="size-3" aria-hidden="true" />
              Log
            </P.Button>
          </div>
        </div>

        {lines.length === 0 ? (
          <div className="text-xs text-quiet">No surrounding lines available for this entry.</div>
        ) : (
          <div className="max-h-[420px] divide-y overflow-auto rounded-md border bg-background font-mono text-[11px]">
            {lines.map((line) => {
              const isErr = line.stream === "stderr" || line.level === "error";
              const isWarn = !isErr && line.level === "warn";
              const isSynthetic = line.meta?.synthetic === "truncation_marker";
              return (
                <button
                  key={line.id}
                  type="button"
                  aria-current={line.isTarget ? "true" : undefined}
                  onClick={() => onSelectEntry?.(line.id)}
                  className={`flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                    line.isTarget
                      ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                      : isSynthetic
                        ? "bg-needs-card text-needs"
                        : "hover:bg-muted/40"
                  }`}
                >
                  <span className="w-14 shrink-0 text-quiet tabular-nums">{fmtHMS(line.atMs)}</span>
                  <span
                    className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${
                      isErr
                        ? "text-wrong"
                        : isWarn
                          ? "text-needs"
                          : line.isTarget
                            ? "font-semibold text-foreground"
                            : "text-soft"
                    }`}
                  >
                    {line.message}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

interface FacetGroupDef {
  readonly id: string;
  readonly label: string;
  readonly items: readonly {
    readonly key: string;
    readonly value: string;
    readonly display: string;
    readonly sublabel?: string;
    readonly count: number;
    readonly tone: M.Tone;
  }[];
}

export function buildFacetGroups(
  facets: Api.LogsFacetsResult["facets"] | null,
  runsById: ReadonlyMap<string, Api.RunSummary>,
  machinesById: ReadonlyMap<string, Api.MachineSummary>,
  scoped: boolean,
  attemptRunById?: ReadonlyMap<string, string>,
): readonly FacetGroupDef[] {
  const f = facets ?? {
    source: [],
    stream: [],
    level: [],
    runId: [],
    attemptId: [],
    modelId: [],
    providerId: [],
    stepId: [],
    machineId: [],
    outcome: [],
  };

  const streamLevelItems = [
    ...f.stream
      .filter((b) => !(scoped && b.value === "audit"))
      .map((b) => ({
        key: "stream",
        value: b.value,
        display: `stream:${b.value}`,
        count: b.count,
        tone: (b.value === "stderr" ? "wrong" : b.value === "llm" ? "working" : "none") as M.Tone,
      })),
    ...f.level.map((b) => ({
      key: "level",
      value: b.value,
      display: `level:${b.value}`,
      count: b.count,
      tone: (b.value === "error" ? "wrong" : b.value === "warn" ? "needs" : "none") as M.Tone,
    })),
  ];

  return [
    {
      id: "source",
      label: "Source",
      items: f.source
        .filter((b) => !(scoped && b.value === "system_log"))
        .map((b) => ({
          key: "source",
          value: b.value,
          display: SOURCE_FULL_LABEL[b.value as Api.LogSource] ?? b.label ?? b.value,
          count: b.count,
          tone: b.value === "llm_request" ? "working" : "none",
        })),
    },
    {
      id: "stream_level",
      label: "Stream / Level",
      items: streamLevelItems,
    },
    {
      id: "run",
      label: "Run",
      items: f.runId.map((b) => {
        const run = runsById.get(b.value);
        return {
          key: "run",
          value: b.value,
          display: run?.campaignName ? `${run.campaignName}` : b.label || b.value,
          count: b.count,
          tone: "working",
        };
      }),
    },
    {
      id: "attempt",
      label: "Attempt",
      items: f.attemptId.map((b) => {
        const runContext =
          attemptRunById?.get(b.value) ?? (b.label && b.label !== b.value ? b.label : undefined);
        const formatted = formatAttemptFacetLabel(b.value, runContext);
        return {
          key: "attempt",
          value: b.value,
          display: formatted.display,
          ...(formatted.sublabel ? { sublabel: formatted.sublabel } : {}),
          count: b.count,
          tone: "none",
        };
      }),
    },
    {
      id: "model",
      label: "Model",
      items: f.modelId.map((b) => ({
        key: "model",
        value: b.value,
        display: b.label || b.value,
        count: b.count,
        tone: "none",
      })),
    },
    {
      id: "provider",
      label: "Provider",
      items: f.providerId.map((b) => ({
        key: "provider",
        value: b.value,
        display: b.label || b.value,
        count: b.count,
        tone: "none",
      })),
    },
    {
      id: "step",
      label: "Step",
      items: f.stepId.map((b) => ({
        key: "step",
        value: b.value,
        display: b.label || b.value,
        count: b.count,
        tone: "none",
      })),
    },
    {
      id: "machine",
      label: "Machine",
      items: f.machineId.map((b) => {
        const m = machinesById.get(b.value);
        return {
          key: "machine",
          value: b.value,
          display: m?.name || b.label || b.value,
          count: b.count,
          tone: "none",
        };
      }),
    },
    {
      id: "outcome",
      label: "Outcome",
      items: f.outcome.map((b) => ({
        key: "outcome",
        value: b.value,
        display: b.label || b.value,
        count: b.count,
        tone:
          b.value === "fail" || b.value === "invalid" || b.value === "error"
            ? "wrong"
            : b.value === "improve" || b.value === "pass" || b.value === "ok"
              ? "good"
              : b.value === "timeout" || b.value === "regress"
                ? "needs"
                : "none",
      })),
    },
  ];
}

export function FacetRailContent({
  groups,
  chips,
  collapsed,
  onToggleGroup,
  onToggleChip,
  onClearChips,
}: {
  groups: readonly FacetGroupDef[];
  chips: readonly FilterChip[];
  collapsed: Readonly<Record<string, boolean>>;
  onToggleGroup: (id: string) => void;
  onToggleChip: (key: string, value: string, exclude: boolean) => void;
  onClearChips: () => void;
}) {
  return (
    <div data-testid="explorer-facet-rail" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-wide text-quiet uppercase">Facets</span>
        {chips.length > 0 && (
          <button
            type="button"
            onClick={onClearChips}
            className="text-[11px] font-medium text-brand-accent hover:underline"
          >
            Clear ({chips.length})
          </button>
        )}
      </div>

      {groups.map((group) => {
        const isCollapsed = Boolean(collapsed[group.id]);
        const maxCount = Math.max(1, ...group.items.map((x) => x.count));
        return (
          <div
            key={group.id}
            data-testid={`facet-group-${group.id}`}
            className="flex flex-col gap-1"
          >
            <button
              type="button"
              aria-expanded={!isCollapsed}
              onClick={() => onToggleGroup(group.id)}
              className="flex items-center justify-between gap-1 rounded-sm py-0.5 text-left text-xs font-semibold text-foreground outline-none hover:text-brand-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{group.label}</span>
              <span className="flex items-center gap-1 text-quiet">
                <span className="font-mono text-[10.5px] font-normal tabular-nums">
                  {group.items.length}
                </span>
                {isCollapsed ? (
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                )}
              </span>
            </button>

            {!isCollapsed &&
              (group.items.length === 0 ? (
                <div className="px-1 py-0.5 text-[11px] text-quiet">No values in window</div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {group.items.map((item) => {
                    const included = chips.some(
                      (c) =>
                        c.key === item.key &&
                        c.value.toLowerCase() === item.value.toLowerCase() &&
                        !c.exclude,
                    );
                    const excluded = chips.some(
                      (c) =>
                        c.key === item.key &&
                        c.value.toLowerCase() === item.value.toLowerCase() &&
                        c.exclude,
                    );
                    const pct = Math.max(8, Math.round((item.count / maxCount) * 100));
                    const barCls =
                      item.tone === "wrong"
                        ? "bg-wrong"
                        : item.tone === "needs"
                          ? "bg-needs"
                          : item.tone === "good"
                            ? "bg-good"
                            : item.tone === "working"
                              ? "bg-working"
                              : "bg-idle-bar";
                    return (
                      <div
                        key={`${item.key}:${item.value}`}
                        className="group flex items-center gap-1"
                      >
                        <button
                          type="button"
                          aria-pressed={included}
                          title={`${item.key}:${item.value}${item.sublabel ? ` · ${item.sublabel}` : ""} (${item.count})`}
                          onClick={() => onToggleChip(item.key, item.value, false)}
                          className={`flex min-w-0 flex-1 flex-col gap-1 rounded-sm px-1.5 py-1 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            included
                              ? "bg-muted/70 text-foreground"
                              : excluded
                                ? "bg-wrong-tint/40 text-wrong line-through"
                                : "text-soft hover:bg-muted/50 hover:text-foreground"
                          }`}
                        >
                          <span className="flex w-full min-w-0 items-center gap-1.5 text-[11.5px]">
                            <span
                              aria-hidden="true"
                              className={`inline-flex size-3.5 shrink-0 items-center justify-center rounded-xs border ${
                                included
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-input bg-background"
                              }`}
                            >
                              {included && <CheckIcon className="size-2.5" />}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                              {item.display}
                            </span>
                            <span className="shrink-0 font-mono text-[10.5px] text-quiet tabular-nums">
                              {item.count}
                            </span>
                          </span>
                          {item.sublabel && (
                            <span className="truncate pl-5 text-[10px] text-quiet">
                              {item.sublabel}
                            </span>
                          )}
                          <span className="block h-1 w-full overflow-hidden rounded-xs bg-muted">
                            <span
                              className={`block h-full rounded-xs ${barCls}`}
                              style={{ width: `${pct}%` }}
                            />
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Exclude ${item.key}:${item.value}`}
                          title={`Exclude -${item.key}:${item.value}`}
                          onClick={() => onToggleChip(item.key, item.value, true)}
                          className={`inline-flex size-6 shrink-0 items-center justify-center rounded-xs font-mono text-xs transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring ${
                            excluded
                              ? "bg-wrong-tint text-wrong opacity-100"
                              : "text-quiet opacity-0 group-hover:opacity-100 hover:bg-wrong-tint hover:text-wrong"
                          }`}
                        >
                          -
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))}
          </div>
        );
      })}
    </div>
  );
}

export const EXPLORER_WIDE_BREAKPOINT_PX = 1440;

export function shouldAutoCollapseExplorerFacets(
  viewportWidth: number,
  inspectorOpen: boolean,
): boolean {
  return inspectorOpen && viewportWidth < EXPLORER_WIDE_BREAKPOINT_PX;
}

function buildEntryFields(entry: Api.LogEntry): readonly { key: string; value: string }[] {
  const fields: { key: string; value: string }[] = [
    { key: "source", value: entry.source },
    { key: "stream", value: entry.stream },
    { key: "level", value: entry.level },
  ];
  if (entry.runId) fields.push({ key: "run", value: entry.runId });
  if (entry.campaignId) fields.push({ key: "campaign", value: entry.campaignId });
  if (entry.attemptId) fields.push({ key: "attempt", value: entry.attemptId });
  if (entry.jobId) fields.push({ key: "job", value: entry.jobId });
  if (entry.stepId) fields.push({ key: "step", value: entry.stepId });
  if (entry.modelId) fields.push({ key: "model", value: entry.modelId });
  if (entry.providerId) fields.push({ key: "provider", value: entry.providerId });
  if (entry.requestId) fields.push({ key: "request", value: entry.requestId });
  if (entry.machineId) fields.push({ key: "machine", value: entry.machineId });
  if (entry.laneId) fields.push({ key: "lane", value: entry.laneId });
  if (entry.outcome) fields.push({ key: "outcome", value: entry.outcome });
  if (entry.meta) {
    for (const [k, v] of Object.entries(entry.meta)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        fields.push({ key: k, value: String(v) });
      }
    }
  }
  return fields;
}

export interface ExplorerStreamTableProps {
  entries: readonly Api.LogEntry[];
  selectedId: string | null;
  density: Density;
  runsById: ReadonlyMap<string, Api.RunSummary>;
  machinesById: ReadonlyMap<string, Api.MachineSummary>;
  onSelect: (entry: Api.LogEntry) => void;
  onKeyDownRow?: (e: ReactKeyboardEvent<HTMLElement>, idx: number) => void;
  scrollable?: boolean;
  footer?: ReactNode;
}

const ExplorerStreamTableInner = memo(function ExplorerStreamTableInner({
  entries,
  selectedId,
  density,
  runsById,
  machinesById,
  onSelect,
  onKeyDownRow,
  scrollable = false,
  footer,
}: ExplorerStreamTableProps) {
  const isMobileViewport = useIsMobile();
  const [isWide, setIsWide] = useState<boolean>(() =>
    typeof window === "undefined" ? true : !isMobileViewport,
  );
  const measureElRef = useRef<HTMLDivElement | null>(null);
  const shouldVirtualize = scrollable && entries.length > 60;
  const itemHeight = isWide ? (density === "detailed" ? 48 : 30) : 72;
  const virt = M.useVirtualList(measureElRef, {
    count: entries.length,
    estimateSize: itemHeight,
    overscan: 12,
    enabled: shouldVirtualize,
  });

  useEffect(() => {
    const el = measureElRef.current;
    if (!el) return;
    const syncWidth = (w: number) => {
      if (w > 0) setIsWide(w >= 580);
    };
    syncWidth(el.clientWidth);
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver((obsEntries) => {
      const w = obsEntries[0]?.contentRect.width ?? el.clientWidth;
      syncWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const visibleEntries = shouldVirtualize
    ? entries.slice(virt.startIndex, virt.endIndex + 1)
    : entries;
  const indexOffset = shouldVirtualize ? virt.startIndex : 0;

  return (
    <div
      ref={measureElRef}
      onScroll={shouldVirtualize ? virt.onScroll : undefined}
      className={scrollable ? "min-h-0 flex-1 overflow-y-auto" : undefined}
    >
      {isWide ? (
        <table
          data-testid="explorer-stream-table"
          aria-label="Unified log, trace, and event stream"
          className="w-full table-fixed border-collapse text-left text-xs"
        >
          <colgroup>
            <col className="w-[76px]" />
            <col className="w-[132px]" />
            <col className="w-[152px]" />
            <col />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b bg-surface-header text-[11px] font-semibold text-quiet">
            <tr>
              <th scope="col" className="px-3 py-2">
                Time
              </th>
              <th scope="col" className="px-2 py-2">
                Source
              </th>
              <th scope="col" className="px-2 py-2">
                Scope / Step
              </th>
              <th scope="col" className="px-3 py-2">
                Message
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {shouldVirtualize && virt.offsetTop > 0 && (
              <tr>
                <td colSpan={4} style={{ height: `${virt.offsetTop}px`, padding: 0, border: 0 }} />
              </tr>
            )}
            {visibleEntries.map((entry, localIdx) => {
              const idx = indexOffset + localIdx;
              const isSelected = selectedId === entry.id;
              const tone = entryTone(entry);
              const isErr = tone === "wrong";
              const isWarn = tone === "needs";
              const srcText = formatSourceStream(entry);
              const displayMsg = formatExplorerEntryMessage(entry);
              const runName = entry.runId ? runsById.get(entry.runId)?.campaignName : undefined;
              const machineName = entry.machineId
                ? machinesById.get(entry.machineId)?.name
                : undefined;
              const scopePrimary =
                entry.source === "llm_request" && entry.modelId
                  ? entry.modelId
                  : entry.attemptId
                    ? shortId(entry.attemptId)
                    : runName || entry.runId || "system";
              const scopeStep =
                entry.source === "llm_request"
                  ? entry.attemptId
                    ? `·${shortId(entry.attemptId)}`
                    : ""
                  : entry.stepId
                    ? `·${entry.stepId}`
                    : "";

              return (
                <tr
                  key={entry.id}
                  data-testid={`log-row-${entry.id}`}
                  aria-selected={isSelected}
                  tabIndex={0}
                  onMouseDown={(e) => {
                    if (e.button === 0) e.preventDefault();
                  }}
                  onClick={() => onSelect(entry)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(entry);
                    } else {
                      onKeyDownRow?.(e, idx);
                    }
                  }}
                  className={`cursor-pointer transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                    isSelected ? "bg-muted/60" : "hover:bg-muted/40"
                  }`}
                >
                  <td
                    title={fmtHMSms(entry.atMs)}
                    className={`px-3 py-1.5 align-top font-mono text-[11px] whitespace-nowrap text-quiet tabular-nums ${
                      isSelected ? "shadow-[inset_2px_0_0_var(--brand-accent)]" : ""
                    }`}
                  >
                    {fmtHMS(entry.atMs)}
                  </td>
                  <td
                    title={srcText}
                    className="truncate px-2 py-1.5 align-top font-mono text-[11px] whitespace-nowrap"
                  >
                    <span
                      className={`inline-flex items-center gap-1.5 font-semibold ${
                        tone === "none" ? "text-soft" : M.toneText[tone]
                      }`}
                    >
                      <M.Dot tone={tone} className="size-1.5" />
                      <span className="truncate">{srcText}</span>
                    </span>
                  </td>
                  <td
                    title={`${scopePrimary}${scopeStep}`}
                    className="truncate px-2 py-1.5 align-top font-mono text-[11px] whitespace-nowrap"
                  >
                    <span className="font-semibold text-foreground">{scopePrimary}</span>
                    {scopeStep && <span className="text-quiet">{scopeStep}</span>}
                  </td>
                  <td className="min-w-0 px-3 py-1.5 align-top">
                    <div
                      title={displayMsg}
                      className={`truncate font-mono text-[11.5px] ${
                        isErr ? "text-wrong" : isWarn ? "text-needs" : "text-foreground"
                      }`}
                    >
                      {displayMsg}
                    </div>
                    {density === "detailed" && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-quiet">
                        <span>seq:#{entry.seq}</span>
                        {entry.runId && <span>run:{entry.runId}</span>}
                        {entry.jobId && <span>job:{entry.jobId}</span>}
                        {entry.providerId && <span>provider:{entry.providerId}</span>}
                        {(machineName || entry.machineId) && (
                          <span>machine:{machineName || entry.machineId}</span>
                        )}
                        {entry.laneId && <span>lane:{entry.laneId}</span>}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
            {shouldVirtualize && virt.offsetBottom > 0 && (
              <tr>
                <td
                  colSpan={4}
                  style={{ height: `${virt.offsetBottom}px`, padding: 0, border: 0 }}
                />
              </tr>
            )}
          </tbody>
        </table>
      ) : (
        <div data-testid="explorer-stream-table" className="divide-y">
          {shouldVirtualize && virt.offsetTop > 0 && (
            <div aria-hidden="true" style={{ height: `${virt.offsetTop}px` }} />
          )}
          {visibleEntries.map((entry, localIdx) => {
            const idx = indexOffset + localIdx;
            const isSelected = selectedId === entry.id;
            const tone = entryTone(entry);
            const isErr = tone === "wrong";
            const isWarn = tone === "needs";
            const srcText = formatSourceStream(entry);
            const displayMsg = formatExplorerEntryMessage(entry);
            return (
              <button
                key={entry.id}
                type="button"
                data-testid={`log-row-${entry.id}`}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => onSelect(entry)}
                onKeyDown={(e) => onKeyDownRow?.(e, idx)}
                className={`flex w-full min-w-0 flex-col gap-1 px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                  isSelected
                    ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                    : "hover:bg-muted/40"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2 font-mono text-[11px]">
                  <span
                    className={`inline-flex min-w-0 items-center gap-1.5 font-semibold ${
                      tone === "none" ? "text-soft" : M.toneText[tone]
                    }`}
                  >
                    <M.Dot tone={tone} className="size-1.5" />
                    <span className="truncate">{srcText}</span>
                  </span>
                  <span className="shrink-0 text-quiet tabular-nums">{fmtHMS(entry.atMs)}</span>
                </div>
                <div className="truncate font-mono text-[10.5px] text-quiet">
                  {entry.modelId ||
                    (entry.attemptId ? shortId(entry.attemptId) : entry.runId || "system")}
                  {entry.stepId ? ` · ${entry.stepId}` : ""}
                </div>
                <div
                  className={`line-clamp-2 break-words font-mono text-xs ${
                    isErr ? "text-wrong" : isWarn ? "text-needs" : "text-foreground"
                  }`}
                >
                  {displayMsg}
                </div>
              </button>
            );
          })}
          {shouldVirtualize && virt.offsetBottom > 0 && (
            <div aria-hidden="true" style={{ height: `${virt.offsetBottom}px` }} />
          )}
        </div>
      )}
      {footer}
    </div>
  );
});

export function ExplorerStreamTable(props: ExplorerStreamTableProps) {
  return <ExplorerStreamTableInner {...props} />;
}

export interface ExplorerSavedViewItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly querySpec: Api.ExplorerViewQuerySpec;
  readonly builtin: boolean;
  readonly persisted: boolean;
}

const DEFAULT_EXPLORER_VIEW: ExplorerSavedViewItem = {
  id: "default",
  name: "All activity (default)",
  description: "All logs, LLM requests, traces, prepare logs, events, and system entries.",
  querySpec: {},
  builtin: true,
  persisted: false,
};

export const BUILTIN_EXPLORER_VIEWS: readonly ExplorerSavedViewItem[] = [
  DEFAULT_EXPLORER_VIEW,
  {
    id: "builtin-errors-warnings",
    name: "Errors & warnings",
    description: "Error and warning entries across all sources.",
    querySpec: { q: "level:error,warn" },
    builtin: true,
    persisted: false,
  },
  {
    id: "builtin-llm-requests",
    name: "LLM requests & spend",
    description: "All LLM request/response records with token and latency telemetry.",
    querySpec: { sources: ["llm_request"] },
    builtin: true,
    persisted: false,
  },
];

export function mergeExplorerViews(
  persisted: readonly Api.ExplorerView[],
): readonly ExplorerSavedViewItem[] {
  const persistedIds = new Set(persisted.map((v) => v.id));
  const persistedNames = new Set(persisted.map((v) => v.name.trim().toLowerCase()));
  const out: ExplorerSavedViewItem[] = [DEFAULT_EXPLORER_VIEW];
  for (const preset of BUILTIN_EXPLORER_VIEWS.slice(1)) {
    if (persistedIds.has(preset.id) || persistedNames.has(preset.name.trim().toLowerCase())) {
      continue;
    }
    out.push(preset);
  }
  for (const view of persisted) {
    out.push({
      id: view.id,
      name: view.name,
      description: view.description,
      querySpec: view.querySpec,
      builtin: Boolean(view.builtin),
      persisted: true,
    });
  }
  return out;
}

/**
 * Converts current Explorer filter state into a canonical, deduplicated `ExplorerViewQuerySpec`.
 * Structured chips (e.g. `level:error,warn`, `source:llm_request`) are normalized into typed fields
 * so saving a view never duplicates `level:` or other filter keys.
 */
export function explorerStateToViewQuerySpec(opts: {
  sourceTab: SourceTabId;
  chips: readonly FilterChip[];
  queryText: string;
  timeRange: TimeRangeId;
  sortOrder: SortOrder;
}): Api.ExplorerViewQuerySpec {
  const normalized = buildLogsQueryParams({
    sourceTab: opts.sourceTab,
    chips: opts.chips,
    queryText: opts.queryText,
    timeRange: "all",
  });
  const spec: Api.ExplorerViewQuerySpec = {
    ...(normalized.sources?.length ? { sources: normalized.sources } : {}),
    ...(normalized.streams?.length ? { streams: normalized.streams } : {}),
    ...(normalized.levels?.length ? { levels: normalized.levels } : {}),
    ...(normalized.runId ? { runId: normalized.runId } : {}),
    ...(normalized.campaignId ? { campaignId: normalized.campaignId } : {}),
    ...(normalized.attemptId ? { attemptId: normalized.attemptId } : {}),
    ...(normalized.jobId ? { jobId: normalized.jobId } : {}),
    ...(normalized.stepId ? { stepId: normalized.stepId } : {}),
    ...(normalized.machineId ? { machineId: normalized.machineId } : {}),
    ...(normalized.laneId ? { laneId: normalized.laneId } : {}),
    ...(normalized.modelId ? { modelId: normalized.modelId } : {}),
    ...(normalized.providerId ? { providerId: normalized.providerId } : {}),
    ...(normalized.outcome ? { outcome: normalized.outcome } : {}),
    ...(normalized.exclude?.length ? { exclude: normalized.exclude } : {}),
    ...(normalized.q ? { q: normalized.q } : {}),
    ...(opts.timeRange !== "all" && opts.timeRange !== "custom" ? { window: opts.timeRange } : {}),
    ...(opts.sortOrder === "duration"
      ? { sort: "duration", order: "desc" }
      : { sort: "time", order: opts.sortOrder }),
  };
  return spec;
}

export interface AppliedExplorerViewState {
  readonly sourceTab: SourceTabId;
  readonly chips: FilterChip[];
  readonly queryText: string;
  readonly timeRange: TimeRangeId | null;
  readonly sortOrder: SortOrder | null;
}

/**
 * Projects a saved view's `ExplorerViewQuerySpec` into clean Explorer state, resetting prior
 * source tabs/chips and keeping comma-separated `level:error,warn` without duplicate chips.
 */
export function explorerViewToState(spec: Api.ExplorerViewQuerySpec): AppliedExplorerViewState {
  const sources = new Set<Api.LogSource>(spec.sources ?? []);
  const streams = new Set<Api.LogStream>(spec.streams ?? []);
  const levels = new Set<Api.LogLevel>(spec.levels ?? []);
  const scalar: Record<string, string | undefined> = {
    run: spec.runId,
    campaign: spec.campaignId,
    attempt: spec.attemptId,
    job: spec.jobId,
    step: spec.stepId,
    machine: spec.machineId,
    lane: spec.laneId,
    model: spec.modelId,
    provider: spec.providerId,
    outcome: spec.outcome,
  };
  const excludes: FilterChip[] = [];
  const pushExclude = (key: string, value: string) => {
    const ck = canonicalChipKey(key);
    const v = value.trim();
    if (!ck || !v) return;
    if (!excludes.some((c) => c.key === ck && c.value.toLowerCase() === v.toLowerCase())) {
      excludes.push({ key: ck, value: v, exclude: true });
    }
  };
  for (const rawEx of spec.exclude ?? []) {
    const parsedEx = Api.parseExcludeSpec(rawEx);
    if (parsedEx) pushExclude(parsedEx.key, parsedEx.value);
  }

  let freeText = "";
  if (spec.q?.trim()) {
    const parsedQ = Api.parseLogQuery(spec.q.trim());
    for (const chip of parsedQ.include) {
      if (chip.key === "source") {
        for (const p of chip.value.split(",")) {
          const t = p.trim();
          if (VALID_SOURCES.has(t)) sources.add(t as Api.LogSource);
        }
      } else if (chip.key === "stream") {
        for (const p of chip.value.split(",")) {
          const t = p.trim();
          if (VALID_STREAMS.has(t)) streams.add(t as Api.LogStream);
        }
      } else if (chip.key === "level") {
        for (const lv of Api.parseLevelFilterValues(chip.value)) levels.add(lv);
      } else {
        const ck = canonicalChipKey(chip.key);
        if (ck in scalar) scalar[ck] = chip.value;
      }
    }
    for (const chip of parsedQ.exclude) {
      pushExclude(chip.key, chip.value);
    }
    freeText = [parsedQ.freeText, ...parsedQ.excludedTerms.map((t) => `-${t}`)]
      .filter(Boolean)
      .join(" ");
  }

  let sourceTab: SourceTabId = "all";
  const chips: FilterChip[] = [];
  const srcList = [...sources];
  if (srcList.length === 1 && srcList[0]) {
    sourceTab = srcList[0];
  } else if (srcList.length > 1) {
    chips.push({ key: "source", value: srcList.join(","), exclude: false });
  }
  const streamList = [...streams];
  if (streamList.length > 0) {
    chips.push({ key: "stream", value: streamList.join(","), exclude: false });
  }
  const levelList = [...levels];
  if (levelList.length > 0) {
    chips.push({ key: "level", value: levelList.join(","), exclude: false });
  }
  for (const [k, v] of Object.entries(scalar)) {
    if (v?.trim()) chips.push({ key: k, value: v.trim(), exclude: false });
  }
  chips.push(...excludes);

  const timeRange: TimeRangeId | null = spec.window ? spec.window : null;
  const sortOrder: SortOrder | null =
    spec.sort === "duration" ? "duration" : spec.order ? spec.order : null;

  return {
    sourceTab,
    chips,
    queryText: freeText,
    timeRange,
    sortOrder,
  };
}

export function resolveExportGitRunId(
  filter: Api.LogsFilter,
  selectedRunId: string | undefined,
  entries: readonly Api.LogEntry[],
): string | null {
  if (filter.runId?.trim()) return filter.runId.trim();
  if (selectedRunId?.trim()) return selectedRunId.trim();
  for (const e of entries) {
    if (e.runId?.trim()) return e.runId.trim();
  }
  return null;
}

export function buildExportRequestPayload(opts: {
  format: Api.ExportFormat;
  filter: Api.LogsFilter;
  order: "desc" | "asc";
  includePayloads: boolean;
  maxRows?: number;
}): Api.ExportExplorerLogsInput {
  const { filter } = opts;
  return {
    format: opts.format,
    ...(filter.sources?.length ? { sources: [...filter.sources] } : {}),
    ...(filter.streams?.length ? { streams: [...filter.streams] } : {}),
    ...(filter.levels?.length ? { levels: [...filter.levels] } : {}),
    ...(filter.runId ? { runId: filter.runId } : {}),
    ...(filter.campaignId ? { campaignId: filter.campaignId } : {}),
    ...(filter.attemptId ? { attemptId: filter.attemptId } : {}),
    ...(filter.jobId ? { jobId: filter.jobId } : {}),
    ...(filter.stepId ? { stepId: filter.stepId } : {}),
    ...(filter.machineId ? { machineId: filter.machineId } : {}),
    ...(filter.laneId ? { laneId: filter.laneId } : {}),
    ...(filter.modelId ? { modelId: filter.modelId } : {}),
    ...(filter.providerId ? { providerId: filter.providerId } : {}),
    ...(filter.outcome ? { outcome: filter.outcome } : {}),
    ...(filter.exclude?.length ? { exclude: [...filter.exclude] } : {}),
    ...(filter.q ? { q: filter.q } : {}),
    ...(filter.fromMs !== undefined ? { fromMs: filter.fromMs } : {}),
    ...(filter.toMs !== undefined ? { toMs: filter.toMs } : {}),
    order: opts.order,
    includePayloads: opts.includePayloads,
    ...(opts.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
  };
}

function resolveBrowserControlOrigin(explicitBaseUrl?: string): string {
  const candidate =
    explicitBaseUrl?.trim() ||
    (typeof window !== "undefined" &&
    window.location.origin &&
    window.location.origin !== "null" &&
    /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : "http://127.0.0.1:8800");
  return candidate;
}

export function ExportLogsDialog({
  open,
  onOpenChange,
  entries,
  queryFilter,
  sortOrder = "desc",
  totalMatched,
  selectedRunId,
  baseUrl,
  bulkExportEnabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entries: readonly Api.LogEntry[];
  queryFilter: Api.LogsFilter;
  sortOrder?: SortOrder;
  totalMatched?: number;
  selectedRunId?: string;
  baseUrl?: string;
  bulkExportEnabled?: boolean;
}) {
  const payloadsSwitchId = useId();
  const [format, setFormat] = useState<Api.ExportFormat>("jsonl");
  const [includePayloads, setIncludePayloads] = useState(false);
  const effectiveIncludePayloads = bulkExportEnabled && includePayloads;
  const effectiveRowCap = bulkExportEnabled ? 50_000 : 1_000;
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [exportError, setExportError] = useState("");

  const samplePayload = useMemo(() => {
    const sample = entries.slice(0, 25);
    if (format === "csv") {
      const cols = includePayloads
        ? [
            "id",
            "atMs",
            "source",
            "stream",
            "level",
            "runId",
            "attemptId",
            "requestId",
            "message",
            "gitClonePath",
          ]
        : [
            "id",
            "atMs",
            "source",
            "stream",
            "level",
            "runId",
            "attemptId",
            "message",
            "gitClonePath",
          ];
      const header = Api.formatCsvRow(cols);
      const rows = sample.map((e) => {
        const clonePath = e.runId ? Api.buildPlane1GitClonePath(e.runId) : "";
        return Api.formatCsvRow([
          e.id,
          e.atMs,
          e.source,
          e.stream,
          e.level,
          e.runId ?? "",
          e.attemptId ?? "",
          ...(includePayloads ? [e.requestId ?? ""] : []),
          e.message ?? "",
          clonePath,
        ]);
      });
      return `${header}${rows.join("")}`.trimEnd();
    }
    return sample
      .map((e) =>
        JSON.stringify({
          ...e,
          ...(e.runId ? { gitClonePath: Api.buildPlane1GitClonePath(e.runId) } : {}),
        }),
      )
      .join("\n");
  }, [entries, format, includePayloads]);

  const handleCopy = () => {
    void M.copyText(samplePayload).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  const handleStreamDownload = async () => {
    setExporting(true);
    setExportError("");
    setStatusMessage("");
    try {
      const reqBody = buildExportRequestPayload({
        format,
        filter: queryFilter,
        order: sortOrder === "asc" ? "asc" : "desc",
        includePayloads: effectiveIncludePayloads,
        maxRows: effectiveRowCap,
      });
      const res = await Api.exportExplorerLogs(reqBody);
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const sizeLabel = formatCompactBytes(res.bytesWritten);
      const fmtLabel = format.toUpperCase();
      setStatusMessage(
        res.truncated
          ? `Downloaded ${fmtLabel} export (${sizeLabel}; reached the ${fmtNum(res.maxRows)}-row / ${formatCompactBytes(res.maxBytes)} export cap).`
          : `Downloaded ${fmtLabel} export (${sizeLabel})${includePayloads ? " with scrubbed LLM payloads" : ""}.`,
      );
    } catch (err) {
      setExportError(Api.errMsg(err));
    } finally {
      setExporting(false);
    }
  };

  const gitRunId = resolveExportGitRunId(queryFilter, selectedRunId, entries);
  const plane1CloneCmd = useMemo(() => {
    if (!gitRunId) return null;
    try {
      const url = Api.buildPlane1GitCloneUrl(resolveBrowserControlOrigin(baseUrl), gitRunId);
      return `git clone ${url}`;
    } catch {
      return null;
    }
  }, [baseUrl, gitRunId]);
  const plane1PullCmd = gitRunId ? `thermite pull ${gitRunId}` : null;
  const matchedDisplayCount = totalMatched ?? entries.length;

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Export logs & events"
      description={
        bulkExportEnabled
          ? "Streams matched entries in JSONL or CSV (up to 50,000 rows / 100 MiB, scoped to your current grant)."
          : "Streams matched debugging logs in JSONL or CSV (up to 1,000 rows in Free OSS; bulk 50,000-row + LLM payload export available in Thermite Pro / Enterprise)."
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <M.Segmented
            small
            label="Export format"
            chosen={format}
            onChoose={(v) => {
              setFormat(v as Api.ExportFormat);
              setStatusMessage("");
              setExportError("");
            }}
            options={[
              { value: "jsonl", label: "JSONL" },
              { value: "csv", label: "CSV" },
            ]}
          />
          <span className="font-mono text-xs text-quiet tabular-nums">
            {fmtNum(matchedDisplayCount)} matched · cap {fmtNum(effectiveRowCap)} rows
            {bulkExportEnabled ? " / 100 MiB" : " (OSS)"}
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2 text-xs">
          <div className="min-w-0">
            <label
              htmlFor={payloadsSwitchId}
              className="cursor-pointer font-medium text-foreground select-none"
            >
              Include LLM payloads
            </label>
            <div className="text-[11px] text-quiet">
              {bulkExportEnabled
                ? "Attach scrubbed prompt and response bodies when payload capture is enabled."
                : "Full prompt/response payload export and 50,000-row bulk export require Thermite Pro (< $10M revenue) or Enterprise."}
            </div>
          </div>
          <P.Switch
            id={payloadsSwitchId}
            data-testid="export-include-llm-payloads"
            size="sm"
            disabled={!bulkExportEnabled}
            checked={effectiveIncludePayloads}
            onCheckedChange={(checked) => {
              if (!bulkExportEnabled) return;
              setIncludePayloads(checked);
              setStatusMessage("");
              setExportError("");
            }}
          />
        </div>

        <pre className="m-0 max-h-48 overflow-auto rounded-md border bg-sidebar p-3 font-mono text-[11px] leading-relaxed text-soft">
          {entries.length === 0 ? "(no matching entries loaded)" : samplePayload.slice(0, 8000)}
          {samplePayload.length > 8000 ? "\n… (preview truncated)" : ""}
        </pre>

        {exportError ? (
          <M.Callout tone="wrong" data-testid="export-error-notice" className="px-3 py-2">
            <span className="text-xs">{exportError}</span>
          </M.Callout>
        ) : null}

        {statusMessage ? (
          <div
            role="status"
            data-testid="export-status-notice"
            className="rounded-sm border border-good-edge bg-good-tint px-3 py-1.5 text-xs text-good"
          >
            {statusMessage}
          </div>
        ) : null}

        <div className="rounded-md border bg-surface-header px-3 py-2">
          <div className="text-[11px] font-semibold text-foreground">
            Git frontier &amp; attempt diffs
          </div>
          {plane1CloneCmd && plane1PullCmd ? (
            <div className="mt-1.5 flex flex-col gap-1.5">
              <M.CopyId id={plane1CloneCmd} label="git clone command" />
              <M.CopyId id={plane1PullCmd} label="thermite pull command" />
            </div>
          ) : (
            <p className="mt-1 text-[11px] text-quiet">
              Filter to a run to copy its Git clone and <code>thermite pull</code> commands.
            </p>
          )}
        </div>

        <div className="flex justify-end gap-2">
          <P.Button
            variant="outline"
            size="sm"
            onClick={handleCopy}
            disabled={entries.length === 0 || exporting}
          >
            {copied ? (
              <>
                <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <CopyIcon className="size-3.5" aria-hidden="true" />
                Copy sample
              </>
            )}
          </P.Button>
          <P.Button
            size="sm"
            data-testid="export-stream-btn"
            onClick={() => void handleStreamDownload()}
            disabled={exporting || (entries.length === 0 && matchedDisplayCount === 0)}
          >
            <DownloadIcon className="size-3.5" aria-hidden="true" />
            {exporting ? "Streaming…" : `Stream .${format}`}
          </P.Button>
        </div>
      </div>
    </M.ResponsiveDialog>
  );
}

export function ExplorerView({
  client,
  initialRunId,
  initialQuery,
  grant,
  onNavigate,
}: ExplorerViewProps) {
  const liveSwitchId = useId();
  const rangeSelectId = useId();
  const sortSelectId = useId();

  const scoped = isScopedGrant(grant);
  const [initialHydrated] = useState(() => hydrateExplorerQuery(initialQuery, initialRunId));

  const [sourceTab, setSourceTab] = useState<SourceTabId>(initialHydrated.sourceTab);
  const [chips, setChips] = useState<readonly FilterChip[]>(initialHydrated.chips);
  const [queryText, setQueryText] = useState(initialHydrated.queryText);
  const [debouncedQuery, setDebouncedQuery] = useState(initialHydrated.queryText);
  const [timeRange, setTimeRange] = useState<TimeRangeId>(initialHydrated.timeRange);
  const [customRangeMs, setCustomRangeMs] = useState<Readonly<{
    fromMs?: number;
    toMs?: number;
  }> | null>(initialHydrated.customRangeMs);
  const [selectedBucketRange, setSelectedBucketRange] = useState<[number, number] | null>(null);
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc");
  const [density, setDensity] = useState<Density>("compact");
  const [liveTail, setLiveTail] = useState(false);
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("open");
  const [liveAdded, setLiveAdded] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [bulkExportEnabled, setBulkExportEnabled] = useState(false);

  useEffect(() => {
    let active = true;
    Api.listPlugins(client, {})
      .then((res) => {
        if (!active) return;
        setBulkExportEnabled(
          Boolean(res.plugins?.some((p) => p.enabled && p.name === "distill-sft")),
        );
      })
      .catch(() => {
        // Optional capability probe; OSS default caps export cleanly.
      });
    return () => {
      active = false;
    };
  }, [client]);

  const [persistedViews, setPersistedViews] = useState<readonly Api.ExplorerView[]>([]);
  const [savedViewId, setSavedViewId] = useState<string>(
    initialHydrated.selectedViewId ?? "default",
  );
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [saveViewName, setSaveViewName] = useState("");
  const [saveViewDesc, setSaveViewDesc] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [saveViewError, setSaveViewError] = useState("");
  const [pendingDeleteView, setPendingDeleteView] = useState<ExplorerSavedViewItem | null>(null);
  const [deletingView, setDeletingView] = useState(false);
  const [viewActionError, setViewActionError] = useState("");
  const appliedUrlViewRef = useRef<string | null>(null);

  const savedViews = useMemo(() => mergeExplorerViews(persistedViews), [persistedViews]);
  const builtinViews = useMemo(() => savedViews.filter((v) => v.builtin), [savedViews]);
  const customViews = useMemo(() => savedViews.filter((v) => !v.builtin), [savedViews]);
  const activeSavedView = useMemo(
    () => savedViews.find((v) => v.id === savedViewId) ?? savedViews[0] ?? null,
    [savedViews, savedViewId],
  );

  const [entries, setEntries] = useState<Api.LogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatched, setTotalMatched] = useState<number | undefined>(undefined);
  const [truncatedStreams, setTruncatedStreams] = useState<
    NonNullable<Api.LogsQueryResult["truncatedStreams"]>
  >([]);
  const [retentionDays, setRetentionDays] = useState<number>(Api.DEFAULT_LOG_RETENTION_DAYS);
  const [maxJobLogBytes, setMaxJobLogBytes] = useState<number>(Api.DEFAULT_MAX_JOB_LOG_BYTES);

  const [facetsData, setFacetsData] = useState<Api.LogsFacetsResult | null>(null);
  const [allSourceFacets, setAllSourceFacets] = useState<Api.LogsFacetsResult | null>(null);
  const [histogramBuckets, setHistogramBuckets] = useState<readonly Api.HistogramBucket[]>([]);
  const [runs, setRuns] = useState<Api.RunSummary[]>([]);
  const [machines, setMachines] = useState<Api.MachineSummary[]>([]);
  const allSourceSigRef = useRef<string>("");

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  const [histogramOpen, setHistogramOpen] = useState<boolean>(readHistogramOpen);
  const initialInspectorOpen = initialHydrated.selectedRequestId
    ? true
    : typeof window === "undefined"
      ? true
      : window.innerWidth >= 768;
  const [facetsOpen, setFacetsOpen] = useState<boolean>(() =>
    typeof window === "undefined"
      ? true
      : !shouldAutoCollapseExplorerFacets(window.innerWidth, initialInspectorOpen),
  );
  const [mobileFacetsOpen, setMobileFacetsOpen] = useState(false);
  const [isDesktopLg, setIsDesktopLg] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.matchMedia("(min-width: 1024px)").matches,
  );
  const [facetCollapsed, setFacetCollapsed] = useState<Record<string, boolean>>({});
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(initialInspectorOpen);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialHydrated.selectedRequestId ? `llm:${initialHydrated.selectedRequestId}` : null,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTabId>(
    initialHydrated.selectedRequestId ? "prompt_response" : "context",
  );
  const [copiedJsonId, setCopiedJsonId] = useState<string | null>(null);

  const [llmCache, setLlmCache] = useState<Record<string, LlmDetailCacheEntry>>({});
  const [contextCache, setContextCache] = useState<Record<string, LogContextCacheEntry>>({});

  const reqSeqRef = useRef(0);
  const queryAbortRef = useRef<AbortController | null>(null);
  const entryIdsRef = useRef<Set<string>>(new Set());
  const hasLoadedOnceRef = useRef(false);
  const prevUrlSigRef = useRef(JSON.stringify({ initialRunId, initialQuery }));
  const llmRequestedRef = useRef<Set<string>>(new Set());
  const ctxRequestedRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queryAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopLg(e.matches);
    setIsDesktopLg(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Auto-collapse Facets below 1440px whenever Inspector is open so the center log stream stays readable.
  useEffect(() => {
    if (typeof window === "undefined" || !inspectorOpen) return;
    if (shouldAutoCollapseExplorerFacets(window.innerWidth, true)) {
      setFacetsOpen(false);
    }
    const wideMq = window.matchMedia(`(min-width: ${EXPLORER_WIDE_BREAKPOINT_PX}px)`);
    const onWideChange = (e: MediaQueryListEvent) => {
      if (!e.matches) setFacetsOpen(false);
    };
    wideMq.addEventListener("change", onWideChange);
    return () => wideMq.removeEventListener("change", onWideChange);
  }, [inspectorOpen]);

  // Debounce typed free-text query slightly so rapid keystrokes coalesce cleanly.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryText), 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  // Sync incoming hash deep-links when navigating to `#/explorer?...` from another screen.
  useEffect(() => {
    const sig = JSON.stringify({ initialRunId, initialQuery });
    if (prevUrlSigRef.current === sig) return;
    prevUrlSigRef.current = sig;
    const next = hydrateExplorerQuery(initialQuery, initialRunId);
    setSourceTab(next.sourceTab);
    setChips(next.chips);
    setQueryText(next.queryText);
    setDebouncedQuery(next.queryText);
    setTimeRange(next.timeRange);
    setCustomRangeMs(next.customRangeMs);
    setSelectedBucketRange(null);
    if (next.selectedRequestId) {
      setSelectedId(`llm:${next.selectedRequestId}`);
      setInspectorTab("prompt_response");
      setInspectorOpen(true);
    }
    if (next.selectedViewId) {
      appliedUrlViewRef.current = null;
      setSavedViewId(next.selectedViewId);
    }
  }, [initialQuery, initialRunId]);

  const applySavedView = useCallback((view: ExplorerSavedViewItem) => {
    setSavedViewId(view.id);
    setViewActionError("");
    const next = explorerViewToState(view.querySpec);
    setSourceTab(next.sourceTab);
    setSelectedBucketRange(null);
    setChips(next.chips);
    setQueryText(next.queryText);
    setDebouncedQuery(next.queryText);
    if (next.timeRange) {
      setTimeRange(next.timeRange);
      setCustomRangeMs(null);
    } else if (view.id === "default") {
      setTimeRange("all");
      setCustomRangeMs(null);
    }
    if (next.sortOrder) {
      setSortOrder(next.sortOrder);
    }
  }, []);

  // Load persisted Explorer saved views via typed CORE_ACTIONS client (`explorer.views_list`).
  useEffect(() => {
    let active = true;
    void Api.listExplorerViews({}, client)
      .then((res) => {
        if (!active) return;
        setPersistedViews(res.views);
      })
      .catch(() => {
        // Built-in presets remain usable even if saved views could not be loaded.
      });
    return () => {
      active = false;
    };
  }, [client]);

  // Apply `#/explorer?view=<id>` deep-link once matching view is available.
  useEffect(() => {
    const targetId = initialQuery?.view?.trim();
    if (!targetId || appliedUrlViewRef.current === targetId) return;
    const hit = savedViews.find((v) => v.id === targetId);
    if (!hit) return;
    appliedUrlViewRef.current = targetId;
    applySavedView(hit);
  }, [applySavedView, initialQuery?.view, savedViews]);

  const goTo = useCallback(
    (hash: string) => {
      if (onNavigate) onNavigate(hash);
      else window.location.hash = hash;
    },
    [onNavigate],
  );

  // Load run & machine display-name lookup tables once (non-blocking, SWR cached).
  useEffect(() => {
    let active = true;
    const ctrl = new AbortController();
    void Promise.all([
      Api.listRuns(client, { includeCost: false }, { signal: ctrl.signal }).catch(() => ({
        runs: [] as Api.RunSummary[],
      })),
      Api.listMachines(client, {}, { signal: ctrl.signal }).catch(() => ({
        machines: [] as Api.MachineSummary[],
      })),
    ]).then(([runsRes, machRes]) => {
      if (!active) return;
      setRuns(runsRes.runs);
      setMachines(machRes.machines);
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [client]);

  const runsById = useMemo(() => new Map(runs.map((r) => [r.runId, r])), [runs]);
  const machinesById = useMemo(() => new Map(machines.map((m) => [m.machineId, m])), [machines]);

  const activeSlice = useMemo(() => {
    if (!selectedBucketRange || histogramBuckets.length === 0) return null;
    const [lo, hi] = selectedBucketRange;
    const startB = histogramBuckets[lo];
    const endB = histogramBuckets[hi];
    if (!startB || !endB) return null;
    const spanMs = endB.endMs - startB.startMs;
    const includeDate = spanMs > 18 * 60 * 60 * 1000;
    return {
      fromMs: startB.startMs,
      toMs: endB.endMs,
      label: `${fmtBucketLabel(startB.startMs, includeDate)}–${fmtBucketLabel(endB.endMs, includeDate)}`,
    };
  }, [histogramBuckets, selectedBucketRange]);

  const sourceCountsFilter = useMemo(
    () =>
      buildLogsQueryParams({
        sourceTab: "all",
        chips,
        queryText: debouncedQuery,
        timeRange,
        customRangeMs,
      }),
    [chips, debouncedQuery, timeRange, customRangeMs],
  );

  const sourceCountsSig = useMemo(
    () => JSON.stringify({ chips, debouncedQuery, timeRange, customRangeMs }),
    [chips, debouncedQuery, timeRange, customRangeMs],
  );

  const baseFilter = useMemo(
    () =>
      buildLogsQueryParams({
        sourceTab,
        chips,
        queryText: debouncedQuery,
        timeRange,
        customRangeMs,
      }),
    [sourceTab, chips, debouncedQuery, timeRange, customRangeMs],
  );

  const queryFilter = useMemo(
    () =>
      buildLogsQueryParams({
        sourceTab,
        chips,
        queryText: debouncedQuery,
        timeRange,
        customRangeMs,
        sliceMs: activeSlice,
      }),
    [sourceTab, chips, debouncedQuery, timeRange, customRangeMs, activeSlice],
  );

  const fetchLogsAndFacets = useCallback(
    async (opts?: { quiet?: boolean; refreshFacets?: boolean }) => {
      queryAbortRef.current?.abort();
      const ctrl = new AbortController();
      queryAbortRef.current = ctrl;
      const seq = ++reqSeqRef.current;
      if (opts?.quiet || hasLoadedOnceRef.current) setRefreshing(true);
      else setLoading(true);
      setError("");

      const needFacets = opts?.refreshFacets !== false;
      const needAllSourceFacets =
        needFacets && sourceTab !== "all" && allSourceSigRef.current !== sourceCountsSig;
      try {
        const [queryRes, facetsRes, allSourceRes] = await Promise.all([
          Api.queryLogs(
            {
              ...queryFilter,
              sort: sortOrder === "duration" ? "duration" : "time",
              order: sortOrder === "asc" ? "asc" : "desc",
              limit: PAGE_LIMIT,
              includeHistogram: !needFacets,
              buckets: 24,
            },
            client,
            { signal: ctrl.signal },
          ),
          needFacets
            ? Api.getLogFacets({ ...baseFilter, buckets: 24, topN: 12 }, client, {
                signal: ctrl.signal,
              }).catch(() => null)
            : Promise.resolve(null),
          needAllSourceFacets
            ? Api.getLogFacets({ ...sourceCountsFilter, buckets: 1, topN: 12 }, client, {
                signal: ctrl.signal,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (ctrl.signal.aborted || !mountedRef.current || seq !== reqSeqRef.current) return;

        hasLoadedOnceRef.current = true;
        entryIdsRef.current = new Set(queryRes.entries.map((e) => e.id));
        setEntries(queryRes.entries);
        setNextCursor(queryRes.nextCursor);
        setTotalMatched(queryRes.totalMatched);
        setTruncatedStreams(queryRes.truncatedStreams ?? []);
        setRetentionDays(queryRes.retentionDays);
        setMaxJobLogBytes(queryRes.maxJobLogBytes);
        if (facetsRes) {
          setFacetsData(facetsRes);
          setHistogramBuckets(facetsRes.histogram);
          if (sourceTab === "all") {
            setAllSourceFacets(facetsRes);
            allSourceSigRef.current = sourceCountsSig;
          }
        } else if (queryRes.histogram) {
          setHistogramBuckets(queryRes.histogram);
        }
        if (allSourceRes) {
          setAllSourceFacets(allSourceRes);
          allSourceSigRef.current = sourceCountsSig;
        }
        setLiveAdded(0);
      } catch (e) {
        if (
          ctrl.signal.aborted ||
          isAbortError(e) ||
          !mountedRef.current ||
          seq !== reqSeqRef.current
        ) {
          return;
        }
        setError(Api.errMsg(e));
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [baseFilter, client, queryFilter, sortOrder, sourceCountsFilter, sourceCountsSig, sourceTab],
  );

  useEffect(() => {
    void fetchLogsAndFacets({ refreshFacets: !activeSlice });
  }, [activeSlice, fetchLogsAndFacets]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await Api.queryLogs(
        {
          ...queryFilter,
          sort: sortOrder === "duration" ? "duration" : "time",
          order: sortOrder === "asc" ? "asc" : "desc",
          limit: PAGE_LIMIT,
          cursor: nextCursor,
          includeHistogram: false,
        },
        client,
      );
      if (!mountedRef.current) return;
      setEntries((prev) => {
        const seen = entryIdsRef.current;
        const extra = res.entries.filter((e) => !seen.has(e.id));
        for (const item of extra) seen.add(item.id);
        return [...prev, ...extra];
      });
      setNextCursor(res.nextCursor);
    } catch (e) {
      if (mountedRef.current) setError(Api.errMsg(e));
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  };

  // SSE Live Tail (`GET /v1/logs/live`) — zero polling timers.
  useEffect(() => {
    if (!liveTail) return;
    const liveParams: Api.LogsLiveParams = {
      ...(queryFilter.sources ? { sources: queryFilter.sources } : {}),
      ...(queryFilter.streams ? { streams: queryFilter.streams } : {}),
      ...(queryFilter.levels ? { levels: queryFilter.levels } : {}),
      ...(queryFilter.runId ? { runId: queryFilter.runId } : {}),
      ...(queryFilter.campaignId ? { campaignId: queryFilter.campaignId } : {}),
      ...(queryFilter.attemptId ? { attemptId: queryFilter.attemptId } : {}),
      ...(queryFilter.jobId ? { jobId: queryFilter.jobId } : {}),
      ...(queryFilter.stepId ? { stepId: queryFilter.stepId } : {}),
      ...(queryFilter.machineId ? { machineId: queryFilter.machineId } : {}),
      ...(queryFilter.laneId ? { laneId: queryFilter.laneId } : {}),
      ...(queryFilter.modelId ? { modelId: queryFilter.modelId } : {}),
      ...(queryFilter.providerId ? { providerId: queryFilter.providerId } : {}),
      ...(queryFilter.outcome ? { outcome: queryFilter.outcome } : {}),
      ...(queryFilter.exclude ? { exclude: queryFilter.exclude } : {}),
      ...(queryFilter.q ? { q: queryFilter.q } : {}),
    };

    const pendingBatch: Api.LogEntry[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let flushRaf: number | null = null;

    const flushBatch = () => {
      flushTimer = null;
      flushRaf = null;
      if (!mountedRef.current || pendingBatch.length === 0) return;
      const batch = pendingBatch.splice(0);
      const count = batch.length;
      setEntries((prev) => {
        const next = sortOrder === "asc" ? [...prev, ...batch] : [...batch.reverse(), ...prev];
        if (next.length <= MAX_LIVE_ENTRIES) return next;
        const trimmed = next.slice(0, MAX_LIVE_ENTRIES);
        entryIdsRef.current = new Set(trimmed.map((e) => e.id));
        return trimmed;
      });
      setLiveAdded((n) => n + count);
    };

    const scheduleBatchFlush = () => {
      if (flushTimer !== null || flushRaf !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (typeof requestAnimationFrame === "function" && !document.hidden) {
          flushRaf = requestAnimationFrame(flushBatch);
        } else {
          flushBatch();
        }
      }, LIVE_TAIL_FLUSH_MS);
    };

    const unsubscribe = Api.subscribeLogsLive(
      liveParams,
      (incoming) => {
        if (!mountedRef.current) return;
        if (!matchesLogsFilter(incoming, queryFilter)) return;
        if (entryIdsRef.current.has(incoming.id)) return;
        entryIdsRef.current.add(incoming.id);
        pendingBatch.push(incoming);
        scheduleBatchFlush();
      },
      (status) => {
        if (mountedRef.current) setLiveStatus(status);
      },
    );

    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      if (flushRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(flushRaf);
      }
      pendingBatch.length = 0;
      unsubscribe();
    };
  }, [liveTail, queryFilter, sortOrder]);

  const selectedEntry = useMemo(() => {
    if (selectedId) {
      const hit = entries.find((e) => e.id === selectedId);
      if (hit) return hit;
    }
    return entries[0] ?? null;
  }, [entries, selectedId]);

  const selectedRequestId =
    selectedEntry?.source === "llm_request"
      ? selectedEntry.requestId ||
        (selectedEntry.id.startsWith("llm:") ? selectedEntry.id.slice(4) : null)
      : initialHydrated.selectedRequestId &&
          selectedId === `llm:${initialHydrated.selectedRequestId}`
        ? initialHydrated.selectedRequestId
        : null;

  const loadLlmDetail = useCallback(
    (requestId: string, force = false) => {
      if (!force && llmRequestedRef.current.has(requestId)) return;
      llmRequestedRef.current.add(requestId);
      setLlmCache((prev) =>
        putLruRecord(prev, requestId, { loading: true }, llmRequestedRef.current),
      );
      void Api.getLlmRequest(requestId, client).then(
        (data) => {
          if (!mountedRef.current) return;
          setLlmCache((prev) =>
            putLruRecord(prev, requestId, { loading: false, data }, llmRequestedRef.current),
          );
        },
        (e) => {
          if (!mountedRef.current) return;
          llmRequestedRef.current.delete(requestId);
          setLlmCache((prev) =>
            putLruRecord(
              prev,
              requestId,
              { loading: false, error: Api.errMsg(e) },
              llmRequestedRef.current,
            ),
          );
        },
      );
    },
    [client],
  );

  const loadContext = useCallback(
    (entryId: string, force = false) => {
      if (!force && ctxRequestedRef.current.has(entryId)) return;
      ctxRequestedRef.current.add(entryId);
      setContextCache((prev) =>
        putLruRecord(prev, entryId, { loading: true }, ctxRequestedRef.current),
      );
      void Api.getLogContext({ entryId, before: 20, after: 20 }, client).then(
        (data) => {
          if (!mountedRef.current) return;
          setContextCache((prev) =>
            putLruRecord(prev, entryId, { loading: false, data }, ctxRequestedRef.current),
          );
        },
        (e) => {
          if (!mountedRef.current) return;
          ctxRequestedRef.current.delete(entryId);
          setContextCache((prev) =>
            putLruRecord(
              prev,
              entryId,
              { loading: false, error: Api.errMsg(e) },
              ctxRequestedRef.current,
            ),
          );
        },
      );
    },
    [client],
  );

  const isLlmSelected = Boolean(selectedRequestId);
  const resolvedInspectorTab: InspectorTabId = resolveInspectorTab(isLlmSelected, inspectorTab);

  // Fetch on-demand LLM payload or surrounding context whenever selection/inspector opens.
  useEffect(() => {
    if (!inspectorOpen) return;
    if (selectedRequestId) {
      loadLlmDetail(selectedRequestId);
    } else if (
      shouldLoadInspectorContext({
        inspectorOpen,
        selectedEntry,
        selectedRequestId,
        rawInspectorTab: inspectorTab,
      }) &&
      selectedEntry
    ) {
      loadContext(selectedEntry.id);
    }
  }, [inspectorOpen, inspectorTab, loadContext, loadLlmDetail, selectedEntry, selectedRequestId]);

  const handleSelectRow = useCallback((entry: Api.LogEntry) => {
    setSelectedId(entry.id);
    setInspectorOpen(true);
    setInspectorTab((prev) => {
      if (prev === "fields" || prev === "json") return prev;
      return entry.source === "llm_request" ? "prompt_response" : "context";
    });
  }, []);

  const handleStreamKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, idx: number) => {
      if (event.key === "ArrowDown" && idx + 1 < entries.length) {
        event.preventDefault();
        const next = entries[idx + 1];
        if (next) handleSelectRow(next);
      } else if (event.key === "ArrowUp" && idx > 0) {
        event.preventDefault();
        const prev = entries[idx - 1];
        if (prev) handleSelectRow(prev);
      } else if (event.key === "Escape") {
        setInspectorOpen(false);
      }
    },
    [entries, handleSelectRow],
  );

  const toggleChip = useCallback((rawKey: string, value: string, exclude = false) => {
    const k = canonicalChipKey(rawKey);
    const v = value.trim();
    if (!k || !v) return;
    setChips((prev) => {
      const sameIdx = prev.findIndex(
        (c) => c.key === k && c.value.toLowerCase() === v.toLowerCase() && c.exclude === exclude,
      );
      if (sameIdx >= 0) return prev.filter((_, i) => i !== sameIdx);
      const withoutOpposite = prev.filter(
        (c) => !(c.key === k && c.value.toLowerCase() === v.toLowerCase()),
      );
      return [...withoutOpposite, { key: k, value: v, exclude }];
    });
    setSelectedBucketRange(null);
  }, []);

  const setSingleQuickFilter = useCallback((key: "stream" | "level", value: string) => {
    setChips((prev) => {
      const rest = prev.filter((c) => !(c.key === key && !c.exclude));
      if (value === "all") return rest;
      return [...rest, { key, value, exclude: false }];
    });
    setSelectedBucketRange(null);
  }, []);

  const flipChip = useCallback((idx: number) => {
    setChips((prev) => prev.map((c, i) => (i === idx ? { ...c, exclude: !c.exclude } : c)));
  }, []);

  const removeChip = useCallback((idx: number) => {
    setChips((prev) => prev.filter((_, i) => i !== idx));
  }, []);

  const clearAllFilters = useCallback(() => {
    setChips([]);
    setQueryText("");
    setDebouncedQuery("");
    setSelectedBucketRange(null);
    setSourceTab("all");
    setSavedViewId("default");
    setViewActionError("");
    if (timeRange === "custom") {
      setTimeRange("all");
      setCustomRangeMs(null);
    }
  }, [timeRange]);

  const handleQueryKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && queryText.trim()) {
      const parsed = Api.parseLogQuery(queryText);
      if (parsed.chips.length > 0) {
        event.preventDefault();
        for (const ch of parsed.chips) {
          toggleChip(ch.rawKey, ch.value, ch.negated);
        }
        const rem = [parsed.freeText, ...parsed.excludedTerms.map((t) => `-${t}`)]
          .filter(Boolean)
          .join(" ");
        setQueryText(rem);
        setDebouncedQuery(rem);
      } else {
        setDebouncedQuery(queryText);
      }
    } else if (event.key === "Backspace" && !queryText && chips.length > 0) {
      setChips((prev) => prev.slice(0, -1));
    }
  };

  const handleToggleHistogram = () => {
    setHistogramOpen((prev) => {
      const next = !prev;
      writeHistogramOpen(next);
      return next;
    });
  };

  const facetsButtonPressed = isDesktopLg ? facetsOpen : mobileFacetsOpen;
  const handleToggleFacets = () => {
    if (isDesktopLg) {
      setFacetsOpen((open) => {
        const next = !open;
        if (
          next &&
          typeof window !== "undefined" &&
          shouldAutoCollapseExplorerFacets(window.innerWidth, true)
        ) {
          setInspectorOpen(false);
        }
        return next;
      });
    } else {
      setMobileFacetsOpen((open) => !open);
    }
  };

  const visibleSourceTabs = useMemo(
    () =>
      buildSourceTabs({
        facetsData,
        allSourceFacets,
        sourceTab,
        scoped,
        totalMatched,
      }),
    [allSourceFacets, facetsData, scoped, sourceTab, totalMatched],
  );

  const attemptRunById = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of entries) {
      if (!entry.attemptId || !entry.runId || map.has(entry.attemptId)) continue;
      const run = runsById.get(entry.runId);
      map.set(entry.attemptId, run?.campaignName || entry.runId);
    }
    return map;
  }, [entries, runsById]);

  const facetGroups = useMemo(
    () =>
      buildFacetGroups(facetsData?.facets ?? null, runsById, machinesById, scoped, attemptRunById),
    [attemptRunById, facetsData, machinesById, runsById, scoped],
  );

  const mgHistogramBuckets = useMemo<M.HistogramBucket[]>(() => {
    if (histogramBuckets.length === 0) return [];
    const first = histogramBuckets[0];
    const last = histogramBuckets[histogramBuckets.length - 1];
    const includeDate = Boolean(first && last && last.endMs - first.startMs > 18 * 60 * 60 * 1000);
    return histogramBuckets.map((b) => ({
      label: fmtBucketLabel(b.startMs, includeDate),
      total: b.total,
      needs: b.warn,
      wrong: b.error,
    }));
  }, [histogramBuckets]);

  const activeStreamQuick = chips.find((c) => c.key === "stream" && !c.exclude)?.value ?? "all";
  const activeLevelQuick = chips.find((c) => c.key === "level" && !c.exclude)?.value ?? "all";
  const activeFilterCount =
    chips.length +
    (queryText.trim() ? 1 : 0) +
    (activeSlice ? 1 : 0) +
    (sourceTab !== "all" ? 1 : 0);

  const selectedLlmDetail = selectedRequestId ? llmCache[selectedRequestId] : undefined;
  const selectedContext = selectedEntry ? contextCache[selectedEntry.id] : undefined;
  const selectedFields = useMemo(
    () => (selectedEntry ? buildEntryFields(selectedEntry) : []),
    [selectedEntry],
  );

  const rawJsonText = useMemo(() => {
    if (isLlmSelected && selectedLlmDetail?.data) {
      return JSON.stringify(selectedLlmDetail.data, null, 2);
    }
    if (!selectedEntry) return "";
    return JSON.stringify(selectedEntry, null, 2);
  }, [isLlmSelected, selectedEntry, selectedLlmDetail?.data]);

  const handleCopyJson = () => {
    if (!rawJsonText) return;
    const key = selectedEntry?.id ?? selectedRequestId ?? "json";
    void M.copyText(rawJsonText).then((ok) => {
      if (!ok) return;
      setCopiedJsonId(key);
      setTimeout(() => {
        setCopiedJsonId((cur) => (cur === key ? null : cur));
      }, 1800);
    });
  };

  const inspectorTabs = useMemo<M.Tab[]>(() => {
    const primary: M.Tab = isLlmSelected
      ? { id: "prompt_response", label: "Prompt / Response" }
      : { id: "context", label: "Context (±20)" };
    return [
      primary,
      { id: "fields", label: "Fields", count: selectedFields.length },
      { id: "json", label: "Raw JSON" },
    ];
  }, [isLlmSelected, selectedFields.length]);

  const inspectorPanel = (
    <M.BesidePanel
      open={inspectorOpen}
      onClose={() => setInspectorOpen(false)}
      label={isLlmSelected ? "LLM request prompt and response inspector" : "Log detail inspector"}
      description="Inspect prompt/response bodies, surrounding log context, structured fields, and raw JSON"
      storageKey="explorer-inspector"
      defaultWidth="420px"
      minWidth={320}
      maxWidth={820}
    >
      {!selectedEntry && !selectedRequestId ? (
        <div className="flex flex-1 items-center justify-center p-5 text-center text-xs text-quiet">
          Select any log, LLM request, agent trace, prepare log, event, or system row to inspect
          details and surrounding context.
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Inspector Header */}
          <div className="flex min-w-0 flex-none flex-col gap-2 border-b bg-surface-header px-3.5 py-2.5">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px] text-quiet">
                {selectedEntry ? (
                  <>
                    <M.Status tone={entryTone(selectedEntry)}>
                      {formatSourceStream(selectedEntry)}
                    </M.Status>
                    <span className="font-mono break-all tabular-nums">
                      · {selectedRequestId ?? `#${selectedEntry.seq}`}
                    </span>
                    <span className="font-mono tabular-nums">· {fmtHMSms(selectedEntry.atMs)}</span>
                  </>
                ) : (
                  <M.Status tone="working">llm · {selectedRequestId}</M.Status>
                )}
              </div>
              <P.Button
                variant="ghost"
                size="icon-xs"
                onClick={() => setInspectorOpen(false)}
                aria-label="Close inspector"
                title="Close inspector"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </P.Button>
            </div>

            <div className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs font-semibold text-foreground">
              {isLlmSelected
                ? [
                    selectedEntry?.modelId ?? selectedLlmDetail?.data?.modelId ?? "LLM request",
                    selectedEntry?.runId ?? selectedLlmDetail?.data?.runId,
                    (selectedEntry?.attemptId ?? selectedLlmDetail?.data?.attemptId)
                      ? shortId(
                          (selectedEntry?.attemptId ??
                            selectedLlmDetail?.data?.attemptId) as string,
                        )
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : [
                    selectedEntry?.attemptId
                      ? `attempt:${shortId(selectedEntry.attemptId)}`
                      : selectedEntry?.source,
                    selectedEntry?.stepId,
                    selectedEntry?.machineId
                      ? machinesById.get(selectedEntry.machineId)?.name || selectedEntry.machineId
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(selectedEntry?.runId ?? selectedLlmDetail?.data?.runId) &&
                (selectedEntry?.attemptId ?? selectedLlmDetail?.data?.attemptId) && (
                  <P.Button
                    variant="outline"
                    size="xs"
                    data-testid="inspector-attempt-diff-btn"
                    onClick={() => {
                      const rid = selectedEntry?.runId ?? selectedLlmDetail?.data?.runId;
                      const aid = selectedEntry?.attemptId ?? selectedLlmDetail?.data?.attemptId;
                      if (rid && aid) {
                        goTo(
                          `#/runs/${encodeURIComponent(rid)}?attempt=${encodeURIComponent(aid)}`,
                        );
                      }
                    }}
                  >
                    Attempt Diff
                  </P.Button>
                )}
              {(selectedEntry?.attemptId ?? selectedLlmDetail?.data?.attemptId) && (
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    const aid = selectedEntry?.attemptId ?? selectedLlmDetail?.data?.attemptId;
                    if (aid) toggleChip("attempt", aid, false);
                  }}
                >
                  + Attempt
                </P.Button>
              )}
              {selectedEntry?.jobId && !isLlmSelected && (
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    if (selectedEntry.jobId) toggleChip("job", selectedEntry.jobId, false);
                  }}
                >
                  + Job
                </P.Button>
              )}
              {(selectedEntry?.modelId ?? selectedLlmDetail?.data?.modelId) && (
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    const mid = selectedEntry?.modelId ?? selectedLlmDetail?.data?.modelId;
                    if (mid) toggleChip("model", mid, false);
                  }}
                >
                  + Model
                </P.Button>
              )}
              {selectedEntry?.machineId && !isLlmSelected && (
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    if (selectedEntry.machineId) {
                      goTo(`#/compute/${encodeURIComponent(selectedEntry.machineId)}`);
                    }
                  }}
                >
                  Machine
                </P.Button>
              )}
            </div>
          </div>

          {/* Inspector Tabs */}
          <div
            data-testid="explorer-inspector-tabs"
            className="no-scrollbar min-w-0 flex-none overflow-x-auto overflow-y-hidden border-b bg-background px-3.5"
          >
            <M.Tabs
              bare
              label="Inspector sections"
              tabs={inspectorTabs}
              chosen={resolvedInspectorTab}
              onChoose={(id) => setInspectorTab(id as InspectorTabId)}
              className="gap-x-4 [&_[role=tab]]:h-9 [&_[role=tab]]:text-xs"
            />
          </div>

          {/* Inspector Body */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3.5">
            {!isLlmSelected && selectedEntry && (
              <div className="min-w-0 border-b pb-3 text-xs">
                <M.Facts
                  facts={[
                    {
                      label: "Run",
                      value: (
                        <span className="block min-w-0 font-mono break-words [overflow-wrap:anywhere]">
                          {selectedEntry.runId || "— (system)"}
                        </span>
                      ),
                    },
                    {
                      label: "Attempt",
                      value: selectedEntry.attemptId ? (
                        <M.CopyId id={selectedEntry.attemptId} label="attempt ID" />
                      ) : (
                        <span className="font-mono text-quiet">—</span>
                      ),
                    },
                    {
                      label: "Job",
                      value: selectedEntry.jobId ? (
                        <M.CopyId id={selectedEntry.jobId} label="job ID" />
                      ) : (
                        <span className="font-mono text-quiet">—</span>
                      ),
                    },
                    {
                      label: "Machine",
                      value: (
                        <span className="block min-w-0 font-mono break-words [overflow-wrap:anywhere]">
                          {selectedEntry.machineId
                            ? machinesById.get(selectedEntry.machineId)?.name ||
                              selectedEntry.machineId
                            : "—"}
                        </span>
                      ),
                    },
                    {
                      label: "Step / Lane",
                      value: (
                        <span className="block min-w-0 font-mono break-words [overflow-wrap:anywhere]">
                          {selectedEntry.stepId || "—"} · {selectedEntry.laneId || "—"}
                        </span>
                      ),
                    },
                  ]}
                />
              </div>
            )}

            {resolvedInspectorTab === "prompt_response" && selectedRequestId && (
              <LlmPromptResponsePanel
                entry={
                  selectedEntry ?? {
                    id: `llm:${selectedRequestId}`,
                    atMs: selectedLlmDetail?.data?.startedAtMs ?? 0,
                    seq: 0,
                    source: "llm_request",
                    stream: "llm",
                    level: "info",
                    runId: selectedLlmDetail?.data?.runId ?? null,
                    campaignId: selectedLlmDetail?.data?.campaignId ?? null,
                    attemptId: selectedLlmDetail?.data?.attemptId ?? null,
                    jobId: null,
                    stepId: null,
                    machineId: null,
                    laneId: selectedLlmDetail?.data?.laneId ?? null,
                    modelId: selectedLlmDetail?.data?.modelId ?? null,
                    providerId: selectedLlmDetail?.data?.providerId ?? null,
                    requestId: selectedRequestId,
                    outcome: null,
                    message: "",
                  }
                }
                detailEntry={selectedLlmDetail}
                onRetry={() => loadLlmDetail(selectedRequestId, true)}
              />
            )}

            {resolvedInspectorTab === "context" && selectedEntry && (
              <LogContextPanel
                entry={selectedEntry}
                contextEntry={selectedContext}
                onSelectEntry={(id) => {
                  const found = entries.find((e) => e.id === id);
                  if (found) handleSelectRow(found);
                }}
                onRetry={() => loadContext(selectedEntry.id, true)}
              />
            )}

            {resolvedInspectorTab === "fields" && selectedEntry && (
              <div className="flex min-w-0 flex-col gap-2">
                <p className="text-[11px] text-quiet">
                  Click <span className="font-mono font-semibold text-foreground">+</span> to
                  include or <span className="font-mono font-semibold text-wrong">-</span> to
                  exclude a field in the query bar.
                </p>
                <table className="w-full table-fixed border-collapse text-xs">
                  <tbody className="divide-y">
                    {selectedFields.map((field) => (
                      <tr key={`${field.key}:${field.value}`}>
                        <td className="w-[36%] py-1.5 pr-2 align-middle font-mono text-[11px] break-words text-quiet">
                          {field.key}
                        </td>
                        <td className="py-1.5 pr-2 align-middle font-mono text-[11px] break-all text-foreground">
                          {field.value}
                        </td>
                        <td className="w-16 py-1.5 text-right align-middle whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => toggleChip(field.key, field.value, false)}
                              title={`Include ${field.key}:${field.value}`}
                              aria-label={`Include ${field.key} ${field.value}`}
                              className="inline-flex size-6 items-center justify-center rounded-sm border bg-background font-mono text-xs font-semibold text-soft transition-colors hover:border-brand-accent hover:bg-muted hover:text-brand-accent"
                            >
                              +
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleChip(field.key, field.value, true)}
                              title={`Exclude -${field.key}:${field.value}`}
                              aria-label={`Exclude ${field.key} ${field.value}`}
                              className="inline-flex size-6 items-center justify-center rounded-sm border bg-background font-mono text-xs font-semibold text-soft transition-colors hover:border-wrong hover:bg-wrong-tint hover:text-wrong"
                            >
                              -
                            </button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {resolvedInspectorTab === "json" && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-quiet">
                    {isLlmSelected ? "llm_requests.get envelope" : "logs.query entry envelope"}
                  </span>
                  <P.Button variant="outline" size="xs" onClick={handleCopyJson}>
                    {copiedJsonId === (selectedEntry?.id ?? selectedRequestId ?? "json") ? (
                      <>
                        <CheckIcon className="size-3 text-good" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <CopyIcon className="size-3" aria-hidden="true" />
                        Copy JSON
                      </>
                    )}
                  </P.Button>
                </div>
                <pre className="m-0 overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {rawJsonText}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </M.BesidePanel>
  );

  return (
    <M.Workbench>
      {/* Top Workbench Bar */}
      <M.WorkbenchBar
        title="Explorer"
        meta="Logs & Events"
        state={
          liveTail ? (
            <M.Status
              tone={
                liveStatus === "error" ? "needs" : liveStatus === "connecting" ? "working" : "good"
              }
            >
              {liveStatus === "error"
                ? "Reconnecting"
                : liveStatus === "connecting"
                  ? "Connecting"
                  : liveAdded > 0
                    ? `Tailing (+${liveAdded})`
                    : "Tailing"}
            </M.Status>
          ) : undefined
        }
        actions={
          <>
            <div className="inline-flex items-center gap-1">
              <P.NativeSelect
                aria-label="Saved views"
                data-testid="explorer-saved-views-select"
                size="sm"
                value={activeSavedView?.id ?? "default"}
                onChange={(e) => {
                  const found = savedViews.find((v) => v.id === e.target.value);
                  if (found) applySavedView(found);
                }}
                className="w-36 max-w-full sm:w-44 [&_select]:text-base md:[&_select]:text-xs"
              >
                {customViews.length > 0 ? (
                  <>
                    <P.NativeSelectOptGroup label="Built-in">
                      {builtinViews.map((v) => (
                        <P.NativeSelectOption key={v.id} value={v.id}>
                          {v.name}
                        </P.NativeSelectOption>
                      ))}
                    </P.NativeSelectOptGroup>
                    <P.NativeSelectOptGroup label="Saved">
                      {customViews.map((v) => (
                        <P.NativeSelectOption key={v.id} value={v.id}>
                          {v.name}
                        </P.NativeSelectOption>
                      ))}
                    </P.NativeSelectOptGroup>
                  </>
                ) : (
                  savedViews.map((v) => (
                    <P.NativeSelectOption key={v.id} value={v.id}>
                      {v.name}
                    </P.NativeSelectOption>
                  ))
                )}
              </P.NativeSelect>
              <P.Button
                type="button"
                variant="outline"
                size="icon-xs"
                data-testid="explorer-save-view-btn"
                aria-label="Save current filter as a view"
                title="Save current filter as a view"
                onClick={() => {
                  setSaveViewName("");
                  setSaveViewDesc("");
                  setSaveViewError("");
                  setSaveViewOpen(true);
                }}
                className="size-7"
              >
                <BookmarkPlusIcon className="size-3.5" aria-hidden="true" />
              </P.Button>
              {activeSavedView && !activeSavedView.builtin && activeSavedView.persisted && (
                <P.Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  data-testid="explorer-delete-view-btn"
                  aria-label={`Delete saved view ${activeSavedView.name}`}
                  title={`Delete "${activeSavedView.name}"`}
                  onClick={() => setPendingDeleteView(activeSavedView)}
                  className="size-7 border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </P.Button>
              )}
            </div>
            <div className="inline-flex h-7 items-center gap-1.5 rounded-md border border-edge bg-background px-2 text-xs text-soft">
              <P.Switch
                id={liveSwitchId}
                size="sm"
                checked={liveTail}
                onCheckedChange={(checked) => {
                  setLiveTail(checked);
                  if (!checked) setLiveAdded(0);
                }}
              />
              <label htmlFor={liveSwitchId} className="cursor-pointer font-medium select-none">
                Live Tail
              </label>
            </div>
            <P.NativeSelect
              id={rangeSelectId}
              aria-label="Time range"
              size="sm"
              value={timeRange}
              onChange={(e) => {
                const next = e.target.value as TimeRangeId;
                setTimeRange(next);
                if (next !== "custom") setCustomRangeMs(null);
                setSelectedBucketRange(null);
              }}
              className="w-28 [&_select]:text-base md:[&_select]:text-xs"
            >
              {timeRange === "custom" && (
                <P.NativeSelectOption value="custom">Custom range</P.NativeSelectOption>
              )}
              {TIME_RANGE_OPTIONS.map((opt) => (
                <P.NativeSelectOption key={opt.value} value={opt.value}>
                  {opt.label}
                </P.NativeSelectOption>
              ))}
            </P.NativeSelect>
            <P.Button variant="outline" size="sm" onClick={() => setExportOpen(true)}>
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              Export
            </P.Button>
          </>
        }
      />

      {/* 7 Unified Source Tabs Subbar */}
      <M.WorkbenchSubbar
        className="max-lg:h-auto max-lg:min-h-0 max-lg:flex-col max-lg:items-stretch max-lg:gap-0 max-lg:overflow-x-visible max-lg:px-0 max-lg:[&>*:first-child]:no-scrollbar max-lg:[&>*:first-child]:w-full max-lg:[&>*:first-child]:min-w-0 max-lg:[&>*:first-child]:overflow-x-auto max-lg:[&>*:first-child]:overflow-y-hidden max-lg:[&>*:first-child]:border-b max-lg:[&>*:first-child]:px-4 max-lg:[&>*:last-child]:w-full max-lg:[&>*:last-child]:flex-wrap max-lg:[&>*:last-child]:px-4 max-lg:[&>*:last-child]:py-2"
        tabs={
          <M.Tabs
            bare
            label="Telemetry sources"
            tabs={visibleSourceTabs}
            chosen={sourceTab}
            onChoose={(id) => {
              setSourceTab(id as SourceTabId);
              setSelectedBucketRange(null);
            }}
            className="max-lg:pr-4"
          />
        }
        actions={
          <>
            <P.Button
              variant={facetsButtonPressed ? "secondary" : "outline"}
              size="xs"
              data-testid="explorer-facets-btn"
              onClick={handleToggleFacets}
              aria-pressed={facetsButtonPressed}
            >
              <FilterIcon className="size-3" aria-hidden="true" />
              Facets{chips.length > 0 ? ` (${chips.length})` : ""}
            </P.Button>
            <P.Button
              variant={histogramOpen ? "secondary" : "outline"}
              size="xs"
              data-testid="explorer-histogram-btn"
              onClick={handleToggleHistogram}
              aria-pressed={histogramOpen}
            >
              <BarChart3Icon className="size-3" aria-hidden="true" />
              Histogram
            </P.Button>
            <P.Button
              variant={inspectorOpen ? "secondary" : "outline"}
              size="xs"
              data-testid="explorer-inspector-btn"
              onClick={() => setInspectorOpen((open) => !open)}
              aria-pressed={inspectorOpen}
            >
              <PanelRightIcon className="size-3" aria-hidden="true" />
              Inspector
            </P.Button>
          </>
        }
      />

      {/* Structured Query Bar & Stream/Level Strip */}
      <div
        data-testid="explorer-query-bar"
        className="flex-none border-b bg-surface-header px-4 py-2"
      >
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-h-[36px] flex-1 flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1 focus-within:ring-2 focus-within:ring-ring">
              <SearchIcon className="size-3.5 flex-none text-quiet" aria-hidden="true" />

              {activeSlice && (
                <span className="inline-flex min-h-6 max-w-full items-center gap-0.5 rounded-sm border border-brand-accent bg-brand-accent-tint/60 pr-0.5 pl-1.5 font-mono text-[11px] text-brand-accent">
                  <span className="truncate">time:{activeSlice.label}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedBucketRange(null)}
                    aria-label="Remove time slice filter"
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs hover:bg-brand-accent/15"
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                </span>
              )}

              {chips.map((chip, idx) => (
                <span
                  key={`${chip.exclude ? "-" : "+"}${chip.key}:${chip.value}`}
                  className={`inline-flex min-h-6 max-w-full items-center gap-0.5 rounded-sm border pr-0.5 pl-1.5 font-mono text-[11px] ${
                    chip.exclude
                      ? "border-wrong-edge bg-wrong-tint/60 text-wrong"
                      : "border-border bg-sidebar text-foreground"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => flipChip(idx)}
                    title="Click to toggle include/exclude"
                    className="max-w-[220px] truncate text-left"
                  >
                    {chip.exclude ? "-" : ""}
                    {chip.key}:{chip.value}
                  </button>
                  <button
                    type="button"
                    onClick={() => removeChip(idx)}
                    aria-label={`Remove ${chip.key} filter`}
                    className="inline-flex size-6 items-center justify-center rounded-xs text-quiet hover:bg-muted hover:text-foreground"
                  >
                    ×
                  </button>
                </span>
              ))}

              <input
                type="text"
                aria-label="Search logs, LLM requests, traces, and events"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                onKeyDown={handleQueryKeyDown}
                placeholder="Filter attempt:..., source:llm_request, model:..., stream:stderr, step:..., or full-text search..."
                className="h-6 min-w-[160px] flex-1 bg-transparent font-mono text-base text-foreground outline-none placeholder:text-quiet md:text-xs"
              />
            </div>

            {activeSlice && (
              <P.Button variant="outline" size="xs" onClick={() => setSelectedBucketRange(null)}>
                Reset slice
              </P.Button>
            )}

            {activeFilterCount > 0 && (
              <P.Button variant="outline" size="xs" onClick={clearAllFilters}>
                Clear
              </P.Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-quiet">
            <span className="font-medium">Stream:</span>
            {STREAM_QUICK_FILTERS.filter((s) => !(scoped && s === "audit")).map((st) => {
              const active = activeStreamQuick === st;
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSingleQuickFilter("stream", st)}
                  className={`font-mono text-[11px] transition-colors ${
                    active
                      ? "font-semibold text-foreground underline decoration-brand-accent underline-offset-3"
                      : st === "stderr"
                        ? "text-wrong hover:underline"
                        : "text-soft hover:text-foreground hover:underline"
                  }`}
                >
                  {st}
                </button>
              );
            })}
            <span aria-hidden="true">·</span>
            <span className="font-medium">Level:</span>
            {LEVEL_QUICK_FILTERS.map((lv) => {
              const active = activeLevelQuick === lv;
              return (
                <button
                  key={lv}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSingleQuickFilter("level", lv)}
                  className={`font-mono text-[11px] transition-colors ${
                    active
                      ? "font-semibold text-foreground underline decoration-brand-accent underline-offset-3"
                      : lv === "error"
                        ? "text-wrong hover:underline"
                        : lv === "warn"
                          ? "text-needs hover:underline"
                          : "text-soft hover:text-foreground hover:underline"
                  }`}
                >
                  {lv}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Operational Notices (Flat 1px Hairlines, ZERO Colored Left Borders) */}
      {(scoped ||
        truncatedStreams.length > 0 ||
        viewActionError ||
        (error && entries.length > 0)) && (
        <div className="flex flex-none flex-col gap-2 border-b bg-background px-4 py-2">
          {viewActionError && (
            <M.Callout tone="wrong" data-testid="explorer-view-error" className="px-3 py-2">
              <span className="text-xs">{viewActionError}</span>
            </M.Callout>
          )}
          {scoped && (
            <M.Callout tone="info" data-testid="explorer-scoped-notice" className="px-3 py-2">
              <span className="text-xs">
                <strong className="text-foreground">Scoped grant:</strong> Queries are restricted to
                authorized runs. Global system and audit logs are excluded.
              </span>
            </M.Callout>
          )}
          {truncatedStreams.length > 0 && (
            <M.Callout tone="needs" data-testid="explorer-truncated-notice" className="px-3 py-2">
              <span className="text-xs">
                <strong className="text-foreground">
                  Job log truncated at {formatCompactBytes(maxJobLogBytes)} per-job cap (earliest
                  75% + latest 25% kept) · Retention {retentionDays}d
                </strong>{" "}
                — {truncatedStreams.length} {truncatedStreams.length === 1 ? "stream" : "streams"}{" "}
                reached the size cap.
              </span>
            </M.Callout>
          )}
          {error && entries.length > 0 && (
            <M.Callout
              tone="wrong"
              data-testid="explorer-error-banner"
              className="px-3 py-2"
              action={
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => void fetchLogsAndFacets({ quiet: true })}
                >
                  Retry
                </P.Button>
              }
            >
              <span className="text-xs">
                <strong className="text-foreground">Query failed:</strong> {error}
              </span>
            </M.Callout>
          )}
        </div>
      )}

      {/* 24-Bucket Interactive Histogram */}
      {histogramOpen && (
        <div data-testid="explorer-histogram-bar" className="flex-none border-b">
          <M.Histogram
            buckets={mgHistogramBuckets}
            selectedRange={selectedBucketRange}
            onSelectRange={setSelectedBucketRange}
            height={60}
            caption="Activity over time (24 buckets)"
          />
        </div>
      )}

      {/* 3-Pane Resizable Workbench */}
      <M.BesideHost panel={inspectorPanel} className="overflow-hidden">
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Collapsible 224px (w-56) 9-Facet Rail (Desktop) */}
          {facetsOpen && (
            <aside
              aria-label="Facet filters"
              data-testid="explorer-facets-pane"
              className="hidden w-56 flex-none overflow-y-auto border-r bg-sidebar/30 p-3 lg:block"
            >
              <FacetRailContent
                groups={facetGroups}
                chips={chips}
                collapsed={facetCollapsed}
                onToggleGroup={(id) => setFacetCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))}
                onToggleChip={toggleChip}
                onClearChips={() => setChips([])}
              />
            </aside>
          )}

          {/* Center Stream Table */}
          <section
            aria-label="Unified log stream"
            data-testid="explorer-stream-pane"
            data-mg-surface="pane"
            className="@container flex min-w-0 flex-1 flex-col overflow-hidden bg-background"
          >
            <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3 py-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-quiet">
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {entries.length}
                  {totalMatched !== undefined && totalMatched > entries.length
                    ? ` of ${fmtNum(totalMatched)}`
                    : ""}{" "}
                  {entries.length === 1 ? "line" : "lines"}
                </span>
                {activeSlice && (
                  <button
                    type="button"
                    onClick={() => setSelectedBucketRange(null)}
                    className="inline-flex items-center gap-1 rounded-sm border border-brand-accent/60 bg-brand-accent-tint/50 px-1.5 py-0.5 font-mono text-[11px] text-brand-accent hover:bg-brand-accent-tint"
                  >
                    Sliced {activeSlice.label} · Reset
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void fetchLogsAndFacets({ quiet: true })}
                  disabled={refreshing}
                  title="Refresh logs"
                  aria-label="Refresh logs"
                  className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-quiet hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCwIcon
                    className={`size-3 ${refreshing ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center gap-1.5">
                  <label htmlFor={sortSelectId} className="text-quiet">
                    Sort
                  </label>
                  <P.NativeSelect
                    id={sortSelectId}
                    size="sm"
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value as SortOrder)}
                    className="w-28 [&_select]:text-base md:[&_select]:text-xs"
                  >
                    <P.NativeSelectOption value="desc">Newest</P.NativeSelectOption>
                    <P.NativeSelectOption value="asc">Oldest</P.NativeSelectOption>
                    <P.NativeSelectOption value="duration">Slowest</P.NativeSelectOption>
                  </P.NativeSelect>
                </div>
                <M.Segmented
                  small
                  label="Row density"
                  options={DENSITY_OPTIONS}
                  chosen={density}
                  onChoose={setDensity}
                />
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {loading && entries.length === 0 ? (
                <div className="overflow-y-auto p-6">
                  <M.Loading what="Loading persisted logs, LLM requests, and events" />
                </div>
              ) : error && entries.length === 0 ? (
                <div className="overflow-y-auto p-4">
                  <M.Callout
                    tone="wrong"
                    title="Unable to load logs"
                    action={
                      <P.Button
                        variant="outline"
                        size="xs"
                        onClick={() => void fetchLogsAndFacets()}
                      >
                        Retry
                      </P.Button>
                    }
                  >
                    {error}
                  </M.Callout>
                </div>
              ) : entries.length === 0 ? (
                <div className="overflow-y-auto p-6">
                  <M.Empty
                    action={
                      activeFilterCount > 0 ? (
                        <P.Button size="sm" onClick={clearAllFilters}>
                          Reset filters
                        </P.Button>
                      ) : undefined
                    }
                  >
                    {activeFilterCount > 0
                      ? "No logs, LLM requests, traces, or events match these filters."
                      : "No logs recorded yet. Start a campaign run or enroll a machine to stream attempt logs, LLM requests, and events here."}
                  </M.Empty>
                </div>
              ) : (
                <ExplorerStreamTable
                  entries={entries}
                  selectedId={selectedEntry?.id ?? null}
                  density={density}
                  runsById={runsById}
                  machinesById={machinesById}
                  onSelect={handleSelectRow}
                  onKeyDownRow={handleStreamKeyDown}
                  scrollable
                  footer={
                    nextCursor ? (
                      <div className="flex justify-center border-t bg-surface-header/40 px-4 py-3">
                        <P.Button
                          variant="outline"
                          size="sm"
                          disabled={loadingMore}
                          onClick={() => void handleLoadMore()}
                        >
                          {loadingMore ? "Loading older…" : "Load older entries"}
                        </P.Button>
                      </div>
                    ) : undefined
                  }
                />
              )}
            </div>
          </section>
        </div>
      </M.BesideHost>

      {/* Mobile Facets Sheet (< lg / 390px) */}
      <P.Sheet open={mobileFacetsOpen} onOpenChange={setMobileFacetsOpen}>
        <P.SheetContent side="left" className="w-72 overflow-y-auto p-4">
          <P.SheetTitle className="sr-only">Facet filters</P.SheetTitle>
          <P.SheetDescription className="sr-only">
            Filter logs, LLM requests, traces, and events by source, stream, level, run, attempt,
            model, provider, step, machine, and outcome
          </P.SheetDescription>
          <FacetRailContent
            groups={facetGroups}
            chips={chips}
            collapsed={facetCollapsed}
            onToggleGroup={(id) => setFacetCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))}
            onToggleChip={toggleChip}
            onClearChips={() => setChips([])}
          />
        </P.SheetContent>
      </P.Sheet>

      {/* Export Dialog (mounted only while open) */}
      {exportOpen && (
        <ExportLogsDialog
          open={exportOpen}
          onOpenChange={setExportOpen}
          entries={entries}
          queryFilter={queryFilter}
          sortOrder={sortOrder}
          totalMatched={totalMatched}
          selectedRunId={initialRunId}
          bulkExportEnabled={bulkExportEnabled}
        />
      )}

      {/* Save View Dialog */}
      <M.ResponsiveDialog
        open={saveViewOpen}
        onOpenChange={(open) => {
          setSaveViewOpen(open);
          if (!open) setSaveViewError("");
        }}
        title="Save current view"
        description="Persist your active query and filters for quick switching in Logs & Events."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const name = saveViewName.trim();
            if (!name || savingView) return;
            setSavingView(true);
            setSaveViewError("");
            const querySpec = explorerStateToViewQuerySpec({
              sourceTab,
              chips,
              queryText,
              timeRange,
              sortOrder,
            });
            const scopeRunIds =
              grant?.scope?.runIds && grant.scope.runIds.length > 0
                ? [...grant.scope.runIds]
                : undefined;
            const scopeCampaignIds =
              grant?.scope?.campaignIds && grant.scope.campaignIds.length > 0
                ? [...grant.scope.campaignIds]
                : undefined;
            void Api.saveExplorerView(
              {
                name,
                description: saveViewDesc.trim(),
                querySpec,
                ...(scopeRunIds ? { scopeRunIds } : {}),
                ...(scopeCampaignIds ? { scopeCampaignIds } : {}),
              },
              client,
            )
              .then((res) => {
                if (!mountedRef.current) return;
                setPersistedViews((prev) => [
                  ...prev.filter((v) => v.id !== res.view.id),
                  res.view,
                ]);
                setSavedViewId(res.view.id);
                setSaveViewOpen(false);
              })
              .catch((err) => {
                if (mountedRef.current) setSaveViewError(Api.errMsg(err));
              })
              .finally(() => {
                if (mountedRef.current) setSavingView(false);
              });
          }}
          className="flex flex-col gap-3"
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="save-view-name" className="text-xs font-medium text-foreground">
              View name
            </label>
            <P.Input
              id="save-view-name"
              required
              value={saveViewName}
              onChange={(e) => setSaveViewName(e.target.value)}
              placeholder="e.g. Worker stderr on cuda-kernel-port"
              className="h-8 text-base sm:text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="save-view-desc" className="text-xs font-medium text-foreground">
              Description (optional)
            </label>
            <P.Input
              id="save-view-desc"
              value={saveViewDesc}
              onChange={(e) => setSaveViewDesc(e.target.value)}
              placeholder="Short note about what this filter tracks"
              className="h-8 text-base sm:text-xs"
            />
          </div>
          {saveViewError ? (
            <M.Callout tone="wrong" className="px-3 py-2">
              <span className="text-xs">{saveViewError}</span>
            </M.Callout>
          ) : null}
          <div className="flex justify-end gap-2">
            <P.Button
              type="button"
              variant="outline"
              size="sm"
              disabled={savingView}
              onClick={() => setSaveViewOpen(false)}
            >
              Cancel
            </P.Button>
            <P.Button type="submit" size="sm" disabled={savingView || !saveViewName.trim()}>
              {savingView ? "Saving…" : "Save view"}
            </P.Button>
          </div>
        </form>
      </M.ResponsiveDialog>

      {/* Delete Saved View Confirm */}
      <M.Confirm
        open={pendingDeleteView !== null}
        onOpenChange={(open) => {
          if (!open && !deletingView) setPendingDeleteView(null);
        }}
        title={pendingDeleteView ? `Delete "${pendingDeleteView.name}"?` : ""}
        text="This saved Explorer view will be permanently removed."
        keep="Cancel"
        lose={deletingView ? "Deleting…" : "Delete"}
        onLose={() => {
          if (!pendingDeleteView || deletingView) return;
          const target = pendingDeleteView;
          setDeletingView(true);
          setViewActionError("");
          void Api.deleteExplorerView(target.id, client)
            .then(() => {
              if (!mountedRef.current) return;
              setPersistedViews((prev) => prev.filter((v) => v.id !== target.id));
              if (savedViewId === target.id) {
                setSavedViewId("default");
              }
              setPendingDeleteView(null);
            })
            .catch((err) => {
              if (mountedRef.current) {
                setViewActionError(Api.errMsg(err));
                setPendingDeleteView(null);
              }
            })
            .finally(() => {
              if (mountedRef.current) setDeletingView(false);
            });
        }}
      />
    </M.Workbench>
  );
}
