import { sanitizeJobExcerpt } from "./diagnostics.ts";
import { buildEventPublishEffect, type Effect, liveEffect } from "./effects.ts";
import type { DomainEvent, PersistedDomainEvent, StoredEvent } from "./events.ts";
import * as GF from "./goal-frontier.ts";
import * as RES from "./resources.ts";
import * as S from "./state.ts";
import type * as T from "./types.ts";
import {
  ANSWER_GRADE_RANK,
  CERTAINTY_RANK,
  DEFAULT_BREAKER_CONFIG,
  DEFAULT_IDENTICAL_ERROR_TEACHER_CADENCE,
  DEFAULT_RESEARCH_OSCILLATION_ESCALATION_CYCLES,
  DEFAULT_RESEARCH_OSCILLATION_MAX_BACKOFF_ROUNDS,
  DEFAULT_RESEARCH_OSCILLATION_TEACHER_WINDOW,
  STAGE1_IDENTICAL_PREVIEW_ERROR_STREAK,
  STAGE1_NO_SUBMIT_TURNS,
  STAGE2_ADVISORY_IDENTICAL_PREVIEW_ERROR_STREAK,
  STAGE2_ADVISORY_NO_SUBMIT_TURNS,
} from "./types.ts";

type NeedEv = Extract<PersistedDomainEvent, { readonly type: "need.opened" }>;
type JobDispEv = Extract<PersistedDomainEvent, { readonly type: "job.dispatched" }>;
type JobFinEv = Extract<DomainEvent, { readonly type: "job.finished" }>;
type ResEv = Extract<DomainEvent, { readonly type: "research.round_recorded" }>;
type AdvEv = Extract<DomainEvent, { readonly type: "advisor.completed" }>;
export type SyntheticNeed = Readonly<{ seq: number; need: S.NeedState; event: NeedEv }>;
export type SyntheticJob = Readonly<{ seq: number; job: S.JobState; event: JobDispEv }>;
export type SyntheticEvent = Readonly<{ seq: number; runId: string; event: PersistedDomainEvent }>;
export type BreakerCtx = Readonly<{
  state: S.ControlState;
  now: number;
  nextSeq: () => number;
  replayingPersisted?: boolean;
}>;
export type BreakerOut = {
  run: S.RunState;
  effects: Effect[];
  syntheticNeeds: SyntheticNeed[];
  syntheticEvents?: SyntheticEvent[];
};
type NeedIn = {
  runId: string;
  kind: T.NeedKind;
  scope: T.NeedScope;
  summary: string;
  advisory?: boolean;
  blocker?: T.NeedBlockerDetail;
};
type AdvReq = { role: T.AdvisorRole; reason: string; now: number; tid?: string };
type JobIn = { run: S.RunState; m: S.MachineState; job: S.JobState; ev: JobFinEv };
type RejIn = { run: S.RunState; a: S.AttemptState; reason: string };

const runLive = (r: S.RunState, tag: string, delta: unknown): Effect =>
  liveEffect(`run.${r.runId}.${tag}`, delta, r.runId, S.isPublicLiveRun(r));

export function createSyntheticNeed(i: NeedIn, seq: number, now: number): SyntheticNeed {
  const base = {
    needId: `need:${i.runId}:${i.kind}:${seq}`,
    runId: i.runId,
    kind: i.kind,
    scope: i.scope,
    summary: i.summary,
    ...(i.advisory !== undefined ? { advisory: i.advisory } : {}),
    ...(i.blocker !== undefined ? { blocker: i.blocker } : {}),
  };
  const need: S.NeedState = { ...base, status: "open", openedAt: now };
  return { seq, need, event: { type: "need.opened", ...base } };
}

function addNeed(c: BreakerCtx, out: SyntheticNeed[], i: NeedIn) {
  if (!S.hasOpenNeed(c.state, i.runId, i.kind, i.scope))
    out.push(createSyntheticNeed(i, c.nextSeq(), c.now));
}

export function pushAdvisor(r: S.RunState, req: AdvReq, out: Effect[]): S.RunState {
  if (r.advisorsPaused || r.status !== "running") return r;
  const { runId } = r;
  const { role, reason, now, tid: targetId } = req;
  const cfg = S.resolveBreakerConfig(r.config);
  const deadlineAt = now + cfg.auditTimeoutMs;
  const eff: Effect = { kind: "trigger_advisor", runId, role, targetId, reason, deadlineAt };
  const advisorLastAt = { ...r.advisorLastAt, [role]: now };
  if (role === "auditor" && targetId !== undefined) {
    if (r.pendingAudits[targetId]) return r;
    out.push(eff);
    const pendingAudits = S.put(r.pendingAudits, targetId, { targetId, role, deadlineAt });
    return { ...r, advisorLastAt, pendingAudits };
  }
  const last = r.advisorLastAt[role];
  if (last !== undefined && now - last < cfg.advisorCooldownMs) return r;
  out.push(eff);
  return { ...r, advisorLastAt };
}

