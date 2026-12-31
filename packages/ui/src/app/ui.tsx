import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { UsageTotals } from "@thermite/core/machine";
import { ArchiveIcon, ArchiveRestoreIcon } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Thermy } from "../brand/index.ts";
import { formatAgentRoleLabel } from "./agent-role.ts";
import { isAbortError } from "./query-cache.ts";
import * as Api from "./shell-api.ts";

export {
  formatDeltaPct,
  formatRunSidebarWord,
  notifyRunsChanged,
  sortRunsActiveFirst,
} from "./sidebar-helpers.ts";

import { formatDeltaPct } from "./sidebar-helpers.ts";

export function capitalizeStatus(status: string): string {
  if (!status) return "";
  const formatted = status.replace(/_/g, " ");
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

export function formatRunMode(mode: string): string {
  if (mode === "hill_climb") return "Hill climb";
  if (mode === "goal") return "Goal";
  if (mode === "research") return "Research";
  return mode;
}

export function shortId(id: string, maxLen = 14): string {
  if (id.length <= maxLen) return id;
  return `${id.slice(0, maxLen - 1)}…`;
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 100) return Math.round(value).toLocaleString();
  if (Number.isInteger(value)) return value.toLocaleString();
  if (abs >= 10) return Number(value.toFixed(1)).toLocaleString();
  if (abs >= 1) return Number(value.toFixed(2)).toLocaleString();
  return Number(value.toFixed(3)).toLocaleString();
}

export function formatMetricValue(value: number | undefined, unit?: string): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const num = formatNumber(value);
  return unit ? `${num} ${unit}` : num;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const v = Math.max(0, Math.round(n));
  if (v < 1_000) return String(v);
  if (v < 99_950) return `${Number((v / 1_000).toFixed(1))}k`;
  if (v < 999_500) return `${Math.round(v / 1_000)}k`;
  if (v < 9_995_000) return `${Number((v / 1_000_000).toFixed(2))}M`;
  if (v < 99_950_000) return `${Number((v / 1_000_000).toFixed(1))}M`;
  if (v < 999_500_000) return `${Math.round(v / 1_000_000)}M`;
  return `${Number((v / 1_000_000_000).toFixed(2))}B`;
}

export function formatCostUsd(cost: number | null | undefined): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost) || cost < 0) return "—";
  if (cost === 0) return "$0.00";
  if (cost < 0.0001) return "<$0.0001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost >= 1_000) {
    return `$${cost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${cost.toFixed(2)}`;
}

export function formatUsageCompact(usage?: UsageTotals): string | null {
  if (!usage) return null;
  const inTok = Math.max(0, usage.inputTokens);
  const outTok = Math.max(0, usage.outputTokens);
  const total = inTok + outTok;
  if (usage.calls <= 0 && total <= 0) return null;
  const parts = [`${formatTokens(total)} tok`];
  if (usage.cacheReadTokens > 0) {
    parts.push(`${formatTokens(usage.cacheReadTokens)} cached`);
  }
  if (usage.costUsd !== null && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    parts.push(formatCostUsd(usage.costUsd));
  }
  return parts.join(" · ");
}

export function formatUsageBreakdown(usage: UsageTotals): string {
  return `${formatTokens(usage.inputTokens)} in (${formatTokens(usage.cacheReadTokens)} cached) · ${formatTokens(usage.outputTokens)} out`;
}

export function formatUsageTooltip(usage: UsageTotals): string {
  const parts = [
    `${Math.max(0, Math.round(usage.inputTokens)).toLocaleString()} input`,
    `${Math.max(0, Math.round(usage.outputTokens)).toLocaleString()} output`,
    `${Math.max(0, Math.round(usage.cacheReadTokens)).toLocaleString()} cache read`,
  ];
  if (usage.cacheWriteTokens > 0) {
    parts.push(`${Math.round(usage.cacheWriteTokens).toLocaleString()} cache write`);
  }
  if (usage.reasoningTokens && usage.reasoningTokens > 0) {
    parts.push(`${Math.round(usage.reasoningTokens).toLocaleString()} reasoning`);
  }
  parts.push(`${usage.calls.toLocaleString()} ${usage.calls === 1 ? "call" : "calls"}`);
  parts.push(
    usage.costUsd !== null && Number.isFinite(usage.costUsd)
      ? formatCostUsd(usage.costUsd)
      : "cost not reported",
  );
  return parts.join(" · ");
}

// Control always orients metricDelta and championDeltaPct as improvement-positive
// (+ = improvement, - = regression) for both "min" and "max" score directions.
export function deltaTone(delta: number | undefined, _direction?: "min" | "max"): M.Tone {
  if (delta === undefined || !Number.isFinite(delta) || delta === 0) return "none";
  return delta > 0 ? "good" : "wrong";
}

