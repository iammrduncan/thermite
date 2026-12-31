import type { Tone } from "@iammrduncan/magnesium/parts";
import type * as Api from "./api.ts";

export const NON_BLOCKING_NEED_KINDS: ReadonlySet<string> = new Set([
  "audit_hold",
  "audit_timeout",
  "goal_stalled",
  "low_confidence",
  "research_oscillation",
  "research_question_proposal",
]);

export function isNonBlockingNeedKind(kind: string): boolean {
  return NON_BLOCKING_NEED_KINDS.has(kind);
}

/**
 * Computes the set of open runs that are genuinely blocked by open Needs:
 * a run is blocked if it is paused with an open Need, or if it has an open Need
 * whose kind is not in `NON_BLOCKING_NEED_KINDS`.
 */
export function computeBlockedRunIds(
  needs: readonly Pick<Api.NeedSummary, "runId" | "kind" | "status" | "advisory">[],
  runs: readonly Pick<Api.RunSummary, "runId" | "status">[] = [],
): Set<string> {
  const statusByRunId = new Map<string, string>();
  for (const r of runs) statusByRunId.set(r.runId, r.status);
  const blocked = new Set<string>();
  for (const n of needs) {
    if (!n.runId || (n.status && n.status !== "open")) continue;
    const runStatus = statusByRunId.get(n.runId);
    if (runStatus === "completed" || runStatus === "closed") continue;
    if (runStatus === "paused" || (n.advisory !== true && !isNonBlockingNeedKind(n.kind))) {
      blocked.add(n.runId);
    }
  }
  return blocked;
}

export interface NoiseBreakersInput {
  run: Pick<Api.RunDetail, "status" | "infraCrashStreak" | "lanes"> | null;
  openNeeds?: readonly Api.NeedSummary[];
  events?: readonly Api.EventListItem[];
  liveMessages?: readonly Api.LiveMessage[];
  invalidCount?: number;
  /** Optional explicit identical-build breaker limit configured on the run. */
  identicalBuildLimit?: number;
  /** Optional explicit pause reason override (e.g. from run metadata or unit tests). */
  pauseReason?: string;
}

export interface NoiseBreakersStatus {
  value: string;
  delta?: string;
  deltaTone: Tone;
  sub: string;
  detail?: string;
  tripped: boolean;
}

const MANUAL_PAUSE_REASONS = new Set([
  "",
  "paused",
  "manual",
  "manual_pause",
  "owner_pause",
  "operator_pause",
  "user_pause",
]);

const MODEL_PAUSE_REASONS = new Set([
  "provider_auth",
  "model_not_found",
  "no_model",
  "no_provider",
  "invalid_model",
  "unsupported_effort",
  "bad_request",
  "model_error",
]);

const CONFIG_PAUSE_REASONS = new Set(["no_repo", "missing_campaign", "invalid_yaml"]);

const ERROR_CODE_RE =
  /(?:^|_)(?:err|error|fail|failed|loop|crash|timeout|blocked|breaker|invalid|missing|no_)(?:$|_)/i;