export function pushTeacherTrigger(
  ctx: BreakerCtx,
  r: S.RunState,
  req: Readonly<{ reason: string; targetId?: string; ignoreCooldown?: boolean }>,
  outEffects: Effect[],
  outSynEvents: SyntheticEvent[],
): S.RunState {
  if (ctx.replayingPersisted || r.advisorsPaused || r.status !== "running") return r;
  if (r.teacherRun !== undefined && ctx.now < r.teacherRun.leaseUntil) return r;
  const cfg = S.resolveBreakerConfig(r.config);
  const last = r.advisorLastAt.teacher;
  if (!req.ignoreCooldown && last !== undefined && ctx.now - last < cfg.advisorCooldownMs) {
    return r;
  }
  const seq = ctx.nextSeq();
  const token = `teacher:${r.runId}:${seq}`;
  const leaseUntil = ctx.now + cfg.teacherLeaseMs;
  const consumedIds = r.researchRequests?.length
    ? r.researchRequests.map((reqItem) => reqItem.requestId)
    : undefined;
  const teacherRun: T.TeacherRunLease = {
    token,
    startedAt: ctx.now,
    leaseUntil,
    reason: req.reason,
    ...(consumedIds ? { consumedResearchRequestIds: consumedIds } : {}),
  };
  const advisorLastAt = { ...r.advisorLastAt, teacher: ctx.now };
  outSynEvents.push({
    seq,
    runId: r.runId,
    event: {
      type: "teacher.triggered",
      runId: r.runId,
      token,
      leaseUntil,
      reason: req.reason,
      ...(req.targetId !== undefined ? { targetId: req.targetId } : {}),
    },
  });
  outEffects.push({
    kind: "trigger_advisor",
    runId: r.runId,
    role: "teacher",
    ...(req.targetId !== undefined ? { targetId: req.targetId } : {}),
    reason: req.reason,
    deadlineAt: leaseUntil,
    ...(r.researchRequests?.length ? { researchRequests: r.researchRequests } : {}),
  });
  return { ...r, teacherRun, teacherLastStartedAt: ctx.now, advisorLastAt };
}

export function evaluateJobOutcomeBreakers(ctx: BreakerCtx, i: JobIn) {
  const { state } = ctx;
  let { run, m } = i;
  const { job, ev } = i;
  const cfg = S.resolveBreakerConfig(run.config);
  const { runId } = run;
  const needs: SyntheticNeed[] = [];
  const effects: Effect[] = [];
  const syntheticEvents: SyntheticEvent[] = [];
  const lid = job.laneId ?? (job.attemptId ? state.attempts[job.attemptId]?.laneId : undefined);
  const putL = (l: S.LaneState) => {
    run = { ...run, lanes: S.put(run.lanes, l.laneId, l) };
  };
  if (ev.outcome === "crash_infra") {
    const ms = m.infraCrashStreak + 1;
    const deg = ms >= DEFAULT_BREAKER_CONFIG.infraCrashLimit;
    const errDetail = S.sanitizeJobError(ev.error, 160);
    const errSuffix = errDetail
      ? `: ${errDetail}`
      : ev.errorHash
        ? ` (${ev.errorHash.slice(0, 12)})`
        : "";
    const degradedReason = deg
      ? `Degraded after ${ms} consecutive infra crashes${errSuffix}`
      : m.degradedReason;
    m = {
      ...m,
      infraCrashStreak: ms,
      degraded: m.degraded || deg,
      ...(degradedReason !== undefined ? { degradedReason } : {}),
    };
    if (S.isTerminalRun(run))
      return { run, machine: m, syntheticNeeds: needs, syntheticEvents, effects };
    const rs = run.infraCrashStreak + 1;
    run = { ...run, infraCrashStreak: rs };
    if (rs >= cfg.infraCrashLimit) {
      if (lid)
        putL({ ...S.ensureLane(run, lid), status: "paused", pauseReason: "infra_crash_loop" });
      const { teacherRun: _dropTeacher, ...runWithoutTeacher } = run;
      run = { ...runWithoutTeacher, status: "paused", advisorsPaused: true };
      const host = deg ? ` (machine ${m.machineId} degraded)` : "";
      const summary = `Paused after ${rs} infra crashes${host}${errSuffix}`;
      const scope = lid ? { laneId: lid } : {};
      addNeed(ctx, needs, { runId, kind: "infra_paused", scope, summary });
    }
  } else {
    if (m.infraCrashStreak) m = { ...m, infraCrashStreak: 0 };
    if (S.isTerminalRun(run))
      return { run, machine: m, syntheticNeeds: needs, syntheticEvents, effects };
    if (run.infraCrashStreak) run = { ...run, infraCrashStreak: 0 };
  }
  const isPreview = job.kind === "worker_preview" || job.executionRole === "worker_preview";
  if (lid && !isPreview && (ev.outcome === "invalid" || ev.outcome === "ok")) {
    const existed = run.lanes[lid] !== undefined;
    const lane = S.ensureLane(run, lid);
    if (ev.outcome === "ok") {
      if (!existed || lane.identicalInvalidStreak || lane.lastInvalidHash !== undefined)
        putL({ ...lane, lastInvalidHash: undefined, identicalInvalidStreak: 0 });
    } else {
      const h = ev.errorHash?.trim();
      if (!h) {
        if (!existed || lane.identicalInvalidStreak || lane.lastInvalidHash !== undefined)
          putL({ ...lane, lastInvalidHash: undefined, identicalInvalidStreak: 0 });
      } else {
        const n = lane.lastInvalidHash === h ? lane.identicalInvalidStreak + 1 : 1;
        const rawLimit = run.config.identicalBuildLimit;
        const explicitLimit =
          rawLimit !== undefined && Number.isFinite(rawLimit) && Math.trunc(rawLimit) >= 1
            ? Math.trunc(rawLimit)
            : undefined;
        const trip = explicitLimit !== undefined && n >= explicitLimit;
        const isBuildFailure =
          job.kind === "build" ||
          (ev.stepResults?.some((sr) => sr.kind === "build" && sr.outcome !== "ok") ?? false);
        const isCheckFailure =
          ev.stepResults?.some((sr) => sr.kind === "check" && sr.outcome !== "ok") ?? false;
        const isGoalStall = run.mode === "goal" && !isBuildFailure && !isCheckFailure;
        const breakerKind = isGoalStall ? ("goal_stalled" as const) : ("build_loop" as const);
        const upd: S.LaneState = { ...lane, lastInvalidHash: h, identicalInvalidStreak: n };
        putL(trip ? { ...upd, status: "paused", pauseReason: breakerKind } : upd);
        if (trip) {
          const kindLabel = isBuildFailure ? "identical builds" : "identical failures";
          const summary = `Lane ${lid} paused: ${n} ${kindLabel} (${h})`;
          addNeed(ctx, needs, { runId, kind: breakerKind, scope: { laneId: lid }, summary });
          run = pushTeacherTrigger(
            ctx,
            run,
            { reason: breakerKind, targetId: lid },
            effects,
            syntheticEvents,
          );
        } else if (n > 0 && n % DEFAULT_IDENTICAL_ERROR_TEACHER_CADENCE === 0) {
          run = pushTeacherTrigger(
            ctx,
            run,
            { reason: breakerKind, targetId: lid },
            effects,
            syntheticEvents,
          );
        }
      }
    }
  }
  return { run, machine: m, syntheticNeeds: needs, syntheticEvents, effects };
}