function strField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

function numField(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function objField(obj: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const v = obj[key];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function compactSummaryText(raw: string, maxLen = 120): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Avoid leaking raw JSON payload dumps in compact activity rows
  if (
    (cleaned.startsWith("{") && cleaned.endsWith("}")) ||
    (cleaned.startsWith("[") && cleaned.endsWith("]"))
  ) {
    return "";
  }
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function eventTone(ev: Pick<Api.EventListItem, "type" | "payload">): M.Tone {
  const { type, payload } = ev;
  if (type === "attempt.promoted") return "good";
  if (type === "need.resolved") {
    return strField(payload, "resolution") === "decline" ? "wrong" : "good";
  }
  if (type === "need.opened") return "needs";
  if (type === "attempt.invalidated") return "wrong";
  if (type === "attempt.aborted") return "needs";
  if (type === "attempt.judged") {
    const verdict = objField(payload, "verdict");
    const outcome = (verdict ? strField(verdict, "outcome") : "") || strField(payload, "outcome");
    if (outcome === "improve" || outcome === "pass" || outcome === "promoted") return "good";
    if (outcome === "regress" || outcome === "held" || outcome === "hold") return "needs";
    if (outcome === "invalid" || outcome === "fail" || outcome === "error") return "wrong";
    return "none";
  }
  if (type === "advisor.completed") {
    const finding = objField(payload, "finding");
    const kind = finding ? strField(finding, "kind") : "";
    if (kind === "gaming") return "wrong";
    if (kind === "defect") return "needs";
    if (kind === "clean") return "good";
    return "working";
  }
  if (type === "advisor.failed" || type === "run.bootstrap_failed") return "wrong";
  if (type === "audit.timed_out" || type === "teacher.timed_out") return "needs";
  if (type === "git.sync_finished") {
    return payload.ok === false ? "wrong" : "good";
  }
  if (type === "machine.wall_checked") {
    return payload.passed === false ? "wrong" : "good";
  }
  if (type === "machine.enrolled" || type === "machine.version_updated") return "good";
  if (type === "machine.status_changed") {
    return Api.machineTone(strField(payload, "status"));
  }
  if (type === "run.status_changed") {
    return Api.runTone(strField(payload, "status"));
  }
  if (type === "run.handoff_recorded" || type === "run.bootstrap_confirmed") return "good";
  if (type === "job.finished") {
    const outcome = strField(payload, "outcome");
    if (outcome === "ok") return "good";
    if (outcome === "timeout" || outcome === "cancelled") return "needs";
    if (outcome === "crash_infra" || outcome === "invalid" || outcome === "failed") return "wrong";
    return "none";
  }
  if (type === "research.round_recorded") {
    const dec = strField(payload, "decision");
    if (dec === "support") return "good";
    if (dec === "refute") return "wrong";
    if (dec === "pivot" || dec === "inconclusive") return "needs";
    return "working";
  }
  if (type === "research.question_proposed") return "needs";
  if (type === "research.grade_updated") {
    const grade = strField(payload, "grade");
    if (grade === "verified" || grade === "thorough") return "good";
    if (grade === "solid") return "working";
    if (grade === "minimal") return "needs";
    return "none";
  }
  if (type === "idea.completed") return "good";
  if (type === "idea.dismissed") return "none";
  if (
    type === "run.created" ||
    type === "run.frontier_updated" ||
    type === "run.campaign_updated" ||
    type === "run.directive_added" ||
    type === "run.epoch_baseline_recorded" ||
    type === "run.aa_calibrated" ||
    type === "run.bootstrap_proposed" ||
    type === "run.bootstrap_retry" ||
    type === "run.runtime_prepare_updated" ||
    type === "job.dispatched" ||
    type === "attempt.submitted" ||
    type === "attempt.rejudge_requested" ||
    type === "research.wrap_up_requested" ||
    type === "idea.enqueued" ||
    type === "idea.updated" ||
    type === "idea.claimed" ||
    type === "idea.renewed" ||
    type === "idea.released" ||
    type === "teacher.triggered"
  ) {
    return "working";
  }
  return "none";
}

export function formatEventSummary(
  ev: Api.EventListItem,
  runNames?: ReadonlyMap<string, string>,
): string {
  const p = ev.payload;
  const runLabel = ev.runId ? (runNames?.get(ev.runId) ?? shortId(ev.runId)) : "";
  const prefix = runLabel ? `${runLabel}: ` : "";
  switch (ev.type) {
    case "attempt.promoted": {
      const delta = numField(p, "metricDelta");
      const ref = strField(p, "commitRef").slice(0, 7);
      const deltaPart = delta !== undefined ? ` (${formatDeltaPct(delta)})` : "";
      const refPart = ref ? ` · ${ref}` : "";
      return `${prefix}Champion promoted${deltaPart}${refPart}`;
    }
    case "attempt.judged": {
      const verdict = objField(p, "verdict");
      const outcome =
        (verdict ? strField(verdict, "outcome") : "") || strField(p, "outcome") || "judged";
      const summary = compactSummaryText(
        (verdict ? strField(verdict, "summary") : "") || strField(p, "summary"),
      );
      const delta =
        (verdict ? numField(verdict, "metricDelta") : undefined) ?? numField(p, "metricDelta");
      const deltaPart = delta !== undefined ? ` (${formatDeltaPct(delta)})` : "";
      return `${prefix}Attempt verdict: ${outcome}${deltaPart}${summary ? ` — ${summary}` : ""}`;
    }
    case "attempt.submitted": {
      const lane = strField(p, "laneId");
      const summary = compactSummaryText(strField(p, "summary"));
      return `${prefix}${lane ? `${lane} submitted` : "Attempt submitted"}${summary ? `: ${summary}` : ""}`;
    }
    case "attempt.aborted": {
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Attempt aborted${reason ? `: ${reason}` : ""}`;
    }
    case "attempt.invalidated": {
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Attempt invalidated${reason ? `: ${reason}` : ""}`;
    }
    case "attempt.rejudge_requested": {
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Rejudge requested${reason ? `: ${reason}` : ""}`;
    }
    case "need.opened": {
      const kind = strField(p, "kind");
      const summary = compactSummaryText(strField(p, "summary"));
      return `${prefix}Decision opened${kind ? ` (${kind})` : ""}${summary ? `: ${summary}` : ""}`;
    }
    case "need.resolved": {
      const resolution = strField(p, "resolution");
      const note = compactSummaryText(strField(p, "note"));
      return `${prefix}Decision ${resolution || "resolved"}${note ? ` — ${note}` : ""}`;
    }
    case "run.created": {
      const mode = formatRunMode(strField(p, "mode"));
      return `${prefix}Run started${mode ? ` (${mode})` : ""}`;
    }
    case "run.status_changed": {
      const status = strField(p, "status");
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Run ${status || "updated"}${reason && reason !== status ? ` (${reason})` : ""}`;
    }
    case "run.archived_changed":
      return `${prefix}${p.archived === true ? "Run archived" : "Run unarchived"}`;
    case "run.config_updated":
      return `${prefix}Run configuration updated`;
    case "run.campaign_updated": {
      const rev = numField(p, "revision");
      return `${prefix}Campaign config updated${rev !== undefined ? ` (rev ${rev})` : ""}`;
    }
    case "run.frontier_updated": {
      const attId = strField(p, "attemptId");
      return attId
        ? `${prefix}Goal frontier pinned to ${shortId(attId, 12)}`
        : `${prefix}Goal frontier reverted to baseline HEAD`;
    }
    case "run.directive_added": {
      const d = objField(p, "directive");
      const kind = (d ? strField(d, "kind") : "") || strField(p, "kind");
      const instr = compactSummaryText(
        (d ? strField(d, "instruction") : "") || strField(p, "instruction"),
      );
      return `${prefix}Steering ${kind || "directive"} added${instr ? `: ${instr}` : ""}`;
    }
    case "run.handoff_recorded": {
      const ref = compactSummaryText(strField(p, "handoffRef"), 64);
      return `${prefix}Handoff recorded${ref ? ` · ${ref}` : ""}`;
    }
    case "run.epoch_baseline_recorded": {
      const epoch = numField(p, "judgeEpoch");
      return `${prefix}Epoch${epoch !== undefined ? ` ${epoch}` : ""} baseline recorded`;
    }
    case "run.aa_calibrated":
      return `${prefix}Baseline A/A noise calibrated`;
    case "run.bootstrap_proposed":
      return `${prefix}Teacher proposed campaign setup`;
    case "run.bootstrap_confirmed":
      return `${prefix}Campaign setup confirmed`;
    case "run.bootstrap_failed": {
      const err = compactSummaryText(strField(p, "error"));
      return `${prefix}Setup bootstrap failed${err ? `: ${err}` : ""}`;
    }
    case "run.bootstrap_retry":
      return `${prefix}Retrying setup bootstrap`;
    case "run.runtime_prepare_updated": {
      const stage = strField(p, "stage");
      const status = strField(p, "status");
      return `${prefix}Runtime prepare${stage ? ` (${stage})` : ""}${status ? `: ${status}` : ""}`;
    }
    case "advisor.completed": {
      const role = strField(p, "role") || "advisor";
      const roleLabel = formatAgentRoleLabel(role);
      const finding = objField(p, "finding");
      const fSummary = compactSummaryText(finding ? strField(finding, "summary") : "");
      if (fSummary) return `${prefix}${roleLabel}: ${fSummary}`;
      const dirs = Array.isArray(p.directives) ? p.directives : [];
      if (dirs.length > 0 && dirs[0] && typeof dirs[0] === "object") {
        const first = dirs[0] as Record<string, unknown>;
        const instr = compactSummaryText(strField(first, "instruction"));
        const kind = strField(first, "kind");
        if (instr) return `${prefix}${roleLabel} added [${kind || "directive"}]: ${instr}`;
      }
      return `${prefix}${roleLabel} completed`;
    }
    case "advisor.failed": {
      const role = strField(p, "role") || "advisor";
      const roleLabel = formatAgentRoleLabel(role);
      const err = compactSummaryText(strField(p, "reason") || strField(p, "error"));
      return `${prefix}${roleLabel} failed${err ? `: ${err}` : ""}`;
    }
    case "audit.timed_out":
      return `${prefix}Audit verification timed out`;
    case "teacher.triggered": {
      const trigger = strField(p, "trigger");
      return `${prefix}Teacher mentoring started${trigger ? ` (${trigger})` : ""}`;
    }
    case "teacher.timed_out":
      return `${prefix}Teacher mentoring timed out`;
    case "git.sync_finished": {
      const ok = p.ok !== false;
      const ref = strField(p, "ref");
      const err = compactSummaryText(strField(p, "error"));
      return ok
        ? `${prefix}Git sync pushed${ref ? ` to ${ref}` : ""}`
        : `${prefix}Git sync failed${err ? `: ${err}` : ""}`;
    }
    case "job.dispatched": {
      const kind = strField(p, "kind") || "job";
      const lane = strField(p, "laneId");
      return `${prefix}Dispatched ${kind}${lane ? ` (${lane})` : ""}${ev.machineId ? ` → ${ev.machineId}` : ""}`;
    }
    case "job.finished": {
      const outcome = strField(p, "outcome") || "finished";
      return `${prefix}Runner job ${outcome}${ev.machineId ? ` on ${ev.machineId}` : ""}`;
    }
    case "machine.enrolled": {
      const wall = strField(p, "wallPlugin");
      return `Machine ${ev.machineId ?? ""} enrolled${wall ? ` (${wall})` : ""}`.trim();
    }
    case "machine.version_updated": {
      const ver = strField(p, "runnerVersion");
      return `Machine ${ev.machineId ?? ""} runner updated${ver ? ` to v${ver}` : ""}`.trim();
    }
    case "machine.wall_checked": {
      const passed = p.passed !== false;
      const detail = compactSummaryText(strField(p, "detail"));
      return `Machine ${ev.machineId ?? ""} wall check ${passed ? "passed" : "failed"}${detail ? `: ${detail}` : ""}`.trim();
    }
    case "machine.status_changed": {
      const status = strField(p, "status");
      return `Machine ${ev.machineId ?? ""} marked ${status || "updated"}`.trim();
    }
    case "planner.epoch_completed": {
      const epoch = numField(p, "epoch");
      return `${prefix}Planner epoch ${epoch !== undefined ? `#${epoch} ` : ""}completed`;
    }
    case "research.round_recorded": {
      const dec = strField(p, "decision");
      const hyp = strField(p, "hypothesisId");
      const summary = compactSummaryText(strField(p, "summary"));
      return `${prefix}Research round${hyp ? ` ${hyp}` : ""}${dec ? ` (${dec})` : ""}${summary ? `: ${summary}` : ""}`;
    }
    case "research.question_proposed": {
      const q = objField(p, "question");
      const qId = q ? strField(q, "id") : strField(p, "questionId");
      const qText = compactSummaryText((q ? strField(q, "text") : "") || strField(p, "summary"));
      return `${prefix}Proposed question${qId ? ` (${qId})` : ""}${qText ? `: ${qText}` : ""}`;
    }
    case "research.grade_updated": {
      const qId = strField(p, "questionId");
      const grade = strField(p, "grade");
      const rationale = compactSummaryText(strField(p, "rationale"));
      const head = `Graded${qId ? ` ${qId}` : ""}${grade ? ` → ${capitalizeStatus(grade)}` : ""}`;
      return `${prefix}${head}${rationale ? ` — ${rationale}` : ""}`;
    }
    case "research.wrap_up_requested":
      return `${prefix}Research wrap-up requested`;
    case "idea.enqueued": {
      const idea = objField(p, "idea");
      const title = compactSummaryText(
        (idea ? strField(idea, "title") : "") || strField(p, "title"),
      );
      const pri = (idea ? strField(idea, "priority") : "") || strField(p, "priority");
      return `${prefix}Idea queued${pri && pri !== "normal" ? ` [${pri}]` : ""}${title ? `: ${title}` : ""}`;
    }
    case "idea.updated": {
      const title = compactSummaryText(strField(p, "title"));
      const pri = strField(p, "priority");
      return `${prefix}Idea updated${pri ? ` (${pri})` : ""}${title ? `: ${title}` : ""}`;
    }
    case "idea.claimed": {
      const lane = strField(p, "laneId");
      return `${prefix}Idea claimed${lane ? ` by ${lane}` : ""}`;
    }
    case "idea.renewed": {
      const lane = strField(p, "laneId");
      return `${prefix}Idea lease renewed${lane ? ` (${lane})` : ""}`;
    }
    case "idea.released": {
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Idea released${reason ? `: ${reason}` : ""}`;
    }
    case "idea.completed": {
      const outcome = strField(p, "outcome");
      return `${prefix}Idea completed${outcome ? ` (${outcome})` : ""}`;
    }
    case "idea.dismissed": {
      const reason = compactSummaryText(strField(p, "reason"));
      return `${prefix}Idea dismissed${reason ? `: ${reason}` : ""}`;
    }
    case "usage.recorded": {
      const u = objField(p, "usage");
      const summary = u
        ? formatUsageCompact({
            inputTokens: numField(u, "inputTokens") ?? 0,
            outputTokens: numField(u, "outputTokens") ?? 0,
            cacheReadTokens: numField(u, "cacheReadTokens") ?? 0,
            cacheWriteTokens: numField(u, "cacheWriteTokens") ?? 0,
            costUsd: numField(u, "costUsd") ?? null,
            calls: numField(u, "calls") ?? 0,
          })
        : null;
      const who = strField(p, "laneId") || strField(p, "role");
      return `${prefix}Model usage${who ? ` (${who})` : ""}${summary ? ` · ${summary}` : ""}`;
    }
    default: {
      const humanType = capitalizeStatus(ev.type.replace(/\./g, " "));
      return `${prefix}${humanType}`;
    }
  }
}

export function formatElapsedClock(startedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Isolated visibility-aware elapsed-time leaf component (`mm:ss`).
 * Pauses its 1 s interval whenever `document.hidden === true` so background tabs emit 0 renders/s
 * and parent screens never re-render every second.
 */
export const ElapsedTime = memo(function ElapsedTime({
  startedAtMs,
  active = true,
  endAtMs,
  className,
  "data-testid": testId,
}: {
  startedAtMs: number;
  active?: boolean;
  endAtMs?: number;
  className?: string;
  "data-testid"?: string;
}) {
  const [nowMs, setNowMs] = useState(() => endAtMs ?? Date.now());

  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    let timer: number | null = null;
    const start = () => {
      if (timer !== null) return;
      timer = window.setInterval(() => {
        if (typeof document !== "undefined" && document.hidden) return;
        setNowMs(Date.now());
      }, 1000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.hidden) {
        stop();
      } else {
        setNowMs(Date.now());
        start();
      }
    };
    if (typeof document === "undefined" || !document.hidden) start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [active]);

  const effectiveEndMs = !active && endAtMs !== undefined ? endAtMs : nowMs;
  return (
    <span data-testid={testId} className={className}>
      {formatElapsedClock(startedAtMs, effectiveEndMs)}
    </span>
  );
});

export function useAsync<T>(
  loader: (signal?: AbortSignal) => Promise<T>,
  key: string | number = 0,
  initialData?: T,
) {
  const ref = useRef(loader);
  ref.current = loader;
  const seqRef = useRef(0);
  const activeCtrlRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const trailingRefreshRef = useRef(false);
  const mountedRef = useRef(true);
  const [st, setSt] = useState<{ data: T | null; loading: boolean; error: string }>({
    data: initialData ?? null,
    loading: initialData === undefined,
    error: "",
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCtrlRef.current?.abort();
      activeCtrlRef.current = null;
    };
  }, []);

  const run = useCallback(async (showSpinner: boolean) => {
    // Single-flight trailing-edge coalescing for background refreshes (`<= 1` active + `1` queued).
    if (!showSpinner && inFlightRef.current) {
      trailingRefreshRef.current = true;
      return;
    }
    if (showSpinner && activeCtrlRef.current) {
      activeCtrlRef.current.abort();
      activeCtrlRef.current = null;
    }
    const controller = new AbortController();
    activeCtrlRef.current = controller;
    inFlightRef.current = true;
    trailingRefreshRef.current = false;
    const seq = ++seqRef.current;
    if (showSpinner) {
      setSt((s) => ({ ...s, loading: true, error: "" }));
    }
    try {
      const data = await ref.current(controller.signal);
      if (!mountedRef.current || seq !== seqRef.current || controller.signal.aborted) return;
      setSt({ data, loading: false, error: "" });
    } catch (e) {
      if (
        !mountedRef.current ||
        seq !== seqRef.current ||
        controller.signal.aborted ||
        isAbortError(e)
      ) {
        return;
      }
      setSt((s) => ({ ...s, loading: false, error: Api.errMsg(e) }));
    } finally {
      if (activeCtrlRef.current === controller) {
        activeCtrlRef.current = null;
        inFlightRef.current = false;
      }
      if (mountedRef.current && seq === seqRef.current && trailingRefreshRef.current) {
        trailingRefreshRef.current = false;
        void run(false);
      }
    }
  }, []);

  const reload = useCallback(() => run(true), [run]);
  const refresh = useCallback(() => run(false), [run]);

  useEffect(() => {
    void key;
    void reload();
    return () => {
      activeCtrlRef.current?.abort();
      activeCtrlRef.current = null;
      inFlightRef.current = false;
      trailingRefreshRef.current = false;
    };
  }, [key, reload]);

  return useMemo(
    () => ({ data: st.data, loading: st.loading, error: st.error, reload, refresh }),
    [st.data, st.loading, st.error, reload, refresh],
  );
}

export type FieldBind<T extends string = string> = {
  id: string;
  label: string;
  help: string;
  value: T;
  onChange: (v: T) => void;
};

export function useForm<T extends Record<string, string>>(init: T) {
  const id = useId();
  const ref = useRef(init);
  const [values, setValues] = useState<T>(init);
  const set = useCallback((p: Partial<T>) => setValues((s) => ({ ...s, ...p })), []);
  const reset = useCallback((n?: Partial<T>) => setValues({ ...ref.current, ...n }), []);
  const bind = <K extends keyof T & string>(
    k: K,
    label: string,
    help: string,
  ): FieldBind<T[K]> => ({
    id: `${id}-${k}`,
    label,
    help,
    value: values[k],
    onChange: (v: T[K]) => setValues((s) => ({ ...s, [k]: v })),
  });
  return { values, set, reset, bind };
}

type InpProps = {
  f: FieldBind;
  ph?: string;
  req?: boolean;
  rows?: number;
  secret?: boolean;
  min?: number;
  ac?: string;
  num?: boolean;
  mono?: boolean;
};

export function FieldInput({ f, ph, req, rows, secret, min, ac, num, mono }: InpProps) {
  const cls = mono ? "font-mono text-base sm:text-xs" : undefined;
  const on = (v: string) => f.onChange(num ? v.replace(/\D/g, "") : v);
  const el = secret ? (
    <M.SecretInput
      id={f.id}
      label={f.label}
      required={req}
      minLength={min}
      autoComplete={ac}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
    />
  ) : rows ? (
    <M.TextArea
      id={f.id}
      required={req}
      rows={rows}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
      className={cls}
    />
  ) : (
    <M.TextInput
      id={f.id}
      required={req}
      autoComplete={ac}
      inputMode={num ? "numeric" : undefined}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
      className={cls}
    />
  );
  return (
    <M.Field label={f.label} help={f.help} htmlFor={f.id}>
      {el}
    </M.Field>
  );
}

export function FieldSelect<T extends string>({
  f,
  options,
}: {
  f: FieldBind<T>;
  options: readonly (string | { value: string; label: string })[];
}) {
  return (
    <M.Field label={f.label} help={f.help} htmlFor={f.id}>
      <M.Select id={f.id} value={f.value} onChange={(e) => f.onChange(e.target.value as T)}>
        {options.map((o) => {
          const [v, text] = typeof o === "string" ? [o, o] : [o.value, o.label];
          return (
            <P.NativeSelectOption key={v} value={v}>
              {text}
            </P.NativeSelectOption>
          );
        })}
      </M.Select>
    </M.Field>
  );
}

export const Rows = ({ children }: { children: ReactNode }) => (
  <ul className="flex flex-col border-b">{children}</ul>
);

type RowProps = {
  title: ReactNode;
  tag?: string;
  chip?: [M.Tone, string];
  badges?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  extra?: ReactNode;
};

export function Row({ title, tag, chip, badges, meta, actions, extra }: RowProps) {
  return (
    <li className="flex flex-col gap-2 border-t py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-semibold">{title}</span>
            {tag && <P.Badge variant="outline">{tag}</P.Badge>}
            {chip && <M.Chip tone={chip[0]}>{chip[1]}</M.Chip>}
            {badges}
          </div>
          {meta && (
            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-quiet">{meta}</div>
          )}
        </div>
        {actions && <M.Acts>{actions}</M.Acts>}
      </div>
      {extra}
    </li>
  );
}

export function RunList({
  runs,
  blockedRunIds,
  emptyText,
  emptyAction,
  onToggleArchive,
  canToggleArchive,
  archivingRunId,
}: {
  runs: readonly Api.RunSummary[];
  blockedRunIds?: ReadonlySet<string>;
  emptyText: string;
  emptyAction?: ReactNode;
  onToggleArchive?: (run: Api.RunSummary) => void;
  canToggleArchive?: (run: Api.RunSummary) => boolean;
  archivingRunId?: string;
}) {
  if (!runs.length) {
    return (
      <M.Empty art={<Thermy size="medium" />} action={emptyAction}>
        {emptyText}
      </M.Empty>
    );
  }
  return (
    <M.HairlineList>
      {runs.map((r) => {
        const hasOpenNeeds = Api.isOpenRun(r) && (r.openNeedsCount ?? 0) > 0;
        const isBlocked =
          Api.isOpenRun(r) &&
          (Boolean(blockedRunIds?.has(r.runId)) || (r.status === "paused" && hasOpenNeeds));
        const needsReview = !isBlocked && r.status === "running" && hasOpenNeeds;
        const statusLabel = isBlocked
          ? "Blocked"
          : needsReview
            ? "Running · Needs review"
            : capitalizeStatus(r.status);
        const statusTone: M.Tone = isBlocked || needsReview ? "needs" : Api.runTone(r.status);
        const alloc = Api.formatResourceAllocation(r.resources);
        const machineText = `${r.assignedMachineName ?? "auto"}${r.assignedDeviceLabel ? ` > ${r.assignedDeviceLabel}` : ""}`;
        const subParts = [
          r.runId,
          formatRunMode(r.mode),
          machineText,
          ...(r.hasRepository !== false && r.gitOnChampion && r.gitOnChampion !== "none"
            ? [`git-sync: ${r.gitOnChampion}`]
            : []),
          ...(alloc ? [alloc] : []),
        ];
        const hasSparkline = Boolean(r.sparkline && r.sparkline.length >= 2);
        const sparkTone: M.Tone =
          r.championDeltaPct !== undefined ? deltaTone(r.championDeltaPct) : "good";
        const dTone = deltaTone(r.championDeltaPct);
        const deltaTextClass =
          dTone === "good" ? "text-good" : dTone === "wrong" ? "text-wrong" : "text-foreground";
        const attempts = r.attemptsCount ?? 0;
        const promoted = r.promotedCount ?? 0;
        const usage = r.usage && r.usage.calls > 0 ? r.usage : undefined;
        const usageTotal = usage
          ? Math.max(0, usage.inputTokens) + Math.max(0, usage.outputTokens)
          : 0;

        const isArchived = Boolean(r.archivedAt);
        const allowArchiveToggle = Boolean(
          onToggleArchive && (!canToggleArchive || canToggleArchive(r)),
        );
        const isBusyArchive = archivingRunId === r.runId;
        const rowBody = (
          <>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="truncate text-sm font-semibold text-foreground">
                  {r.campaignName || r.runId}
                </span>
                <M.Status tone={statusTone}>{statusLabel}</M.Status>
                {isArchived && <M.Chip tone="none">Archived</M.Chip>}
              </div>
              <div className="truncate font-mono text-xs text-quiet">{subParts.join(" · ")}</div>
              {usage && (
                <div
                  className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11.5px] text-quiet tabular-nums"
                  title={formatUsageTooltip(usage)}
                >
                  <span className="font-medium text-soft">
                    {formatTokens(usageTotal)} tok
                    {usage.costUsd !== null ? ` · ${formatCostUsd(usage.costUsd)}` : ""}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{formatUsageBreakdown(usage)}</span>
                </div>
              )}
            </div>

            <div className="flex flex-none items-center justify-between gap-4 sm:justify-end">
              <div className="w-[88px] flex-none">
                {hasSparkline && r.sparkline ? (
                  <M.Sparkline
                    values={r.sparkline}
                    tone={sparkTone === "none" ? "good" : sparkTone}
                    height={28}
                    label={`${r.campaignName || r.runId} progress`}
                  />
                ) : (
                  <div className="text-left font-mono text-xs text-quiet tabular-nums sm:text-right">
                    {r.goalSummary && r.goalSummary.total > 0
                      ? `${r.goalSummary.met}/${r.goalSummary.total} goals`
                      : r.progressSummary && r.mode !== "hill_climb"
                        ? formatRunMode(r.mode)
                        : attempts > 0
                          ? `${promoted}/${attempts} prom`
                          : r.live
                            ? "live"
                            : "awaiting"}
                  </div>
                )}
              </div>

              <div className="min-w-[96px] text-right">
                {r.championDeltaPct !== undefined ? (
                  <>
                    <div className={`text-[15px] font-semibold tabular-nums ${deltaTextClass}`}>
                      {formatDeltaPct(r.championDeltaPct)}
                    </div>
                    <div className="font-mono text-xs text-quiet tabular-nums">
                      {r.championMetric !== undefined
                        ? formatMetricValue(r.championMetric, r.metricName)
                        : attempts > 0
                          ? `${promoted}/${attempts} promoted`
                          : "0 attempts"}
                    </div>
                    {r.championMetric !== undefined && attempts > 0 && (
                      <div className="font-mono text-[11px] text-quiet tabular-nums">
                        {promoted}/{attempts} promoted
                      </div>
                    )}
                  </>
                ) : r.championMetric !== undefined ? (
                  <>
                    <div className="text-[15px] font-semibold text-foreground tabular-nums">
                      {formatMetricValue(r.championMetric, r.metricName)}
                    </div>
                    <div className="font-mono text-xs text-quiet tabular-nums">
                      {promoted}/{attempts} promoted
                    </div>
                  </>
                ) : r.progressSummary ? (
                  <>
                    <div
                      className="max-w-[200px] truncate text-xs font-semibold text-foreground tabular-nums"
                      title={r.progressSummary}
                    >
                      {r.progressSummary}
                    </div>
                    <div className="font-mono text-xs text-quiet tabular-nums">
                      {r.openNeedsCount ? `${r.openNeedsCount} waiting` : formatRunMode(r.mode)}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-sm font-semibold text-foreground tabular-nums">
                      {attempts} {attempts === 1 ? "attempt" : "attempts"}
                    </div>
                    <div className="font-mono text-xs text-quiet tabular-nums">
                      {promoted > 0
                        ? `${promoted} promoted`
                        : r.openNeedsCount
                          ? `${r.openNeedsCount} waiting`
                          : formatRunMode(r.mode)}
                    </div>
                  </>
                )}
              </div>
            </div>
          </>
        );

        if (!allowArchiveToggle) {
          return (
            <M.HairlineRow
              key={r.runId}
              href={`#/runs/${encodeURIComponent(r.runId)}`}
              className="flex-col items-stretch gap-2.5 px-3 py-3 sm:flex-row sm:items-center sm:gap-4"
            >
              {rowBody}
            </M.HairlineRow>
          );
        }

        return (
          <P.ContextMenu key={r.runId}>
            <P.ContextMenuTrigger asChild>
              <M.HairlineRow className="flex-col items-stretch gap-2 px-3 py-3 transition-colors hover:bg-muted/40 sm:flex-row sm:items-center sm:gap-3">
                <a
                  href={`#/runs/${encodeURIComponent(r.runId)}`}
                  className="flex min-w-0 flex-1 flex-col items-stretch gap-2.5 text-inherit no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-row sm:items-center sm:gap-4"
                >
                  {rowBody}
                </a>
                <div className="flex flex-none justify-end sm:pl-1">
                  <P.Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={isArchived ? `unarchive-run-${r.runId}` : `archive-run-${r.runId}`}
                    disabled={isBusyArchive}
                    onClick={() => onToggleArchive?.(r)}
                    className="h-7 gap-1.5 px-2 text-xs text-quiet hover:text-foreground"
                  >
                    {isArchived ? (
                      <ArchiveRestoreIcon className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ArchiveIcon className="size-3.5" aria-hidden="true" />
                    )}
                    <span>{isArchived ? "Unarchive" : "Archive"}</span>
                  </P.Button>
                </div>
              </M.HairlineRow>
            </P.ContextMenuTrigger>
            <P.ContextMenuContent className="min-w-[168px] rounded-md border border-edge px-0 py-1 ring-0">
              <P.ContextMenuItem
                disabled={isBusyArchive}
                onSelect={() => onToggleArchive?.(r)}
                className="h-8 gap-2 rounded-none px-3 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
              >
                {isArchived ? (
                  <ArchiveRestoreIcon aria-hidden="true" />
                ) : (
                  <ArchiveIcon aria-hidden="true" />
                )}
                <span>{isArchived ? "Unarchive" : "Archive"}</span>
              </P.ContextMenuItem>
            </P.ContextMenuContent>
          </P.ContextMenu>
        );
      })}
    </M.HairlineList>
  );
}