function extractErrorCount(summary?: string): number | undefined {
  if (!summary) return undefined;
  const afterMatch =
    /\bafter\s+(\d+)\s+(?:consecutive\s+)?(?:[\w/-]+\s+){0,3}(?:errors?|failures?|crashes?|builds?)\b/i.exec(
      summary,
    );
  if (afterMatch?.[1]) {
    const n = Number.parseInt(afterMatch[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const ratioMatch = /\((\d+)\/\d+\s+(?:errors?|failures?)\)/i.exec(summary);
  if (ratioMatch?.[1]) {
    const n = Number.parseInt(ratioMatch[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

const CONTROL_PRINCIPAL_IDS = new Set([
  "control-runtime",
  "control-engine",
  "thermite-control",
  "control",
  "system",
]);

function classifyPauseActor(payload: Record<string, unknown>): "control" | "human" | "" {
  const actor = payload.actor;
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return "";
  const rec = actor as Record<string, unknown>;
  const principalId =
    typeof rec.principalId === "string" ? rec.principalId.trim().toLowerCase() : "";
  const principalKind =
    typeof rec.principalKind === "string" ? rec.principalKind.trim().toLowerCase() : "";
  const grantId = typeof rec.grantId === "string" ? rec.grantId.trim() : "";
  const legacyKind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";

  if (
    principalKind === "system" ||
    legacyKind === "control" ||
    legacyKind === "system" ||
    (!grantId && (CONTROL_PRINCIPAL_IDS.has(principalId) || principalId.startsWith("control-")))
  ) {
    return "control";
  }

  if (
    principalKind === "owner_session" ||
    principalKind === "delegated_agent" ||
    principalKind === "operator_token" ||
    principalKind === "ci_token" ||
    principalKind === "autonomous_delegate" ||
    grantId ||
    (legacyKind !== "" && legacyKind !== "control" && legacyKind !== "system")
  ) {
    return "human";
  }

  return "";
}

function humanizeReason(reason: string): string {
  return reason.trim().replaceAll("_", " ").replace(/\s+/g, " ").slice(0, 24);
}

function isErrorCustomNeed(need: Api.NeedSummary): boolean {
  if (need.kind !== "custom") return false;
  return (
    /_(?:trial_err|error|model|provider|provider_auth|machine|repo|campaign|yaml)_/i.test(
      need.needId,
    ) ||
    /\b(?:paused after|failed|error|disallowed|no enabled|rejected by|timed out|blocked|invalid)\b/i.test(
      need.summary,
    )
  );
}

export function evaluateNoiseBreakers(input: NoiseBreakersInput): NoiseBreakersStatus {
  const { run } = input;
  const infraStreak = Math.max(0, run?.infraCrashStreak ?? 0);
  const invalidCount = Math.max(0, input.invalidCount ?? 0);
  const rawBuildLimit = input.identicalBuildLimit;
  const explicitBuildLimit =
    rawBuildLimit !== undefined && Number.isFinite(rawBuildLimit) && Math.trunc(rawBuildLimit) >= 1
      ? Math.trunc(rawBuildLimit)
      : undefined;
  const invalidCounter =
    explicitBuildLimit !== undefined
      ? `${invalidCount}/${explicitBuildLimit} invalid`
      : `${invalidCount} invalid`;
  const baseCounters = `${infraStreak}/3 infra · ${invalidCounter}`;

  if (!run || run.status === "completed" || run.status === "closed") {
    return {
      value: "Healthy",
      deltaTone: "none",
      sub: baseCounters,
      tripped: false,
    };
  }

  const activeNeeds = (input.openNeeds ?? []).filter((n) => !n.status || n.status === "open");
  const isPaused = run.status === "paused";

  let latestPauseReason = "";
  let latestPauseActor: "control" | "human" | "" = "";
  let latestStatusWasManualPause = false;
  if (isPaused && input.events && input.events.length > 0) {
    const latestStatusEv = [...input.events]
      .sort((a, b) => b.seq - a.seq)
      .find((e) => e.type === "run.status_changed");
    if (latestStatusEv && latestStatusEv.payload.status === "paused") {
      latestPauseReason =
        typeof latestStatusEv.payload.reason === "string"
          ? latestStatusEv.payload.reason.trim()
          : "";
      const latestPauseReasonLower = latestPauseReason.toLowerCase();
      latestPauseActor = classifyPauseActor(latestStatusEv.payload);
      if (
        latestPauseActor === "human" &&
        !MODEL_PAUSE_REASONS.has(latestPauseReasonLower) &&
        !CONFIG_PAUSE_REASONS.has(latestPauseReasonLower) &&
        latestPauseReasonLower !== "trial_err" &&
        latestPauseReasonLower !== "transient_model_error" &&
        latestPauseReasonLower !== "infra_crash_loop" &&
        latestPauseReasonLower !== "infra_paused" &&
        latestPauseReasonLower !== "build_loop" &&
        latestPauseReasonLower !== "coordinator_error" &&
        latestPauseReasonLower !== "no_machine"
      ) {
        latestStatusWasManualPause = true;
      }
    }
  }

  let liveBlockedReason = "";
  let liveBlockedSummary = "";
  if (isPaused && !latestStatusWasManualPause && input.liveMessages?.length) {
    for (let i = input.liveMessages.length - 1; i >= 0; i -= 1) {
      const m = input.liveMessages[i];
      const data =
        m?.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null;
      if (data?.type === "control.blocked" && typeof data.reason === "string") {
        liveBlockedReason = data.reason.trim();
        liveBlockedSummary = typeof data.summary === "string" ? data.summary.trim() : "";
        break;
      }
    }
  }

  const rawReason = isPaused
    ? (input.pauseReason?.trim() ?? (latestPauseReason || liveBlockedReason))
    : "";
  const reason = rawReason.toLowerCase();

  // 1. Infra crash loop breaker
  const infraNeed = activeNeeds.find((n) => n.kind === "infra_paused");
  if (infraStreak >= 3 || infraNeed || reason === "infra_crash_loop" || reason === "infra_paused") {
    return {
      value: "Tripped",
      delta: infraStreak > 0 ? `${infraStreak}/3 infra` : "infra crash",
      deltaTone: "wrong",
      sub: `Infra breaker · ${baseCounters}`,
      ...(infraNeed?.summary ? { detail: infraNeed.summary } : {}),
      tripped: true,
    };
  }

  // 2. Transient model / stream error breaker
  const transientModelNeed = activeNeeds.find(
    (n) =>
      /transient model\/stream errors?/i.test(n.summary) || /transient_model_error/i.test(n.needId),
  );
  if (reason === "transient_model_error" || transientModelNeed) {
    const detail = transientModelNeed?.summary || liveBlockedSummary || undefined;
    const errCount = extractErrorCount(detail);
    const prefix = errCount ? `${errCount} model errors` : "Transient model errors";
    return {
      value: "Tripped",
      delta: "model errors",
      deltaTone: "wrong",
      sub: `${prefix} · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  // 3. Trial error loop breaker (`trial_err`)
  const trialErrNeed = activeNeeds.find(
    (n) => n.needId.includes("_trial_err_") || /\btrial loop paused\b/i.test(n.summary),
  );
  if (reason === "trial_err" || trialErrNeed) {
    const detail = trialErrNeed?.summary || liveBlockedSummary || undefined;
    const errCount = extractErrorCount(detail);
    const prefix = errCount ? `${errCount} trial errors` : "Trial error breaker";
    return {
      value: "Tripped",
      delta: "trial errors",
      deltaTone: "wrong",
      sub: `${prefix} · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  // 4. Identical build loop breaker
  const buildLoopNeed = activeNeeds.find((n) => n.kind === "build_loop");
  if (buildLoopNeed || reason === "build_loop") {
    return {
      value: "Tripped",
      delta: "build loop",
      deltaTone: "wrong",
      sub: `Build loop · ${baseCounters}`,
      ...(buildLoopNeed?.summary ? { detail: buildLoopNeed.summary } : {}),
      tripped: true,
    };
  }

  // 5. Planner invalid epoch breaker
  const plannerNeed = activeNeeds.find((n) => n.kind === "planner_failed");
  if (plannerNeed) {
    return {
      value: "Tripped",
      delta: "planner",
      deltaTone: "wrong",
      sub: `Planner paused · ${baseCounters}`,
      detail: plannerNeed.summary,
      tripped: true,
    };
  }

  // 6. Research oscillation breaker
  const oscNeed = activeNeeds.find((n) => n.kind === "research_oscillation");
  if (oscNeed) {
    if (oscNeed.advisory === true) {
      return {
        value: "Advisory",
        delta: "oscillation",
        deltaTone: "needs",
        sub: `Research oscillating (active) · ${baseCounters}`,
        detail: oscNeed.summary,
        tripped: false,
      };
    }
    return {
      value: "Tripped",
      delta: "oscillation",
      deltaTone: "needs",
      sub: `Research stalled · ${baseCounters}`,
      detail: oscNeed.summary,
      tripped: true,
    };
  }

  // 7. Known hard control pause reasons (model/provider/machine/config/coordinator)
  const modelNeed = activeNeeds.find((n) => n.kind === "model_error");
  if (MODEL_PAUSE_REASONS.has(reason) || modelNeed) {
    const delta = reason === "provider_auth" ? "provider auth" : "model error";
    const detail = modelNeed?.summary || activeNeeds[0]?.summary || liveBlockedSummary || undefined;
    return {
      value: "Paused",
      delta,
      deltaTone: "wrong",
      sub: `Paused (${reason || "model_error"}) · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  if (reason === "no_machine") {
    const detail = activeNeeds[0]?.summary || liveBlockedSummary || undefined;
    return {
      value: "Paused",
      delta: "no machine",
      deltaTone: "wrong",
      sub: `No matching machine · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  if (CONFIG_PAUSE_REASONS.has(reason)) {
    const detail = activeNeeds[0]?.summary || liveBlockedSummary || undefined;
    return {
      value: "Paused",
      delta: "config error",
      deltaTone: "wrong",
      sub: `Paused (${reason}) · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  if (reason === "coordinator_error") {
    const detail = activeNeeds[0]?.summary || liveBlockedSummary || undefined;
    return {
      value: "Paused",
      delta: "runtime error",
      deltaTone: "wrong",
      sub: `Coordinator error · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  // Other explicit non-manual error reason (control-initiated or error-shaped pauseReason)
  if (
    isPaused &&
    !latestStatusWasManualPause &&
    !MANUAL_PAUSE_REASONS.has(reason) &&
    (latestPauseActor === "control" || ERROR_CODE_RE.test(reason))
  ) {
    const detail = activeNeeds[0]?.summary || liveBlockedSummary || undefined;
    return {
      value: "Paused",
      delta: humanizeReason(rawReason),
      deltaTone: "wrong",
      sub: `Paused (${rawReason}) · ${baseCounters}`,
      ...(detail ? { detail } : {}),
      tripped: true,
    };
  }

  // 8. Open custom error/block need (e.g. from Control blockRun when event history wasn't loaded)
  const customBlockNeed = isPaused
    ? activeNeeds.find((n) => n.kind === "custom")
    : activeNeeds.find(isErrorCustomNeed);
  if (customBlockNeed) {
    return {
      value: "Paused",
      delta: "blocked",
      deltaTone: "wrong",
      sub: `Blocked · ${baseCounters}`,
      detail: customBlockNeed.summary,
      tripped: true,
    };
  }

  // 9. Audit hold / timeout needs
  const auditNeed = activeNeeds.find((n) => n.kind === "audit_hold" || n.kind === "audit_timeout");
  if (auditNeed) {
    return {
      value: "Held",
      delta: "audit",
      deltaTone: "needs",
      sub: `Audit review · ${baseCounters}`,
      detail: auditNeed.summary,
      tripped: true,
    };
  }

  // 10. Lane paused by a breaker while run stays active (exclude manual operator pauses)
  const pausedLane = run.lanes?.find((l) => l.status === "paused" && l.pauseReason !== "manual");
  if (run.status === "running" && pausedLane) {
    return {
      value: "Tripped",
      delta: "lane paused",
      deltaTone: "wrong",
      sub: `${pausedLane.laneId} paused · ${baseCounters}`,
      tripped: true,
    };
  }

  // 10b. Non-blocking advisory lane stall / blocker notice while run stays active
  const advisoryBlockerNeed = activeNeeds.find(
    (n) => n.kind === "worker_blocked" && n.advisory === true,
  );
  if (advisoryBlockerNeed) {
    return {
      value: "Advisory",
      delta: "stalled lane",
      deltaTone: "needs",
      sub: `Lane stalled (active) · ${baseCounters}`,
      detail: advisoryBlockerNeed.summary,
      tripped: false,
    };
  }

  // 11. Non-zero infra crash streak (pre-trip warning)
  if (infraStreak > 0) {
    return {
      value: `${infraStreak}/3 infra`,
      ...(infraStreak >= 2 ? { delta: "warning" } : {}),
      deltaTone: infraStreak >= 2 ? "wrong" : "none",
      sub: baseCounters,
      tripped: false,
    };
  }

  // 12. Healthy (normal running or clean manual operator pause)
  return {
    value: "Healthy",
    deltaTone: "none",
    sub: baseCounters,
    tripped: false,
  };
}
