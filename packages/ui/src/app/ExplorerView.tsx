import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  BarChart3Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FilterIcon,
  PanelRightIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./api.ts";

export interface ExplorerViewProps {
  client: ThermiteClient;
  initialRunId?: string;
  onNavigate?: (hash: string) => void;
}

type QueryMode = "visual" | "sql";
type TimeWindow = "1h" | "6h" | "24h" | "all";
type IndexTabId =
  | "all"
  | "attempts"
  | "champions"
  | "jobs_metrics"
  | "runs_compute"
  | "breakers_needs";
type SortOrder = "newest" | "oldest" | "seq";
type Density = "compact" | "detailed";
type InspectorTabId = "fields" | "payload" | "json" | "context";
type FacetKey = "type" | "run" | "machine" | "model" | "outcome";

interface FilterChip {
  key: string;
  value: string;
  exclude: boolean;
}

interface EventField {
  key: string;
  value: string;
  rawValue: string;
}

interface EnrichedEvent {
  raw: Api.EventListItem;
  seq: number;
  at: number;
  type: string;
  runId: string | null;
  machineId: string | null;
  runLabel: string;
  machineLabel: string;
  attemptId: string | null;
  jobId: string | null;
  laneId: string | null;
  modelId: string | null;
  commitRef: string | null;
  outcome: string;
  tone: M.Tone;
  summary: string;
  rightLabel: string;
  rightTone: M.Tone;
  delta: number | null;
  primaryMetric: number | null;
  metricUnit: string | null;
  subject: string;
  fields: readonly EventField[];
  searchText: string;
  isError: boolean;
  isNeed: boolean;
}

interface TimeBucket extends M.HistogramBucket {
  startMs: number;
  endMs: number;
}

interface SqlPreset {
  id: string;
  label: string;
  sql: string;
}

interface SqlResult {
  cols: readonly string[];
  rows: readonly { event: EnrichedEvent; values: Record<string, string | number | null> }[];
  durationMs: number;
  error?: string;
}

interface DiffCacheEntry {
  loading: boolean;
  data?: Api.AttemptDiffResult;
  error?: string;
}

const MODE_OPTIONS: readonly { value: QueryMode; label: string }[] = [
  { value: "visual", label: "Visual Filter" },
  { value: "sql", label: "SQL" },
];

const WINDOW_OPTIONS: readonly { value: TimeWindow; label: string }[] = [
  { value: "1h", label: "1h" },
  { value: "6h", label: "6h" },
  { value: "24h", label: "24h" },
  { value: "all", label: "All" },
];

const WINDOW_MS: Record<Exclude<TimeWindow, "all">, number> = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

const DENSITY_OPTIONS: readonly { value: Density; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "detailed", label: "Detailed" },
];

const INDEX_DEFS: readonly {
  id: IndexTabId;
  label: string;
  match: (ev: EnrichedEvent) => boolean;
}[] = [
  { id: "all", label: "All", match: () => true },
  { id: "attempts", label: "Attempts", match: (e) => e.type.startsWith("attempt.") },
  { id: "champions", label: "Champions", match: (e) => e.type === "attempt.promoted" },
  {
    id: "jobs_metrics",
    label: "Jobs & Metrics",
    match: (e) =>
      e.type.startsWith("job.") || e.type === "attempt.judged" || e.type === "usage.recorded",
  },
  {
    id: "runs_compute",
    label: "Runs & Compute",
    match: (e) => e.type.startsWith("run.") || e.type.startsWith("machine."),
  },
  {
    id: "breakers_needs",
    label: "Breakers & Needs",
    match: (e) =>
      e.type.startsWith("need.") || e.type.startsWith("advisor.") || e.type.startsWith("breaker."),
  },
];

const FACET_DEFS: readonly {
  key: FacetKey;
  label: string;
  get: (ev: EnrichedEvent) => { value: string; display: string; tone?: M.Tone } | null;
}[] = [
  {
    key: "type",
    label: "Event Type",
    get: (e) => ({ value: e.type, display: e.type, tone: e.tone }),
  },
  {
    key: "run",
    label: "Run",
    get: (e) =>
      e.runId
        ? {
            value: e.runId,
            display: e.runLabel !== e.runId ? `${e.runLabel} (${shortId(e.runId)})` : e.runId,
            tone: "working",
          }
        : null,
  },
  {
    key: "machine",
    label: "Machine",
    get: (e) =>
      e.machineId
        ? {
            value: e.machineId,
            display:
              e.machineLabel !== e.machineId
                ? `${e.machineLabel} (${shortId(e.machineId)})`
                : e.machineId,
            tone: "none",
          }
        : null,
  },
  {
    key: "model",
    label: "Model",
    get: (e) => (e.modelId ? { value: e.modelId, display: e.modelId, tone: "none" } : null),
  },
  {
    key: "outcome",
    label: "Outcome",
    get: (e) => (e.outcome ? { value: e.outcome, display: e.outcome, tone: e.tone } : null),
  },
];

const QUICK_FILTERS: readonly { key: string; value: string }[] = [
  { key: "type", value: "attempt.promoted" },
  { key: "type", value: "need.opened" },
  { key: "type", value: "machine.wall_checked" },
];

const SQL_PRESETS: readonly SqlPreset[] = [
  {
    id: "champions",
    label: "Promoted champions",
    sql: [
      "SELECT seq, ts, run, attempt_id, delta, summary",
      "FROM thermite_events",
      "WHERE type = 'attempt.promoted'",
      "ORDER BY seq DESC",
      "LIMIT 50;",
    ].join("\n"),
  },
  {
    id: "needs",
    label: "Open needs",
    sql: [
      "SELECT seq, ts, run, type, outcome, summary",
      "FROM thermite_events",
      "WHERE type IN ('need.opened', 'need.resolved')",
      "ORDER BY seq DESC",
      "LIMIT 50;",
    ].join("\n"),
  },
  {
    id: "walls",
    label: "Wall checks",
    sql: [
      "SELECT seq, ts, machine, type, outcome, summary",
      "FROM thermite_events",
      "WHERE type = 'machine.wall_checked'",
      "ORDER BY seq DESC",
      "LIMIT 50;",
    ].join("\n"),
  },
  {
    id: "all",
    label: "All events",
    sql: [
      "SELECT seq, ts, type, run, machine, outcome, summary",
      "FROM thermite_events",
      "ORDER BY seq DESC",
      "LIMIT 100;",
    ].join("\n"),
  },
];

const SQL_ALL_COLUMNS = [
  "seq",
  "ts",
  "type",
  "run",
  "run_id",
  "machine",
  "machine_id",
  "attempt_id",
  "job_id",
  "lane_id",
  "model",
  "outcome",
  "delta",
  "summary",
] as const;

const INSPECTOR_TABS: readonly { id: InspectorTabId; label: string }[] = [
  { id: "fields", label: "Fields" },
  { id: "payload", label: "Payload & Diff" },
  { id: "json", label: "Raw JSON" },
  { id: "context", label: "Context ±5" },
];

const SENSITIVE_KEY_RE =
  /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?key|session[_-]?id|bearer|signing[_-]?key|key_hash|key)$/i;

const SECRET_STRING_RES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g,
  /-----\s*BEGIN[\s\S]*?KEY\s*-----[\s\S]*?-----\s*END[\s\S]*?KEY\s*-----/gi,
];

const SQL_MUTATION_RE =
  /\b(?:insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|replace|merge|vacuum|call|execute)\b/i;

const CHARTS_STORAGE_KEY = "thermite:explorer-charts";

function readChartsOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const saved = window.localStorage.getItem(CHARTS_STORAGE_KEY);
    return saved !== "false";
  } catch {
    // localStorage can throw in private/restricted browser modes; fall back to charts visible.
    return true;
  }
}

function writeChartsOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CHARTS_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Ignore storage quota or restricted-storage failures; in-memory toggle state still applies.
  }
}

function fmtCompactTokens(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (safe >= 1_000)
    return `${(safe / 1_000).toFixed(safe >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(safe);
}

function fmtUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost < 0) return "";
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 12)}…` : id;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function fmtClockHM(ms: number, includeDate = false): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return includeDate ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}` : hm;
}

function fmtClockHMS(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClockHMS(ms)}`;
}

function fmtNumber(n: number): string {
  if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (Number.isInteger(n)) return String(n);
  return Number(n.toFixed(4)).toString();
}