export function scheduleRejudgeJob(ctx: BreakerCtx, i: RejIn) {
  const { run, a, reason } = i;
  const picked = RES.selectJudgeMachineAndPool(ctx.state, run);
  if (!picked) {
    const q = run.pendingRejudges;
    return { run: { ...run, pendingRejudges: q.includes(a.attemptId) ? q : [...q, a.attemptId] } };
  }
  const { machine: m, pool: matchedPool, deviceIds } = picked;
  const jobSeq = ctx.nextSeq();
  const jobId = `rejudge:${a.attemptId}:${jobSeq}`;
  const deadlineAt = ctx.now + S.resolveBreakerConfig(run.config).defaultJobTimeoutMs;
  const { attemptId, laneId, commitRef } = a;
  const gpuDeviceIds = deviceIds.filter((id) => {
    const dev = m.devices.find((d) => d.id === id);
    return dev ? dev.kind !== "cpu" : false;
  });
  const resourceLease: RES.ResourceLease | undefined =
    matchedPool && gpuDeviceIds.length > 0
      ? {
          poolId: matchedPool.poolId,
          deviceIds: [...deviceIds],
          gpuMilliShare: RES.WHOLE_GPU_MILLI_SHARE * gpuDeviceIds.length,
          exclusive: true,
        }
      : undefined;
  const s1 = { jobId, runId: run.runId, attemptId, laneId, deviceIds, kind: "measure" as const };
  const spec = {
    ...s1,
    deadlineAt,
    rejudgeOf: attemptId,
    ...(resourceLease !== undefined ? { resourceLease } : {}),
  };
  const pendingRejudges = run.pendingRejudges.filter((id) => id !== attemptId);
  const activeJobs = m.activeJobs.includes(jobId) ? m.activeJobs : [...m.activeJobs, jobId];
  const job: S.JobState = {
    ...spec,
    machineId: m.machineId,
    status: "running",
    dispatchedAt: ctx.now,
  };
  const jobEvent: JobDispEv = { type: "job.dispatched", machineId: m.machineId, ...spec };
  const syntheticJob: SyntheticJob = { seq: jobSeq, job, event: jobEvent };
  const jSpec: T.JobSpec = { ...spec, commitRef, reason };
  const effect: Effect = { kind: "dispatch_job", machineId: m.machineId, job: jSpec };
  return {
    run: { ...run, pendingRejudges },
    machine: { ...m, activeJobs },
    job,
    effect,
    syntheticJob,
  };
}

export function applyJudgedVerdict(a: S.AttemptState, r: T.JudgedVerdictRecord, rej: boolean) {
  const status = a.status === "submitted" ? "judged" : a.status;
  const { verdict, judgePlugin, judgeVersion } = r;
  const verdicts = [...a.verdicts, r];
  const rejudges = rej ? [...a.rejudges, r] : a.rejudges;
  return { ...a, status, verdict, judgePlugin, judgeVersion, verdicts, rejudges };
}

export function detectResearchOscillation(hist: readonly T.ResearchRoundEntry[], win: number) {
  const n = Math.max(3, win);
  if (hist.length < n) return null;
  const tail = hist.slice(-n);
  const rk = (c: T.Certainty) => CERTAINTY_RANK[c];
  if (tail.every((e, i) => i === 0 || rk(e.certainty) > rk(tail[i - 1]?.certainty ?? "verified")))
    return null;
  const seen = new Set<T.ResearchDecision>();
  let prev: T.ResearchDecision | undefined;
  for (const e of tail) {
    if (prev !== undefined && e.decision !== prev && seen.has(e.decision))
      return tail.map((x) => `${x.decision}(${x.certainty})`).join(" -> ");
    seen.add(e.decision);
    prev = e.decision;
  }
  const first = tail[0];
  const last = tail[tail.length - 1];
  if (
    first &&
    last &&
    (first.decision === "inconclusive" || first.decision === "continue") &&
    tail.every((e) => e.decision === first.decision) &&
    rk(last.certainty) <= rk(first.certainty)
  ) {
    return `stagnation: ${tail.map((x) => `${x.decision}(${x.certainty})`).join(" -> ")}`;
  }
  return null;
}

export const HILL_CLIMB_TARGET_COMPLETION_REASON = "metric_target_achieved" as const;
export const HILL_CLIMB_MAX_FAILED_COMPLETION_REASON = "max_failed_attempts_reached" as const;