function fmtDelta(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}${fmtNumber(delta)}`;
}

function buildSubject(ev: Api.EventListItem): string {
  const kind = ev.type.replaceAll(".", "_");
  if (ev.type === "need.opened") return `t.run.${ev.runId ?? "global"}.need.opened`;
  if (ev.type === "need.resolved") return `t.run.${ev.runId ?? "global"}.need.resolved`;
  if (ev.type === "job.finished") {
    return ev.runId
      ? `t.run.${ev.runId}.ev.job_finished`
      : `t.machine.${ev.machineId ?? "unknown"}.ev.job_finished`;
  }
  if (ev.runId) {
    return ev.type.startsWith("attempt.")
      ? `t.run.${ev.runId}.attempt.${ev.type.slice(8)}`
      : `t.run.${ev.runId}.ev.${kind}`;
  }
  if (ev.machineId) return `t.machine.${ev.machineId}.ev.${kind}`;
  return `t.ev.${kind}`;
}

function flattenPayload(
  obj: Record<string, unknown>,
  prefix = "",
  depth = 0,
  out: EventField[] = [],
): EventField[] {
  if (depth > 4) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (prefix === "" && k === "type") continue;
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      const display = v.length > 180 ? `${v.slice(0, 177)}…` : v;
      out.push({ key, value: display, rawValue: v });
    } else if (typeof v === "number" || typeof v === "boolean") {
      const s = String(v);
      out.push({ key, value: s, rawValue: s });
    } else if (Array.isArray(v)) {
      if (v.length === 0) {
        out.push({ key, value: "[]", rawValue: "[]" });
      } else if (v.every((item) => typeof item === "string" || typeof item === "number")) {
        const joined = v.map(String).join(", ");
        out.push({
          key,
          value: joined.length > 140 ? `${joined.slice(0, 137)}…` : joined,
          rawValue: joined,
        });
      } else {
        out.push({ key, value: `[${v.length} items]`, rawValue: String(v.length) });
      }
    } else if (isRecord(v)) {
      const entries = Object.keys(v);
      if (entries.length === 0) {
        out.push({ key, value: "{}", rawValue: "{}" });
      } else {
        flattenPayload(v, key, depth + 1, out);
      }
    }
  }
  return out;
}

function enrichEvent(
  raw: Api.EventListItem,
  runsById: ReadonlyMap<string, Api.RunSummary>,
  machinesById: ReadonlyMap<string, Api.MachineSummary>,
  modelByAttemptId: ReadonlyMap<string, string>,
): EnrichedEvent {
  const p = isRecord(raw.payload) ? raw.payload : {};
  const runObj = raw.runId ? runsById.get(raw.runId) : undefined;
  const machineObj = raw.machineId ? machinesById.get(raw.machineId) : undefined;
  const runLabel = runObj?.campaignName || raw.runId || "";
  const machineLabel = machineObj?.name || raw.machineId || "";

  const scope = isRecord(p.scope) ? p.scope : null;
  const verdict = isRecord(p.verdict) ? p.verdict : null;
  const finding = isRecord(p.finding) ? p.finding : null;
  const metrics = isRecord(p.metrics)
    ? p.metrics
    : verdict && isRecord(verdict.metrics)
      ? verdict.metrics
      : null;

  const attemptId = asStr(p.attemptId) ?? (scope ? asStr(scope.attemptId) : undefined) ?? null;
  const jobId = asStr(p.jobId) ?? null;
  const laneId = asStr(p.laneId) ?? (scope ? asStr(scope.laneId) : undefined) ?? null;
  const directModel = isRecord(p.model)
    ? asStr(p.model.modelId)
    : (asStr(p.model) ?? asStr(p.modelId));
  const modelId = directModel ?? (attemptId ? modelByAttemptId.get(attemptId) : undefined) ?? null;
  const commitRef = asStr(p.commitRef) ?? asStr(p.ref) ?? null;

  const metricDelta = asNum(p.metricDelta) ?? (verdict ? asNum(verdict.metricDelta) : undefined);
  const primaryMetric = metrics ? asNum(metrics.primary) : undefined;
  const metricUnit = metrics ? asStr(metrics.unit) : undefined;

  let outcome = "recorded";
  let tone: M.Tone = "none";
  let summary = "";
  let rightLabel = "";
  let rightTone: M.Tone = "none";
  let isError = false;
  let isNeed = false;

  switch (raw.type) {
    case "run.created": {
      const mode = asStr(p.mode) ?? "run";
      const campId = asStr(p.campaignId);
      outcome = "created";
      tone = "working";
      summary = `Run created (${mode})${runLabel ? ` for ${runLabel}` : campId ? ` for ${campId}` : ""}`;
      rightLabel = mode;
      rightTone = "working";
      break;
    }
    case "run.status_changed": {
      const status = asStr(p.status) ?? "changed";
      const reason = asStr(p.reason);
      outcome = status;
      tone = Api.runTone(status);
      summary = `Run status → ${status}${reason ? ` · ${reason}` : ""}`;
      rightLabel = status;
      rightTone = tone;
      break;
    }
    case "run.config_updated": {
      const patch = isRecord(p.patch) ? Object.keys(p.patch) : [];
      outcome = "updated";
      tone = "none";
      summary = patch.length ? `Config updated (${patch.join(", ")})` : "Run configuration updated";
      rightLabel = "config";
      break;
    }
    case "machine.enrolled": {
      const devs = Array.isArray(p.devices) ? p.devices.length : 0;
      const wallPlugin = asStr(p.wallPlugin) ?? "wall";
      outcome = "enrolled";
      tone = "good";
      summary = `Enrolled ${machineLabel || "machine"} · ${devs} ${devs === 1 ? "device" : "devices"} · ${wallPlugin}`;
      rightLabel = `${devs} dev`;
      rightTone = "good";
      break;
    }
    case "machine.wall_checked": {
      const passed = asBool(p.passed) ?? false;
      const digest = asStr(p.proofDigest);
      const detail = asStr(p.detail);
      outcome = passed ? "passed" : "failed";
      tone = passed ? "good" : "wrong";
      isError = !passed;
      summary = passed
        ? `Wall verified${digest ? ` (${digest.slice(0, 12)})` : ""}`
        : `Wall check failed${detail ? `: ${detail}` : ""}`;
      rightLabel = passed ? "PASS" : "FAIL";
      rightTone = tone;
      break;
    }
    case "machine.status_changed": {
      const status = asStr(p.status) ?? "changed";
      outcome = status;
      tone = Api.machineTone(status);
      isError = status === "offline";
      summary = `Machine ${machineLabel || "runner"} → ${status}`;
      rightLabel = status;
      rightTone = tone;
      break;
    }
    case "job.dispatched": {
      const kind = asStr(p.kind) ?? "job";
      const devs = Array.isArray(p.deviceIds) ? p.deviceIds.map(String) : [];
      outcome = "dispatched";
      tone = "working";
      summary = `Dispatched ${kind}${jobId ? ` ${shortId(jobId)}` : ""}${laneId ? ` on ${laneId}` : ""}${devs.length ? ` (${devs.join(", ")})` : ""}`;
      rightLabel = kind;
      rightTone = "working";
      break;
    }
    case "job.finished": {
      const jobOut = asStr(p.outcome) ?? "finished";
      const errHash = asStr(p.errorHash);
      outcome = jobOut;
      if (jobOut === "ok") {
        tone = "good";
      } else if (jobOut === "timeout" || jobOut === "cancelled") {
        tone = "needs";
        isError = jobOut === "timeout";
      } else {
        tone = "wrong";
        isError = true;
      }
      const mStr =
        primaryMetric !== undefined
          ? `${fmtNumber(primaryMetric)}${metricUnit ? ` ${metricUnit}` : ""}`
          : "";
      summary = `Job ${jobId ? shortId(jobId) : ""} finished (${jobOut})${mStr ? ` · ${mStr}` : ""}${errHash ? ` · ${errHash.slice(0, 10)}` : ""}`;
      rightLabel = mStr || jobOut;
      rightTone = tone;
      break;
    }
    case "attempt.submitted": {
      const subSummary = asStr(p.summary);
      outcome = "submitted";
      tone = "working";
      summary =
        subSummary ||
        `Attempt ${attemptId ? shortId(attemptId) : ""} submitted${laneId ? ` on ${laneId}` : ""}`;
      rightLabel = commitRef ? commitRef.slice(0, 8) : "submitted";
      rightTone = "working";
      break;
    }
    case "attempt.judged": {
      const vOut = (verdict ? asStr(verdict.outcome) : undefined) ?? "judged";
      const vSum = verdict ? asStr(verdict.summary) : undefined;
      const judge = asStr(p.judgePlugin);
      outcome = vOut;
      if (vOut === "improve" || vOut === "pass") {
        tone = "good";
      } else if (vOut === "regress") {
        tone = "needs";
      } else if (vOut === "fail" || vOut === "invalid") {
        tone = "wrong";
        isError = true;
      } else {
        tone = "none";
      }
      summary =
        vSum ||
        `Judged ${attemptId ? shortId(attemptId) : "attempt"}: ${vOut}${judge ? ` (${judge})` : ""}`;
      rightLabel =
        metricDelta !== undefined
          ? fmtDelta(metricDelta)
          : primaryMetric !== undefined
            ? `${fmtNumber(primaryMetric)}${metricUnit ? ` ${metricUnit}` : ""}`
            : vOut;
      rightTone = tone;
      break;
    }
    case "attempt.rejudge_requested": {
      const reason = asStr(p.reason);
      outcome = "rejudge";
      tone = "needs";
      summary = `Rejudge requested${attemptId ? ` for ${shortId(attemptId)}` : ""}${reason ? `: ${reason}` : ""}`;
      rightLabel = "rejudge";
      rightTone = "needs";
      break;
    }
    case "attempt.promoted": {
      outcome = "promoted";
      tone = "good";
      summary = `Promoted champion ${attemptId ? shortId(attemptId) : ""}${commitRef ? ` (${commitRef.slice(0, 8)})` : ""}`;
      rightLabel = metricDelta !== undefined ? fmtDelta(metricDelta) : "promoted";
      rightTone = "good";
      break;
    }
    case "attempt.invalidated": {
      const reason = asStr(p.reason);
      outcome = "invalidated";
      tone = "wrong";
      isError = true;
      summary = `Invalidated ${attemptId ? shortId(attemptId) : "attempt"}${reason ? `: ${reason}` : ""}`;
      rightLabel = "invalid";
      rightTone = "wrong";
      break;
    }
    case "planner.epoch_completed": {
      const epoch = asNum(p.epoch);
      const valid = asBool(p.valid) ?? true;
      const assigns = Array.isArray(p.assignments) ? p.assignments.length : 0;
      const err = asStr(p.error);
      outcome = valid ? "valid" : "invalid";
      tone = valid ? "working" : "wrong";
      isError = !valid;
      summary = valid
        ? `Planner epoch ${epoch !== undefined ? `#${epoch}` : ""} assigned ${assigns} ${assigns === 1 ? "lane" : "lanes"}`
        : `Planner epoch ${epoch !== undefined ? `#${epoch}` : ""} failed${err ? `: ${err}` : ""}`;
      rightLabel = epoch !== undefined ? `epoch #${epoch}` : outcome;
      rightTone = tone;
      break;
    }
    case "research.round_recorded": {
      const dec = asStr(p.decision) ?? "recorded";
      const cert = asStr(p.certainty);
      const rSum = asStr(p.summary);
      outcome = dec;
      tone =
        dec === "support"
          ? "good"
          : dec === "refute"
            ? "wrong"
            : dec === "pivot" || dec === "inconclusive"
              ? "needs"
              : "working";
      summary = rSum || `Research round: ${dec}${cert ? ` (${cert})` : ""}`;
      rightLabel = cert ? `${dec} · ${cert}` : dec;
      rightTone = tone;
      break;
    }
    case "advisor.completed": {
      const role = asStr(p.role) ?? "advisor";
      const fKind = finding ? asStr(finding.kind) : undefined;
      const fSum = finding ? asStr(finding.summary) : undefined;
      const dirs = Array.isArray(p.directives) ? p.directives.length : 0;
      outcome = fKind ?? "completed";
      tone =
        fKind === "gaming"
          ? "wrong"
          : fKind === "defect"
            ? "needs"
            : fKind === "clean"
              ? "good"
              : "working";
      isError = fKind === "gaming";
      summary =
        fSum ||
        `Advisor (${role}) completed${dirs > 0 ? ` · ${dirs} ${dirs === 1 ? "directive" : "directives"}` : ""}`;
      rightLabel = fKind ?? role;
      rightTone = tone;
      break;
    }
    case "need.opened": {
      const kind = asStr(p.kind) ?? "need";
      const nSum = asStr(p.summary);
      outcome = "needs_owner";
      tone = "needs";
      isNeed = true;
      summary = nSum || `Need opened (${kind})`;
      rightLabel = kind;
      rightTone = "needs";
      break;
    }
    case "need.resolved": {
      const res = asStr(p.resolution) ?? "resolved";
      const note = asStr(p.note);
      const needId = asStr(p.needId);
      outcome = res;
      tone = res === "decline" ? "wrong" : "good";
      summary = `Need ${needId ? shortId(needId) : ""} ${res}${note ? ` · ${note}` : ""}`;
      rightLabel = res;
      rightTone = tone;
      break;
    }
    case "git.sync_finished": {
      const ok = asBool(p.ok) ?? false;
      const err = asStr(p.error);
      const prUrl = asStr(p.prUrl);
      outcome = ok ? "synced" : "failed";
      tone = ok ? "good" : "wrong";
      isError = !ok;
      summary = ok
        ? `Git synced ${attemptId ? shortId(attemptId) : ""}${commitRef ? ` → ${commitRef}` : ""}${prUrl ? ` (${prUrl})` : ""}`
        : `Git sync failed${err ? `: ${err}` : ""}`;
      rightLabel = ok ? "synced" : "sync err";
      rightTone = tone;
      break;
    }
    case "usage.recorded": {
      const usage = isRecord(p.usage) ? p.usage : null;
      const role = asStr(p.role);
      const inputTokens = usage ? (asNum(usage.inputTokens) ?? 0) : 0;
      const outputTokens = usage ? (asNum(usage.outputTokens) ?? 0) : 0;
      const cacheReadTokens = usage ? (asNum(usage.cacheReadTokens) ?? 0) : 0;
      const calls = usage ? (asNum(usage.calls) ?? 0) : 0;
      const costUsd =
        usage && typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)
          ? usage.costUsd
          : null;
      const totalTokens = inputTokens + outputTokens;

      outcome = "recorded";
      tone = "none";
      const parts: string[] = [
        `Model usage${role ? ` (${role})` : ""}${modelId ? ` · ${modelId}` : ""}`,
      ];
      if (inputTokens > 0 || outputTokens > 0) {
        const inText = `${fmtCompactTokens(inputTokens)} in${cacheReadTokens > 0 ? ` (${fmtCompactTokens(cacheReadTokens)} cached)` : ""}`;
        parts.push(`${inText} · ${fmtCompactTokens(outputTokens)} out`);
      }
      if (costUsd !== null) {
        parts.push(fmtUsd(costUsd));
      }
      if (calls > 1) {
        parts.push(`${calls} calls`);
      }
      summary = parts.join(" · ");
      const tokLabel = totalTokens > 0 ? `${fmtCompactTokens(totalTokens)} tok` : "usage";
      rightLabel = costUsd !== null ? `${tokLabel} · ${fmtUsd(costUsd)}` : tokLabel;
      rightTone = "none";
      break;
    }
    default: {
      const fallbackOut = asStr(p.outcome) ?? asStr(p.status) ?? "recorded";
      const fallbackSum =
        asStr(p.summary) ?? asStr(p.reason) ?? asStr(p.detail) ?? asStr(p.message);
      outcome = fallbackOut;
      if (
        raw.type.startsWith("breaker.") ||
        fallbackOut.includes("error") ||
        fallbackOut.includes("fail") ||
        fallbackOut.includes("crash")
      ) {
        tone = "wrong";
        isError = true;
      } else if (raw.type.startsWith("need.")) {
        tone = "needs";
        isNeed = true;
      } else if (fallbackOut === "ok" || fallbackOut === "promoted") {
        tone = "good";
      }
      summary = fallbackSum || `${raw.type}${runLabel ? ` on ${runLabel}` : ""}`;
      rightLabel = fallbackOut;
      rightTone = tone;
    }
  }

  const subject = buildSubject(raw);
  const topFields: EventField[] = [
    { key: "seq", value: `#${raw.seq}`, rawValue: String(raw.seq) },
    { key: "at", value: fmtDateTime(raw.at), rawValue: String(raw.at) },
    { key: "type", value: raw.type, rawValue: raw.type },
    { key: "outcome", value: outcome, rawValue: outcome },
  ];
  if (raw.runId) {
    topFields.push({
      key: "run",
      value: runLabel !== raw.runId ? `${runLabel} (${raw.runId})` : raw.runId,
      rawValue: raw.runId,
    });
  }
  if (raw.machineId) {
    topFields.push({
      key: "machine",
      value: machineLabel !== raw.machineId ? `${machineLabel} (${raw.machineId})` : raw.machineId,
      rawValue: raw.machineId,
    });
  }
  if (modelId) topFields.push({ key: "model", value: modelId, rawValue: modelId });
  const seenKeys = new Set(topFields.map((f) => f.key));
  const payloadFields = flattenPayload(p).filter((f) => {
    if (seenKeys.has(f.key)) return false;
    if (f.key === "runId" && raw.runId) return false;
    if (f.key === "machineId" && raw.machineId) return false;
    return true;
  });
  const fields = [...topFields, ...payloadFields];

  const searchParts = [
    `#${raw.seq}`,
    String(raw.seq),
    raw.type,
    subject,
    raw.runId ?? "",
    runLabel,
    raw.machineId ?? "",
    machineLabel,
    attemptId ?? "",
    jobId ?? "",
    laneId ?? "",
    modelId ?? "",
    commitRef ?? "",
    outcome,
    summary,
    ...payloadFields.map((f) => `${f.key}:${f.rawValue}`),
  ];

  return {
    raw,
    seq: raw.seq,
    at: raw.at,
    type: raw.type,
    runId: raw.runId,
    machineId: raw.machineId,
    runLabel,
    machineLabel,
    attemptId,
    jobId,
    laneId,
    modelId,
    commitRef,
    outcome,
    tone,
    summary,
    rightLabel,
    rightTone,
    delta: metricDelta ?? null,
    primaryMetric: primaryMetric ?? null,
    metricUnit: metricUnit ?? null,
    subject,
    fields,
    searchText: searchParts.join(" ").toLowerCase(),
    isError,
    isNeed,
  };
}