export function isHillClimbMetricTargetMet(
  primary: number,
  target: number,
  targetOp: T.GuardOp,
): boolean {
  if (!Number.isFinite(primary) || !Number.isFinite(target)) return false;
  switch (targetOp) {
    case "<":
      return primary < target;
    case "<=":
      return primary <= target;
    case ">":
      return primary > target;
    case ">=":
      return primary >= target;
    case "==":
      return primary === target;
  }
}

export function isHillClimbMaxFailedAttemptsReached(run: S.RunState): boolean {
  const limit = run.config.caps?.maxFailedAttempts;
  return (
    run.mode === "hill_climb" &&
    typeof limit === "number" &&
    Number.isFinite(limit) &&
    limit > 0 &&
    (run.consecutiveFailedAttempts ?? 0) >= limit
  );
}

export function computeActiveResearchElapsedMs(
  clock: T.ResearchProgressClock,
  now: number,
): number {
  const liveDelta = clock.lastResumedAt !== undefined ? Math.max(0, now - clock.lastResumedAt) : 0;
  return Math.max(0, clock.activeElapsedMs) + liveDelta;
}

export function pauseResearchClock(
  clock: T.ResearchProgressClock,
  now: number,
): T.ResearchProgressClock {
  const { lastResumedAt: _drop, ...rest } = clock;
  return {
    ...rest,
    activeElapsedMs: computeActiveResearchElapsedMs(clock, now),
  };
}

export function resumeResearchClock(
  clock: T.ResearchProgressClock,
  now: number,
): T.ResearchProgressClock {
  return {
    ...clock,
    lastResumedAt: now,
    lastProgressAt: now,
  };
}

export type ResearchWrapUpEvaluation = Readonly<{
  canWrapUp: boolean;
  reason?: "target_grades_met" | "no_progress_cooldown";
  activeElapsedMs: number;
  minDurationRemainingMs: number;
  cooldownRemainingMs?: number;
  allQuestionsMet: boolean;
  hasPendingHighPriorityIdeas: boolean;
}>;

/**
 * Pause-safe Research wrap-up eligibility check (REQ-099):
 * Blocks wrap-up while `activeElapsedMs < minDurationMs`; once elapsed, permits
 * non-terminal `research.wrap_up_requested` ONLY when EITHER all target grades are met
 * and high/urgent ideas are drained OR `now - lastProgressAt >= noProgressCooldownMs`.
 */
export function canWrapUpResearch(
  state: Pick<S.ControlState, "ideas">,
  run: S.RunState,
  now: number,
): ResearchWrapUpEvaluation {
  const clock = run.researchProgressClock;
  if (run.mode !== "research" || run.status !== "running" || !clock) {
    return {
      canWrapUp: false,
      activeElapsedMs: clock ? computeActiveResearchElapsedMs(clock, now) : 0,
      minDurationRemainingMs: clock?.minDurationMs ?? 0,
      allQuestionsMet: false,
      hasPendingHighPriorityIdeas: false,
    };
  }
  const activeElapsedMs = computeActiveResearchElapsedMs(clock, now);
  const minDurationMs =
    typeof clock.minDurationMs === "number" && clock.minDurationMs > 0 ? clock.minDurationMs : 0;
  const minDurationRemainingMs = Math.max(0, minDurationMs - activeElapsedMs);

  const questions = run.researchQuestions ?? [];
  const defaultTarget: T.AnswerGrade = run.researchTargetGrade ?? "solid";
  const allQuestionsMet =
    questions.length > 0
      ? questions.every(
          (q) =>
            ANSWER_GRADE_RANK[q.grade ?? "unanswered"] >=
            ANSWER_GRADE_RANK[q.targetGrade ?? defaultTarget],
        )
      : (() => {
          const hyps = Object.values(run.hypotheses);
          return hyps.length > 0 && hyps.every((h) => h.status === "settled");
        })();

  const hasPendingHighPriorityIdeas = Object.values(state.ideas).some(
    (idea) =>
      idea.runId === run.runId &&
      (idea.status === "queued" || idea.status === "claimed") &&
      (idea.priority === "urgent" || idea.priority === "high"),
  );

  const cooldownMs =
    typeof clock.noProgressCooldownMs === "number" && clock.noProgressCooldownMs > 0
      ? clock.noProgressCooldownMs
      : undefined;
  const sinceProgress = Math.max(0, now - clock.lastProgressAt);
  const cooldownRemainingMs =
    cooldownMs !== undefined ? Math.max(0, cooldownMs - sinceProgress) : undefined;

  if (clock.wrapUpRequestedAt !== undefined || activeElapsedMs < minDurationMs) {
    return {
      canWrapUp: false,
      activeElapsedMs,
      minDurationRemainingMs,
      ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs } : {}),
      allQuestionsMet,
      hasPendingHighPriorityIdeas,
    };
  }

  if (allQuestionsMet && !hasPendingHighPriorityIdeas) {
    return {
      canWrapUp: true,
      reason: "target_grades_met",
      activeElapsedMs,
      minDurationRemainingMs: 0,
      ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs } : {}),
      allQuestionsMet,
      hasPendingHighPriorityIdeas,
    };
  }

  if (cooldownMs !== undefined && sinceProgress >= cooldownMs) {
    return {
      canWrapUp: true,
      reason: "no_progress_cooldown",
      activeElapsedMs,
      minDurationRemainingMs: 0,
      cooldownRemainingMs: 0,
      allQuestionsMet,
      hasPendingHighPriorityIdeas,
    };
  }

  return {
    canWrapUp: false,
    activeElapsedMs,
    minDurationRemainingMs: 0,
    ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs } : {}),
    allQuestionsMet,
    hasPendingHighPriorityIdeas,
  };
}

export function computeOscillationTeacherBackoffRounds(cycles: number): number {
  if (!Number.isFinite(cycles) || cycles <= 0) return 0;
  return Math.min(
    DEFAULT_RESEARCH_OSCILLATION_MAX_BACKOFF_ROUNDS,
    DEFAULT_RESEARCH_OSCILLATION_TEACHER_WINDOW * 2 ** Math.min(6, Math.trunc(cycles)),
  );
}

export function evaluateResearchRound(ctx: BreakerCtx, r0: S.RunState, ev: ResEv): BreakerOut {
  let run = r0;
  const { runId } = run;
  const {
    hypothesisId: hid,
    decision,
    certainty,
    summary,
    verifiedCitations,
    rejectedCitationsCount,
  } = ev;
  const prev = run.hypotheses[hid];
  const entry: T.ResearchRoundEntry = {
    decision,
    certainty,
    summary,
    recordedAt: ctx.now,
    ...(verifiedCitations?.length ? { verifiedCitations } : {}),
    ...(rejectedCitationsCount !== undefined && rejectedCitationsCount > 0
      ? { rejectedCitationsCount }
      : {}),
  };
  const history = [...(prev?.history ?? []), entry];
  const slice = prev?.resumedAtRound ? history.slice(prev.resumedAtRound) : history;
  const rawOsc = run.config.oscillationRounds;
  const explicitOsc =
    rawOsc !== undefined && Number.isFinite(rawOsc) && Math.trunc(rawOsc) >= 1
      ? Math.max(3, Math.trunc(rawOsc))
      : undefined;
  const needs: SyntheticNeed[] = [];
  const effects: Effect[] = [];
  const syntheticEvents: SyntheticEvent[] = [];
  let stalled: boolean;
  let oscillationTeacherCycles = prev?.oscillationTeacherCycles;
  let lastOscillationTeacherRound = prev?.lastOscillationTeacherRound;
  if (explicitOsc !== undefined) {
    const trace = detectResearchOscillation(slice, explicitOsc);
    stalled = trace !== null || prev?.status === "stalled";
    if (trace !== null) {
      const msg = `Hypothesis ${hid} stalled due to oscillation: ${trace}`;
      const scope = { hypothesisId: hid };
      addNeed(ctx, needs, { runId, kind: "research_oscillation", scope, summary: msg });
    } else if (!stalled) {
      const reason = "research_round_recorded";
      run = pushAdvisor(run, { role: "reviewer", reason, now: ctx.now, tid: hid }, effects);
    }
  } else {
    stalled = prev?.status === "stalled";
    const trace = detectResearchOscillation(slice, DEFAULT_RESEARCH_OSCILLATION_TEACHER_WINDOW);
    if (!stalled) {
      if (trace !== null) {
        const prevCycles = oscillationTeacherCycles ?? 0;
        const requiredGap = computeOscillationTeacherBackoffRounds(prevCycles);
        const roundsSinceLast =
          lastOscillationTeacherRound !== undefined
            ? history.length - lastOscillationTeacherRound
            : Number.POSITIVE_INFINITY;
        if (roundsSinceLast >= requiredGap) {
          const prevSynLen = syntheticEvents.length;
          run = pushTeacherTrigger(
            ctx,
            run,
            { reason: "research_oscillation", targetId: hid },
            effects,
            syntheticEvents,
          );
          if (syntheticEvents.length > prevSynLen) {
            oscillationTeacherCycles = prevCycles + 1;
            lastOscillationTeacherRound = history.length;
            if (
              !ctx.replayingPersisted &&
              oscillationTeacherCycles >= DEFAULT_RESEARCH_OSCILLATION_ESCALATION_CYCLES
            ) {
              const qSpec = run.researchQuestions?.find((q) => q.id === hid);
              const gradeNote = qSpec
                ? ` at ${qSpec.grade ?? "unanswered"} (target: ${qSpec.targetGrade ?? run.researchTargetGrade ?? "solid"})`
                : "";
              const msg = `Hypothesis ${hid} has plateaued${gradeNote} across ${oscillationTeacherCycles} oscillation Teacher cycles (${trace}). Non-blocking: worker continues unless you settle or wrap up.`;
              addNeed(ctx, needs, {
                runId,
                kind: "research_oscillation",
                scope: { hypothesisId: hid },
                summary: msg,
                advisory: true,
              });
            }
          }
        }
      }
      const reason = "research_round_recorded";
      run = pushAdvisor(run, { role: "reviewer", reason, now: ctx.now, tid: hid }, effects);
    }
  }
  // REQ-099: Workers can NEVER self-settle a research question via `settled: true` or certainty.
  // Only Judge `research.grade_updated` (`grade >= targetGrade`) or owner `dismiss` settles it.
  const status: S.HypothesisStatus = stalled
    ? "stalled"
    : prev?.status === "settled"
      ? "settled"
      : "active";
  const rAt = prev?.resumedAtRound;
  const hyp: S.HypothesisState = {
    hypothesisId: hid,
    status,
    resumedAtRound: rAt,
    ...(oscillationTeacherCycles !== undefined ? { oscillationTeacherCycles } : {}),
    ...(lastOscillationTeacherRound !== undefined ? { lastOscillationTeacherRound } : {}),
    history,
  };
  // REQ-174 (Decision 3A): On graded Research runs, only independent Judge grade gains advance
  // `lastProgressAt` (never worker self-reported `certainty` oscillation). On unstructured runs,
  // require a strict high-water maximum certainty across all prior rounds on this hypothesis.
  const hasStructuredQuestions = (run.researchQuestions?.length ?? 0) > 0;
  let certaintyImproved = false;
  if (!stalled && !hasStructuredQuestions) {
    let maxPriorCertainty = -1;
    for (const past of prev?.history ?? []) {
      const rank = CERTAINTY_RANK[past.certainty];
      if (rank > maxPriorCertainty) maxPriorCertainty = rank;
    }
    certaintyImproved = CERTAINTY_RANK[certainty] > maxPriorCertainty;
  }
  const nextClock =
    run.researchProgressClock && certaintyImproved
      ? { ...run.researchProgressClock, lastProgressAt: ctx.now }
      : run.researchProgressClock;
  const nextRun: S.RunState = {
    ...run,
    hypotheses: S.put(run.hypotheses, hid, hyp),
    ...(nextClock ? { researchProgressClock: nextClock } : {}),
  };
  return {
    run: nextRun,
    syntheticNeeds: needs,
    effects,
    ...(syntheticEvents.length ? { syntheticEvents } : {}),
  };
}