function parseQueryInput(raw: string): { inlineChips: FilterChip[]; terms: string[] } {
  const inlineChips: FilterChip[] = [];
  const terms: string[] = [];
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  for (const tok of tokens) {
    const cleaned = tok.replace(/^"|"$/g, "");
    const m = /^(-?)([a-zA-Z0-9_.-]+):(.+)$/.exec(cleaned);
    if (m?.[2] && m[3]) {
      inlineChips.push({
        exclude: m[1] === "-",
        key: m[2].toLowerCase(),
        value: m[3].replace(/^"|"$/g, ""),
      });
    } else if (cleaned.trim()) {
      terms.push(cleaned.toLowerCase());
    }
  }
  return { inlineChips, terms };
}

function matchChip(ev: EnrichedEvent, key: string, rawVal: string): boolean {
  const k = key.toLowerCase();
  const v = rawVal.toLowerCase();
  if (k === "type" || k === "kind") {
    return ev.type.toLowerCase() === v || ev.type.toLowerCase().startsWith(v);
  }
  if (k === "run" || k === "run_id" || k === "runid") {
    return (
      (ev.runId?.toLowerCase() ?? "") === v ||
      ev.runLabel.toLowerCase() === v ||
      ev.runLabel.toLowerCase().includes(v)
    );
  }
  if (k === "machine" || k === "machine_id" || k === "machineid") {
    return (
      (ev.machineId?.toLowerCase() ?? "") === v ||
      ev.machineLabel.toLowerCase() === v ||
      ev.machineLabel.toLowerCase().includes(v)
    );
  }
  if (k === "model" || k === "model_id") return (ev.modelId?.toLowerCase() ?? "") === v;
  if (k === "outcome" || k === "verdict" || k === "status") {
    return ev.outcome.toLowerCase() === v;
  }
  if (k === "attempt" || k === "attempt_id" || k === "attemptid") {
    return (ev.attemptId?.toLowerCase() ?? "") === v.replace(/^#/, "");
  }
  if (k === "job" || k === "job_id" || k === "jobid") {
    return (ev.jobId?.toLowerCase() ?? "") === v;
  }
  if (k === "lane" || k === "lane_id" || k === "laneid") {
    return (ev.laneId?.toLowerCase() ?? "") === v;
  }
  if (k === "seq") {
    return String(ev.seq) === v.replace(/^#/, "");
  }
  return ev.fields.some(
    (f) =>
      f.key.toLowerCase() === k && (f.rawValue.toLowerCase() === v || f.value.toLowerCase() === v),
  );
}

function computeWindowBounds(
  events: readonly EnrichedEvent[],
  windowKey: TimeWindow,
): { startMs: number; endMs: number } {
  const now = Date.now();
  let minAt = Number.POSITIVE_INFINITY;
  let maxAt = 0;
  for (const ev of events) {
    if (ev.at < minAt) minAt = ev.at;
    if (ev.at > maxAt) maxAt = ev.at;
  }
  if (windowKey !== "all") {
    const endMs = Math.max(now, maxAt);
    return { startMs: endMs - WINDOW_MS[windowKey], endMs };
  }
  if (!Number.isFinite(minAt) || maxAt === 0) {
    return { startMs: now - 60 * 60 * 1000, endMs: now };
  }
  const span = Math.max(60_000, maxAt - minAt);
  const pad = Math.min(60_000, Math.round(span * 0.02));
  return { startMs: minAt - pad, endMs: maxAt + pad };
}

function buildBuckets(
  events: readonly EnrichedEvent[],
  startMs: number,
  endMs: number,
): TimeBucket[] {
  const count = 24;
  const span = Math.max(60_000, endMs - startMs);
  const step = span / count;
  const includeDate = span > 24 * 60 * 60 * 1000;
  const buckets: TimeBucket[] = Array.from({ length: count }, (_, idx) => {
    const bStart = startMs + idx * step;
    const bEnd = startMs + (idx + 1) * step;
    const label = fmtClockHM(bStart, includeDate);
    return {
      label,
      startMs: bStart,
      endMs: bEnd,
      total: 0,
      good: 0,
      working: 0,
      needs: 0,
      wrong: 0,
    };
  });

  for (const ev of events) {
    if (ev.at < startMs || ev.at > endMs) continue;
    const idx = Math.min(count - 1, Math.max(0, Math.floor((ev.at - startMs) / step)));
    const b = buckets[idx];
    if (!b) continue;
    b.total += 1;
    if (ev.tone === "good") b.good = (b.good ?? 0) + 1;
    else if (ev.tone === "working") b.working = (b.working ?? 0) + 1;
    else if (ev.tone === "needs") b.needs = (b.needs ?? 0) + 1;
    else if (ev.tone === "wrong") b.wrong = (b.wrong ?? 0) + 1;
  }

  return buckets;
}

function filterEvents(
  events: readonly EnrichedEvent[],
  opts: {
    startMs: number;
    endMs: number;
    indexTab: IndexTabId;
    chips: readonly FilterChip[];
    queryText: string;
    slice: { startMs: number; endMs: number; inclusiveEnd: boolean } | null;
    skipIndex?: boolean;
    skipSlice?: boolean;
    skipFacetKey?: FacetKey;
  },
): EnrichedEvent[] {
  const idxDef = INDEX_DEFS.find((d) => d.id === opts.indexTab) ?? INDEX_DEFS[0];
  const { inlineChips, terms } = parseQueryInput(opts.queryText);
  const allChips = [...opts.chips, ...inlineChips];

  const includeByKey = new Map<string, string[]>();
  const excludes: FilterChip[] = [];
  for (const chip of allChips) {
    if (chip.exclude) {
      excludes.push(chip);
    } else if (!opts.skipFacetKey || chip.key !== opts.skipFacetKey) {
      const list = includeByKey.get(chip.key) ?? [];
      list.push(chip.value);
      includeByKey.set(chip.key, list);
    }
  }

  return events.filter((ev) => {
    if (ev.at < opts.startMs || ev.at > opts.endMs) return false;
    if (!opts.skipSlice && opts.slice) {
      const afterEnd = opts.slice.inclusiveEnd
        ? ev.at > opts.slice.endMs
        : ev.at >= opts.slice.endMs;
      if (ev.at < opts.slice.startMs || afterEnd) return false;
    }
    if (!opts.skipIndex && idxDef && !idxDef.match(ev)) return false;

    for (const [k, vals] of includeByKey.entries()) {
      if (!vals.some((v) => matchChip(ev, k, v))) return false;
    }
    for (const ex of excludes) {
      if (matchChip(ev, ex.key, ex.value)) return false;
    }
    if (terms.length > 0) {
      if (!terms.every((t) => ev.searchText.includes(t))) return false;
    }
    return true;
  });
}

function scrubString(input: string): string {
  let out = input;
  for (const re of SECRET_STRING_RES) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function redactValue(value: unknown, key?: string, depth = 0): unknown {
  if (key && SENSITIVE_KEY_RE.test(key)) return "[REDACTED]";
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, undefined, depth + 1));
  if (isRecord(value)) {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      clean[k] = redactValue(v, k, depth + 1);
    }
    return clean;
  }
  return value;
}

function buildRedactedJsonl(events: readonly EnrichedEvent[]): string {
  return events
    .map((ev) =>
      JSON.stringify({
        schema: "thermite.ledger.v1",
        redacted: true,
        seq: ev.seq,
        at: ev.at,
        ts: new Date(ev.at).toISOString(),
        subject: ev.subject,
        type: ev.type,
        runId: ev.runId,
        run: ev.runLabel || null,
        machineId: ev.machineId,
        machine: ev.machineLabel || null,
        attemptId: ev.attemptId,
        model: ev.modelId,
        outcome: ev.outcome,
        summary: scrubString(ev.summary),
        payload: redactValue(ev.raw.payload),
      }),
    )
    .join("\n");
}

function buildSqlFromFilters(chips: readonly FilterChip[], timeWindow: TimeWindow): string {
  const whereParts: string[] = [];
  for (const c of chips) {
    const op = c.exclude ? "!=" : "=";
    const val = c.value.replaceAll("'", "''");
    if (c.key === "type" || c.key === "kind") whereParts.push(`type ${op} '${val}'`);
    else if (c.key === "run" || c.key === "run_id") whereParts.push(`run_id ${op} '${val}'`);
    else if (c.key === "machine" || c.key === "machine_id") {
      whereParts.push(`machine_id ${op} '${val}'`);
    } else if (c.key === "model" || c.key === "model_id") {
      whereParts.push(`model ${op} '${val}'`);
    } else if (c.key === "outcome" || c.key === "verdict") {
      whereParts.push(`outcome ${op} '${val}'`);
    } else if (c.key === "attempt" || c.key === "attempt_id") {
      whereParts.push(`attempt_id ${op} '${val}'`);
    }
  }
  const lines = ["SELECT seq, ts, type, run, machine, outcome, summary", "FROM thermite_events"];
  if (whereParts.length > 0) lines.push(`WHERE ${whereParts.join("\n  AND ")}`);
  lines.push("ORDER BY seq DESC");
  lines.push(`LIMIT ${timeWindow === "all" ? 100 : 50};`);
  return lines.join("\n");
}

function projectSqlRow(ev: EnrichedEvent): Record<string, string | number | null> {
  return {
    seq: ev.seq,
    at: ev.at,
    ts: fmtDateTime(ev.at),
    type: ev.type,
    run: ev.runLabel || null,
    run_id: ev.runId,
    machine: ev.machineLabel || null,
    machine_id: ev.machineId,
    attempt_id: ev.attemptId,
    job_id: ev.jobId,
    lane_id: ev.laneId,
    model: ev.modelId,
    outcome: ev.outcome,
    delta: ev.delta,
    summary: ev.summary,
  };
}