export function evaluateAuditFinding(ctx: BreakerCtx, r0: S.RunState, ev: AdvEv) {
  let run = r0;
  // Only the Auditor role may clear pendingAudits or open audit_hold Needs on promotion candidates.
  // Goal review panels ("reviewer"), teachers, and strategists feed verdicts/directives without holding.
  if (ev.role !== "auditor") return { run };
  const { targetId: tid, finding: f } = ev;
  if (tid && run.pendingAudits[tid]) {
    const { [tid]: _drop, ...pendingAudits } = run.pendingAudits;
    run = { ...run, pendingAudits };
  }
  if (S.isTerminalRun(run)) return { run };
  if (!tid || !f || (f.kind !== "defect" && f.kind !== "gaming")) return { run };
  if (f.kind === "defect" && f.severity === "low") return { run };
  const a = ctx.state.attempts[tid];
  if (!a || a.runId !== run.runId || S.isTerminalAttemptStatus(a.status)) return { run };
  // Strict 3-state separation (GOAL-12 / REQ-092): audit_hold fires ONLY on promotion-eligible verdicts.
  const outcome = a.verdict?.outcome;
  if (outcome !== "pass" && outcome !== "improve") return { run };
  const scope: T.NeedScope = a.laneId ? { attemptId: tid, laneId: a.laneId } : { attemptId: tid };
  const hasExistingHold = Object.values(ctx.state.needs).some(
    (n) =>
      n.status === "open" &&
      n.runId === run.runId &&
      n.kind === "audit_hold" &&
      n.scope.attemptId === tid,
  );
  if (a.pendingNeedId !== undefined || hasExistingHold) {
    return { run };
  }
  const summary = `Auditor flagged ${f.kind} on attempt ${tid}: ${f.summary}`;
  const { runId } = run;
  const meta = { runId, kind: "audit_hold" as const, scope, summary };
  const syn = createSyntheticNeed(meta, ctx.nextSeq(), ctx.now);
  const attempt: S.AttemptState = { ...a, status: "held", pendingNeedId: syn.need.needId };
  const pausedRun: S.RunState = a.laneId
    ? {
        ...run,
        lanes: S.put(run.lanes, a.laneId, {
          ...S.ensureLane(run, a.laneId),
          status: "paused",
          pauseReason: "audit_hold",
        }),
      }
    : run;
  // Evict held attempt from live Goal frontier if referenced (replay evicts in case "need.opened").
  const liveRun =
    pausedRun.mode === "goal"
      ? GF.recomputeGoalFrontierAfterInvalidation(
          { ...ctx.state, attempts: S.put(ctx.state.attempts, tid, attempt) },
          pausedRun,
          tid,
          { onlyIfReferenced: true },
        )
      : pausedRun;
  return { run: liveRun, replayRun: run, attempt, syntheticNeed: syn };
}

export type LaneStagnationTrigger = "no_submit_turns" | "identical_preview_error";

export type LaneStagnationNeedPayload = Readonly<{
  summary: string;
  scope: T.NeedScope;
  blocker: T.NeedBlockerDetail;
}>;

export type LaneStagnationEvaluation =
  | Readonly<{
      stage: "none";
      noSubmitTurns: number;
      identicalPreviewErrorStreak: number;
    }>
  | Readonly<{
      stage: "teacher";
      reason: "lane_stagnation";
      trigger: LaneStagnationTrigger;
      noSubmitTurns: number;
      identicalPreviewErrorStreak: number;
      advisoryNeed?: LaneStagnationNeedPayload;
    }>
  | Readonly<{
      stage: "block_lane";
      reason: "worker_blocked";
      trigger: LaneStagnationTrigger;
      noSubmitTurns: number;
      identicalPreviewErrorStreak: number;
      summary: string;
      scope: T.NeedScope;
      blocker: T.NeedBlockerDetail;
    }>;

function buildLaneStagnationNeedPayload(
  lane: S.LaneState,
  trigger: LaneStagnationTrigger,
  noSubmitTurns: number,
  identicalPreviewErrorStreak: number,
  advisory: boolean,
): LaneStagnationNeedPayload {
  const goalSuffix = lane.activeGoalId ? ` on ${lane.activeGoalId}` : "";
  const detail =
    trigger === "no_submit_turns"
      ? `${noSubmitTurns} turns without a verified submission`
      : `${identicalPreviewErrorStreak} identical worker preview failures${
          lane.identicalPreviewErrorHash ? ` (${lane.identicalPreviewErrorHash.slice(0, 12)})` : ""
        }`;
  const summary = advisory
    ? `Lane ${lane.laneId} stalled${goalSuffix}: ${detail} (non-blocking advisory — lane continues running)`
    : `Lane ${lane.laneId} paused${goalSuffix}: ${detail}`;
  const scope: T.NeedScope = {
    laneId: lane.laneId,
    ...(lane.activeGoalId ? { goalId: lane.activeGoalId } : {}),
  };
  const evidenceParts = [detail];
  const previewErr = lane.lastPreview?.error ? sanitizeJobExcerpt(lane.lastPreview.error, 400) : "";
  if (previewErr) {
    const stepTag = lane.lastPreview?.failedStepId ? `[${lane.lastPreview.failedStepId}] ` : "";
    evidenceParts.push(`Last preview error: ${stepTag}${previewErr}`);
  }
  const wipNote = lane.wipSummary ? sanitizeJobExcerpt(lane.wipSummary, 300) : "";
  if (wipNote) {
    evidenceParts.push(`Latest worker note: ${wipNote}`);
  }
  const blocker: T.NeedBlockerDetail = {
    category: "other",
    laneId: lane.laneId,
    ...(lane.activeGoalId ? { goalId: lane.activeGoalId } : {}),
    ...(lane.workerDeviceLabel ? { deviceLabel: lane.workerDeviceLabel } : {}),
    evidence: evidenceParts.join("\n"),
    judgeJobsWasted: 0,
  };
  return { summary, scope, blocker };
}

/**
 * Pure Sans-I/O worker-loop stagnation breaker (REQ-111, Tenet #7 — zero default pause caps):
 * - Default (no explicit `goalStallLimit` / `identicalBuildLimit` opted in, or `0`):
 *   NEVER auto-pauses the lane. Triggers non-blocking Teacher rescue (`lane_stagnation`)
 *   periodically every `STAGE1_NO_SUBMIT_TURNS` (4) turns without a verified submission or every
 *   `STAGE1_IDENTICAL_PREVIEW_ERROR_STREAK` (3) identical preview failures, and once prolonged
 *   stagnation persists across 3 Teacher cycles (`STAGE2_ADVISORY_NO_SUBMIT_TURNS` = 12 or
 *   `STAGE2_ADVISORY_IDENTICAL_PREVIEW_ERROR_STREAK` = 9) attaches a deduplicated non-blocking
 *   `advisoryNeed` so the operator sees the stall without halting active work.
 * - Explicit opt-in (`run.config.goalStallLimit >= 1` for non-submitting turns or
 *   `run.config.identicalBuildLimit >= 1` for identical preview failures): pauses ONLY this lane
 *   and opens a deduplicated blocking `worker_blocked` Need (`scope: { laneId, goalId? }`).
 */
export function evaluateLaneStagnationBreaker(
  lane: S.LaneState,
  run: Pick<S.RunState, "runId" | "mode" | "status"> &
    Readonly<{ config?: Pick<T.RunConfig, "goalStallLimit" | "identicalBuildLimit"> }>,
  opts?: Readonly<{ noSubmitIncremented?: boolean; errStreakIncremented?: boolean }>,
): LaneStagnationEvaluation {
  const noSubmitTurns = lane.noSubmitTurns ?? 0;
  const identicalPreviewErrorStreak = lane.identicalPreviewErrorStreak ?? 0;
  if (
    S.isTerminalRunStatus(run.status) ||
    lane.status === "paused" ||
    lane.workingPhase === "blocked"
  ) {
    return { stage: "none", noSubmitTurns, identicalPreviewErrorStreak };
  }
  const parseExplicitLimit = (v: number | undefined): number | undefined =>
    v !== undefined && Number.isFinite(v) && Math.trunc(v) >= 1 ? Math.trunc(v) : undefined;
  const explicitNoSubmitLimit = parseExplicitLimit(run.config?.goalStallLimit);
  const explicitErrLimit = parseExplicitLimit(run.config?.identicalBuildLimit);
  const checkNoSubmit = opts?.noSubmitIncremented ?? true;
  const checkErr = opts?.errStreakIncremented ?? true;

  const hitNoSubmitPause =
    checkNoSubmit && explicitNoSubmitLimit !== undefined && noSubmitTurns >= explicitNoSubmitLimit;
  const hitErrPause =
    checkErr && explicitErrLimit !== undefined && identicalPreviewErrorStreak >= explicitErrLimit;

  if (hitNoSubmitPause || hitErrPause) {
    const trigger: LaneStagnationTrigger = hitNoSubmitPause
      ? "no_submit_turns"
      : "identical_preview_error";
    const payload = buildLaneStagnationNeedPayload(
      lane,
      trigger,
      noSubmitTurns,
      identicalPreviewErrorStreak,
      false,
    );
    return {
      stage: "block_lane",
      reason: "worker_blocked",
      trigger,
      noSubmitTurns,
      identicalPreviewErrorStreak,
      ...payload,
    };
  }
  const hitTeacherTurns =
    checkNoSubmit && noSubmitTurns > 0 && noSubmitTurns % STAGE1_NO_SUBMIT_TURNS === 0;
  const hitTeacherErr =
    checkErr &&
    identicalPreviewErrorStreak > 0 &&
    identicalPreviewErrorStreak % STAGE1_IDENTICAL_PREVIEW_ERROR_STREAK === 0;
  if (hitTeacherTurns || hitTeacherErr) {
    const trigger: LaneStagnationTrigger = hitTeacherTurns
      ? "no_submit_turns"
      : "identical_preview_error";
    const hitAdvisoryTurns =
      hitTeacherTurns &&
      explicitNoSubmitLimit === undefined &&
      noSubmitTurns >= STAGE2_ADVISORY_NO_SUBMIT_TURNS;
    const hitAdvisoryErr =
      hitTeacherErr &&
      explicitErrLimit === undefined &&
      identicalPreviewErrorStreak >= STAGE2_ADVISORY_IDENTICAL_PREVIEW_ERROR_STREAK;
    const hitAdvisory = hitAdvisoryTurns || hitAdvisoryErr;
    const advisoryTrigger: LaneStagnationTrigger = hitAdvisoryTurns
      ? "no_submit_turns"
      : "identical_preview_error";
    return {
      stage: "teacher",
      reason: "lane_stagnation",
      trigger,
      noSubmitTurns,
      identicalPreviewErrorStreak,
      ...(hitAdvisory
        ? {
            advisoryNeed: buildLaneStagnationNeedPayload(
              lane,
              advisoryTrigger,
              noSubmitTurns,
              identicalPreviewErrorStreak,
              true,
            ),
          }
        : {}),
    };
  }
  return { stage: "none", noSubmitTurns, identicalPreviewErrorStreak };
}