function evalPredicate(row: Record<string, string | number | null>, rawExpr: string): boolean {
  const expr = rawExpr.trim().replace(/^\(+|\)+$/g, "");
  if (!expr) return true;

  const nullM = /^([a-z_][a-z0-9_]*)\s+IS\s+(NOT\s+)?NULL$/i.exec(expr);
  if (nullM?.[1]) {
    const val = row[nullM[1].toLowerCase()];
    const isNull = val === null || val === undefined || val === "";
    return nullM[2] ? !isNull : isNull;
  }

  const inM = /^([a-z_][a-z0-9_]*)\s+(NOT\s+)?IN\s*\(([^)]+)\)$/i.exec(expr);
  if (inM?.[1] && inM[3]) {
    const rawVal = row[inM[1].toLowerCase()];
    const cur = rawVal == null ? "" : String(rawVal).toLowerCase();
    const list = inM[3]
      .split(",")
      .map((s) => s.trim().replace(/^'|'$/g, "").toLowerCase())
      .filter(Boolean);
    const matched = list.includes(cur);
    return inM[2] ? !matched : matched;
  }

  const likeM = /^([a-z_][a-z0-9_]*)\s+(NOT\s+)?I?LIKE\s+'([^']*)'$/i.exec(expr);
  if (likeM?.[1] && likeM[3] !== undefined) {
    const rawVal = row[likeM[1].toLowerCase()];
    const cur = rawVal == null ? "" : String(rawVal).toLowerCase();
    const escaped = likeM[3]
      .toLowerCase()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll("%", ".*")
      .replaceAll("_", ".");
    const matched = new RegExp(`^${escaped}$`, "i").test(cur);
    return likeM[2] ? !matched : matched;
  }

  const cmpM = /^([a-z_][a-z0-9_]*)\s*(=|!=|<>|>=|<=|>|<)\s*(?:'([^']*)'|(-?\d+(?:\.\d+)?))$/i.exec(
    expr,
  );
  if (cmpM?.[1] && cmpM[2]) {
    const col = cmpM[1].toLowerCase();
    const op = cmpM[2];
    const rowVal = row[col];
    if (cmpM[4] !== undefined) {
      const target = Number(cmpM[4]);
      const actual = typeof rowVal === "number" ? rowVal : Number(rowVal);
      if (!Number.isFinite(actual)) return false;
      if (op === "=") return actual === target;
      if (op === "!=" || op === "<>") return actual !== target;
      if (op === ">") return actual > target;
      if (op === ">=") return actual >= target;
      if (op === "<") return actual < target;
      if (op === "<=") return actual <= target;
    } else if (cmpM[3] !== undefined) {
      const actual = rowVal == null ? "" : String(rowVal).toLowerCase();
      const target = cmpM[3].toLowerCase();
      if (op === "=") return actual === target;
      if (op === "!=" || op === "<>") return actual !== target;
      if (op === ">") return actual > target;
      if (op === ">=") return actual >= target;
      if (op === "<") return actual < target;
      if (op === "<=") return actual <= target;
    }
  }
  return true;
}

function evalWhereClause(row: Record<string, string | number | null>, clause: string): boolean {
  const orGroups = clause.split(/\bOR\b/i);
  return orGroups.some((group) =>
    group.split(/\bAND\b/i).every((part) => evalPredicate(row, part)),
  );
}

function runClientSql(
  sqlText: string,
  events: readonly EnrichedEvent[],
  overrideSort?: { col: string; dir: "asc" | "desc" } | null,
): SqlResult {
  const t0 = performance.now();
  const trimmed = sqlText.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    return {
      cols: ["seq", "ts", "type", "run", "outcome", "summary"],
      rows: [],
      durationMs: 0,
      error: "Enter a SELECT query over thermite_events.",
    };
  }
  if (SQL_MUTATION_RE.test(trimmed) || !/^SELECT\b/i.test(trimmed)) {
    return {
      cols: ["seq", "ts", "type", "run", "outcome", "summary"],
      rows: [],
      durationMs: Math.round((performance.now() - t0) * 10) / 10,
      error: "Read-only client projection: only SELECT queries over thermite_events are allowed.",
    };
  }

  const selectM = /^SELECT\s+([\s\S]+?)\s+FROM\s+([a-z_][a-z0-9_]*)/i.exec(trimmed);
  if (!selectM?.[1]) {
    return {
      cols: ["seq", "ts", "type", "run", "outcome", "summary"],
      rows: [],
      durationMs: Math.round((performance.now() - t0) * 10) / 10,
      error: "Query must start with SELECT <columns> FROM thermite_events.",
    };
  }

  const colSpec = selectM[1].trim();
  const cols: string[] =
    colSpec === "*"
      ? [...SQL_ALL_COLUMNS]
      : colSpec
          .split(",")
          .map((part) => {
            const cleaned = part.trim();
            const aliasM = /^([a-z_][a-z0-9_]*)(?:\s+AS\s+([a-z_][a-z0-9_]*))?$/i.exec(cleaned);
            return (aliasM?.[1] ?? cleaned).toLowerCase();
          })
          .filter(Boolean);

  const rest = trimmed.slice(selectM[0].length);
  const whereM = /\bWHERE\s+([\s\S]+?)(?=\bORDER\s+BY\b|\bLIMIT\b|$)/i.exec(rest);
  const orderM = /\bORDER\s+BY\s+([a-z_][a-z0-9_]*)(?:\s+(ASC|DESC))?/i.exec(rest);
  const limitM = /\bLIMIT\s+(\d+)/i.exec(rest);

  const whereClause = whereM?.[1]?.trim() ?? "";
  const sortCol = overrideSort?.col ?? orderM?.[1]?.toLowerCase() ?? "seq";
  const sortDir: "asc" | "desc" =
    overrideSort?.dir ?? (orderM?.[2]?.toUpperCase() === "ASC" ? "asc" : "desc");
  const limit = limitM?.[1] ? Math.min(500, Math.max(1, Number(limitM[1]))) : 100;

  let projected = events.map((event) => ({ event, values: projectSqlRow(event) }));
  if (whereClause) {
    projected = projected.filter((r) => evalWhereClause(r.values, whereClause));
  }

  projected.sort((a, b) => {
    const av = a.values[sortCol];
    const bv = b.values[sortCol];
    if (av === bv) return (b.event.seq - a.event.seq) * (sortDir === "asc" ? -1 : 1);
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "number" && typeof bv === "number") {
      return sortDir === "asc" ? av - bv : bv - av;
    }
    const cmp = String(av).localeCompare(String(bv));
    return sortDir === "asc" ? cmp : -cmp;
  });

  const rows = projected.slice(0, limit);
  const durationMs = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10);
  return {
    cols: cols.length > 0 ? cols : ["seq", "ts", "type", "run", "outcome", "summary"],
    rows,
    durationMs,
  };
}

function FacetRailContent({
  events,
  startMs,
  endMs,
  indexTab,
  chips,
  queryText,
  slice,
  collapsed,
  onToggleGroup,
  onToggleChip,
  onClearChips,
}: {
  events: readonly EnrichedEvent[];
  startMs: number;
  endMs: number;
  indexTab: IndexTabId;
  chips: readonly FilterChip[];
  queryText: string;
  slice: { startMs: number; endMs: number; inclusiveEnd: boolean } | null;
  collapsed: Readonly<Record<string, boolean>>;
  onToggleGroup: (key: FacetKey) => void;
  onToggleChip: (key: string, value: string, exclude?: boolean) => void;
  onClearChips: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2 border-b pb-2">
        <span className="text-xs font-semibold tracking-tight text-foreground">Facets</span>
        {chips.length > 0 && (
          <button
            type="button"
            onClick={onClearChips}
            className="text-[11px] font-medium text-brand-accent hover:underline"
          >
            Reset ({chips.length})
          </button>
        )}
      </div>

      {FACET_DEFS.map((fg) => {
        const pool = filterEvents(events, {
          startMs,
          endMs,
          indexTab,
          chips,
          queryText,
          slice,
          skipFacetKey: fg.key,
        });
        const map = new Map<string, { display: string; count: number; tone: M.Tone }>();
        for (const ev of pool) {
          const item = fg.get(ev);
          if (!item) continue;
          const prev = map.get(item.value);
          if (prev) prev.count += 1;
          else map.set(item.value, { display: item.display, count: 1, tone: item.tone ?? "none" });
        }
        for (const c of chips) {
          if (c.key === fg.key && !map.has(c.value)) {
            map.set(c.value, { display: c.value, count: 0, tone: "none" });
          }
        }
        const entries = [...map.entries()].sort(
          (a, b) => b[1].count - a[1].count || a[1].display.localeCompare(b[1].display),
        );
        const maxCount = Math.max(1, ...entries.map(([, info]) => info.count));
        const isClosed = Boolean(collapsed[fg.key]);

        return (
          <div key={fg.key} className="border-b pb-2.5 last:border-b-0">
            <button
              type="button"
              aria-expanded={!isClosed}
              onClick={() => onToggleGroup(fg.key)}
              className="flex w-full items-center justify-between py-1 text-left text-[11.5px] font-semibold text-soft transition-colors hover:text-foreground"
            >
              <span>{fg.label}</span>
              <span className="inline-flex items-center gap-1 text-quiet">
                <span className="font-mono text-[10.5px] font-normal tabular-nums">
                  {entries.length}
                </span>
                {isClosed ? (
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                )}
              </span>
            </button>

            {!isClosed && (
              <div className="mt-1 flex flex-col gap-1">
                {entries.length === 0 ? (
                  <p className="px-1 py-0.5 text-[11px] text-quiet">No values in window</p>
                ) : (
                  entries.slice(0, 12).map(([val, info]) => {
                    const checked = chips.some(
                      (c) =>
                        c.key === fg.key &&
                        c.value.toLowerCase() === val.toLowerCase() &&
                        !c.exclude,
                    );
                    const pct = Math.round((info.count / maxCount) * 100);
                    return (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={checked}
                        onClick={() => onToggleChip(fg.key, val, false)}
                        title={info.display}
                        className={`flex w-full flex-col gap-1 rounded-sm px-1.5 py-1 text-left transition-colors ${
                          checked ? "bg-muted text-foreground" : "hover:bg-muted/60"
                        }`}
                      >
                        <span className="flex w-full items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className={`inline-flex size-3.5 flex-none items-center justify-center rounded-[3px] border ${
                              checked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-input bg-background"
                            }`}
                          >
                            {checked && <CheckIcon className="size-2.5" />}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                            {info.display}
                          </span>
                        </span>
                        <span className="flex w-full items-center justify-end pl-5">
                          <M.UtilBar
                            pct={pct}
                            label={String(info.count)}
                            tone={checked ? "working" : info.tone}
                            widthClass="w-16"
                            className="w-full justify-between"
                          />
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PayloadHighlights({ ev }: { ev: EnrichedEvent }) {
  const p = isRecord(ev.raw.payload) ? ev.raw.payload : {};
  const verdict = isRecord(p.verdict) ? p.verdict : null;
  const finding = isRecord(p.finding) ? p.finding : null;
  const actor = isRecord(p.actor) ? p.actor : null;
  const devices = Array.isArray(p.devices) ? p.devices : null;

  const stats: { label: string; value: string; tone?: M.Tone }[] = [];
  if (ev.primaryMetric !== null) {
    stats.push({
      label: "Primary metric",
      value: `${fmtNumber(ev.primaryMetric)}${ev.metricUnit ? ` ${ev.metricUnit}` : ""}`,
      tone: ev.tone,
    });
  }
  if (ev.delta !== null) {
    stats.push({
      label: "Metric delta",
      value: fmtDelta(ev.delta),
      tone: ev.delta > 0 ? "good" : ev.delta < 0 ? "wrong" : "none",
    });
  }
  if (verdict && asStr(verdict.outcome)) {
    stats.push({ label: "Verdict", value: asStr(verdict.outcome) ?? "", tone: ev.tone });
  }
  if (asStr(p.judgePlugin)) {
    stats.push({ label: "Judge", value: asStr(p.judgePlugin) ?? "" });
  }
  if (ev.commitRef) {
    stats.push({ label: "Commit ref", value: ev.commitRef.slice(0, 12) });
  }
  if (ev.laneId) {
    stats.push({ label: "Lane", value: ev.laneId });
  }
  if (ev.modelId) stats.push({ label: "Model", value: ev.modelId });
  const usage = isRecord(p.usage) ? p.usage : null;
  if (usage) {
    const inTok = asNum(usage.inputTokens) ?? 0;
    const outTok = asNum(usage.outputTokens) ?? 0;
    const cacheRead = asNum(usage.cacheReadTokens) ?? 0;
    const costUsd =
      typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? usage.costUsd : null;
    if (inTok > 0 || outTok > 0) {
      stats.push({
        label: "Tokens",
        value: `${fmtCompactTokens(inTok)} in · ${fmtCompactTokens(outTok)} out`,
      });
    }
    if (cacheRead > 0) {
      stats.push({ label: "Cache read", value: `${fmtCompactTokens(cacheRead)} tok` });
    }
    if (costUsd !== null) {
      stats.push({ label: "Cost", value: fmtUsd(costUsd) });
    }
  }
  if (ev.jobId) {
    stats.push({ label: "Job ID", value: shortId(ev.jobId) });
  }
  if (asStr(p.proofDigest)) {
    stats.push({ label: "Wall proof", value: (asStr(p.proofDigest) ?? "").slice(0, 14) });
  }
  if (actor && asStr(actor.principalId)) {
    stats.push({ label: "Actor", value: asStr(actor.principalId) ?? "" });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-md border bg-sidebar/50 p-3 text-xs">
        <div className="font-semibold text-foreground">{ev.type}</div>
        <p className="mt-1 leading-relaxed text-soft">{ev.summary}</p>
        {finding && asStr(finding.evidence) && (
          <p className="mt-2 border-t pt-2 font-mono text-[11px] text-quiet">
            {asStr(finding.evidence)}
          </p>
        )}
      </div>

      {stats.length > 0 && (
        <div className="grid grid-cols-2 divide-x divide-y border-y">
          {stats.slice(0, 6).map((st) => (
            <div key={st.label} className="min-w-0 px-2.5 py-2">
              <div className="text-[11px] text-quiet">{st.label}</div>
              <div
                className={`truncate font-mono text-xs font-semibold tabular-nums ${
                  st.tone ? M.toneText[st.tone] : "text-foreground"
                }`}
              >
                {st.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {devices && devices.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-[11.5px] font-semibold text-soft">
            Enrolled devices ({devices.length})
          </div>
          <div className="divide-y rounded-md border bg-card">
            {devices.map((rawDev, idx) => {
              const d = isRecord(rawDev) ? rawDev : {};
              const id = asStr(d.id) ?? `dev-${idx}`;
              const name = asStr(d.name) ?? id;
              const kind = asStr(d.kind) ?? "device";
              const mem = asNum(d.memoryBytes);
              return (
                <div
                  key={id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                >
                  <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
                  <span className="flex-none font-mono text-[11px] text-quiet">
                    {kind}
                    {mem ? ` · ${Api.formatBytes(mem)}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {ev.fields.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-[11.5px] font-semibold text-soft">Structured payload</div>
          <div className="divide-y rounded-md border bg-card">
            {ev.fields.slice(0, 14).map((f) => (
              <div key={f.key} className="flex items-baseline justify-between gap-3 px-2.5 py-1.5">
                <span className="shrink-0 font-mono text-[11px] text-quiet">{f.key}</span>
                <span className="min-w-0 break-all text-right font-mono text-[11px] text-foreground">
                  {f.value}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ExportJsonlDialog({
  open,
  onOpenChange,
  events,
  timeWindow,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  events: readonly EnrichedEvent[];
  timeWindow: TimeWindow;
}) {
  const [copied, setCopied] = useState(false);
  const fullJsonl = useMemo(() => (open ? buildRedactedJsonl(events) : ""), [open, events]);
  const preview = useMemo(() => {
    if (!fullJsonl) return '{"note":"No events match the active filter"}';
    return fullJsonl.split("\n").slice(0, 25).join("\n");
  }, [fullJsonl]);
  const filename = `thermite-explorer-${timeWindow}.jsonl`;

  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);

  const handleCopy = () => {
    void M.copyText(fullJsonl).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleDownload = () => {
    const blob = new Blob([fullJsonl ? `${fullJsonl}\n` : ""], {
      type: "application/x-ndjson;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Export Redacted JSONL"
      description={`NDJSON export over ${events.length} currently matched ledger ${events.length === 1 ? "event" : "events"}.`}
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2 rounded-md border border-good/30 bg-good-tint/50 px-3 py-2 text-xs text-good">
          <ShieldCheckIcon className="size-4 flex-none" aria-hidden="true" />
          <span>
            Redaction active: token, secret, password, key, cookie, and credential fields are
            scrubbed before export.
          </span>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs text-quiet">
            <span>
              Preview ({Math.min(25, events.length)} of {events.length} lines)
            </span>
            <span className="font-mono">{filename}</span>
          </div>
          <pre className="max-h-72 overflow-auto rounded-md border bg-sidebar p-3 font-mono text-[11px] leading-relaxed text-foreground">
            {preview}
          </pre>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <P.Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Close
          </P.Button>
          <P.Button variant="outline" size="sm" onClick={handleCopy} disabled={!events.length}>
            {copied ? (
              <>
                <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <CopyIcon className="size-3.5" aria-hidden="true" />
                Copy JSONL
              </>
            )}
          </P.Button>
          <P.Button size="sm" onClick={handleDownload} disabled={!events.length}>
            <DownloadIcon className="size-3.5" aria-hidden="true" />
            Download .jsonl
          </P.Button>
        </div>
      </div>
    </M.ResponsiveDialog>
  );
}

export function ExplorerView({ client, initialRunId, onNavigate }: ExplorerViewProps) {
  const liveSwitchId = useId();
  const sortSelectId = useId();

  const [rawEvents, setRawEvents] = useState<Api.EventListItem[]>([]);
  const [runs, setRuns] = useState<Api.RunSummary[]>([]);
  const [machines, setMachines] = useState<Api.MachineSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [scopedRunLoaded, setScopedRunLoaded] = useState<string | undefined>(initialRunId);

  const [mode, setMode] = useState<QueryMode>("visual");
  const [timeWindow, setTimeWindow] = useState<TimeWindow>("all");
  const [indexTab, setIndexTab] = useState<IndexTabId>("all");
  const [liveTail, setLiveTail] = useState(false);
  const [liveAdded, setLiveAdded] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);

  const [chips, setChips] = useState<FilterChip[]>(() =>
    initialRunId ? [{ key: "run", value: initialRunId, exclude: false }] : [],
  );
  const [queryText, setQueryText] = useState("");
  const [selectedBucketRange, setSelectedBucketRange] = useState<[number, number] | null>(null);
  const [sortOrder, setSortOrder] = useState<SortOrder>("newest");
  const [density, setDensity] = useState<Density>("compact");

  const [chartsOpen, setChartsOpen] = useState<boolean>(readChartsOpen);
  const [facetsOpen, setFacetsOpen] = useState(true);
  const [mobileFacetsOpen, setMobileFacetsOpen] = useState(false);
  const [isDesktopLg, setIsDesktopLg] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.matchMedia("(min-width: 1024px)").matches,
  );
  const [facetCollapsed, setFacetCollapsed] = useState<Record<string, boolean>>({});
  const [inspectorOpen, setInspectorOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 768,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTabId>("fields");
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [copiedJsonSeq, setCopiedJsonSeq] = useState<number | null>(null);

  const [sqlPresetId, setSqlPresetId] = useState<string>(initialRunId ? "custom" : "all");
  const [sqlDraft, setSqlDraft] = useState<string>(() =>
    initialRunId
      ? buildSqlFromFilters([{ key: "run", value: initialRunId, exclude: false }], "all")
      : (SQL_PRESETS[3]?.sql ?? ""),
  );
  const [sqlExecuted, setSqlExecuted] = useState<string>(() =>
    initialRunId
      ? buildSqlFromFilters([{ key: "run", value: initialRunId, exclude: false }], "all")
      : (SQL_PRESETS[3]?.sql ?? ""),
  );
  const [sqlSortOverride, setSqlSortOverride] = useState<{
    col: string;
    dir: "asc" | "desc";
  } | null>(null);

  const [diffCache, setDiffCache] = useState<Record<string, DiffCacheEntry>>({});
  const lastSeqRef = useRef(0);
  const knownSeqsRef = useRef<Set<number>>(new Set());
  const pollInFlightRef = useRef(false);
  const prevInitialRunIdRef = useRef<string | undefined>(initialRunId);
  const diffFetchedRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  const goTo = useCallback(
    (hash: string) => {
      if (onNavigate) onNavigate(hash);
      else window.location.hash = hash;
    },
    [onNavigate],
  );

  // Sync incoming initialRunId changes (e.g. "Open in Explorer" from another run).
  useEffect(() => {
    if (prevInitialRunIdRef.current === initialRunId) return;
    prevInitialRunIdRef.current = initialRunId;
    if (!initialRunId) return;
    const initialChip: FilterChip = { key: "run", value: initialRunId, exclude: false };
    setChips([initialChip]);
    setScopedRunLoaded(initialRunId);
    setSelectedBucketRange(null);
    const nextSql = buildSqlFromFilters([initialChip], "all");
    setSqlPresetId("custom");
    setSqlDraft(nextSql);
    setSqlExecuted(nextSql);
  }, [initialRunId]);

  const loadData = useCallback(
    async (opts?: { runId?: string; quiet?: boolean }) => {
      const targetRunId = opts && "runId" in opts ? opts.runId : scopedRunLoaded;
      if (opts?.quiet) setRefreshing(true);
      else setLoading(true);
      setError("");
      try {
        const [evRes, runsRes, machRes] = await Promise.all([
          Api.listEvents({
            limit: 500,
            ...(targetRunId ? { runId: targetRunId } : {}),
          }),
          client.call("runs.list", {}).catch(() => ({ runs: [] as Api.RunSummary[] })),
          client.call("machines.list", {}).catch(() => ({ machines: [] as Api.MachineSummary[] })),
        ]);
        const sorted = [...evRes.events].sort((a, b) => b.seq - a.seq);
        knownSeqsRef.current = new Set(sorted.map((ev) => ev.seq));
        setRawEvents(sorted);
        setRuns(runsRes.runs);
        setMachines(machRes.machines);
        lastSeqRef.current = sorted[0]?.seq ?? 0;
        setLiveAdded(0);
      } catch (e) {
        setError(Api.errMsg(e));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [client, scopedRunLoaded],
  );

  useEffect(() => {
    void loadData({ runId: scopedRunLoaded });
  }, [loadData, scopedRunLoaded]);

  // If initial load was scoped to initialRunId and the user removes that run chip, widen to full ledger.
  useEffect(() => {
    if (!scopedRunLoaded) return;
    const stillFilteredToScoped = chips.some(
      (c) =>
        !c.exclude &&
        (c.key === "run" || c.key === "run_id") &&
        c.value.toLowerCase() === scopedRunLoaded.toLowerCase(),
    );
    if (!stillFilteredToScoped) {
      setScopedRunLoaded(undefined);
    }
  }, [chips, scopedRunLoaded]);

  // Live tail polling every 3s with full cleanup on unmount or toggle off.
  useEffect(() => {
    if (!liveTail) return;
    let cancelled = false;

    const poll = async () => {
      if (cancelled || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await Api.listEvents({
          sinceSeq: lastSeqRef.current,
          limit: 100,
          ...(scopedRunLoaded ? { runId: scopedRunLoaded } : {}),
        });
        if (cancelled || res.events.length === 0) return;
        const fresh = res.events.filter((ev) => !knownSeqsRef.current.has(ev.seq));
        if (fresh.length === 0) return;
        for (const ev of fresh) {
          knownSeqsRef.current.add(ev.seq);
          if (ev.seq > lastSeqRef.current) lastSeqRef.current = ev.seq;
        }
        setRawEvents((prev) => {
          const bySeq = new Map<number, Api.EventListItem>();
          for (const ev of prev) bySeq.set(ev.seq, ev);
          for (const ev of fresh) bySeq.set(ev.seq, ev);
          return [...bySeq.values()].sort((a, b) => b.seq - a.seq).slice(0, 1000);
        });
        setLiveAdded((n) => n + fresh.length);
      } catch {
        // Keep existing events intact on transient poll error; next tick retries.
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 3000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [liveTail, scopedRunLoaded]);

  const runsById = useMemo(() => new Map(runs.map((r) => [r.runId, r])), [runs]);
  const machinesById = useMemo(() => new Map(machines.map((m) => [m.machineId, m])), [machines]);

  const enrichedEvents = useMemo(() => {
    const byAtt = new Map<string, string>();
    for (const ev of rawEvents) {
      const p = isRecord(ev.payload) ? ev.payload : null;
      const [aid, mid] = [
        p && asStr(p.attemptId),
        p && isRecord(p.model) && asStr(p.model.modelId),
      ];
      if (aid && mid) byAtt.set(aid, mid);
    }
    return rawEvents.map((ev) => enrichEvent(ev, runsById, machinesById, byAtt));
  }, [rawEvents, runsById, machinesById]);

  const { startMs, endMs } = useMemo(
    () => computeWindowBounds(enrichedEvents, timeWindow),
    [enrichedEvents, timeWindow],
  );

  const histPool = useMemo(
    () =>
      filterEvents(enrichedEvents, {
        startMs,
        endMs,
        indexTab,
        chips,
        queryText,
        slice: null,
        skipSlice: true,
      }),
    [enrichedEvents, startMs, endMs, indexTab, chips, queryText],
  );

  const buckets = useMemo(() => buildBuckets(histPool, startMs, endMs), [histPool, startMs, endMs]);

  const activeSlice = useMemo(() => {
    if (!selectedBucketRange || buckets.length === 0) return null;
    const lo = Math.max(
      0,
      Math.min(buckets.length - 1, Math.min(selectedBucketRange[0], selectedBucketRange[1])),
    );
    const hi = Math.max(
      0,
      Math.min(buckets.length - 1, Math.max(selectedBucketRange[0], selectedBucketRange[1])),
    );
    const startBucket = buckets[lo];
    const endBucket = buckets[hi];
    if (!startBucket || !endBucket) return null;
    const includeDate = endMs - startMs > 24 * 60 * 60 * 1000;
    return {
      lo,
      hi,
      startMs: startBucket.startMs,
      endMs: endBucket.endMs,
      inclusiveEnd: hi === buckets.length - 1,
      label: `${fmtClockHM(startBucket.startMs, includeDate)}–${fmtClockHM(endBucket.endMs, includeDate)}`,
    };
  }, [selectedBucketRange, buckets, startMs, endMs]);

  const indexBase = useMemo(
    () =>
      filterEvents(enrichedEvents, {
        startMs,
        endMs,
        indexTab,
        chips,
        queryText,
        slice: activeSlice,
        skipIndex: true,
      }),
    [enrichedEvents, startMs, endMs, indexTab, chips, queryText, activeSlice],
  );

  const indexTabs = useMemo(
    () =>
      INDEX_DEFS.map((def) => ({
        id: def.id,
        label: def.label,
        count: indexBase.filter(def.match).length,
      })),
    [indexBase],
  );

  const matchedEvents = useMemo(() => {
    const list = filterEvents(enrichedEvents, {
      startMs,
      endMs,
      indexTab,
      chips,
      queryText,
      slice: activeSlice,
    });
    return [...list].sort((a, b) => {
      if (sortOrder === "oldest") return a.at - b.at || a.seq - b.seq;
      if (sortOrder === "seq") return b.seq - a.seq;
      return b.at - a.at || b.seq - a.seq;
    });
  }, [enrichedEvents, startMs, endMs, indexTab, chips, queryText, activeSlice, sortOrder]);

  const windowEvents = useMemo(
    () => enrichedEvents.filter((e) => e.at >= startMs && e.at <= endMs),
    [enrichedEvents, startMs, endMs],
  );

  const sqlResult = useMemo(
    () => (mode === "sql" ? runClientSql(sqlExecuted, windowEvents, sqlSortOverride) : null),
    [mode, sqlExecuted, windowEvents, sqlSortOverride],
  );

  // Keep selected event pointing at a valid loaded event.
  const selectedEvent = useMemo(() => {
    if (selectedSeq !== null) {
      const fromMatched = matchedEvents.find((e) => e.seq === selectedSeq);
      if (fromMatched) return fromMatched;
      const fromAll = enrichedEvents.find((e) => e.seq === selectedSeq);
      if (fromAll) return fromAll;
    }
    return matchedEvents[0] ?? enrichedEvents[0] ?? null;
  }, [selectedSeq, matchedEvents, enrichedEvents]);

  // Fetch attempt diff on demand when Payload & Diff tab is open for an event with runId + attemptId.
  const selectedDiffRunId = selectedEvent?.runId ?? null;
  const selectedDiffAttemptId = selectedEvent?.attemptId ?? null;
  const selectedDiffKey =
    selectedDiffRunId && selectedDiffAttemptId
      ? `${selectedDiffRunId}:${selectedDiffAttemptId}`
      : null;

  useEffect(() => {
    if (inspectorTab !== "payload" || !inspectorOpen) return;
    if (!selectedDiffRunId || !selectedDiffAttemptId || !selectedDiffKey) return;
    if (diffFetchedRef.current.has(selectedDiffKey)) return;

    const key = selectedDiffKey;
    diffFetchedRef.current.add(key);
    setDiffCache((prev) => ({ ...prev, [key]: { loading: true } }));
    void Api.getAttemptDiff(selectedDiffRunId, selectedDiffAttemptId).then(
      (data) => {
        if (!mountedRef.current) return;
        setDiffCache((prev) => ({ ...prev, [key]: { loading: false, data } }));
      },
      (e) => {
        if (!mountedRef.current) return;
        setDiffCache((prev) => ({
          ...prev,
          [key]: { loading: false, error: Api.errMsg(e) },
        }));
      },
    );
  }, [inspectorTab, inspectorOpen, selectedDiffRunId, selectedDiffAttemptId, selectedDiffKey]);

  const activeEvents = useMemo(
    () =>
      mode === "sql" && sqlResult && !sqlResult.error
        ? sqlResult.rows.map((r) => r.event)
        : matchedEvents,
    [mode, sqlResult, matchedEvents],
  );

  // KPI calculations over active matched events (purely real data!).
  const kpis = useMemo(() => {
    let promoted = 0;
    let judged = 0;
    let jobsFinished = 0;
    let needs = 0;
    let errors = 0;
    const runIds = new Set<string>();
    const machineIds = new Set<string>();

    for (const ev of activeEvents) {
      if (ev.runId) runIds.add(ev.runId);
      if (ev.machineId) machineIds.add(ev.machineId);
      if (ev.type === "attempt.promoted") promoted += 1;
      if (ev.type === "attempt.judged") judged += 1;
      if (ev.type === "job.finished") jobsFinished += 1;
      if (ev.isNeed) needs += 1;
      if (ev.isError) errors += 1;
    }

    return {
      promoted,
      judged,
      judgedAndJobs: judged + jobsFinished,
      needs,
      errors,
      needsAndErrors: needs + errors,
      runCount: runIds.size,
      machineCount: machineIds.size,
    };
  }, [activeEvents]);

  // Context ±5 surrounding ledger events ordered by seq.
  const contextEvents = useMemo(() => {
    if (!selectedEvent) return [];
    const asc = [...enrichedEvents].sort((a, b) => a.seq - b.seq);
    const exactWindow = asc.filter(
      (e) => e.seq >= selectedEvent.seq - 5 && e.seq <= selectedEvent.seq + 5,
    );
    if (exactWindow.length >= 2) return exactWindow;
    const idx = asc.findIndex((e) => e.seq === selectedEvent.seq);
    if (idx < 0) return exactWindow;
    return asc.slice(Math.max(0, idx - 5), Math.min(asc.length, idx + 6));
  }, [enrichedEvents, selectedEvent]);

  const toggleChip = useCallback((key: string, value: string, exclude = false) => {
    const k = key.toLowerCase();
    const v = value.trim();
    if (!k || !v) return;
    setChips((prev) => {
      const sameIdx = prev.findIndex(
        (c) => c.key === k && c.value.toLowerCase() === v.toLowerCase() && c.exclude === exclude,
      );
      if (sameIdx >= 0) {
        return prev.filter((_, idx) => idx !== sameIdx);
      }
      const withoutOpposite = prev.filter(
        (c) => !(c.key === k && c.value.toLowerCase() === v.toLowerCase()),
      );
      return [...withoutOpposite, { key: k, value: v, exclude }];
    });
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
    setSelectedBucketRange(null);
    setIndexTab("all");
  }, []);

  const handleQueryKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && queryText.trim()) {
      const { inlineChips, terms } = parseQueryInput(queryText);
      if (inlineChips.length > 0) {
        event.preventDefault();
        for (const ic of inlineChips) {
          toggleChip(ic.key, ic.value, ic.exclude);
        }
        setQueryText(terms.join(" "));
      }
    } else if (event.key === "Backspace" && !queryText && chips.length > 0) {
      setChips((prev) => prev.slice(0, -1));
    }
  };

  const handleModeChange = (next: QueryMode) => {
    setMode(next);
    if (next === "sql" && sqlPresetId === "all" && chips.length > 0) {
      const generated = buildSqlFromFilters(chips, timeWindow);
      setSqlPresetId("custom");
      setSqlDraft(generated);
      setSqlExecuted(generated);
      setSqlSortOverride(null);
    }
  };

  const handleWindowChange = (next: TimeWindow) => {
    setTimeWindow(next);
    setSelectedBucketRange(null);
  };

  const facetsButtonPressed = isDesktopLg ? facetsOpen : mobileFacetsOpen;

  const handleToggleFacets = () => {
    if (isDesktopLg) {
      setFacetsOpen((open) => !open);
    } else {
      setMobileFacetsOpen((open) => !open);
    }
  };

  const handleToggleCharts = () => {
    setChartsOpen((prev) => {
      const next = !prev;
      writeChartsOpen(next);
      return next;
    });
  };

  const handleSelectRow = (seq: number) => {
    setSelectedSeq(seq);
    setInspectorOpen(true);
  };

  const handleStreamKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (event.key === "ArrowDown" && idx + 1 < matchedEvents.length) {
      event.preventDefault();
      const next = matchedEvents[idx + 1];
      if (next) setSelectedSeq(next.seq);
    } else if (event.key === "ArrowUp" && idx > 0) {
      event.preventDefault();
      const prev = matchedEvents[idx - 1];
      if (prev) setSelectedSeq(prev.seq);
    }
  };

  const handleSqlPreset = (preset: SqlPreset) => {
    setSqlPresetId(preset.id);
    setSqlDraft(preset.sql);
    setSqlExecuted(preset.sql);
    setSqlSortOverride(null);
  };

  const handleSqlRun = () => {
    setSqlExecuted(sqlDraft);
    setSqlSortOverride(null);
  };

  const handleSqlColSort = (col: string) => {
    setSqlSortOverride((prev) =>
      prev && prev.col === col
        ? { col, dir: prev.dir === "desc" ? "asc" : "desc" }
        : { col, dir: "desc" },
    );
  };

  const activeFilterCount = chips.length + (queryText.trim() ? 1 : 0) + (activeSlice ? 1 : 0);

  const windowLabel = timeWindow === "all" ? "All loaded" : `Last ${timeWindow}`;

  const selectedDiffEntry = selectedDiffKey ? diffCache[selectedDiffKey] : undefined;

  const rawJsonText = useMemo(() => {
    if (!selectedEvent) return "";
    return JSON.stringify(
      {
        subject: selectedEvent.subject,
        stream: "EVENTS",
        seq: selectedEvent.seq,
        at: selectedEvent.at,
        ts: new Date(selectedEvent.at).toISOString(),
        type: selectedEvent.type,
        runId: selectedEvent.runId,
        machineId: selectedEvent.machineId,
        payload: selectedEvent.raw.payload,
      },
      null,
      2,
    );
  }, [selectedEvent]);

  const handleCopyJson = () => {
    if (!selectedEvent || !rawJsonText) return;
    const seq = selectedEvent.seq;
    void M.copyText(rawJsonText).then((ok) => {
      if (!ok) return;
      setCopiedJsonSeq(seq);
      setTimeout(() => {
        setCopiedJsonSeq((cur) => (cur === seq ? null : cur));
      }, 2000);
    });
  };

  const inspectorPanel = (
    <M.BesidePanel
      open={inspectorOpen}
      onClose={() => setInspectorOpen(false)}
      label="Event inspector"
      description="Inspect parsed fields, attempt diff, raw JSON, and surrounding ledger events"
      storageKey="explorer-inspector"
      defaultWidth="400px"
      minWidth={320}
      maxWidth={560}
    >
      {!selectedEvent ? (
        <div className="flex flex-1 items-center justify-center p-5 text-center text-xs text-quiet">
          Select an event row to inspect parsed fields, attempt diff, raw JSON, or surrounding
          context.
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Inspector Header */}
          <div className="flex flex-none flex-col gap-2 border-b bg-surface-header px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px] text-quiet">
                <M.Status tone={selectedEvent.tone}>{selectedEvent.outcome}</M.Status>
                <span className="font-mono tabular-nums">· seq #{selectedEvent.seq}</span>
                <span className="font-mono tabular-nums">· {fmtClockHMS(selectedEvent.at)}</span>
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

            <div className="break-all font-mono text-xs font-semibold text-foreground">
              {selectedEvent.subject}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <P.Button
                variant="outline"
                size="xs"
                onClick={() => toggleChip("type", selectedEvent.type, false)}
              >
                <FilterIcon className="size-3" aria-hidden="true" />
                Filter type
              </P.Button>
              {selectedEvent.runId && (
                <>
                  <P.Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      if (selectedEvent.runId) toggleChip("run", selectedEvent.runId, false);
                    }}
                  >
                    <FilterIcon className="size-3" aria-hidden="true" />
                    Filter run
                  </P.Button>
                  <P.Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      if (selectedEvent.runId) {
                        goTo(`#/runs/${encodeURIComponent(selectedEvent.runId)}`);
                      }
                    }}
                  >
                    <ExternalLinkIcon className="size-3" aria-hidden="true" />
                    Open run
                  </P.Button>
                </>
              )}
              {selectedEvent.attemptId && (
                <P.Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    if (selectedEvent.attemptId) {
                      toggleChip("attempt", selectedEvent.attemptId, false);
                    }
                  }}
                >
                  <FilterIcon className="size-3" aria-hidden="true" />
                  Filter attempt
                </P.Button>
              )}
            </div>
          </div>

          {/* 4 Underline Inspector Tabs */}
          <div className="flex-none border-b bg-background px-3.5">
            <M.Tabs
              bare
              label="Inspector sections"
              tabs={INSPECTOR_TABS}
              chosen={inspectorTab}
              onChoose={(id) => setInspectorTab(id as InspectorTabId)}
              className="gap-x-4 [&_[role=tab]]:h-9 [&_[role=tab]]:text-xs"
            />
          </div>

          {/* Inspector Body */}
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
            {inspectorTab === "fields" && (
              <>
                <div className="rounded-md border border-l-2 border-l-brand-accent/70 bg-sidebar/50 px-3 py-2 text-xs leading-relaxed text-soft">
                  {selectedEvent.summary}
                </div>
                <p className="text-[11px] text-quiet">
                  Click <span className="font-mono font-semibold text-foreground">+</span> to
                  include or <span className="font-mono font-semibold text-wrong">-</span> to
                  exclude a field in the query bar.
                </p>
                <table className="w-full border-collapse text-xs">
                  <tbody className="divide-y">
                    {selectedEvent.fields.map((field) => (
                      <tr key={field.key} className="group">
                        <td className="w-[38%] py-1.5 pr-2 align-middle font-mono text-[11px] break-words text-quiet">
                          {field.key}
                        </td>
                        <td className="py-1.5 pr-2 align-middle font-mono text-[11px] break-all text-foreground">
                          {field.value}
                        </td>
                        <td className="w-14 py-1.5 text-right align-middle whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => toggleChip(field.key, field.rawValue, false)}
                              title={`Include ${field.key}:${field.rawValue}`}
                              aria-label={`Include ${field.key} ${field.rawValue}`}
                              className="inline-flex size-5 items-center justify-center rounded-sm border bg-background font-mono text-xs font-semibold text-soft transition-colors hover:border-brand-accent hover:bg-muted hover:text-brand-accent"
                            >
                              +
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleChip(field.key, field.rawValue, true)}
                              title={`Exclude -${field.key}:${field.rawValue}`}
                              aria-label={`Exclude ${field.key} ${field.rawValue}`}
                              className="inline-flex size-5 items-center justify-center rounded-sm border bg-background font-mono text-xs font-semibold text-soft transition-colors hover:border-wrong hover:bg-wrong-tint hover:text-wrong"
                            >
                              -
                            </button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}

            {inspectorTab === "payload" && (
              <>
                {selectedEvent.runId && (
                  <div className="flex items-center justify-between gap-2 rounded-md border bg-sidebar/50 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">
                        {selectedEvent.runLabel}
                      </div>
                      <div className="truncate font-mono text-[11px] text-quiet">
                        {selectedEvent.runId}
                        {selectedEvent.attemptId ? ` · ${selectedEvent.attemptId}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedEvent.runId) {
                          goTo(`#/runs/${encodeURIComponent(selectedEvent.runId)}`);
                        }
                      }}
                      className="flex-none font-medium text-brand-accent hover:underline"
                    >
                      Open run →
                    </button>
                  </div>
                )}

                {selectedEvent.runId && selectedEvent.attemptId ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        Attempt unified diff
                      </span>
                      {selectedDiffEntry?.data?.commitRef && (
                        <span className="font-mono text-[11px] text-quiet">
                          {selectedDiffEntry.data.commitRef.slice(0, 10)}
                        </span>
                      )}
                    </div>
                    {selectedDiffEntry?.loading ? (
                      <M.Loading what="Loading attempt diff" />
                    ) : selectedDiffEntry?.error ? (
                      <M.Wrong said={selectedDiffEntry.error} />
                    ) : (
                      <M.DiffView
                        title={
                          selectedDiffEntry?.data?.files[0] ??
                          `${shortId(selectedEvent.attemptId)}.diff`
                        }
                        stats={
                          selectedDiffEntry?.data && selectedDiffEntry.data.files.length > 0
                            ? `${selectedDiffEntry.data.files.length} ${selectedDiffEntry.data.files.length === 1 ? "file" : "files"}`
                            : undefined
                        }
                        diff={selectedDiffEntry?.data?.diffText ?? ""}
                        maxHeight="340px"
                        emptyText="No unified diff available for this attempt."
                      />
                    )}
                    <PayloadHighlights ev={selectedEvent} />
                  </div>
                ) : (
                  <PayloadHighlights ev={selectedEvent} />
                )}
              </>
            )}

            {inspectorTab === "json" && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-quiet">
                    NATS JetStream Envelope · #{selectedEvent.seq}
                  </span>
                  <P.Button variant="outline" size="xs" onClick={handleCopyJson}>
                    {copiedJsonSeq === selectedEvent.seq ? (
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
                <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-foreground">
                  {rawJsonText}
                </pre>
              </>
            )}

            {inspectorTab === "context" && (
              <>
                <p className="text-xs text-quiet">
                  Surrounding ledger events around{" "}
                  <span className="font-mono font-semibold text-foreground">
                    seq #{selectedEvent.seq}
                  </span>{" "}
                  (±5). Click any row to jump selection.
                </p>
                {contextEvents.length === 0 ? (
                  <M.Nothing>No surrounding events loaded.</M.Nothing>
                ) : (
                  <div className="flex flex-col gap-1">
                    {contextEvents.map((ctx) => {
                      const isCurrent = ctx.seq === selectedEvent.seq;
                      return (
                        <button
                          key={ctx.seq}
                          type="button"
                          aria-current={isCurrent ? "true" : undefined}
                          onClick={() => setSelectedSeq(ctx.seq)}
                          className={`flex w-full items-center gap-2 rounded-sm border px-2.5 py-2 text-left text-xs transition-colors ${
                            isCurrent
                              ? "border-brand-accent/60 bg-muted/80 shadow-[inset_2px_0_0_var(--brand-accent)]"
                              : "border-border bg-background hover:bg-muted/50"
                          }`}
                        >
                          <M.Dot tone={ctx.tone} />
                          <span className="flex-none font-mono text-[11px] text-quiet tabular-nums">
                            #{ctx.seq}
                          </span>
                          <span className="flex-none font-mono text-[11px] text-quiet tabular-nums">
                            {fmtClockHMS(ctx.at)}
                          </span>
                          <span
                            className={`flex-none font-mono text-[11px] font-semibold ${
                              ctx.tone === "none" ? "text-soft" : M.toneText[ctx.tone]
                            }`}
                          >
                            {ctx.type}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-soft">{ctx.summary}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </M.BesidePanel>
  );

  return (
    <M.Workbench>
      {/* Top Workbench Header */}
      <M.WorkbenchBar
        title="Explorer"
        meta="PG 18 + NATS"
        state={
          liveTail ? (
            <M.Status tone="good">{liveAdded > 0 ? `Tailing (+${liveAdded})` : "Tailing"}</M.Status>
          ) : undefined
        }
        actions={
          <>
            <M.Segmented
              small
              label="Query mode"
              options={MODE_OPTIONS}
              chosen={mode}
              onChoose={handleModeChange}
            />
            <M.Segmented
              small
              label="Time window"
              options={WINDOW_OPTIONS}
              chosen={timeWindow}
              onChoose={handleWindowChange}
            />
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
            <P.Button variant="outline" size="sm" onClick={() => setExportOpen(true)}>
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              Export JSONL
            </P.Button>
          </>
        }
      />

      {/* Record Index Tabs Subbar */}
      <M.WorkbenchSubbar
        tabs={
          <M.Tabs
            bare
            label="Record index"
            tabs={indexTabs}
            chosen={indexTab}
            onChoose={(id) => {
              setIndexTab(id as IndexTabId);
              if (mode === "sql") setMode("visual");
            }}
          />
        }
        actions={
          <>
            <P.Button
              variant={facetsButtonPressed ? "secondary" : "outline"}
              size="xs"
              onClick={handleToggleFacets}
              aria-pressed={facetsButtonPressed}
            >
              <FilterIcon className="size-3" aria-hidden="true" />
              Facets{chips.length > 0 ? ` (${chips.length})` : ""}
            </P.Button>
            <P.Button
              variant={chartsOpen ? "secondary" : "outline"}
              size="xs"
              onClick={handleToggleCharts}
              aria-pressed={chartsOpen}
            >
              <BarChart3Icon className="size-3" aria-hidden="true" />
              Charts
            </P.Button>
            <P.Button
              variant={inspectorOpen ? "secondary" : "outline"}
              size="xs"
              onClick={() => setInspectorOpen((open) => !open)}
              aria-pressed={inspectorOpen}
            >
              <PanelRightIcon className="size-3" aria-hidden="true" />
              Inspector
            </P.Button>
          </>
        }
      />

      {/* Query Bar Strip (Visual Filter OR Safe Read-Only SQL Editor) */}
      <div className="flex-none border-b bg-surface-header px-4 py-2">
        {mode === "visual" ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex min-h-[34px] flex-1 flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2.5 py-1 focus-within:ring-2 focus-within:ring-ring">
                <SearchIcon className="size-3.5 flex-none text-quiet" aria-hidden="true" />

                {activeSlice && (
                  <span className="inline-flex h-[22px] max-w-full items-center gap-0.5 rounded-sm border border-brand-accent bg-brand-accent-tint/60 pr-0.5 pl-1.5 font-mono text-[11px] text-brand-accent">
                    <span className="truncate">time:{activeSlice.label}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedBucketRange(null)}
                      aria-label="Remove time slice filter"
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-xs hover:bg-brand-accent/15"
                    >
                      <XIcon className="size-3" aria-hidden="true" />
                    </button>
                  </span>
                )}

                {chips.map((chip, idx) => (
                  <span
                    key={`${chip.exclude ? "-" : "+"}${chip.key}:${chip.value}`}
                    className={`inline-flex h-[22px] max-w-full items-center gap-0.5 rounded-sm border pr-0.5 pl-1.5 font-mono text-[11px] ${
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
                      className="inline-flex size-4 items-center justify-center rounded-xs text-quiet hover:bg-muted hover:text-foreground"
                    >
                      ×
                    </button>
                  </span>
                ))}

                <input
                  type="text"
                  aria-label="Search events or add key:value filters"
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  onKeyDown={handleQueryKeyDown}
                  placeholder="Filter by key:value, -key:value, or free text (press Enter to pin chip)..."
                  className="h-6 min-w-[180px] flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-quiet"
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

            <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-quiet">
              <span>Quick filters:</span>
              {QUICK_FILTERS.map((qf) => (
                <button
                  key={`${qf.key}:${qf.value}`}
                  type="button"
                  onClick={() => toggleChip(qf.key, qf.value, false)}
                  className="font-mono text-[11px] text-soft underline decoration-input underline-offset-3 transition-colors hover:text-brand-accent hover:decoration-brand-accent"
                >
                  {qf.key}:{qf.value}
                </button>
              ))}
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={clearAllFilters}
                className="font-mono text-[11px] text-soft underline decoration-input underline-offset-3 transition-colors hover:text-brand-accent hover:decoration-brand-accent"
              >
                Clear
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {SQL_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={sqlPresetId === preset.id}
                    onClick={() => handleSqlPreset(preset)}
                    className={`inline-flex h-6 items-center rounded-sm border px-2 text-xs transition-colors ${
                      sqlPresetId === preset.id
                        ? "border-brand-accent bg-brand-accent-tint/60 font-semibold text-brand-accent"
                        : "border-border bg-background text-soft hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-sm border bg-background px-2 py-0.5 text-[11px] font-medium text-soft">
                  <DatabaseIcon className="size-3 text-good" aria-hidden="true" />
                  Read-only client projection over live ledger
                </span>
                <P.Button size="xs" onClick={handleSqlRun}>
                  <PlayIcon className="size-3" aria-hidden="true" />
                  Run query
                </P.Button>
              </div>
            </div>

            <textarea
              aria-label="Read-only SQL query over thermite_events"
              spellCheck={false}
              rows={3}
              value={sqlDraft}
              onChange={(e) => {
                setSqlDraft(e.target.value);
                setSqlPresetId("custom");
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleSqlRun();
                }
              }}
              className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        )}
      </div>

      {/* Collapsible Charts / Overview (4-Cell KPI Strip + 24-Bucket Brushable Histogram) */}
      {chartsOpen && (
        <>
          <M.KpiStrip label="Explorer telemetry summary">
            <M.KpiCell
              label="Matched Events"
              value={
                <>
                  {activeEvents.length}{" "}
                  <span className="text-xs font-normal text-quiet">/ {enrichedEvents.length}</span>
                </>
              }
              sub={`${windowLabel}${activeFilterCount > 0 ? ` · ${activeFilterCount} active ${activeFilterCount === 1 ? "filter" : "filters"}` : ""}`}
            />
            <M.KpiCell
              label="Promoted Champions"
              value={kpis.promoted}
              delta={
                kpis.judged > 0 ? `${Math.round((kpis.promoted / kpis.judged) * 100)}%` : undefined
              }
              deltaTone="good"
              sub={`across ${kpis.runCount} ${kpis.runCount === 1 ? "run" : "runs"}`}
            />
            <M.KpiCell
              label="Judged & Jobs"
              value={kpis.judgedAndJobs}
              sub={`${kpis.machineCount} ${kpis.machineCount === 1 ? "machine" : "machines"} observed`}
            />
            <M.KpiCell
              label="Needs & Errors"
              value={kpis.needsAndErrors}
              delta={kpis.needsAndErrors > 0 ? `${kpis.needs} needs · ${kpis.errors} err` : "clean"}
              deltaTone={kpis.errors > 0 ? "wrong" : kpis.needs > 0 ? "needs" : "good"}
              sub={
                activeSlice ? `Sliced to ${activeSlice.label}` : "Click or drag histogram to slice"
              }
            />
          </M.KpiStrip>

          <div className="flex-none border-b">
            <M.Histogram
              buckets={buckets}
              selectedRange={selectedBucketRange}
              onSelectRange={setSelectedBucketRange}
              height={64}
              caption="Events over time (24 buckets)"
            />
          </div>
        </>
      )}

      {/* 3-Pane Resizable Workbench */}
      <M.BesideHost panel={inspectorPanel} className="overflow-hidden">
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Collapsible Facets Rail (Desktop) */}
          {facetsOpen && (
            <aside
              aria-label="Facet filters"
              className="hidden w-56 flex-none overflow-y-auto border-r bg-sidebar/30 p-3 lg:block"
            >
              <FacetRailContent
                events={enrichedEvents}
                startMs={startMs}
                endMs={endMs}
                indexTab={indexTab}
                chips={chips}
                queryText={queryText}
                slice={activeSlice}
                collapsed={facetCollapsed}
                onToggleGroup={(k) => setFacetCollapsed((prev) => ({ ...prev, [k]: !prev[k] }))}
                onToggleChip={toggleChip}
                onClearChips={() => setChips([])}
              />
            </aside>
          )}

          {/* Center Event Stream OR SQL Result Table */}
          <section
            aria-label={mode === "sql" ? "SQL results" : "Event stream"}
            className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background"
          >
            {mode === "visual" ? (
              <>
                <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3 py-1.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2 text-quiet">
                    <span className="font-mono tabular-nums">
                      {matchedEvents.length} {matchedEvents.length === 1 ? "event" : "events"}
                    </span>
                    {activeSlice && (
                      <button
                        type="button"
                        onClick={() => setSelectedBucketRange(null)}
                        className="inline-flex items-center gap-1 rounded-sm border border-brand-accent/60 bg-brand-accent-tint/50 px-1.5 py-0.5 font-mono text-[11px] text-brand-accent hover:bg-brand-accent-tint"
                      >
                        Sliced to {activeSlice.label} · Reset slice
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void loadData({ quiet: true })}
                      disabled={refreshing}
                      title="Refresh ledger events"
                      aria-label="Refresh ledger events"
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
                        className="w-28"
                      >
                        <P.NativeSelectOption value="newest">Newest</P.NativeSelectOption>
                        <P.NativeSelectOption value="oldest">Oldest</P.NativeSelectOption>
                        <P.NativeSelectOption value="seq">Seq</P.NativeSelectOption>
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

                <div className="min-h-0 flex-1 overflow-y-auto">
                  {loading && rawEvents.length === 0 ? (
                    <div className="p-6">
                      <M.Loading what="Loading persisted ledger events" />
                    </div>
                  ) : error && rawEvents.length === 0 ? (
                    <div className="p-4">
                      <M.Failure said={error} again={() => void loadData()} />
                    </div>
                  ) : matchedEvents.length === 0 ? (
                    <div className="flex flex-col items-start gap-2.5 p-6">
                      <h2 className="text-sm font-semibold text-foreground">
                        {enrichedEvents.length === 0
                          ? "No persisted ledger events yet"
                          : "No events match the active filters"}
                      </h2>
                      <p className="max-w-lg text-xs text-soft">
                        {enrichedEvents.length === 0
                          ? "Start a campaign run or enroll a compute machine to see live PostgreSQL ledger and NATS events appear here."
                          : `Clear one or more filter chips, widen the time window, or clear the histogram slice to inspect all ${enrichedEvents.length} loaded ledger events.`}
                      </p>
                      {activeFilterCount > 0 && (
                        <P.Button size="sm" onClick={clearAllFilters}>
                          Clear all filters
                        </P.Button>
                      )}
                    </div>
                  ) : (
                    <div className="divide-y">
                      {matchedEvents.map((ev, idx) => {
                        const selected = selectedEvent?.seq === ev.seq;
                        return (
                          <button
                            key={ev.seq}
                            type="button"
                            aria-current={selected ? "true" : undefined}
                            onClick={() => handleSelectRow(ev.seq)}
                            onKeyDown={(e) => handleStreamKeyDown(e, idx)}
                            className={`flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
                              selected
                                ? "bg-muted/70 shadow-[inset_2px_0_0_var(--brand-accent)]"
                                : "hover:bg-muted/45"
                            }`}
                          >
                            <div className="flex w-full min-w-0 items-center gap-2">
                              <span className="flex-none font-mono text-[11px] text-quiet tabular-nums">
                                #{ev.seq}
                              </span>
                              <span className="flex-none font-mono text-[11px] text-quiet tabular-nums">
                                {fmtClockHMS(ev.at)}
                              </span>
                              <M.Dot tone={ev.tone} />
                              <span
                                className={`flex-none font-mono text-[11.5px] font-semibold ${
                                  ev.tone === "none" ? "text-soft" : M.toneText[ev.tone]
                                }`}
                              >
                                {ev.type}
                              </span>
                              {ev.runId && (
                                <span
                                  title={`${ev.runLabel} (${ev.runId})`}
                                  className="min-w-0 truncate rounded-xs border border-border/70 bg-sidebar px-1.5 py-0 font-mono text-[10.5px] text-soft"
                                >
                                  {ev.runLabel}
                                </span>
                              )}
                              {ev.rightLabel && (
                                <span
                                  className={`ml-auto flex-none font-mono text-[11px] font-semibold tabular-nums ${
                                    ev.rightTone === "none" ? "text-soft" : M.toneText[ev.rightTone]
                                  }`}
                                >
                                  {ev.rightLabel}
                                </span>
                              )}
                            </div>

                            <div className="flex w-full min-w-0 items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                                {ev.summary}
                              </span>
                              {ev.machineLabel && (
                                <span className="hidden flex-none font-mono text-[10.5px] text-quiet sm:inline">
                                  {ev.machineLabel}
                                </span>
                              )}
                            </div>

                            {density === "detailed" && (
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-quiet">
                                <span>{ev.subject}</span>
                                <span>{fmtDateTime(ev.at)}</span>
                                {ev.runId && <span>run:{shortId(ev.runId)}</span>}
                                {ev.machineId && <span>machine:{shortId(ev.machineId)}</span>}
                                {ev.attemptId && <span>attempt:{shortId(ev.attemptId)}</span>}
                                {ev.laneId && <span>lane:{ev.laneId}</span>}
                                {ev.commitRef && <span>ref:{ev.commitRef.slice(0, 8)}</span>}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3 py-1.5 text-xs text-quiet">
                  <span className="font-mono tabular-nums">
                    {sqlResult?.error
                      ? "Query rejected"
                      : `${sqlResult?.rows.length ?? 0} rows in ${sqlResult?.durationMs ?? 0} ms`}
                  </span>
                  <span className="text-[11px]">
                    Click a column to sort · click a row to inspect
                  </span>
                </div>

                <div className="min-h-0 flex-1 overflow-auto">
                  {sqlResult?.error ? (
                    <div className="p-4">
                      <M.Wrong said={sqlResult.error} />
                    </div>
                  ) : !sqlResult || sqlResult.rows.length === 0 ? (
                    <div className="p-6 text-xs text-quiet">
                      Query returned 0 rows over the active time window ({windowLabel}).
                    </div>
                  ) : (
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="sticky top-0 z-10 border-b bg-surface-header text-[11px] text-quiet">
                        <tr>
                          {sqlResult.cols.map((col) => (
                            <th key={col} className="px-3 py-2 font-mono font-semibold">
                              <button
                                type="button"
                                onClick={() => handleSqlColSort(col)}
                                className="inline-flex items-center gap-1 hover:text-foreground"
                              >
                                <span>{col}</span>
                                {sqlSortOverride?.col === col && (
                                  <span>{sqlSortOverride.dir === "desc" ? "↓" : "↑"}</span>
                                )}
                              </button>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {sqlResult.rows.map((row) => {
                          const selected = selectedEvent?.seq === row.event.seq;
                          return (
                            <tr
                              key={row.event.seq}
                              onClick={() => handleSelectRow(row.event.seq)}
                              className={`cursor-pointer transition-colors ${
                                selected
                                  ? "bg-muted/70 shadow-[inset_2px_0_0_var(--brand-accent)]"
                                  : "hover:bg-muted/45"
                              }`}
                            >
                              {sqlResult.cols.map((col) => {
                                const val = row.values[col];
                                const text =
                                  val === null || val === undefined || val === ""
                                    ? "—"
                                    : col === "seq"
                                      ? `#${val}`
                                      : col === "delta" && typeof val === "number"
                                        ? fmtDelta(val)
                                        : String(val);
                                const isMono =
                                  col !== "summary" && col !== "run" && col !== "machine";
                                return (
                                  <td
                                    key={col}
                                    className={`px-3 py-1.5 align-middle ${
                                      isMono ? "font-mono text-[11px] tabular-nums" : ""
                                    } ${
                                      col === "summary"
                                        ? "max-w-[320px] truncate text-foreground"
                                        : "whitespace-nowrap text-soft"
                                    }`}
                                  >
                                    {col === "outcome" ? (
                                      <M.Status tone={row.event.tone}>{text}</M.Status>
                                    ) : col === "seq" ? (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleSelectRow(row.event.seq);
                                        }}
                                        className="font-mono text-foreground hover:text-brand-accent hover:underline"
                                      >
                                        {text}
                                      </button>
                                    ) : (
                                      text
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </M.BesideHost>

      {/* Mobile Facets Sheet (< lg) */}
      <P.Sheet open={mobileFacetsOpen} onOpenChange={setMobileFacetsOpen}>
        <P.SheetContent side="left" className="w-72 overflow-y-auto p-4">
          <P.SheetTitle className="sr-only">Facet filters</P.SheetTitle>
          <P.SheetDescription className="sr-only">
            Filter ledger events by event type, run, machine, model, and outcome
          </P.SheetDescription>
          <FacetRailContent
            events={enrichedEvents}
            startMs={startMs}
            endMs={endMs}
            indexTab={indexTab}
            chips={chips}
            queryText={queryText}
            slice={activeSlice}
            collapsed={facetCollapsed}
            onToggleGroup={(k) => setFacetCollapsed((prev) => ({ ...prev, [k]: !prev[k] }))}
            onToggleChip={toggleChip}
            onClearChips={() => setChips([])}
          />
        </P.SheetContent>
      </P.Sheet>

      {/* Export Redacted JSONL Dialog */}
      <ExportJsonlDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        events={activeEvents}
        timeWindow={timeWindow}
      />
    </M.Workbench>
  );
}