export function evaluateAuditTimeouts(state: S.ControlState, now: number) {
  let { seq, runs, attempts, needs, ideas } = state;
  const live: Effect[] = [];
  const stored: StoredEvent[] = [];
  const pubs: Effect[] = [];
  let changed = false;
  for (const run of Object.values(state.runs)) {
    if (run.status !== "running") continue;
    const expired = Object.values(run.pendingAudits).filter((a) => now >= a.deadlineAt);
    if (!expired.length) continue;
    changed = true;
    const { runId } = run;
    const action = S.resolveBreakerConfig(run.config).onAuditTimeout;
    const rem = { ...run.pendingAudits };
    let curRun: S.RunState = { ...run, pendingAudits: rem };
    for (const audit of expired) {
      const attemptId = audit.targetId;
      delete rem[attemptId];
      curRun = { ...curRun, pendingAudits: { ...rem } };
      if (action === "proceed") {
        seq += 1;
        const ev: PersistedDomainEvent = {
          type: "audit.timed_out",
          runId,
          attemptId,
          role: audit.role,
          action,
        };
        const st: StoredEvent = { seq, at: now, event: ev };
        stored.push(st);
        pubs.push(buildEventPublishEffect(st, runId));
        if (curRun.mode === "goal") {
          const a = attempts[attemptId];
          if (GF.isGoalFrontierEligibleAttempt(curRun, a) && a.verdict) {
            curRun = GF.evaluateGoalJudgedOnRun(
              curRun,
              a,
              a.verdict,
              GF.findGoalAttemptStepResults(state, runId, attemptId),
            ).run;
            ideas = GF.autoSupersedeMetGoalIdeas(ideas, curRun, a.verdict, now);
          }
        }
        live.push(runLive(curRun, "audit", { type: "audit.timeout", attemptId, action }));
        continue;
      }
      const a = attempts[attemptId];
      if (a && a.runId === runId && S.isTerminalAttemptStatus(a.status)) continue;
      const hasExistingTimeout = Object.values(needs).some(
        (n) =>
          n.status === "open" &&
          n.runId === runId &&
          n.kind === "audit_timeout" &&
          n.scope.attemptId === attemptId,
      );
      if ((a && a.runId === runId && a.pendingNeedId !== undefined) || hasExistingTimeout) {
        continue;
      }
      seq += 1;
      const summary = `Audit timed out for attempt ${attemptId}; owner decision required`;
      const laneId = a && a.runId === runId ? a.laneId : undefined;
      const scope: T.NeedScope = laneId ? { attemptId, laneId } : { attemptId };
      const meta = { runId, kind: "audit_timeout" as const, scope, summary };
      const syn = createSyntheticNeed(meta, seq, now);
      const { needId } = syn.need;
      needs = S.put(needs, needId, syn.need);
      const st: StoredEvent = { seq: syn.seq, at: now, event: syn.event };
      stored.push(st);
      pubs.push(buildEventPublishEffect(st, runId));
      if (a && a.runId === runId) {
        const heldAttempt: S.AttemptState = { ...a, status: "held", pendingNeedId: needId };
        attempts = S.put(attempts, attemptId, heldAttempt);
        if (laneId) {
          const curLane = curRun.lanes[laneId] ?? S.ensureLane(curRun, laneId);
          curRun = {
            ...curRun,
            lanes: S.put(curRun.lanes, laneId, {
              ...curLane,
              status: "paused",
              pauseReason: "audit_timeout",
            }),
          };
        }
        if (curRun.mode === "goal") {
          curRun = GF.recomputeGoalFrontierAfterInvalidation(
            { ...state, attempts },
            curRun,
            attemptId,
            { onlyIfReferenced: true },
          );
        }
      }
      live.push(runLive(curRun, "need", { type: "audit.timeout", attemptId, action, needId }));
    }
    runs = S.put(runs, runId, curRun);
  }
  if (!changed) return { state, effects: [] as readonly Effect[] };
  const next: S.ControlState = { ...state, seq, runs, attempts, needs, ideas };
  const projections = S.diffProjections(state, next);
  const pg: Effect = { kind: "persist_pg", events: stored, projections };
  return { state: next, effects: [...(stored.length ? [pg, ...pubs] : []), ...live] };
}
