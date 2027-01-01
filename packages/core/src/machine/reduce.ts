import * as B from "./breakers.ts";
import { buildEventPublishEffect, type Effect, liveEffect, type ReduceResult } from "./effects.ts";
import type { DomainEvent, PersistedDomainEvent, StoredEvent } from "./events.ts";
import * as GF from "./goal-frontier.ts";
import * as I from "./ideas.ts";
import * as R from "./resources.ts";
import * as S from "./state.ts";
import type * as T from "./types.ts";
import {
  ANSWER_GRADE_RANK,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  isGoalScopedBlockerCategory,
  MAX_CAMPAIGN_REVISIONS,
  MAX_LANE_RECENT_SHELVED,
  MAX_RUN_WORKER_BASELINES,
} from "./types.ts";

const BUILD_EVAL_FIELDS = new Set(["build", "run", "check", "goals"]);
const SYSTEM_ACTOR = { principalId: "system", principalKind: "system" as const };
const MAX_RUNNER_VERSION_LENGTH = 64;

function cleanRunnerVersion(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_RUNNER_VERSION_LENGTH ? trimmed : undefined;
}

export function isAbortingJobOutcome(
  outcome: T.JobOutcome | undefined,
): outcome is "cancelled" | "timeout" | "crash_infra" {
  return outcome === "cancelled" || outcome === "timeout" || outcome === "crash_infra";
}

/**
 * Shared terminalization helper invoked identically in BOTH `reducePersisted("job.finished")`
 * (for `cancelled | timeout | crash_infra`) AND `reduceClockTick` (`cancel_grace_expired`)
 * so live state and persisted event replay never diverge (REQ-092 / GOAL-08).
 */
export function abortSubmittedAttempt(
  attempts: Readonly<Record<string, S.AttemptState>>,
  job: S.JobState,
  outcome: T.JobOutcome,
  error?: string,
): S.AttemptState | undefined {
  if (!isAbortingJobOutcome(outcome)) return undefined;
  if (
    !job.attemptId ||
    job.rejudgeOf !== undefined ||
    job.kind === "worker_preview" ||
    job.executionRole === "worker_preview"
  ) {
    return undefined;
  }
  const att = attempts[job.attemptId];
  if (!att || att.runId !== job.runId || att.status !== "submitted") return undefined;
  const detail = S.sanitizeJobError(error, 160);
  const abortedReason = detail ? `${outcome}: ${detail}` : outcome;
  return { ...att, status: "aborted", abortedReason, pendingNeedId: undefined };
}

function applyIdeaReleasedMap(
  ideas: Readonly<Record<string, I.IdeaState>>,
  prev: I.IdeaState,
  now: number,
  reason: string,
  infra: boolean,
): Readonly<Record<string, I.IdeaState>> {
  const isInfra =
    infra || reason === "infra_paused" || reason === "control_restarted" || reason === "run_paused";
  const nextRetries = isInfra ? prev.releaseRetries : prev.releaseRetries + 1;
  const stalled = !isInfra && nextRetries >= I.MAX_IDEA_RELEASE_RETRIES;
  const {
    claimedByLaneId: prevClaimedLane,
    claimToken: _ct,
    claimedAt: _ca,
    leaseUntil: _lu,
    ...rest
  } = prev;
  const nextIdea: I.IdeaState = {
    ...rest,
    status: stalled ? "stalled" : "queued",
    releaseRetries: nextRetries,
    lastReleaseReason: reason,
    ...(!isInfra && prevClaimedLane !== undefined ? { lastReleasedByLaneId: prevClaimedLane } : {}),
    updatedAt: now,
  };
  const updated = S.put(ideas, prev.ideaId, nextIdea);
  return stalled ? I.pruneTerminalIdeas(updated, prev.runId) : updated;
}

function applyIdeaCompletedMap(
  ideas: Readonly<Record<string, I.IdeaState>>,
  prev: I.IdeaState,
  now: number,
  attemptId?: string,
  outcome?: string,
): Readonly<Record<string, I.IdeaState>> {
  const { leaseUntil: _lu, ...rest } = prev;
  const nextIdea: I.IdeaState = {
    ...rest,
    status: "completed",
    ...(attemptId !== undefined ? { completedAttemptId: attemptId } : {}),
    completedAt: now,
    ...(outcome !== undefined ? { completedOutcome: outcome } : {}),
    updatedAt: now,
  };
  return I.pruneTerminalIdeas(S.put(ideas, prev.ideaId, nextIdea), prev.runId);
}

function setLaneActiveIdea(run: S.RunState, laneId: string, ideaId: string): S.RunState {
  const prevLane = S.ensureLane(run, laneId);
  if (prevLane.activeIdeaId === ideaId && run.lanes[laneId] !== undefined) return run;
  return { ...run, lanes: S.put(run.lanes, laneId, { ...prevLane, activeIdeaId: ideaId }) };
}

function clearLaneActiveIdea(run: S.RunState, idea: I.IdeaState): S.RunState {
  const lid = idea.claimedByLaneId;
  if (!lid) return run;
  const lane = run.lanes[lid];
  if (!lane || lane.activeIdeaId !== idea.ideaId) return run;
  const { activeIdeaId: _drop, ...rest } = lane;
  return { ...run, lanes: S.put(run.lanes, lid, rest) };
}

function clearLaneActiveIdeaOnRuns(
  runs: Readonly<Record<string, S.RunState>>,
  runId: string,
  idea: I.IdeaState,
): Readonly<Record<string, S.RunState>> {
  const cur = runs[runId];
  if (!cur) return runs;
  const next = clearLaneActiveIdea(cur, idea);
  return next === cur ? runs : S.put(runs, runId, next);
}

function stripLaneWipFields(lane: S.LaneState): S.LaneState {
  const {
    wipRef: _wr,
    wipCommitRef: _wc,
    wipTreeHash: _wt,
    wipBaseCommitRef: _wbc,
    wipBaseAttemptId: _wba,
    wipSummary: _ws,
    wipTurns: _wtu,
    lastPreview: _lp,
    identicalPreviewErrorHash: _ieh,
    ...rest
  } = lane;
  return rest;
}

function isPassingPreview(preview: T.LaneLastPreview): boolean {
  if (preview.outcome !== "ok") return false;
  if (
    preview.buildPassed === false ||
    preview.checkPassed === false ||
    preview.guardsOk === false
  ) {
    return false;
  }
  if (preview.failedGoalIds !== undefined && preview.failedGoalIds.length > 0) return false;
  if (preview.errorHash?.trim()) return false;
  return true;
}

function upsertWorkerBaselineLru(
  prev: Readonly<Record<string, T.WorkerBaselineEntry>> | undefined,
  key: string,
  entry: T.WorkerBaselineEntry,
): Readonly<Record<string, T.WorkerBaselineEntry>> {
  const entries = Object.entries(prev ?? {}).filter(([k]) => k !== key);
  entries.push([key, entry]);
  if (entries.length <= MAX_RUN_WORKER_BASELINES) {
    return Object.fromEntries(entries);
  }
  const ranked = entries
    .map((pair, idx) => ({ pair, idx }))
    .sort((a, b) => a.pair[1].measuredAt - b.pair[1].measuredAt || a.idx - b.idx);
  const dropCount = entries.length - MAX_RUN_WORKER_BASELINES;
  const dropKeys = new Set(ranked.slice(0, dropCount).map((r) => r.pair[0]));
  return Object.fromEntries(entries.filter(([k]) => !dropKeys.has(k)));
}

function hasOpenBlockingWorkerBlockedNeed(
  s: S.ControlState,
  runId: string,
  scope: T.NeedScope,
): boolean {
  return Object.values(s.needs).some(
    (n) =>
      n.status === "open" &&
      n.runId === runId &&
      n.kind === "worker_blocked" &&
      n.advisory !== true &&
      S.sameScope(n.scope, scope),
  );
}

function supersedeAdvisoryWorkerBlockedNeeds(
  needs: Readonly<Record<string, S.NeedState>>,
  runId: string,
  scope: T.NeedScope,
  now: number,
): Readonly<Record<string, S.NeedState>> {
  let out = needs;
  for (const n of Object.values(needs)) {
    if (
      n.status === "open" &&
      n.runId === runId &&
      n.kind === "worker_blocked" &&
      n.advisory === true &&
      S.sameScope(n.scope, scope)
    ) {
      out = S.put(out, n.needId, {
        ...n,
        status: "resolved",
        resolution: "dismiss",
        resolvedAt: now,
      });
    }
  }
  return out;
}

function hasOpenWorkerBlockedOnLane(
  s: S.ControlState,
  runId: string,
  laneId: string,
  excludeNeedId?: string,
): boolean {
  return Object.values(s.needs).some(
    (n) =>
      n.needId !== excludeNeedId &&
      n.runId === runId &&
      n.status === "open" &&
      n.kind === "worker_blocked" &&
      n.advisory !== true &&
      (n.scope.laneId ?? n.blocker?.laneId) === laneId,
  );
}

function hasOpenGoalBlockerNeed(
  s: S.ControlState,
  runId: string,
  goalId: string,
  excludeNeedId?: string,
): boolean {
  return Object.values(s.needs).some(
    (n) =>
      n.needId !== excludeNeedId &&
      n.runId === runId &&
      n.status === "open" &&
      n.kind === "worker_blocked" &&
      n.advisory !== true &&
      (n.scope.goalId ?? n.blocker?.goalId) === goalId &&
      n.blocker !== undefined &&
      isGoalScopedBlockerCategory(n.blocker.category),
  );
}

export type ReplayEntry = Readonly<{ seq?: number; event: DomainEvent; now: number }>;
const noop = (state: S.ControlState): ReduceResult => ({ state, effects: [] });

export function replay(initial: S.ControlState, events: readonly ReplayEntry[]): S.ControlState {
  let cur = initial;
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i];
    if (!e) continue;
    if (e.seq !== undefined) {
      if (e.seq <= cur.seq) continue;
      if (e.seq > cur.seq + 1) cur = { ...cur, seq: e.seq - 1 };
      if (e.event.type === "machine.heartbeat") {
        cur = reduceHeartbeat(cur, e.event, e.now).state;
      } else if (e.event.type === "clock.tick") {
        cur = reduceClockTick(cur, e.event).state;
      } else {
        const nextEv = events[i + 1]?.event;
        const suppressLowDefectFrontierAdvance =
          e.event.type === "advisor.completed" &&
          e.event.role === "auditor" &&
          e.event.finding?.kind === "defect" &&
          e.event.finding?.severity === "low" &&
          Boolean(e.event.targetId) &&
          nextEv?.type === "need.opened" &&
          nextEv.kind === "audit_hold" &&
          nextEv.runId === e.event.runId &&
          nextEv.scope.attemptId === e.event.targetId;
        cur = reducePersisted(cur, e.event, e.now, true, suppressLowDefectFrontierAdvance).state;
      }
      if (cur.seq < e.seq) cur = { ...cur, seq: e.seq };
      continue;
    }
    cur = reduce(cur, e.event, e.now).state;
  }
  return cur;
}

export function reduce(state: S.ControlState, event: DomainEvent, now: number): ReduceResult {
  if (event.type === "machine.heartbeat") return reduceHeartbeat(state, event, now);
  if (event.type === "clock.tick") return reduceClockTick(state, event);
  return reducePersisted(state, event, now);
}

type HbEv = Extract<DomainEvent, { readonly type: "machine.heartbeat" }>;
function reduceHeartbeat(s: S.ControlState, ev: HbEv, now: number): ReduceResult {
  const m = s.machines[ev.machineId];
  if (!m || m.status === "retired") return noop(s);
  const status = m.status === "offline" ? "online" : m.status;
  const { devices: telemetry, activeJobs } = ev;
  const bootRestarted = m.bootId !== undefined && ev.bootId !== undefined && ev.bootId !== m.bootId;
  const nextBootId = ev.bootId ?? m.bootId;
  const nextRunnerVersion = cleanRunnerVersion(ev.runnerVersion) ?? m.runnerVersion;
  let upd: S.MachineState = {
    ...m,
    status,
    telemetry,
    reportedActiveJobs: activeJobs,
    lastHeartbeatAt: now,
    ...(nextBootId !== undefined ? { bootId: nextBootId } : {}),
    ...(nextRunnerVersion !== undefined ? { runnerVersion: nextRunnerVersion } : {}),
    ...(ev.runtimeCapabilities !== undefined
      ? { runtimeCapabilities: ev.runtimeCapabilities }
      : {}),
    ...(ev.artifacts !== undefined ? { artifacts: ev.artifacts } : {}),
  };
  const hbLive = liveEffect(`machine.${m.machineId}`, { ...ev, status });

  let seq = s.seq;
  let jobs = s.jobs;
  let attempts = s.attempts;
  let runs = s.runs;
  let ideas = s.ideas;
  const stored: StoredEvent[] = [];
  const pubs: Effect[] = [];
  const extraEffects: Effect[] = [];

  if (bootRestarted) {
    const reportedSet = new Set(activeJobs);
    const lostJobs = Object.values(jobs).filter(
      (j) => j.machineId === m.machineId && j.status !== "finished" && !reportedSet.has(j.jobId),
    );
    if (lostJobs.length > 0) {
      const lostIds = new Set(lostJobs.map((j) => j.jobId));
      upd = { ...upd, activeJobs: upd.activeJobs.filter((id) => !lostIds.has(id)) };
      for (const j of lostJobs) {
        seq += 1;
        const finEv: PersistedDomainEvent = {
          type: "job.finished",
          jobId: j.jobId,
          machineId: j.machineId,
          runId: j.runId,
          outcome: "cancelled",
          error: "runner_restarted",
        };
        const stEv: StoredEvent = { seq, at: now, event: finEv };
        stored.push(stEv);
        pubs.push(buildEventPublishEffect(stEv, j.runId));
        jobs = S.put(jobs, j.jobId, {
          ...j,
          status: "finished",
          outcome: "cancelled",
          error: "runner_restarted",
        });
        const abortedAtt = abortSubmittedAttempt(attempts, j, "cancelled", "runner_restarted");
        if (abortedAtt) {
          attempts = S.put(attempts, abortedAtt.attemptId, abortedAtt);
          const rCur = runs[j.runId];
          if (rCur?.pendingAudits[abortedAtt.attemptId] !== undefined) {
            const { [abortedAtt.attemptId]: _dropA, ...pendingAudits } = rCur.pendingAudits;
            runs = S.put(runs, j.runId, { ...rCur, pendingAudits });
          }
          if (abortedAtt.ideaId) {
            const linked = ideas[abortedAtt.ideaId];
            if (
              linked &&
              linked.runId === j.runId &&
              linked.status === "claimed" &&
              (abortedAtt.ideaClaimToken === undefined ||
                linked.claimToken === abortedAtt.ideaClaimToken)
            ) {
              seq += 1;
              const relEv: PersistedDomainEvent = {
                type: "idea.released",
                runId: j.runId,
                ideaId: linked.ideaId,
                ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
                reason: "runner_restarted",
                infra: true,
              };
              const relSt: StoredEvent = { seq, at: now, event: relEv };
              stored.push(relSt);
              pubs.push(buildEventPublishEffect(relSt, j.runId));
              ideas = applyIdeaReleasedMap(ideas, linked, now, "runner_restarted", true);
              runs = clearLaneActiveIdeaOnRuns(runs, j.runId, linked);
            }
          }
        }
        extraEffects.push(
          liveEffect(
            `run.${j.runId}.job`,
            { type: "job.runner_restarted", jobId: j.jobId, machineId: j.machineId },
            j.runId,
            S.isPublicLiveRun(runs[j.runId]),
          ),
        );
      }
    }
  }

  let cur: S.ControlState = {
    ...s,
    seq,
    lastNow: Math.max(s.lastNow, now),
    machines: S.put(s.machines, upd.machineId, upd),
    jobs,
    attempts,
    runs,
    ideas,
  };

  const cameOnline = m.status === "offline" && status === "online";
  if (cameOnline && S.isMachineEligible(upd)) {
    const ctx: B.BreakerCtx = { state: cur, now, nextSeq: () => (seq += 1) };
    const drained = applyMachineUpdate(ctx, upd);
    if (drained.synJobs.length > 0) {
      cur = { ...drained.state, seq, lastNow: Math.max(cur.lastNow, now) };
      for (const item of drained.synJobs) {
        const stEv: StoredEvent = { seq: item.seq, at: now, event: item.event };
        stored.push(stEv);
        pubs.push(buildEventPublishEffect(stEv, item.job.runId));
      }
      extraEffects.push(...drained.effects);
    }
  }

  if (stored.length > 0) {
    const projections = S.diffProjections(s, cur);
    const pg: Effect = { kind: "persist_pg", events: stored, projections };
    return { state: cur, effects: [pg, ...pubs, ...extraEffects, hbLive] };
  }
  return { state: cur, effects: [hbLive] };
}

type TickEv = Extract<DomainEvent, { readonly type: "clock.tick" }>;
function reduceClockTick(s: S.ControlState, ev: TickEv): ReduceResult {
  const t = ev.now;
  let { seq, jobs, machines, runs, attempts, ideas } = s;
  const effects: Effect[] = [];
  const tickStored: StoredEvent[] = [];
  const tickPubs: Effect[] = [];
  for (const j of Object.values(s.jobs)) {
    if (
      j.status === "cancelling" &&
      j.cancelEmittedAt !== undefined &&
      t >= j.cancelEmittedAt + DEFAULT_CANCEL_GRACE_MS
    ) {
      seq += 1;
      const finEv: PersistedDomainEvent = {
        type: "job.finished",
        jobId: j.jobId,
        machineId: j.machineId,
        runId: j.runId,
        outcome: "cancelled",
        error: "cancel_grace_expired",
      };
      const stEv: StoredEvent = { seq, at: t, event: finEv };
      tickStored.push(stEv);
      tickPubs.push(buildEventPublishEffect(stEv, j.runId));
      jobs = S.put(jobs, j.jobId, {
        ...j,
        status: "finished",
        outcome: "cancelled",
        error: "cancel_grace_expired",
      });
      const abortedAtt = abortSubmittedAttempt(attempts, j, "cancelled", "cancel_grace_expired");
      if (abortedAtt) {
        attempts = S.put(attempts, abortedAtt.attemptId, abortedAtt);
        const rCur = runs[j.runId];
        if (rCur?.pendingAudits[abortedAtt.attemptId] !== undefined) {
          const { [abortedAtt.attemptId]: _dropA, ...pendingAudits } = rCur.pendingAudits;
          runs = S.put(runs, j.runId, { ...rCur, pendingAudits });
        }
        if (abortedAtt.ideaId) {
          const linked = ideas[abortedAtt.ideaId];
          if (
            linked &&
            linked.runId === j.runId &&
            linked.status === "claimed" &&
            (abortedAtt.ideaClaimToken === undefined ||
              linked.claimToken === abortedAtt.ideaClaimToken)
          ) {
            seq += 1;
            const relEv: PersistedDomainEvent = {
              type: "idea.released",
              runId: j.runId,
              ideaId: linked.ideaId,
              ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
              reason: "attempt_aborted",
              infra: true,
            };
            const relSt: StoredEvent = { seq, at: t, event: relEv };
            tickStored.push(relSt);
            tickPubs.push(buildEventPublishEffect(relSt, j.runId));
            ideas = applyIdeaReleasedMap(ideas, linked, t, "attempt_aborted", true);
            runs = clearLaneActiveIdeaOnRuns(runs, j.runId, linked);
          }
        }
      }
      const mCur = machines[j.machineId];
      if (mCur?.activeJobs.includes(j.jobId)) {
        machines = S.put(machines, j.machineId, {
          ...mCur,
          activeJobs: mCur.activeJobs.filter((id) => id !== j.jobId),
        });
      }
      const d = {
        type: "job.cancel_grace_finished",
        jobId: j.jobId,
        machineId: j.machineId,
        outcome: "cancelled",
      };
      effects.push(
        liveEffect(`run.${j.runId}.job`, d, j.runId, S.isPublicLiveRun(s.runs[j.runId])),
      );
      continue;
    }
    if (j.status !== "running" || j.cancelEmittedAt !== undefined || t < j.deadlineAt) continue;
    jobs = S.put(jobs, j.jobId, { ...j, status: "cancelling", cancelEmittedAt: t });
    const d = { type: "job.timeout", jobId: j.jobId, machineId: j.machineId };
    effects.push({ kind: "cancel_job", machineId: j.machineId, jobId: j.jobId, reason: "timeout" });
    effects.push(liveEffect(`run.${j.runId}.job`, d, j.runId, S.isPublicLiveRun(s.runs[j.runId])));
  }
  if (!ev.skipHeartbeatExpiry) {
    for (const m of Object.values(machines)) {
      const lastSeen = m.lastHeartbeatAt ?? m.enrolledAt;
      if (m.status !== "online" || t - lastSeen <= DEFAULT_HEARTBEAT_TIMEOUT_MS) continue;
      machines = S.put(machines, m.machineId, { ...m, status: "offline" });
      const d = { type: "machine.heartbeat_stale", machineId: m.machineId, lastSeen };
      effects.push(liveEffect(`machine.${m.machineId}`, d));
    }
  }
  for (const r0 of Object.values(runs)) {
    let r = r0;
    const active = r.activeDirectives.filter((d) => !d.expiresAt || d.expiresAt > t);
    if (active.length !== r.activeDirectives.length) r = { ...r, activeDirectives: active };

    // Bounded teacherRun lease timeout (persisted via tickStored + persist_pg)
    if (r.teacherRun !== undefined && t >= r.teacherRun.leaseUntil) {
      seq += 1;
      const toEv: PersistedDomainEvent = {
        type: "teacher.timed_out",
        runId: r.runId,
        token: r.teacherRun.token,
        reason: "lease_expired",
      };
      const stEv: StoredEvent = { seq, at: t, event: toEv };
      tickStored.push(stEv);
      tickPubs.push(buildEventPublishEffect(stEv, r.runId));
      const { teacherRun: _dropTr, ...restRun } = r;
      r = restRun;
      effects.push(liveEffect(`run.${r.runId}.advisor`, toEv, r.runId, S.isPublicLiveRun(r)));
    }

    // Periodic non-overlapping Teacher trigger (persisted via tickStored + persist_pg).
    // Gate on BOTH at least one runnable configured worker lane AND real worker/run activity
    // since the last completed Teacher turn (failed/timed-out Teacher runs still retry).
    if (r.status === "running" && !r.advisorsPaused && r.teacherRun === undefined) {
      const cfg = S.resolveBreakerConfig(r.config);
      const baseline = r.teacherLastStartedAt ?? r.startedAt;
      const hasRunnable = S.hasRunnableWorkerLane(r);
      const hasNewActivity =
        r.teacherLastCompletedAt === undefined ||
        (r.lastWorkerActivityAt !== undefined &&
          r.lastWorkerActivityAt > r.teacherLastCompletedAt) ||
        (r.researchRequests?.length ?? 0) > 0;
      if (
        cfg.teacherIntervalMs > 0 &&
        baseline !== undefined &&
        t - baseline >= cfg.teacherIntervalMs &&
        hasRunnable &&
        hasNewActivity
      ) {
        seq += 1;
        const token = `teacher:${r.runId}:${seq}`;
        const leaseUntil = t + cfg.teacherLeaseMs;
        const trigEv: PersistedDomainEvent = {
          type: "teacher.triggered",
          runId: r.runId,
          token,
          leaseUntil,
          reason: "periodic",
        };
        const stEv: StoredEvent = { seq, at: t, event: trigEv };
        tickStored.push(stEv);
        tickPubs.push(buildEventPublishEffect(stEv, r.runId));
        const consumedIds = r.researchRequests?.length
          ? r.researchRequests.map((reqItem) => reqItem.requestId)
          : undefined;
        r = {
          ...r,
          teacherRun: {
            token,
            startedAt: t,
            leaseUntil,
            reason: "periodic",
            ...(consumedIds ? { consumedResearchRequestIds: consumedIds } : {}),
          },
          teacherLastStartedAt: t,
          advisorLastAt: { ...r.advisorLastAt, teacher: t },
        };
        effects.push({
          kind: "trigger_advisor",
          runId: r.runId,
          role: "teacher",
          reason: "periodic",
          deadlineAt: leaseUntil,
          ...(r.researchRequests?.length ? { researchRequests: r.researchRequests } : {}),
        });
        effects.push(liveEffect(`run.${r.runId}.advisor`, trigEv, r.runId, S.isPublicLiveRun(r)));
      }
    }

    // Pause-safe Research non-terminal wrap-up trigger (persisted via tickStored + persist_pg)
    if (r.mode === "research" && r.status === "running" && r.researchProgressClock !== undefined) {
      const wrap = B.canWrapUpResearch({ ideas }, r, t);
      if (wrap.canWrapUp && wrap.reason) {
        seq += 1;
        const wrapEv: PersistedDomainEvent = {
          type: "research.wrap_up_requested",
          runId: r.runId,
          reason: wrap.reason,
          activeElapsedMs: wrap.activeElapsedMs,
          mode: "drain",
        };
        const stEv: StoredEvent = { seq, at: t, event: wrapEv };
        tickStored.push(stEv);
        tickPubs.push(buildEventPublishEffect(stEv, r.runId));
        r = {
          ...r,
          researchProgressClock: {
            ...r.researchProgressClock,
            activeElapsedMs: wrap.activeElapsedMs,
            lastResumedAt: t,
            wrapUpRequestedAt: t,
            wrapUpReason: wrap.reason,
            wrapUpMode: "drain",
          },
        };
        effects.push(liveEffect(`run.${r.runId}.research`, wrapEv, r.runId, S.isPublicLiveRun(r)));
      }
    }

    if (r !== r0) runs = S.put(runs, r.runId, r);
  }
  // Expired idea claim leases -> persisted synthetic idea.released via tickStored + persist_pg
  for (const idea of Object.values(ideas)) {
    if (idea.status !== "claimed" || idea.leaseUntil === undefined || t < idea.leaseUntil) continue;
    if (I.hasActiveIdeaExecution({ jobs, attempts }, idea)) continue;
    seq += 1;
    const relEv: PersistedDomainEvent = {
      type: "idea.released",
      runId: idea.runId,
      ideaId: idea.ideaId,
      ...(idea.claimToken !== undefined ? { claimToken: idea.claimToken } : {}),
      reason: "lease_expired",
    };
    const stEv: StoredEvent = { seq, at: t, event: relEv };
    tickStored.push(stEv);
    tickPubs.push(buildEventPublishEffect(stEv, idea.runId));
    ideas = applyIdeaReleasedMap(ideas, idea, t, "lease_expired", false);
    runs = clearLaneActiveIdeaOnRuns(runs, idea.runId, idea);
    effects.push(
      liveEffect(`run.${idea.runId}.idea`, relEv, idea.runId, S.isPublicLiveRun(runs[idea.runId])),
    );
  }
  const base = {
    ...s,
    seq,
    lastNow: Math.max(s.lastNow, t),
    jobs,
    machines,
    runs,
    attempts,
    ideas,
  };
  const aud = B.evaluateAuditTimeouts(base, t);
  if (!tickStored.length) {
    return { state: aud.state, effects: [...effects, ...aud.effects] };
  }
  const audPg = aud.effects.find((ef) => ef.kind === "persist_pg");
  const audRest = aud.effects.filter((ef) => ef.kind !== "persist_pg");
  const allStored = [...tickStored, ...(audPg ? audPg.events : [])];
  const projections = S.diffProjections(s, aud.state);
  const pg: Effect = { kind: "persist_pg", events: allStored, projections };
  return { state: aud.state, effects: [pg, ...tickPubs, ...effects, ...audRest] };
}

function applyMachineUpdate(ctx: B.BreakerCtx, m: S.MachineState) {
  let cur = S.mergeState(ctx.state, { m });
  const effects: Effect[] = [];
  const synJobs: B.SyntheticJob[] = [];
  if (!S.isMachineEligible(m)) return { state: cur, effects, synJobs };
  for (const run of Object.values(cur.runs)) {
    if (run.status !== "running" || !run.pendingRejudges.length) continue;
    for (const aid of run.pendingRejudges) {
      const a = cur.attempts[aid];
      const r = cur.runs[run.runId];
      if (!a || !r) continue;
      const inRej = { run: r, a, reason: "pending_rejudge_drained" };
      const res = B.scheduleRejudgeJob({ ...ctx, state: cur }, inRej);
      if (!res.job || !res.machine || !res.effect) break;
      cur = S.mergeState(cur, { r: res.run, m: res.machine, j: res.job });
      effects.push(res.effect);
      if (res.syntheticJob) synJobs.push(res.syntheticJob);
    }
  }
  return { state: cur, effects, synJobs };
}

const isBlockingRunNeed = (n: S.NeedState) =>
  n.status === "open" &&
  (n.kind === "infra_paused" || n.kind === "custom" || n.kind === "planner_failed");

const isSupersededBreakerNeed = (k: T.NeedKind) =>
  k === "infra_paused" || k === "build_loop" || k === "planner_failed" || k === "goal_stalled";

function autoResolveNeeds(
  s: S.ControlState,
  runId: string,
  pred: (n: S.NeedState) => boolean,
  actor: S.NeedState["resolvedBy"],
  now: number,
  resolution: T.NeedResolution = "resume",
): S.ControlState {
  let next = s;
  for (const n of Object.values(s.needs)) {
    if (n.runId !== runId || n.status !== "open" || !pred(n)) continue;
    next = S.mergeState(next, {
      n: {
        ...n,
        status: "resolved",
        resolution,
        resolvedBy: actor,
        resolvedAt: now,
      },
    });
  }
  return next;
}

function needLaneId(s: S.ControlState, n: S.NeedState): string | undefined {
  return n.scope.laneId ?? (n.scope.attemptId ? s.attempts[n.scope.attemptId]?.laneId : undefined);
}

function hasOpenAuditHoldOnLane(
  s: S.ControlState,
  runId: string,
  laneId: string,
  excludeNeedId?: string,
): boolean {
  return Object.values(s.needs).some(
    (n) =>
      n.needId !== excludeNeedId &&
      n.runId === runId &&
      n.status === "open" &&
      (n.kind === "audit_hold" || n.kind === "audit_timeout") &&
      needLaneId(s, n) === laneId,
  );
}

function resolveNeedRun(
  s: S.ControlState,
  run: S.RunState,
  prev: S.NeedState,
  resolution: T.NeedResolution,
  now: number,
  action?: "redirect",
): S.RunState | undefined {
  if (S.isTerminalRun(run)) return undefined;
  const { kind, scope } = prev;
  if (kind === "infra_paused") {
    let lanes = run.lanes;
    for (const l of Object.values(run.lanes)) {
      if (
        l.status === "paused" &&
        (l.pauseReason === "infra_crash_loop" ||
          (scope.laneId !== undefined && l.laneId === scope.laneId))
      ) {
        lanes = S.put(lanes, l.laneId, { ...l, pauseReason: undefined, status: "active" });
      }
    }
    const hasOtherBlockingNeed = Object.values(s.needs).some(
      (n) => n.needId !== prev.needId && n.runId === run.runId && isBlockingRunNeed(n),
    );
    if (hasOtherBlockingNeed) return { ...run, infraCrashStreak: 0, lanes };
    const nextClock =
      run.mode === "research" && run.status !== "running" && run.researchProgressClock
        ? B.resumeResearchClock(run.researchProgressClock, now)
        : run.researchProgressClock;
    return {
      ...run,
      status: "running",
      startedAt: run.startedAt ?? now,
      advisorsPaused: false,
      infraCrashStreak: 0,
      lanes,
      ...(nextClock ? { researchProgressClock: nextClock } : {}),
    };
  }
  if (kind === "audit_hold" || kind === "audit_timeout") {
    const lid = needLaneId(s, prev);
    if (!lid) return undefined;
    const l = run.lanes[lid];
    if (l?.status !== "paused") return undefined;
    if (l.pauseReason !== "audit_hold" && l.pauseReason !== "audit_timeout") return undefined;
    if (hasOpenAuditHoldOnLane(s, run.runId, lid, prev.needId)) return undefined;
    return {
      ...run,
      lanes: S.put(run.lanes, lid, { ...l, status: "active", pauseReason: undefined }),
    };
  }
  if (kind === "build_loop" && scope.laneId) {
    const l = run.lanes[scope.laneId];
    if (!l) return undefined;
    const b = { ...l, pauseReason: undefined, lastInvalidHash: undefined };
    const res: S.LaneState = { ...b, status: "active", identicalInvalidStreak: 0 };
    return { ...run, lanes: S.put(run.lanes, l.laneId, res) };
  }
  if (kind === "goal_stalled") {
    if (scope.laneId) {
      const l = run.lanes[scope.laneId];
      if (!l) return { ...run, noProgressStreak: 0, wipStreak: 0 };
      const res: S.LaneState = {
        ...l,
        ...(l.pauseReason === "goal_stalled"
          ? {
              status: "active",
              pauseReason: undefined,
              lastInvalidHash: undefined,
              identicalInvalidStreak: 0,
            }
          : {}),
        noProgressStreak: 0,
        wipStreak: 0,
      };
      return { ...run, noProgressStreak: 0, wipStreak: 0, lanes: S.put(run.lanes, l.laneId, res) };
    }
    return { ...run, noProgressStreak: 0, wipStreak: 0 };
  }
  if (kind === "worker_blocked") {
    const lid = scope.laneId ?? prev.blocker?.laneId;
    const gid = scope.goalId ?? prev.blocker?.goalId;
    const isRedirect = resolution === "override" || action === "redirect";
    let nextLanes = run.lanes;
    if (lid) {
      const l = run.lanes[lid];
      if (l) {
        const {
          identicalPreviewErrorHash: _dropErrHash,
          pauseReason: prevPauseReason,
          activeGoalId: prevGoalId,
          activeGoalCompeting: prevCompeting,
          ...lRest
        } = l;
        const unpause =
          prev.advisory !== true &&
          l.status === "paused" &&
          (prevPauseReason === "worker_blocked" || prevPauseReason === "goal_stalled") &&
          !hasOpenWorkerBlockedOnLane(s, run.runId, lid, prev.needId);
        const nextLane: S.LaneState = {
          ...lRest,
          status: unpause ? "active" : l.status,
          ...(!unpause && prevPauseReason !== undefined ? { pauseReason: prevPauseReason } : {}),
          ...(prev.advisory === true || (l.status === "paused" && !unpause)
            ? l.workingPhase !== undefined
              ? { workingPhase: l.workingPhase }
              : {}
            : { workingPhase: "idle" as const }),
          noSubmitTurns: 0,
          identicalPreviewErrorStreak: 0,
          ...(!isRedirect && prevGoalId !== undefined ? { activeGoalId: prevGoalId } : {}),
          ...(!isRedirect && prevCompeting !== undefined
            ? { activeGoalCompeting: prevCompeting }
            : {}),
        };
        nextLanes = S.put(run.lanes, lid, nextLane);
      }
    }
    let nextBlocked = run.blockedGoalIds;
    if (gid && !isRedirect && run.blockedGoalIds?.includes(gid)) {
      if (!hasOpenGoalBlockerNeed(s, run.runId, gid, prev.needId)) {
        const filtered = run.blockedGoalIds.filter((x) => x !== gid);
        nextBlocked = filtered.length > 0 ? filtered : undefined;
      }
    }
    const nextDirectives = S.pruneStalePauseDirectivesForLane(
      run.activeDirectives,
      lid,
      prev.needId,
    );
    const { blockedGoalIds: _dropBg, ...runRest } = run;
    return {
      ...runRest,
      lanes: nextLanes,
      activeDirectives: nextDirectives,
      lastWorkerActivityAt: Math.max(run.lastWorkerActivityAt ?? 0, now),
      ...(nextBlocked !== undefined ? { blockedGoalIds: nextBlocked } : {}),
    };
  }
  if (kind === "planner_failed") {
    const hasOtherBlockingNeed = Object.values(s.needs).some(
      (n) => n.needId !== prev.needId && n.runId === run.runId && isBlockingRunNeed(n),
    );
    if (hasOtherBlockingNeed || run.status !== "paused") return run;
    return { ...run, status: "running", startedAt: run.startedAt ?? now, advisorsPaused: false };
  }
  if (kind === "research_oscillation" && scope.hypothesisId) {
    const h = run.hypotheses[scope.hypothesisId];
    if (!h) return undefined;
    const {
      oscillationTeacherCycles: _dropCycles,
      lastOscillationTeacherRound: _dropRound,
      ...hRest
    } = h;
    const res: S.HypothesisState =
      resolution === "dismiss"
        ? { ...hRest, status: "settled" }
        : { ...hRest, status: "active", resumedAtRound: h.history.length };
    return { ...run, hypotheses: S.put(run.hypotheses, h.hypothesisId, res) };
  }
  return undefined;
}

function applyRunConfigPatch(run: S.RunState, patch: T.RunConfigPatch): S.RunState {
  const c0 = S.stripLegacyRunConfig(run.config);
  const {
    plannerModel: _pm,
    plannerFallbackModel: _pfm,
    plannerInvalidEpochLimit: _piel,
    ...cleanPatch
  } = patch as T.RunConfigPatch & Record<string, unknown>;
  const gitPolicy = cleanPatch.gitPolicy
    ? { ...c0.gitPolicy, ...cleanPatch.gitPolicy }
    : c0.gitPolicy;
  const caps = cleanPatch.caps ? { ...c0.caps, ...cleanPatch.caps } : c0.caps;
  const resources = cleanPatch.resources
    ? { ...c0.resources, ...cleanPatch.resources }
    : c0.resources;
  const parallelism = cleanPatch.parallelism
    ? { ...c0.parallelism, ...cleanPatch.parallelism }
    : c0.parallelism;
  const kb = cleanPatch.kb ? { ...c0.kb, ...cleanPatch.kb } : c0.kb;
  const models =
    cleanPatch.models !== undefined
      ? S.patchRunModelConfig(c0.models, cleanPatch.models)
      : c0.models;
  const {
    models: _dropM,
    goalWipRepairLimit: _dropWip,
    ...base
  } = {
    ...c0,
    ...cleanPatch,
    gitPolicy,
  };
  const hasWipPatch =
    Object.hasOwn(cleanPatch, "goalWipRepairLimit") && cleanPatch.goalWipRepairLimit !== undefined;
  const rawWipLimit = hasWipPatch ? cleanPatch.goalWipRepairLimit : c0.goalWipRepairLimit;
  const nextWipLimit =
    rawWipLimit === null || rawWipLimit === undefined
      ? undefined
      : typeof rawWipLimit === "number" && Number.isFinite(rawWipLimit)
        ? Math.max(0, Math.trunc(rawWipLimit))
        : c0.goalWipRepairLimit;
  const rest = {
    ...(nextWipLimit !== undefined ? { goalWipRepairLimit: nextWipLimit } : {}),
    ...(caps && { caps }),
    ...(resources && { resources }),
    ...(parallelism && { parallelism }),
    ...(kb && { kb }),
    ...(models && { models }),
  };
  const config: T.RunConfig = S.stripLegacyRunConfig({ ...base, ...rest, mode: run.mode });
  const nextRun: S.RunState = { ...run, mode: run.mode, config };
  const rawLimit = config.parallelism?.workerLanes;
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1) {
    let prunedLanes: Record<string, S.LaneState> | null = null;
    for (const [lid, lane] of Object.entries(nextRun.lanes)) {
      if (
        /^lane-\d+$/.test(lid) &&
        !S.isConfiguredWorkerLaneId(nextRun, lid) &&
        !lane.wipCommitRef &&
        !lane.wipHeadAttemptId
      ) {
        if (!prunedLanes) prunedLanes = { ...nextRun.lanes };
        delete prunedLanes[lid];
      }
    }
    if (prunedLanes) return { ...nextRun, lanes: prunedLanes };
  }
  return nextRun;
}

type FO1 = { p?: S.StatePatch; draft?: S.ControlState; rid?: string };
type FinOpts = FO1 & {
  extra?: readonly Effect[];
  syn?: readonly B.SyntheticNeed[];
  synJobs?: readonly B.SyntheticJob[];
  synEvents?: readonly B.SyntheticEvent[];
  storedEvent?: PersistedDomainEvent;
};

const WORKER_ACTIVITY_EVENTS = new Set<PersistedDomainEvent["type"]>([
  "attempt.submitted",
  "attempt.judged",
  "job.dispatched",
  "job.finished",
  "lane.wip_updated",
  "lane.wip_shelved",
  "idea.claimed",
  "need.opened",
  "need.resolved",
  "run.campaign_updated",
  "run.frontier_updated",
  "research.round_recorded",
  "research.grade_updated",
]);

function isWorkerActivityEvent(e: PersistedDomainEvent): boolean {
  if (WORKER_ACTIVITY_EVENTS.has(e.type)) return true;
  if (e.type === "lane.reset") return e.mode !== "pause";
  return e.type === "run.status_changed" && e.status === "running";
}

function reducePersisted(
  s: S.ControlState,
  e: PersistedDomainEvent,
  now: number,
  replayingPersisted = false,
  suppressLowDefectFrontierAdvance = false,
): ReduceResult {
  const pSeq = s.seq + 1;
  let seq = pSeq;
  const ctx: B.BreakerCtx = {
    state: s,
    now,
    nextSeq: () => (seq += 1),
    replayingPersisted,
  };
  const eRid = "runId" in e ? e.runId : undefined;
  const run = eRid ? s.runs[eRid] : undefined;
  const fin = (tag: string, o: FinOpts = {}): ReduceResult => {
    const rid = o.rid ?? eRid;
    let base = o.draft ?? (o.p ? S.mergeState(s, o.p) : s);
    const touchActivity = (targetRid: string | undefined, ev: PersistedDomainEvent) => {
      if (!targetRid || !isWorkerActivityEvent(ev)) return;
      const targetRun = base.runs[targetRid];
      if (targetRun && (targetRun.lastWorkerActivityAt ?? 0) < now) {
        base = {
          ...base,
          runs: S.put(base.runs, targetRid, { ...targetRun, lastWorkerActivityAt: now }),
        };
      }
    };
    touchActivity(rid, e);
    let needs = base.needs;
    const evToStore = o.storedEvent ?? e;
    const primary: StoredEvent = { seq: pSeq, at: now, event: evToStore };
    const stored: StoredEvent[] = [primary];
    const pubs: Effect[] = [buildEventPublishEffect(primary, rid)];
    const synNeeds = replayingPersisted ? [] : (o.syn ?? []);
    const synJobs = replayingPersisted ? [] : (o.synJobs ?? []);
    const synEvents = replayingPersisted ? [] : (o.synEvents ?? []);
    for (const item of synNeeds) {
      needs = S.put(needs, item.need.needId, item.need);
      touchActivity(item.need.runId, item.event);
      const sn: StoredEvent = { seq: item.seq, at: now, event: item.event };
      stored.push(sn);
      pubs.push(buildEventPublishEffect(sn, item.need.runId));
    }
    for (const item of synJobs) {
      touchActivity(item.job.runId, item.event);
      const sj: StoredEvent = { seq: item.seq, at: now, event: item.event };
      stored.push(sj);
      pubs.push(buildEventPublishEffect(sj, item.job.runId));
    }
    for (const item of synEvents) {
      touchActivity(item.runId, item.event);
      const se: StoredEvent = { seq: item.seq, at: now, event: item.event };
      stored.push(se);
      pubs.push(buildEventPublishEffect(se, item.runId));
    }
    if (stored.length > 2) {
      stored.sort((a, b) => a.seq - b.seq);
    }
    const nextSeq = replayingPersisted ? pSeq : seq;
    const next: S.ControlState = {
      ...base,
      seq: nextSeq,
      lastNow: Math.max(base.lastNow, now),
      needs,
    };
    const projections = S.diffProjections(s, next);
    const pub = S.isPublicLiveRun(rid ? next.runs[rid] : undefined);
    const scope = rid ? `run.${rid}.${tag}` : `machine.${tag}`;
    const pg: Effect = { kind: "persist_pg", events: stored, projections };
    const extra = o.extra ?? [];
    return {
      state: next,
      effects: [pg, ...pubs, ...extra, liveEffect(scope, evToStore, rid, pub)],
    };
  };
  const finM = (m: S.MachineState) => {
    if (replayingPersisted) return fin(m.machineId, { p: { m } });
    const res = applyMachineUpdate(ctx, m);
    return fin(m.machineId, { draft: res.state, extra: res.effects, synJobs: res.synJobs });
  };

  switch (e.type) {
    case "run.created": {
      if (s.runs[e.runId]) return noop(s);
      const { runId, campaignId, mode } = e;
      const cleanConfig = S.stripLegacyRunConfig({ ...e.config, mode });
      const status: T.RunStatus = e.initialStatus ?? "running";
      const bootstrap: T.RunBootstrapState | undefined =
        e.bootstrap ??
        (status === "bootstrapping"
          ? { status: "running", attempt: 1, startedAt: now, updatedAt: now }
          : undefined);
      const a = { runId, campaignId, mode, status };
      const b = { config: cleanConfig, infraCrashStreak: 0, advisorsPaused: false };
      const c = { advisorLastAt: {}, activeDirectives: [], pendingAudits: {} };
      const initRevs =
        e.campaignYaml !== undefined && e.yamlSha256 !== undefined
          ? [
              {
                revision: 0,
                judgeEpoch: 1,
                tier: "initial" as const,
                changedFields: [],
                actor: e.actor ?? SYSTEM_ACTOR,
                at: now,
                yamlSha256: e.yamlSha256,
              },
            ]
          : undefined;
      const researchQuestions = e.researchQuestions?.map((q) => ({
        ...q,
        grade: q.grade ?? ("unanswered" as const),
      }));
      const researchProgressClock: T.ResearchProgressClock | undefined =
        mode === "research"
          ? {
              activeElapsedMs: 0,
              ...(status === "running" ? { lastResumedAt: now } : {}),
              lastProgressAt: now,
              ...(e.researchMinDurationMs !== undefined
                ? { minDurationMs: e.researchMinDurationMs }
                : {}),
              ...(e.researchNoProgressCooldownMs !== undefined
                ? { noProgressCooldownMs: e.researchNoProgressCooldownMs }
                : {}),
            }
          : undefined;
      const startup: T.RunStartupState | undefined =
        status === "running"
          ? { stage: "queued", epoch: 1, startedAt: now, updatedAt: now }
          : undefined;
      const d = {
        pendingRejudges: [],
        lanes: {},
        hypotheses: {},
        createdAt: now,
        ...(status === "running" ? { startedAt: now } : {}),
        ...(startup ? { startup } : {}),
        ...(bootstrap ? { bootstrap } : {}),
        ...(e.campaignYaml !== undefined
          ? { campaignYaml: e.campaignYaml, campaignRevision: 0, judgeEpoch: 1 }
          : {}),
        ...(e.judgeContractDigest !== undefined
          ? { judgeContractDigest: e.judgeContractDigest }
          : {}),
        ...(e.repoId !== undefined ? { repoId: e.repoId } : {}),
        ...(e.remoteUrl !== undefined ? { remoteUrl: e.remoteUrl } : {}),
        ...(e.devicePool !== undefined ? { devicePool: e.devicePool } : {}),
        ...(e.gitMode !== undefined ? { gitMode: e.gitMode } : {}),
        ...(e.gitPreflight !== undefined ? { gitPreflight: e.gitPreflight } : {}),
        ...(e.parentRunId !== undefined ? { parentRunId: e.parentRunId } : {}),
        ...(e.parentHandoffRef !== undefined ? { parentHandoffRef: e.parentHandoffRef } : {}),
        ...(e.workflowGroupId !== undefined ? { workflowGroupId: e.workflowGroupId } : {}),
        ...(researchQuestions !== undefined ? { researchQuestions } : {}),
        ...(e.researchTargetGrade !== undefined
          ? { researchTargetGrade: e.researchTargetGrade }
          : {}),
        ...(researchProgressClock !== undefined ? { researchProgressClock } : {}),
        ...(mode === "hill_climb" ? { consecutiveFailedAttempts: 0 } : {}),
        ...(initRevs ? { campaignRevisions: initRevs } : {}),
      };
      return fin("status", { p: { r: { ...a, ...b, ...c, ...d } } });
    }
    case "run.archived_changed": {
      if (!run) return noop(s);
      const isArchived = run.archivedAt !== undefined;
      if (isArchived === e.archived) return noop(s);
      if (e.archived) {
        return fin("archived", { p: { r: { ...run, archivedAt: now } } });
      }
      const { archivedAt: _drop, ...rest } = run;
      return fin("archived", { p: { r: rest } });
    }
    case "run.status_changed": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      let nextRun: S.RunState = { ...run, status: e.status };
      if (e.status === "running") {
        let lanes = run.lanes;
        for (const l of Object.values(run.lanes)) {
          const isAuditHeld =
            l.status === "paused" &&
            (l.pauseReason === "audit_hold" || l.pauseReason === "audit_timeout") &&
            hasOpenAuditHoldOnLane(s, e.runId, l.laneId);
          const isWorkerBlocked =
            l.status === "paused" &&
            l.pauseReason === "worker_blocked" &&
            hasOpenWorkerBlockedOnLane(s, e.runId, l.laneId);
          const isManualPaused = l.status === "paused" && l.pauseReason === "manual";
          if (isAuditHeld || isWorkerBlocked || isManualPaused) {
            if (l.noProgressStreak || l.wipStreak) {
              lanes = S.put(lanes, l.laneId, {
                ...l,
                ...(l.noProgressStreak ? { noProgressStreak: 0 } : {}),
                ...(l.wipStreak ? { wipStreak: 0 } : {}),
              });
            }
            continue;
          }
          if (l.status === "paused") {
            const { identicalPreviewErrorHash: _dropIpeh, ...lRest } = l;
            lanes = S.put(lanes, l.laneId, {
              ...lRest,
              status: "active",
              pauseReason: undefined,
              identicalInvalidStreak: 0,
              lastInvalidHash: undefined,
              ...(l.workingPhase === "blocked" ? { workingPhase: "idle" as const } : {}),
              ...(l.noSubmitTurns ? { noSubmitTurns: 0 } : {}),
              ...(l.identicalPreviewErrorStreak ? { identicalPreviewErrorStreak: 0 } : {}),
              ...(l.noProgressStreak ? { noProgressStreak: 0 } : {}),
              ...(l.wipStreak ? { wipStreak: 0 } : {}),
            });
          } else if (
            l.noProgressStreak ||
            l.wipStreak ||
            l.identicalInvalidStreak ||
            l.lastInvalidHash !== undefined
          ) {
            lanes = S.put(lanes, l.laneId, {
              ...l,
              identicalInvalidStreak: 0,
              lastInvalidHash: undefined,
              ...(l.noProgressStreak ? { noProgressStreak: 0 } : {}),
              ...(l.wipStreak ? { wipStreak: 0 } : {}),
            });
          }
        }
        let hypotheses = run.hypotheses;
        if (run.mode === "research") {
          for (const h of Object.values(run.hypotheses)) {
            if (
              h.oscillationTeacherCycles !== undefined ||
              h.lastOscillationTeacherRound !== undefined
            ) {
              const {
                oscillationTeacherCycles: _dropCycles,
                lastOscillationTeacherRound: _dropRound,
                ...hRest
              } = h;
              hypotheses = S.put(hypotheses, h.hypothesisId, hRest);
            }
          }
        }
        const nextClock =
          run.mode === "research" && run.status !== "running" && run.researchProgressClock
            ? B.resumeResearchClock(run.researchProgressClock, now)
            : run.researchProgressClock;
        const remainingBlockedGoals = run.blockedGoalIds?.filter((gid) =>
          hasOpenGoalBlockerNeed(s, e.runId, gid),
        );
        const { blockedGoalIds: _dropBg, ...runBaseForResume } = nextRun;
        nextRun = {
          ...runBaseForResume,
          startedAt: run.startedAt ?? now,
          advisorsPaused: false,
          infraCrashStreak: 0,
          ...(run.noProgressStreak ? { noProgressStreak: 0 } : {}),
          ...(run.wipStreak ? { wipStreak: 0 } : {}),
          ...(remainingBlockedGoals && remainingBlockedGoals.length > 0
            ? { blockedGoalIds: remainingBlockedGoals }
            : {}),
          lanes,
          ...(hypotheses !== run.hypotheses ? { hypotheses } : {}),
          ...(nextClock ? { researchProgressClock: nextClock } : {}),
        };
      } else {
        const { teacherRun: _dropTeacher, ...nonRunningRest } = nextRun;
        const pausedClock =
          run.mode === "research" &&
          run.status === "running" &&
          nonRunningRest.researchProgressClock
            ? B.pauseResearchClock(nonRunningRest.researchProgressClock, now)
            : nonRunningRest.researchProgressClock;
        nextRun = {
          ...nonRunningRest,
          ...(pausedClock ? { researchProgressClock: pausedClock } : {}),
        };
        if (S.isTerminalRunStatus(e.status)) {
          nextRun = { ...nextRun, pendingAudits: {} };
        }
      }
      const nextIdeas = e.status === "closed" ? I.purgeRunIdeas(s.ideas, e.runId) : s.ideas;
      let draft = S.mergeState(s, {
        r: nextRun,
        ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}),
      });
      if (e.status === "running") {
        draft = autoResolveNeeds(
          draft,
          e.runId,
          (n) => isSupersededBreakerNeed(n.kind),
          e.actor,
          now,
        );
      } else if (S.isTerminalRunStatus(e.status)) {
        draft = autoResolveNeeds(draft, e.runId, () => true, e.actor, now, "dismiss");
      }
      const extra: Effect[] = [];
      const synJobs: B.SyntheticJob[] = [];
      if (e.status === "running" && !replayingPersisted && nextRun.pendingRejudges.length > 0) {
        for (const aid of nextRun.pendingRejudges) {
          const a = draft.attempts[aid];
          const r = draft.runs[e.runId];
          if (!a || !r) continue;
          const res = B.scheduleRejudgeJob(
            { ...ctx, state: draft },
            { run: r, a, reason: "pending_rejudge_drained" },
          );
          if (!res.job || !res.machine || !res.effect) break;
          draft = S.mergeState(draft, { r: res.run, m: res.machine, j: res.job });
          extra.push(res.effect);
          if (res.syntheticJob) synJobs.push(res.syntheticJob);
        }
      }
      if (S.isTerminalRunStatus(e.status)) {
        const reason = `run_${e.status}`;
        for (const j of Object.values(s.jobs)) {
          if (j.runId !== e.runId || j.status !== "running") continue;
          draft = S.mergeState(draft, { j: { ...j, status: "cancelling", cancelEmittedAt: now } });
          extra.push({ kind: "cancel_job", machineId: j.machineId, jobId: j.jobId, reason });
        }
      }
      return fin("status", { draft, extra, ...(synJobs.length ? { synJobs } : {}) });
    }
    case "run.config_updated": {
      if (!run) return noop(s);
      return fin("config", { p: { r: applyRunConfigPatch(run, e.patch) } });
    }
    case "run.campaign_updated": {
      if (
        !run ||
        run.status === "closed" ||
        run.status === "completed" ||
        run.status === "bootstrapping" ||
        run.status === "awaiting_confirmation"
      ) {
        return noop(s);
      }
      const patched = e.configPatch ? applyRunConfigPatch(run, e.configPatch) : run;
      const prevRev = patched.campaignRevision ?? 0;
      if (e.expectedRevision !== undefined && e.expectedRevision !== prevRev) return noop(s);
      const nextRev = e.revision ?? prevRev + 1;
      const prevEpoch = patched.judgeEpoch ?? 1;
      const hasCurrentEpochAttempts = Object.values(s.attempts).some(
        (a) =>
          a.runId === patched.runId &&
          ((a.judgeEpoch ?? 1) === prevEpoch || a.verdicts.at(-1)?.judgeEpoch === prevEpoch),
      );
      const canBumpEpoch = hasCurrentEpochAttempts || patched.championAttemptId !== undefined;
      const epochBumped = Boolean((e.epochBumped ?? e.tier === "judge") && canBumpEpoch);
      const nextEpoch = epochBumped ? prevEpoch + 1 : prevEpoch;
      const champCommit = patched.championAttemptId
        ? s.attempts[patched.championAttemptId]?.commitRef
        : undefined;
      const baseCommitRef = epochBumped
        ? (champCommit ?? patched.epochBaseCommitRef ?? "HEAD")
        : (patched.epochBaseCommitRef ?? champCommit ?? "HEAD");
      const epochChampions =
        epochBumped && patched.championAttemptId !== undefined
          ? { ...(patched.epochChampions ?? {}), [String(prevEpoch)]: patched.championAttemptId }
          : patched.epochChampions;
      const epochBaseAttemptId = epochBumped
        ? (patched.championAttemptId ?? patched.epochBaseAttemptId)
        : patched.epochBaseAttemptId;
      const epochBaseCommitRef = epochBumped ? baseCommitRef : patched.epochBaseCommitRef;
      const needsBaseline =
        epochBumped ||
        e.requiresRebaseline === true ||
        (e.tier === "judge" && e.judgeContractDigest !== patched.judgeContractDigest);
      const epochBaseline: T.EpochBaselineState | undefined = needsBaseline
        ? { judgeEpoch: nextEpoch, campaignRevision: nextRev, baseCommitRef, status: "pending" }
        : patched.epochBaseline;
      const resetBuildStreaks = e.changedFields.some(
        (f) => BUILD_EVAL_FIELDS.has(f) || f.startsWith("goals.") || f.startsWith("goals["),
      );
      let lanes = patched.lanes;
      if (resetBuildStreaks) {
        const updLanes: Record<string, S.LaneState> = {};
        let anyChanged = false;
        for (const [lid, lane] of Object.entries(patched.lanes)) {
          const buildPaused = lane.pauseReason === "build_loop";
          if (
            lane.identicalInvalidStreak > 0 ||
            lane.lastInvalidHash !== undefined ||
            buildPaused
          ) {
            anyChanged = true;
            const { lastInvalidHash: _lh, pauseReason: _pr, ...lRest } = lane;
            updLanes[lid] = {
              ...lRest,
              identicalInvalidStreak: 0,
              ...(buildPaused
                ? { status: "active" as const }
                : lane.pauseReason
                  ? { pauseReason: lane.pauseReason }
                  : {}),
            };
          } else {
            updLanes[lid] = lane;
          }
        }
        if (anyChanged) lanes = updLanes;
      }
      const revEntry: T.CampaignRevisionEntry = {
        revision: nextRev,
        judgeEpoch: nextEpoch,
        tier: e.tier,
        changedFields: [...e.changedFields],
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
        actor: e.actor,
        at: now,
        yamlSha256: e.yamlSha256,
        ...(e.pendingArtifactSync !== undefined
          ? { pendingArtifactSync: e.pendingArtifactSync }
          : {}),
      };
      const campaignRevisions = [...(patched.campaignRevisions ?? []), revEntry].slice(
        -MAX_CAMPAIGN_REVISIONS,
      );
      const {
        championAttemptId: _oldChamp,
        pendingArtifactSync: _oldSync,
        pendingAACalibrationEpoch: _oldPendingAA,
        runtimePrepare: prevRuntimePrepare,
        workerBaselines: prevWorkerBaselines,
        blockedGoalIds: prevBlockedGoalIds,
        researchProgressClock: prevResearchClock,
        researchTargetGrade: prevResearchTargetGrade,
        researchQuestions: prevResearchQuestions,
        ...withoutCarry
      } = patched;
      let nextResearchClock = prevResearchClock;
      if (
        run.mode === "research" &&
        (e.researchMinDurationMs !== undefined || e.researchNoProgressCooldownMs !== undefined)
      ) {
        const baseClock: T.ResearchProgressClock = prevResearchClock ?? {
          activeElapsedMs: 0,
          ...(patched.status === "running" ? { lastResumedAt: now } : {}),
          lastProgressAt: now,
        };
        const {
          minDurationMs: prevMinDur,
          noProgressCooldownMs: prevCooldown,
          ...clockRest
        } = baseClock;
        const nextMinDur =
          e.researchMinDurationMs === null
            ? undefined
            : e.researchMinDurationMs !== undefined
              ? e.researchMinDurationMs
              : prevMinDur;
        const nextCooldown =
          e.researchNoProgressCooldownMs === null
            ? undefined
            : e.researchNoProgressCooldownMs !== undefined
              ? e.researchNoProgressCooldownMs
              : prevCooldown;
        nextResearchClock = {
          ...clockRest,
          ...(nextMinDur !== undefined ? { minDurationMs: nextMinDur } : {}),
          ...(nextCooldown !== undefined ? { noProgressCooldownMs: nextCooldown } : {}),
        };
      }
      const nextResearchTargetGrade: T.AnswerGrade | undefined =
        run.mode === "research"
          ? e.researchTargetGrade === null
            ? undefined
            : e.researchTargetGrade !== undefined
              ? e.researchTargetGrade
              : prevResearchTargetGrade
          : prevResearchTargetGrade;
      const prevQuestionsById = new Map((prevResearchQuestions ?? []).map((q) => [q.id, q]));
      let nextResearchQuestions = prevResearchQuestions;
      if (run.mode === "research" && e.researchQuestions !== undefined) {
        nextResearchQuestions = e.researchQuestions.map((q) => {
          const prior = prevQuestionsById.get(q.id);
          const preserveGrade =
            !epochBumped && prior?.grade !== undefined && prior.text.trim() === q.text.trim();
          return {
            ...q,
            grade: preserveGrade ? prior.grade : (q.grade ?? ("unanswered" as const)),
          };
        });
      }
      let nextHypotheses = patched.hypotheses;
      const settledQuestionIds = new Set<string>();
      if (
        run.mode === "research" &&
        (e.researchTargetGrade !== undefined || e.researchQuestions !== undefined)
      ) {
        const prevEffTarget: T.AnswerGrade = prevResearchTargetGrade ?? "solid";
        const effTarget: T.AnswerGrade = nextResearchTargetGrade ?? "solid";
        for (const q of nextResearchQuestions ?? []) {
          const curGrade = q.grade ?? "unanswered";
          const qTarget = q.targetGrade ?? effTarget;
          const met =
            curGrade !== "unanswered" && ANSWER_GRADE_RANK[curGrade] >= ANSWER_GRADE_RANK[qTarget];
          if (met) {
            settledQuestionIds.add(q.id);
            const h = nextHypotheses[q.id];
            if (h && h.status !== "settled") {
              const {
                oscillationTeacherCycles: _dc,
                lastOscillationTeacherRound: _dr,
                ...hRest
              } = h;
              nextHypotheses = S.put(nextHypotheses, q.id, { ...hRest, status: "settled" });
            }
          } else {
            const h = nextHypotheses[q.id];
            if (h && h.status === "settled") {
              const prior = prevQuestionsById.get(q.id);
              const priorGrade = prior?.grade ?? "unanswered";
              const priorTarget = prior?.targetGrade ?? prevEffTarget;
              const priorMet =
                priorGrade !== "unanswered" &&
                ANSWER_GRADE_RANK[priorGrade] >= ANSWER_GRADE_RANK[priorTarget];
              const textChanged = prior !== undefined && prior.text.trim() !== q.text.trim();
              if (priorMet || textChanged || epochBumped) {
                const {
                  oscillationTeacherCycles: _dc,
                  lastOscillationTeacherRound: _dr,
                  ...hRest
                } = h;
                nextHypotheses = S.put(nextHypotheses, q.id, { ...hRest, status: "active" });
              }
            }
          }
        }
      }
      const runtimeChanged = e.changedFields.some(
        (f) => f === "runtime" || f.startsWith("runtime."),
      );
      const keepRuntimePrepare = !epochBumped && !runtimeChanged ? prevRuntimePrepare : undefined;
      const nextStartup: T.RunStartupState | undefined = epochBumped
        ? { stage: "queued", epoch: nextEpoch, startedAt: now, updatedAt: now }
        : patched.startup;
      const keepWorkerBaselines =
        !epochBumped && e.tier !== "judge" ? prevWorkerBaselines : undefined;
      const keepBlockedGoalIds = !epochBumped ? prevBlockedGoalIds : undefined;
      const nextPendingSync: T.PendingArtifactSyncState | undefined =
        e.pendingArtifactSync !== undefined
          ? e.pendingArtifactSync
          : epochBumped && patched.pendingArtifactSync !== undefined
            ? {
                ...patched.pendingArtifactSync,
                judgeEpoch: nextEpoch,
                ...(patched.pendingArtifactSync.requiredMachineIds ? { readyMachineIds: [] } : {}),
              }
            : patched.pendingArtifactSync;
      const nextPendingAA: number | undefined =
        e.calibrateAA === true
          ? nextEpoch
          : e.calibrateAA === false || epochBumped
            ? undefined
            : patched.pendingAACalibrationEpoch;
      const builtNextRun: S.RunState = {
        ...withoutCarry,
        ...(epochBumped
          ? {
              pendingAudits: {},
              ...(run.mode === "hill_climb" ? { consecutiveFailedAttempts: 0 } : {}),
            }
          : patched.championAttemptId !== undefined
            ? { championAttemptId: patched.championAttemptId }
            : {}),
        mode: run.mode,
        lanes,
        hypotheses: nextHypotheses,
        campaignYaml: e.yaml,
        campaignRevision: nextRev,
        judgeEpoch: nextEpoch,
        judgeContractDigest: e.judgeContractDigest,
        campaignRevisions,
        ...(nextResearchClock !== undefined ? { researchProgressClock: nextResearchClock } : {}),
        ...(nextResearchTargetGrade !== undefined
          ? { researchTargetGrade: nextResearchTargetGrade }
          : {}),
        ...(nextResearchQuestions !== undefined
          ? { researchQuestions: nextResearchQuestions }
          : {}),
        ...(nextStartup !== undefined ? { startup: nextStartup } : {}),
        ...(keepRuntimePrepare !== undefined ? { runtimePrepare: keepRuntimePrepare } : {}),
        ...(epochChampions ? { epochChampions } : {}),
        ...(epochBaseAttemptId !== undefined ? { epochBaseAttemptId } : {}),
        ...(epochBaseCommitRef !== undefined ? { epochBaseCommitRef } : {}),
        ...(epochBaseline ? { epochBaseline } : {}),
        ...(nextPendingSync !== undefined ? { pendingArtifactSync: nextPendingSync } : {}),
        ...(nextPendingAA !== undefined ? { pendingAACalibrationEpoch: nextPendingAA } : {}),
        ...(keepWorkerBaselines !== undefined ? { workerBaselines: keepWorkerBaselines } : {}),
        ...(keepBlockedGoalIds !== undefined ? { blockedGoalIds: keepBlockedGoalIds } : {}),
      };
      const nextRun = epochBumped ? GF.clearGoalFrontierForEpochBump(builtNextRun) : builtNextRun;
      let draft = S.mergeState(s, { r: nextRun });
      if (resetBuildStreaks) {
        draft = autoResolveNeeds(draft, e.runId, (n) => n.kind === "build_loop", e.actor, now);
      }
      if (settledQuestionIds.size > 0) {
        draft = autoResolveNeeds(
          draft,
          e.runId,
          (n) =>
            n.kind === "research_oscillation" &&
            n.scope.hypothesisId !== undefined &&
            settledQuestionIds.has(n.scope.hypothesisId),
          e.actor,
          now,
          "dismiss",
        );
      }
      return fin("campaign", { draft });
    }
    case "run.epoch_baseline_recorded": {
      if (!run || S.isTerminalRun(run) || e.judgeEpoch < (run.judgeEpoch ?? 1)) return noop(s);
      const passedGoalIds =
        e.passedGoalIds !== undefined ? GF.canonicalizeGoalMask(e.passedGoalIds) : undefined;
      const epochBaseline: T.EpochBaselineState = {
        judgeEpoch: e.judgeEpoch,
        campaignRevision: e.campaignRevision,
        baseCommitRef: e.baseCommitRef,
        status: e.status,
        ...(e.primary !== undefined ? { primary: e.primary } : {}),
        ...(e.noiseFloor !== undefined ? { noiseFloor: e.noiseFloor } : {}),
        ...(e.falsePositiveRate !== undefined ? { falsePositiveRate: e.falsePositiveRate } : {}),
        ...(e.judgeDigest !== undefined ? { judgeDigest: e.judgeDigest } : {}),
        ...(e.metrics !== undefined ? { metrics: e.metrics } : {}),
        ...(e.stage !== undefined ? { stage: e.stage } : {}),
        ...(passedGoalIds !== undefined ? { passedGoalIds } : {}),
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
        ...(e.status !== "pending" ? { measuredAt: now } : {}),
      };
      const clearPendingAA =
        e.status === "measured" &&
        run.pendingAACalibrationEpoch !== undefined &&
        e.judgeEpoch >= run.pendingAACalibrationEpoch;
      const { pendingAACalibrationEpoch: _dropPendingAA, ...runRest } = run;
      let nextRun: S.RunState = clearPendingAA
        ? { ...runRest, epochBaseline }
        : { ...run, epochBaseline };
      if (e.status === "measured" && (e.stage !== undefined || passedGoalIds !== undefined)) {
        nextRun = GF.seedGoalFrontierFromBaseline(nextRun, {
          ...(e.stage !== undefined ? { stage: e.stage } : {}),
          ...(passedGoalIds !== undefined ? { passedGoalIds } : {}),
        });
      }
      return fin("campaign", { p: { r: nextRun } });
    }
    case "run.aa_calibrated": {
      if (!run || S.isTerminalRun(run) || e.judgeEpoch < (run.judgeEpoch ?? 1)) return noop(s);
      const clearPendingAA =
        run.pendingAACalibrationEpoch !== undefined &&
        e.judgeEpoch >= run.pendingAACalibrationEpoch;
      const { pendingAACalibrationEpoch: _dropPendingAA, ...runRest } = run;
      const epochBaseline =
        run.epochBaseline &&
        run.epochBaseline.judgeEpoch === e.judgeEpoch &&
        (e.noiseFloor !== undefined || e.falsePositiveRate !== undefined)
          ? {
              ...run.epochBaseline,
              ...(e.noiseFloor !== undefined ? { noiseFloor: e.noiseFloor } : {}),
              ...(e.falsePositiveRate !== undefined
                ? { falsePositiveRate: e.falsePositiveRate }
                : {}),
            }
          : run.epochBaseline;
      const nextRun: S.RunState = {
        ...(clearPendingAA ? runRest : run),
        aaCalibratedEpoch: Math.max(run.aaCalibratedEpoch ?? 0, e.judgeEpoch),
        ...(epochBaseline ? { epochBaseline } : {}),
      };
      return fin("campaign", { p: { r: nextRun } });
    }
    case "run.frontier_updated": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const pinned = GF.applyGoalFrontierPin(s, run, {
        attemptId: e.attemptId,
        ...(e.laneId !== undefined ? { laneId: e.laneId } : {}),
      });
      if (!pinned) return noop(s);
      return fin("frontier", { p: { r: pinned } });
    }
    case "run.directive_added": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const dirs = S.mergeDirectives(
        run.activeDirectives,
        [e.directive],
        e.directive.sourceRole ?? "owner",
        now,
      );
      return fin("directive", { p: { r: { ...run, activeDirectives: dirs } } });
    }
    case "run.handoff_recorded": {
      if (!run) return noop(s);
      const nextRun: S.RunState = {
        ...run,
        handoffRef: e.handoffRef,
        ...(e.handoffSummary !== undefined ? { handoffSummary: e.handoffSummary } : {}),
      };
      return fin("handoff", { p: { r: nextRun } });
    }
    case "run.bootstrap_proposed": {
      if (!run || (run.status !== "bootstrapping" && run.status !== "awaiting_confirmation"))
        return noop(s);
      const { error: _dropErr, ...prevB } = run.bootstrap ?? {
        status: "running" as const,
        attempt: 1,
        startedAt: now,
        updatedAt: now,
      };
      const bootstrap: T.RunBootstrapState = {
        ...prevB,
        status: "proposed",
        stage: "ready",
        updatedAt: now,
        proposal: e.proposal,
        ...(e.model ? { model: e.model } : {}),
      };
      return fin("bootstrap", {
        p: { r: { ...run, status: "awaiting_confirmation", bootstrap } },
      });
    }
    case "run.bootstrap_failed": {
      if (!run || (run.status !== "bootstrapping" && run.status !== "awaiting_confirmation"))
        return noop(s);
      const prevB = run.bootstrap ?? {
        status: "running" as const,
        attempt: 1,
        startedAt: now,
        updatedAt: now,
      };
      const bootstrap: T.RunBootstrapState = {
        ...prevB,
        status: "failed",
        stage: "failed",
        updatedAt: now,
        error: e.error,
        ...(e.model ? { model: e.model } : {}),
      };
      return fin("bootstrap", {
        p: { r: { ...run, status: "awaiting_confirmation", bootstrap } },
      });
    }
    case "run.bootstrap_confirmed": {
      if (run?.status !== "awaiting_confirmation") return noop(s);
      const patched = e.config ? applyRunConfigPatch(run, e.config) : run;
      const { error: _dropErr, ...prevB } = patched.bootstrap ?? {
        status: "proposed" as const,
        attempt: 1,
        startedAt: now,
        updatedAt: now,
      };
      const proposal = prevB.proposal ? { ...prevB.proposal, yaml: e.yaml } : undefined;
      const bootstrap: T.RunBootstrapState = {
        ...prevB,
        status: "confirmed",
        stage: "confirmed",
        updatedAt: now,
        ...(proposal ? { proposal } : {}),
      };
      const nextRev = (patched.campaignRevision ?? 0) + 1;
      const nextEpoch = patched.judgeEpoch ?? 1;
      const campaignRevisions =
        e.yamlSha256 !== undefined
          ? [
              ...(patched.campaignRevisions ?? []),
              {
                revision: nextRev,
                judgeEpoch: nextEpoch,
                tier: "bootstrap" as const,
                changedFields: [],
                actor: e.actor,
                at: now,
                yamlSha256: e.yamlSha256,
              },
            ].slice(-MAX_CAMPAIGN_REVISIONS)
          : patched.campaignRevisions;
      const confirmedClock =
        patched.mode === "research" && patched.researchProgressClock
          ? B.resumeResearchClock(patched.researchProgressClock, now)
          : patched.researchProgressClock;
      const confirmedStartup: T.RunStartupState = {
        stage: "queued",
        epoch: nextEpoch,
        startedAt: now,
        updatedAt: now,
      };
      return fin("status", {
        p: {
          r: {
            ...patched,
            status: "running",
            startedAt: patched.startedAt ?? now,
            advisorsPaused: false,
            infraCrashStreak: 0,
            bootstrap,
            startup: confirmedStartup,
            campaignYaml: e.yaml,
            campaignRevision: nextRev,
            judgeEpoch: nextEpoch,
            ...(confirmedClock ? { researchProgressClock: confirmedClock } : {}),
            ...(e.judgeContractDigest !== undefined
              ? { judgeContractDigest: e.judgeContractDigest }
              : {}),
            ...(campaignRevisions ? { campaignRevisions } : {}),
          },
        },
      });
    }
    case "run.bootstrap_retry": {
      if (!run || (run.status !== "awaiting_confirmation" && run.status !== "bootstrapping"))
        return noop(s);
      const prevB = run.bootstrap;
      const bootstrap: T.RunBootstrapState = {
        status: "running",
        ...(prevB?.objective !== undefined ? { objective: prevB.objective } : {}),
        ...(prevB?.repoUrl !== undefined ? { repoUrl: prevB.repoUrl } : {}),
        stage: "retrying",
        attempt: (prevB?.attempt ?? 0) + 1,
        startedAt: prevB?.startedAt ?? now,
        updatedAt: now,
        ...(e.feedback !== undefined ? { feedback: e.feedback } : {}),
        ...(prevB?.model ? { model: prevB.model } : {}),
      };
      return fin("bootstrap", {
        p: { r: { ...run, status: "bootstrapping", bootstrap } },
      });
    }
    case "run.startup_updated": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const curEpoch = run.judgeEpoch ?? 1;
      const evEpoch = Number.isFinite(e.epoch) ? Math.max(1, Math.trunc(e.epoch)) : curEpoch;
      if (evEpoch < curEpoch) return noop(s);
      const prev = run.startup;
      // Legacy runs (startup === undefined) behave as "ready" for their current epoch and never revert.
      if (prev === undefined && evEpoch <= curEpoch && e.stage !== "ready") {
        return noop(s);
      }
      // Once startup.stage === "ready" for this epoch, mid-run events NEVER revert it unless judgeEpoch advances.
      if (prev && prev.stage === "ready" && evEpoch <= prev.epoch) {
        return noop(s);
      }
      const detail = S.sanitizeJobError(e.detail, 240);
      if (prev && prev.stage === e.stage && prev.epoch === evEpoch && prev.detail === detail) {
        return noop(s);
      }
      const startedAt =
        prev && prev.epoch === evEpoch && prev.stage !== "ready" ? prev.startedAt : now;
      const startup: T.RunStartupState = {
        stage: e.stage,
        epoch: evEpoch,
        ...(detail !== undefined ? { detail } : {}),
        startedAt,
        updatedAt: now,
      };
      return fin("startup", { p: { r: { ...run, startup } } });
    }
    case "run.runtime_prepare_updated": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prevPrep = run.runtimePrepare;
      const startedAt =
        prevPrep && prevPrep.status === "preparing" && e.status === "preparing"
          ? prevPrep.startedAt
          : prevPrep?.startedAt !== undefined && e.status !== "preparing"
            ? prevPrep.startedAt
            : now;
      const runtimePrepare: T.RunRuntimePrepareState = {
        status: e.status,
        ...(e.stage !== undefined ? { stage: e.stage } : {}),
        ...(e.machineId !== undefined ? { machineId: e.machineId } : {}),
        ...(e.image !== undefined ? { image: e.image } : {}),
        ...(e.imageDigest !== undefined ? { imageDigest: e.imageDigest } : {}),
        ...(e.cacheHit !== undefined ? { cacheHit: e.cacheHit } : {}),
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
        ...(e.artifacts !== undefined ? { artifacts: e.artifacts } : {}),
        ...(e.storageTarget !== undefined ? { storageTarget: e.storageTarget } : {}),
        ...(e.judgeEpoch !== undefined ? { judgeEpoch: e.judgeEpoch } : {}),
        startedAt,
        updatedAt: now,
      };
      const pending = run.pendingArtifactSync;
      let nextPending: T.PendingArtifactSyncState | undefined = pending;
      if (pending && e.status === "ready" && e.clearPendingArtifactSync !== false) {
        const epochMatch = e.judgeEpoch === undefined || e.judgeEpoch === pending.judgeEpoch;
        const digestMatch = e.mountsDigest === undefined || e.mountsDigest === pending.mountsDigest;
        if (epochMatch && digestMatch) {
          const req = pending.requiredMachineIds;
          if (req && req.length > 0) {
            if (e.clearPendingArtifactSync === true && e.machineId === undefined) {
              nextPending = undefined;
            } else if (e.machineId !== undefined) {
              const prevReady = pending.readyMachineIds ?? [];
              const readyMachineIds =
                req.includes(e.machineId) && !prevReady.includes(e.machineId)
                  ? [...prevReady, e.machineId]
                  : prevReady;
              const allReady = req.every((mid) => readyMachineIds.includes(mid));
              nextPending = allReady ? undefined : { ...pending, readyMachineIds };
            }
          } else {
            nextPending = undefined;
          }
        }
      }
      const { pendingArtifactSync: _clearedSync, ...runRest } = run;
      const nextRun: S.RunState = {
        ...runRest,
        ...(nextPending !== undefined ? { pendingArtifactSync: nextPending } : {}),
        runtimePrepare,
        ...(e.imageDigest !== undefined ? { latestRuntimeImageDigest: e.imageDigest } : {}),
      };
      return fin("runtime", { p: { r: nextRun } });
    }
    case "run.worker_baseline_recorded": {
      if (
        !run ||
        S.isTerminalRun(run) ||
        e.judgeEpoch < (run.judgeEpoch ?? 1) ||
        !Number.isFinite(e.primary)
      ) {
        return noop(s);
      }
      const key = S.workerBaselineCacheKey({
        judgeEpoch: e.judgeEpoch,
        championCommitRef: e.championCommitRef,
        machineId: e.machineId,
        deviceIds: e.deviceIds,
        ...(e.caseName !== undefined ? { caseName: e.caseName } : {}),
      });
      const sortedDevices = [...e.deviceIds]
        .map((d) => d.trim())
        .filter(Boolean)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const trimmedCase = e.caseName?.trim();
      const entry: T.WorkerBaselineEntry = {
        judgeEpoch: e.judgeEpoch,
        championCommitRef: e.championCommitRef.trim(),
        machineId: e.machineId.trim(),
        deviceIds: sortedDevices,
        ...(trimmedCase ? { caseName: trimmedCase } : {}),
        primary: e.primary,
        ...(e.metrics !== undefined ? { metrics: e.metrics } : {}),
        measuredAt: now,
      };
      const workerBaselines = upsertWorkerBaselineLru(run.workerBaselines, key, entry);
      return fin("campaign", { p: { r: { ...run, workerBaselines } } });
    }
    case "lane.goal_assigned": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prevLane = S.ensureLane(run, e.laneId);
      const trimmedGoal = typeof e.goalId === "string" ? e.goalId.trim() : "";
      const { activeGoalId: _prevGoal, activeGoalCompeting: _prevComp, ...laneRest } = prevLane;
      const nextLane: S.LaneState = trimmedGoal
        ? {
            ...laneRest,
            activeGoalId: trimmedGoal,
            activeGoalCompeting: e.competing === true,
          }
        : laneRest;
      return fin("lane", { p: { r: { ...run, lanes: S.put(run.lanes, e.laneId, nextLane) } } });
    }
    case "lane.wip_updated": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prevLane = S.ensureLane(run, e.laneId);
      const prevNoSubmit = prevLane.noSubmitTurns ?? 0;
      const prevErrStreak = prevLane.identicalPreviewErrorStreak ?? 0;
      const {
        wipRef: prevWipRef,
        wipCommitRef: prevWipCommitRef,
        wipTreeHash: prevWipTreeHash,
        wipBaseCommitRef: prevWipBaseCommitRef,
        wipBaseAttemptId: prevWipBaseAttemptId,
        wipSummary: prevWipSummary,
        lastPreview: prevLastPreview,
        identicalPreviewErrorHash: prevErrHash,
        ...laneRest
      } = prevLane;

      const pickStr = (
        incoming: string | null | undefined,
        existing: string | undefined,
      ): string | undefined =>
        incoming === undefined ? existing : incoming === null ? undefined : incoming;

      const nextWipRef = pickStr(e.wipRef, prevWipRef);
      const nextWipCommitRef = pickStr(e.wipCommitRef, prevWipCommitRef);
      const nextWipTreeHash = pickStr(e.wipTreeHash, prevWipTreeHash);
      const nextWipBaseCommitRef = pickStr(e.wipBaseCommitRef, prevWipBaseCommitRef);
      const nextWipBaseAttemptId = pickStr(e.wipBaseAttemptId, prevWipBaseAttemptId);
      const nextWipSummary = pickStr(e.wipSummary, prevWipSummary);
      const nextLastPreview =
        e.lastPreview === undefined
          ? prevLastPreview
          : e.lastPreview === null
            ? undefined
            : e.lastPreview;

      const nextWipTurns =
        typeof e.wipTurns === "number" && Number.isFinite(e.wipTurns)
          ? Math.max(0, Math.trunc(e.wipTurns))
          : e.incrementWipTurns === true
            ? (prevLane.wipTurns ?? 0) + 1
            : prevLane.wipTurns;

      const nextSessionGen =
        typeof e.sessionGen === "number" && Number.isFinite(e.sessionGen)
          ? Math.max(prevLane.sessionGen ?? 0, Math.max(0, Math.trunc(e.sessionGen)))
          : e.incrementSessionGen === true
            ? (prevLane.sessionGen ?? 0) + 1
            : prevLane.sessionGen;

      const nextNoSubmit =
        e.resetNoSubmitTurns === true
          ? 0
          : typeof e.noSubmitTurns === "number" && Number.isFinite(e.noSubmitTurns)
            ? Math.max(0, Math.trunc(e.noSubmitTurns))
            : e.incrementNoSubmitTurns === true
              ? prevNoSubmit + 1
              : prevLane.noSubmitTurns;

      let nextErrHash = prevErrHash;
      let nextErrStreak = prevLane.identicalPreviewErrorStreak;
      if (e.lastPreview !== undefined && e.lastPreview !== null) {
        if (isPassingPreview(e.lastPreview)) {
          nextErrHash = undefined;
          nextErrStreak = 0;
        } else {
          const rawHash = (e.previewErrorHash ?? e.lastPreview.errorHash)?.trim();
          if (rawHash) {
            if (prevErrHash === rawHash) {
              nextErrHash = rawHash;
              nextErrStreak = prevErrStreak + 1;
            } else {
              nextErrHash = rawHash;
              nextErrStreak = 1;
            }
          } else {
            nextErrHash = undefined;
            nextErrStreak = 0;
          }
        }
      } else if (e.previewErrorHash !== undefined) {
        const rawHash = e.previewErrorHash === null ? "" : e.previewErrorHash.trim();
        if (!rawHash) {
          nextErrHash = undefined;
          nextErrStreak = 0;
        } else if (prevErrHash === rawHash) {
          nextErrHash = rawHash;
          nextErrStreak = prevErrStreak + 1;
        } else {
          nextErrHash = rawHash;
          nextErrStreak = 1;
        }
      }

      let nextLane: S.LaneState = {
        ...laneRest,
        ...(e.workingPhase !== undefined ? { workingPhase: e.workingPhase } : {}),
        ...(e.workerDeviceLabel !== undefined ? { workerDeviceLabel: e.workerDeviceLabel } : {}),
        ...(e.judgeDeviceLabel !== undefined ? { judgeDeviceLabel: e.judgeDeviceLabel } : {}),
        ...(nextWipRef !== undefined ? { wipRef: nextWipRef } : {}),
        ...(nextWipCommitRef !== undefined ? { wipCommitRef: nextWipCommitRef } : {}),
        ...(nextWipTreeHash !== undefined ? { wipTreeHash: nextWipTreeHash } : {}),
        ...(nextWipBaseCommitRef !== undefined ? { wipBaseCommitRef: nextWipBaseCommitRef } : {}),
        ...(nextWipBaseAttemptId !== undefined ? { wipBaseAttemptId: nextWipBaseAttemptId } : {}),
        ...(nextWipSummary !== undefined ? { wipSummary: nextWipSummary } : {}),
        ...(nextWipTurns !== undefined ? { wipTurns: nextWipTurns } : {}),
        ...(nextSessionGen !== undefined ? { sessionGen: nextSessionGen } : {}),
        ...(nextLastPreview !== undefined ? { lastPreview: nextLastPreview } : {}),
        ...(nextNoSubmit !== undefined ? { noSubmitTurns: nextNoSubmit } : {}),
        ...(nextErrHash !== undefined ? { identicalPreviewErrorHash: nextErrHash } : {}),
        ...(nextErrStreak !== undefined ? { identicalPreviewErrorStreak: nextErrStreak } : {}),
      };

      const wipStartup: T.RunStartupState | undefined =
        !S.isNonWorkerLaneId(e.laneId) && run.startup && run.startup.stage !== "ready"
          ? {
              stage: "ready",
              epoch: Math.max(run.startup.epoch, run.judgeEpoch ?? 1),
              startedAt: run.startup.startedAt,
              updatedAt: now,
            }
          : run.startup;
      let nextRun: S.RunState = {
        ...run,
        ...(wipStartup !== undefined ? { startup: wipStartup } : {}),
        lanes: S.put(run.lanes, e.laneId, nextLane),
      };
      const extra: Effect[] = [];
      const synNeeds: B.SyntheticNeed[] = [];
      const synEvents: B.SyntheticEvent[] = [];
      let nextNeeds = s.needs;

      const noSubmitIncremented = (nextNoSubmit ?? 0) > prevNoSubmit;
      const errStreakIncremented = (nextErrStreak ?? 0) > prevErrStreak;
      if (!replayingPersisted && (noSubmitIncremented || errStreakIncremented)) {
        const stag = B.evaluateLaneStagnationBreaker(nextLane, nextRun, {
          noSubmitIncremented,
          errStreakIncremented,
        });
        if (stag.stage === "teacher") {
          nextRun = B.pushTeacherTrigger(
            ctx,
            nextRun,
            { reason: stag.reason, targetId: e.laneId },
            extra,
            synEvents,
          );
          if (
            stag.advisoryNeed &&
            !S.hasOpenNeed(s, e.runId, "worker_blocked", stag.advisoryNeed.scope)
          ) {
            synNeeds.push(
              B.createSyntheticNeed(
                {
                  runId: e.runId,
                  kind: "worker_blocked",
                  scope: stag.advisoryNeed.scope,
                  summary: stag.advisoryNeed.summary,
                  advisory: true,
                  blocker: stag.advisoryNeed.blocker,
                },
                ctx.nextSeq(),
                now,
              ),
            );
          }
        } else if (stag.stage === "block_lane") {
          if (!hasOpenBlockingWorkerBlockedNeed(s, e.runId, stag.scope)) {
            nextNeeds = supersedeAdvisoryWorkerBlockedNeeds(nextNeeds, e.runId, stag.scope, now);
            nextLane = {
              ...nextLane,
              status: "paused",
              pauseReason: "worker_blocked",
              workingPhase: "blocked",
            };
            nextRun = { ...nextRun, lanes: S.put(nextRun.lanes, e.laneId, nextLane) };
            synNeeds.push(
              B.createSyntheticNeed(
                {
                  runId: e.runId,
                  kind: "worker_blocked",
                  scope: stag.scope,
                  summary: stag.summary,
                  blocker: stag.blocker,
                },
                ctx.nextSeq(),
                now,
              ),
            );
          }
        }
      }

      return fin("lane", {
        ...(nextNeeds !== s.needs
          ? { draft: S.mergeState({ ...s, needs: nextNeeds }, { r: nextRun }) }
          : { p: { r: nextRun } }),
        ...(extra.length ? { extra } : {}),
        ...(synNeeds.length ? { syn: synNeeds } : {}),
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "lane.wip_shelved": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prevLane = S.ensureLane(run, e.laneId);
      const {
        activeGoalId: prevGoalId,
        activeGoalCompeting: prevGoalCompeting,
        activeIdeaId: prevIdeaId,
        ...laneRest
      } = stripLaneWipFields(prevLane);
      const recentShelved = [...(prevLane.recentShelved ?? []), e.shelved].slice(
        -MAX_LANE_RECENT_SHELVED,
      );
      const prevNoSubmit = prevLane.noSubmitTurns ?? 0;
      const nextNoSubmit = e.clearActiveGoal ? 0 : prevNoSubmit + 1;
      let nextLane: S.LaneState = {
        ...laneRest,
        ...(!e.clearActiveGoal && prevGoalId !== undefined ? { activeGoalId: prevGoalId } : {}),
        ...(!e.clearActiveGoal && prevGoalCompeting !== undefined
          ? { activeGoalCompeting: prevGoalCompeting }
          : {}),
        ...(!e.clearActiveIdea && prevIdeaId !== undefined ? { activeIdeaId: prevIdeaId } : {}),
        workingPhase: "idle",
        noSubmitTurns: nextNoSubmit,
        identicalPreviewErrorStreak: 0,
        shelvedCount: (prevLane.shelvedCount ?? 0) + 1,
        recentShelved,
      };
      let nextRun: S.RunState = { ...run, lanes: S.put(run.lanes, e.laneId, nextLane) };
      const extra: Effect[] = [];
      const synNeeds: B.SyntheticNeed[] = [];
      const synEvents: B.SyntheticEvent[] = [];
      let nextNeeds = s.needs;
      if (!replayingPersisted && nextNoSubmit > prevNoSubmit) {
        const stag = B.evaluateLaneStagnationBreaker(nextLane, nextRun, {
          noSubmitIncremented: true,
          errStreakIncremented: false,
        });
        if (stag.stage === "teacher") {
          nextRun = B.pushTeacherTrigger(
            ctx,
            nextRun,
            { reason: stag.reason, targetId: e.laneId },
            extra,
            synEvents,
          );
          if (
            stag.advisoryNeed &&
            !S.hasOpenNeed(s, e.runId, "worker_blocked", stag.advisoryNeed.scope)
          ) {
            synNeeds.push(
              B.createSyntheticNeed(
                {
                  runId: e.runId,
                  kind: "worker_blocked",
                  scope: stag.advisoryNeed.scope,
                  summary: stag.advisoryNeed.summary,
                  advisory: true,
                  blocker: stag.advisoryNeed.blocker,
                },
                ctx.nextSeq(),
                now,
              ),
            );
          }
        } else if (stag.stage === "block_lane") {
          if (!hasOpenBlockingWorkerBlockedNeed(s, e.runId, stag.scope)) {
            nextNeeds = supersedeAdvisoryWorkerBlockedNeeds(nextNeeds, e.runId, stag.scope, now);
            nextLane = {
              ...nextLane,
              status: "paused",
              pauseReason: "worker_blocked",
              workingPhase: "blocked",
            };
            nextRun = { ...nextRun, lanes: S.put(nextRun.lanes, e.laneId, nextLane) };
            synNeeds.push(
              B.createSyntheticNeed(
                {
                  runId: e.runId,
                  kind: "worker_blocked",
                  scope: stag.scope,
                  summary: stag.summary,
                  blocker: stag.blocker,
                },
                ctx.nextSeq(),
                now,
              ),
            );
          }
        }
      }
      return fin("lane", {
        ...(nextNeeds !== s.needs
          ? { draft: S.mergeState({ ...s, needs: nextNeeds }, { r: nextRun }) }
          : { p: { r: nextRun } }),
        ...(extra.length ? { extra } : {}),
        ...(synNeeds.length ? { syn: synNeeds } : {}),
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "lane.reset": {
      if (!run || S.isTerminalRun(run) || run.mode === "research") return noop(s);
      const prevLane = S.ensureLane(run, e.laneId);
      const nextWorkingPhase: T.LaneWorkingPhase =
        prevLane.workingPhase === "awaiting_verdict" ? "awaiting_verdict" : "idle";
      const sanitizedGen = Number.isFinite(e.sessionGen)
        ? Math.max(0, Math.trunc(e.sessionGen))
        : 0;
      const nextSessionGen = Math.max(prevLane.sessionGen ?? 0, sanitizedGen);
      let nextLane: S.LaneState;
      switch (e.mode) {
        case "fresh_session": {
          const { identicalPreviewErrorHash: _dropIpeh, ...laneRest } = prevLane;
          nextLane = {
            ...laneRest,
            workingPhase: nextWorkingPhase,
            sessionGen: nextSessionGen,
            identicalPreviewErrorStreak: 0,
          };
          break;
        }
        case "discard_wip": {
          const { activeIdeaId: prevIdeaId, ...laneRest } = stripLaneWipFields(prevLane);
          const recentShelved = e.shelved
            ? [...(prevLane.recentShelved ?? []), e.shelved].slice(-MAX_LANE_RECENT_SHELVED)
            : prevLane.recentShelved;
          const shelvedCount = e.shelved ? (prevLane.shelvedCount ?? 0) + 1 : prevLane.shelvedCount;
          nextLane = {
            ...laneRest,
            ...(!e.clearActiveIdea && prevIdeaId !== undefined ? { activeIdeaId: prevIdeaId } : {}),
            workingPhase: nextWorkingPhase,
            sessionGen: nextSessionGen,
            noSubmitTurns: 0,
            identicalPreviewErrorStreak: 0,
            ...(shelvedCount !== undefined ? { shelvedCount } : {}),
            ...(recentShelved !== undefined ? { recentShelved } : {}),
          };
          break;
        }
        case "pause": {
          if (S.hasOpenBlockingNeedOnLane(s, e.runId, e.laneId) !== null) return noop(s);
          nextLane = {
            ...prevLane,
            status: "paused",
            pauseReason: "manual",
            workingPhase: nextWorkingPhase,
          };
          break;
        }
        case "resume": {
          if (
            S.hasOpenBlockingNeedOnLane(s, e.runId, e.laneId) !== null ||
            prevLane.status !== "paused" ||
            prevLane.pauseReason !== "manual"
          ) {
            return noop(s);
          }
          const {
            pauseReason: _dropPr,
            identicalPreviewErrorHash: _dropIpeh,
            ...laneRest
          } = prevLane;
          nextLane = {
            ...laneRest,
            status: "active",
            workingPhase: nextWorkingPhase,
            sessionGen: nextSessionGen,
            identicalPreviewErrorStreak: 0,
            noSubmitTurns: 0,
          };
          break;
        }
      }
      return fin("lane", {
        p: { r: { ...run, lanes: S.put(run.lanes, e.laneId, nextLane) } },
      });
    }
    case "machine.enrolled": {
      if (s.machines[e.machineId]) return noop(s);
      const { machineId, wallPlugin, wallVersion, devices } = e;
      const runnerVersion = cleanRunnerVersion(e.runnerVersion);
      const m1 = { machineId, status: "online" as const, degraded: false, wallPlugin, wallVersion };
      const m2 = { wallPassed: false, devices, telemetry: [], activeJobs: [], infraCrashStreak: 0 };
      const mOpt = {
        ...(e.wallBoundary !== undefined ? { wallBoundary: e.wallBoundary } : {}),
        ...(runnerVersion !== undefined ? { runnerVersion } : {}),
        ...(e.deviceProbes !== undefined ? { deviceProbes: e.deviceProbes } : {}),
        ...(e.runtimeCapabilities !== undefined
          ? { runtimeCapabilities: e.runtimeCapabilities }
          : {}),
        ...(e.artifacts !== undefined ? { artifacts: e.artifacts } : {}),
      };
      return fin(machineId, { p: { m: { ...m1, ...m2, ...mOpt, enrolledAt: now } } });
    }
    case "machine.wall_checked": {
      const m = s.machines[e.machineId];
      if (!m) return noop(s);
      const { degradedReason: _dropDegReason, wallDetail: _dropWallDetail, ...mClean } = m;
      const baseMachine = e.passed ? mClean : m;
      const runnerVersion = cleanRunnerVersion(e.runnerVersion);
      const recovered = e.passed
        ? {
            degraded: false,
            infraCrashStreak: 0,
            ...(m.status !== "draining" && m.status !== "retired"
              ? { status: "online" as const }
              : {}),
          }
        : {};
      return finM({
        ...baseMachine,
        ...recovered,
        wallPassed: e.passed,
        wallProofDigest: e.proofDigest,
        ...(e.wallBoundary !== undefined ? { wallBoundary: e.wallBoundary } : {}),
        ...(runnerVersion !== undefined ? { runnerVersion } : {}),
        ...(e.detail !== undefined ? { wallDetail: e.detail } : {}),
        ...(e.devices !== undefined ? { devices: e.devices } : {}),
        ...(e.deviceProbes !== undefined ? { deviceProbes: e.deviceProbes } : {}),
        ...(e.runtimeCapabilities !== undefined
          ? { runtimeCapabilities: e.runtimeCapabilities }
          : {}),
        ...(e.artifacts !== undefined ? { artifacts: e.artifacts } : {}),
      });
    }
    case "machine.status_changed": {
      const m = s.machines[e.machineId];
      if (!m || m.status === "retired") return noop(s);
      if (e.status === "retired") {
        const { reportedActiveJobs: _cleared, ...retiredBase } = m;
        let draft = S.mergeState(s, { m: { ...retiredBase, status: "retired" } });
        const extra: Effect[] = [];
        for (const j of Object.values(s.jobs)) {
          if (j.machineId !== e.machineId || j.status !== "running") continue;
          draft = S.mergeState(draft, { j: { ...j, status: "cancelling", cancelEmittedAt: now } });
          extra.push({
            kind: "cancel_job",
            machineId: e.machineId,
            jobId: j.jobId,
            reason: "machine_retired",
          });
        }
        return fin(e.machineId, { draft, extra });
      }
      return finM({ ...m, status: e.status });
    }
    case "machine.version_updated": {
      const m = s.machines[e.machineId];
      const runnerVersion = cleanRunnerVersion(e.runnerVersion);
      if (!m || m.status === "retired" || !runnerVersion) return noop(s);
      if (m.runnerVersion === runnerVersion) return noop(s);
      return fin(e.machineId, { p: { m: { ...m, runnerVersion } } });
    }
    case "machine.deleted": {
      const m = s.machines[e.machineId];
      if (!m || m.status !== "retired") return noop(s);
      const hasActiveJob = Object.values(s.jobs).some(
        (j) => j.machineId === e.machineId && j.status !== "finished",
      );
      if (hasActiveJob) return noop(s);
      const { [e.machineId]: _removed, ...machines } = s.machines;
      return fin(e.machineId, { draft: { ...s, machines } });
    }
    case "job.dispatched": {
      const m = s.machines[e.machineId];
      const machineOk = replayingPersisted ? m !== undefined : S.isMachineEligible(m);
      if (!run || !m || !machineOk || s.jobs[e.jobId]) return noop(s);
      if (!replayingPersisted && e.resourceLease !== undefined) {
        const admitState =
          e.rejudgeOf !== undefined && !e.jobId.startsWith("rejudge:")
            ? {
                jobs: Object.fromEntries(
                  Object.entries(s.jobs).filter(
                    ([id, j]) => !(id.startsWith("rejudge:") && j.rejudgeOf === e.rejudgeOf),
                  ),
                ),
              }
            : s;
        if (!R.canAdmitJobOnMachine(admitState, m, e.resourceLease).ok) {
          return noop(s);
        }
      }
      const a = e.attemptId ? s.attempts[e.attemptId] : undefined;
      const {
        jobId,
        runId,
        attemptId,
        machineId,
        deviceIds,
        kind,
        deadlineAt,
        goalId,
        goalIds,
        rejudgeOf,
        executionRole,
        cacheMounts,
        cleanRoom,
        resourceLease,
        evalContinuation,
      } = e;
      const s1 = { jobId, runId, attemptId, laneId: e.laneId ?? a?.laneId, deviceIds, kind };
      const spec = {
        ...s1,
        deadlineAt,
        ...(goalId ? { goalId } : {}),
        ...(goalIds?.length ? { goalIds: [...goalIds] } : {}),
        rejudgeOf,
        ...(executionRole !== undefined ? { executionRole } : {}),
        ...(cacheMounts !== undefined ? { cacheMounts } : {}),
        ...(cleanRoom !== undefined ? { cleanRoom } : {}),
        ...(resourceLease !== undefined ? { resourceLease } : {}),
        ...(evalContinuation !== undefined ? { evalContinuation } : {}),
      };
      const activeJobs = m.activeJobs.includes(jobId) ? m.activeJobs : [...m.activeJobs, jobId];
      const rUpd =
        rejudgeOf !== undefined && run.pendingRejudges.includes(rejudgeOf)
          ? { ...run, pendingRejudges: run.pendingRejudges.filter((id) => id !== rejudgeOf) }
          : undefined;
      const p = {
        ...(rUpd ? { r: rUpd } : {}),
        m: { ...m, activeJobs },
        j: { ...spec, machineId, status: "running" as const, dispatchedAt: now },
      };
      const extra: Effect[] = [
        { kind: "dispatch_job", machineId, job: { ...spec, commitRef: a?.commitRef } },
      ];
      return fin("job", { p, extra });
    }
    case "job.finished": {
      const j = s.jobs[e.jobId];
      if (!j || j.status === "finished" || j.machineId !== e.machineId) return noop(s);
      const jr = s.runs[j.runId];
      const m = s.machines[j.machineId];
      if (!jr || !m) return noop(s);
      const { outcome, errorHash, metrics, artifactsDigest } = e;
      const error = S.sanitizeJobError(e.error);
      const f1 = {
        ...j,
        status: "finished" as const,
        finishedAt: now,
        outcome,
        errorHash,
        ...(error !== undefined ? { error } : {}),
        ...(e.runtimeImageDigest !== undefined ? { runtimeImageDigest: e.runtimeImageDigest } : {}),
        ...(e.runtimeCacheHit !== undefined ? { runtimeCacheHit: e.runtimeCacheHit } : {}),
        ...(e.stepResults !== undefined ? { stepResults: e.stepResults } : {}),
        ...(e.uploadedArtifacts !== undefined ? { uploadedArtifacts: e.uploadedArtifacts } : {}),
        ...(e.artifactWarnings !== undefined ? { artifactWarnings: e.artifactWarnings } : {}),
      };
      const done: S.JobState = { ...f1, metrics, artifactsDigest };
      const cleaned = { ...m, activeJobs: m.activeJobs.filter((id) => id !== e.jobId) };
      const b = B.evaluateJobOutcomeBreakers(ctx, { run: jr, m: cleaned, job: done, ev: e });
      let nextRun =
        !S.isTerminalRun(jr) && e.runtimeImageDigest !== undefined
          ? { ...b.run, latestRuntimeImageDigest: e.runtimeImageDigest }
          : b.run;
      const att = j.attemptId ? s.attempts[j.attemptId] : undefined;
      const abortedAtt = abortSubmittedAttempt(s.attempts, done, outcome, error);
      if (abortedAtt && nextRun.pendingAudits[abortedAtt.attemptId] !== undefined) {
        const { [abortedAtt.attemptId]: _dropAudit, ...pendingAudits } = nextRun.pendingAudits;
        nextRun = { ...nextRun, pendingAudits };
      }
      const baseAtt = abortedAtt ?? (att && att.runId === jr.runId ? att : undefined);
      const nextAtt =
        baseAtt && e.runtimeImageDigest !== undefined
          ? {
              ...baseAtt,
              runtimeImageDigest: e.runtimeImageDigest,
              ...(e.runtimeCacheHit !== undefined ? { runtimeCacheHit: e.runtimeCacheHit } : {}),
            }
          : abortedAtt;
      const synEvents = [...b.syntheticEvents];
      let nextIdeas = s.ideas;
      if (abortedAtt?.ideaId && !replayingPersisted) {
        const linked = s.ideas[abortedAtt.ideaId];
        if (
          linked &&
          linked.runId === jr.runId &&
          linked.status === "claimed" &&
          (abortedAtt.ideaClaimToken === undefined ||
            linked.claimToken === abortedAtt.ideaClaimToken)
        ) {
          const isInfra = outcome === "crash_infra" || outcome === "cancelled";
          const relSeq = ctx.nextSeq();
          synEvents.push({
            seq: relSeq,
            runId: jr.runId,
            event: {
              type: "idea.released",
              runId: jr.runId,
              ideaId: linked.ideaId,
              ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
              reason: "attempt_aborted",
              infra: isInfra,
            },
          });
          nextIdeas = applyIdeaReleasedMap(s.ideas, linked, now, "attempt_aborted", isInfra);
          nextRun = clearLaneActiveIdea(nextRun, linked);
        }
      }
      const p: S.StatePatch = {
        r: nextRun,
        m: b.machine,
        j: done,
        ...(nextAtt ? { a: nextAtt } : {}),
        ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}),
      };
      return fin("job", {
        p,
        rid: jr.runId,
        extra: b.effects,
        syn: b.syntheticNeeds,
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "attempt.submitted": {
      if (!run || S.isTerminalRun(run) || s.attempts[e.attemptId]) return noop(s);
      const { runId, laneId, attemptId, parentId, commitRef, summary, model } = e;
      const base = { attemptId, runId, laneId, parentId, commitRef, summary };
      const mOpt = model ? { model } : {};
      const aUsage = e.usage ? S.addUsage(undefined, e.usage) : undefined;
      const uOpt = aUsage ? { usage: aUsage } : {};
      const campaignRevision = e.campaignRevision ?? run.campaignRevision;
      const judgeEpoch = e.judgeEpoch ?? run.judgeEpoch;
      const frontierGeneration = e.frontierGeneration ?? run.frontierGeneration ?? 0;
      const a: S.AttemptState = {
        ...base,
        ...mOpt,
        ...uOpt,
        ...(e.baseCommitRef !== undefined ? { baseCommitRef: e.baseCommitRef } : {}),
        ...(e.changedFiles !== undefined ? { changedFiles: [...e.changedFiles] } : {}),
        ...(e.ideaId !== undefined ? { ideaId: e.ideaId } : {}),
        ...(e.ideaClaimToken !== undefined ? { ideaClaimToken: e.ideaClaimToken } : {}),
        ...(e.targetGoalIds !== undefined ? { targetGoalIds: [...e.targetGoalIds] } : {}),
        frontierGeneration,
        ...(campaignRevision !== undefined ? { campaignRevision } : {}),
        ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
        status: "submitted",
        submittedAt: now,
        verdicts: [],
        rejudges: [],
      };
      const laneRest = stripLaneWipFields(S.ensureLane(run, laneId));
      const nextWorkingPhase: T.LaneWorkingPhase =
        run.config.parallelism?.laneSubmitPolicy === "async_continue" ? "idle" : "awaiting_verdict";
      const lane: S.LaneState = {
        ...laneRest,
        lastAttemptId: attemptId,
        workingPhase: nextWorkingPhase,
        noSubmitTurns: 0,
        identicalPreviewErrorStreak: 0,
      };
      const runUsage = aUsage ? S.addUsage(run.usage, aUsage) : run.usage;
      const attEpoch = judgeEpoch ?? run.judgeEpoch ?? 1;
      const attStartup: T.RunStartupState | undefined =
        run.startup && run.startup.stage !== "ready" && attEpoch >= run.startup.epoch
          ? {
              stage: "ready",
              epoch: Math.max(run.startup.epoch, attEpoch),
              startedAt: run.startup.startedAt,
              updatedAt: now,
            }
          : run.startup;
      const r: S.RunState = {
        ...run,
        ...(attStartup !== undefined ? { startup: attStartup } : {}),
        lanes: S.put(run.lanes, laneId, lane),
        ...(runUsage ? { usage: runUsage } : {}),
      };
      return fin("attempt", { p: { r, a } });
    }
    case "attempt.aborted": {
      if (!run) return noop(s);
      const a = s.attempts[e.attemptId];
      if (!a || a.runId !== e.runId || a.status !== "submitted") return noop(s);
      const detail = S.sanitizeJobError(e.reason, 160) ?? "aborted";
      const abortedReason = e.outcome ? `${e.outcome}: ${detail}` : detail;
      const nextAtt: S.AttemptState = {
        ...a,
        status: "aborted",
        abortedReason,
        pendingNeedId: undefined,
      };
      let r: S.RunState | undefined;
      if (run.pendingAudits[e.attemptId] !== undefined) {
        const { [e.attemptId]: _dropAudit, ...pendingAudits } = run.pendingAudits;
        r = { ...run, pendingAudits };
      }
      const attLane = (r ?? run).lanes[a.laneId];
      if (attLane?.workingPhase === "awaiting_verdict" && attLane.lastAttemptId === e.attemptId) {
        const curR = r ?? run;
        r = {
          ...curR,
          lanes: S.put(curR.lanes, a.laneId, { ...attLane, workingPhase: "idle" }),
        };
      }
      const synEvents: B.SyntheticEvent[] = [];
      let nextIdeas = s.ideas;
      if (a.ideaId && !replayingPersisted) {
        const linked = s.ideas[a.ideaId];
        if (
          linked &&
          linked.runId === e.runId &&
          linked.status === "claimed" &&
          (a.ideaClaimToken === undefined || linked.claimToken === a.ideaClaimToken)
        ) {
          const isInfra = e.outcome === "crash_infra" || e.outcome === "cancelled";
          const relSeq = ctx.nextSeq();
          synEvents.push({
            seq: relSeq,
            runId: e.runId,
            event: {
              type: "idea.released",
              runId: e.runId,
              ideaId: linked.ideaId,
              ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
              reason: "attempt_aborted",
              infra: isInfra,
            },
          });
          nextIdeas = applyIdeaReleasedMap(s.ideas, linked, now, "attempt_aborted", isInfra);
          const curR = r ?? run;
          const clearedR = clearLaneActiveIdea(curR, linked);
          if (clearedR !== curR) r = clearedR;
        }
      }
      return fin("attempt", {
        p: { a: nextAtt, r, ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}) },
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "attempt.judged": {
      if (!run) return noop(s);
      const tid = e.rejudgeOf && s.attempts[e.rejudgeOf] ? e.rejudgeOf : e.attemptId;
      const target = s.attempts[tid];
      if (!target || target.runId !== e.runId) return noop(s);
      // Late attempt.judged MUST no-op on terminal attempts (including "aborted") unless rejudging.
      if (S.isTerminalAttemptStatus(target.status) && !e.rejudgeOf) return noop(s);
      const {
        verdict,
        judgePlugin,
        judgeVersion,
        rejudgeOf,
        judgeDigest,
        runtimeImageDigest,
        runtimeCacheHit,
      } = e;
      const campaignRevision =
        e.campaignRevision ?? target.campaignRevision ?? run.campaignRevision;
      const judgeEpoch =
        e.judgeEpoch ??
        (rejudgeOf !== undefined ? run.judgeEpoch : (target.judgeEpoch ?? run.judgeEpoch));
      const rec: T.JudgedVerdictRecord = {
        verdict,
        judgePlugin,
        judgeVersion,
        judgedAt: now,
        rejudgeOf,
        ...(campaignRevision !== undefined ? { campaignRevision } : {}),
        ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
        ...(judgeDigest !== undefined ? { judgeDigest } : {}),
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeCacheHit !== undefined ? { runtimeCacheHit } : {}),
      };
      const judgedAtt = B.applyJudgedVerdict(target, rec, rejudgeOf !== undefined);
      const a: S.AttemptState = {
        ...judgedAtt,
        ...(runtimeImageDigest !== undefined ? { runtimeImageDigest } : {}),
        ...(runtimeImageDigest !== undefined && runtimeCacheHit !== undefined
          ? { runtimeCacheHit }
          : {}),
        ...(e.changedFiles !== undefined ? { changedFiles: [...e.changedFiles] } : {}),
      };
      let r: S.RunState = {
        ...run,
        pendingRejudges: run.pendingRejudges.filter((x) => x !== tid),
        ...(runtimeImageDigest !== undefined
          ? { latestRuntimeImageDigest: runtimeImageDigest }
          : {}),
      };
      const extra: Effect[] = [];
      const synNeeds: B.SyntheticNeed[] = [];
      const synEvents: B.SyntheticEvent[] = [];
      const o = verdict.outcome;
      const cand = o === "improve" || (run.mode === "goal" && o === "pass");
      if (cand) {
        r = B.pushAdvisor(r, { role: "auditor", reason: "candidate_audit", now, tid }, extra);
      } else if (o === "regress") {
        r = B.pushTeacherTrigger(
          ctx,
          r,
          { reason: "attempt_regressed", targetId: tid },
          extra,
          synEvents,
        );
      }
      const awaitingAudit = r.pendingAudits[tid] !== undefined;
      const goalJobStepResults =
        r.mode === "goal" && rejudgeOf === undefined
          ? GF.findGoalAttemptStepResults(s, r.runId, tid)
          : undefined;
      if (
        r.mode === "goal" &&
        !S.isTerminalRun(r) &&
        rejudgeOf === undefined &&
        !awaitingAudit &&
        (judgeEpoch ?? 1) === (r.judgeEpoch ?? 1)
      ) {
        const goalOut = GF.evaluateGoalJudgedOnRun(r, a, verdict, goalJobStepResults);
        r = goalOut.run;
        if (goalOut.rolledBack && !replayingPersisted) {
          r = B.pushTeacherTrigger(
            ctx,
            r,
            { reason: "goal_stalled", targetId: a.laneId },
            extra,
            synEvents,
          );
        }
        if (!replayingPersisted) {
          const rawGoalStall = r.config.goalStallLimit;
          const goalStallLimit =
            rawGoalStall !== undefined &&
            Number.isFinite(rawGoalStall) &&
            Math.trunc(rawGoalStall) >= 1
              ? Math.trunc(rawGoalStall)
              : undefined;
          if (
            goalStallLimit !== undefined &&
            goalOut.laneNoProgressStreak >= goalStallLimit &&
            !S.hasOpenNeed(s, r.runId, "goal_stalled", { laneId: a.laneId })
          ) {
            synNeeds.push(
              B.createSyntheticNeed(
                {
                  runId: r.runId,
                  kind: "goal_stalled",
                  scope: { laneId: a.laneId },
                  summary: `Lane ${a.laneId} stalled after ${goalOut.laneNoProgressStreak} Goal attempts with no frontier progress`,
                },
                ctx.nextSeq(),
                now,
              ),
            );
          }
        }
      }
      if (
        r.mode === "hill_climb" &&
        !S.isTerminalRun(r) &&
        rejudgeOf === undefined &&
        (judgeEpoch ?? 1) === (r.judgeEpoch ?? 1) &&
        o !== "improve"
      ) {
        r = { ...r, consecutiveFailedAttempts: (r.consecutiveFailedAttempts ?? 0) + 1 };
      }
      if (rejudgeOf === undefined) {
        const judgedLane = r.lanes[a.laneId];
        if (judgedLane?.workingPhase === "awaiting_verdict" && judgedLane.lastAttemptId === tid) {
          r = {
            ...r,
            lanes: S.put(r.lanes, a.laneId, { ...judgedLane, workingPhase: "idle" }),
          };
        }
      }
      let nextIdeas = s.ideas;
      if (r.mode === "goal" && !awaitingAudit && rejudgeOf === undefined) {
        nextIdeas = GF.autoSupersedeMetGoalIdeas(nextIdeas, r, verdict, now);
      }
      if (rejudgeOf === undefined && target.ideaId && !replayingPersisted) {
        const linked = nextIdeas[target.ideaId];
        if (linked && linked.runId === e.runId && !I.isTerminalIdeaStatus(linked.status)) {
          let shouldCompleteIdea = true;
          if (
            r.mode === "goal" &&
            verdict.outcome !== "pass" &&
            linked.payload.mode === "goal" &&
            linked.payload.targetGoalIds !== undefined &&
            linked.payload.targetGoalIds.length > 0
          ) {
            const progress = GF.extractGoalProgressVector(verdict, goalJobStepResults);
            const metSet = new Set<string>([...progress.metGoalIds, ...(r.frontierMetMask ?? [])]);
            shouldCompleteIdea = linked.payload.targetGoalIds.every((gid) => metSet.has(gid));
          }
          if (shouldCompleteIdea) {
            const compSeq = ctx.nextSeq();
            synEvents.push({
              seq: compSeq,
              runId: e.runId,
              event: {
                type: "idea.completed",
                runId: e.runId,
                ideaId: linked.ideaId,
                attemptId: tid,
                ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
                outcome: verdict.outcome,
              },
            });
            nextIdeas = applyIdeaCompletedMap(nextIdeas, linked, now, tid, verdict.outcome);
            r = clearLaneActiveIdea(r, linked);
          }
        }
      }
      return fin("attempt", {
        p: { r, a, ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}) },
        extra,
        ...(synNeeds.length ? { syn: synNeeds } : {}),
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "attempt.rejudge_requested": {
      const a = s.attempts[e.attemptId];
      if (!run || !a || a.runId !== e.runId || !a.commitRef) return noop(s);
      if (replayingPersisted) {
        const q = run.pendingRejudges;
        const pendingRejudges = q.includes(a.attemptId) ? q : [...q, a.attemptId];
        return fin("attempt", { p: { r: { ...run, pendingRejudges } } });
      }
      const res = B.scheduleRejudgeJob(ctx, { run, a, reason: e.reason });
      const p = { r: res.run, m: res.machine, j: res.job };
      return fin("attempt", {
        p,
        extra: res.effect ? [res.effect] : [],
        synJobs: res.syntheticJob ? [res.syntheticJob] : undefined,
      });
    }
    case "attempt.promoted": {
      const a = s.attempts[e.attemptId];
      if (!run || !a || a.runId !== e.runId) return noop(s);
      const curEpoch = run.judgeEpoch ?? 1;
      const canPromoteStatus =
        a.status === "judged" ||
        (a.status === "promoted" &&
          run.championAttemptId !== e.attemptId &&
          a.rejudges.some((rj) => rj.judgeEpoch === curEpoch));
      const bad =
        !replayingPersisted &&
        (S.isTerminalRun(run) ||
          !canPromoteStatus ||
          (run.mode === "goal" && run.championAttemptId !== undefined) ||
          a.verdicts.length === 0 ||
          a.pendingNeedId !== undefined ||
          run.pendingAudits[e.attemptId] !== undefined);
      if (bad) return noop(s);
      const effectiveEpoch = a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1;
      if (!replayingPersisted && effectiveEpoch !== curEpoch) return noop(s);
      const { [e.attemptId]: _drop, ...pendingAudits } = run.pendingAudits;
      const { workerBaselines: _clearWorkerBaselines, ...runRest } = run;
      const { runId, attemptId, commitRef, metricDelta } = e;
      let r: S.RunState = {
        ...runRest,
        championAttemptId: attemptId,
        ...(run.mode === "hill_climb" ? { consecutiveFailedAttempts: 0 } : {}),
        pendingAudits,
      };
      const policy = r.config.gitPolicy;
      const extra: Effect[] = [];
      const synEvents: B.SyntheticEvent[] = [];
      if (policy.onChampion !== "none")
        extra.push({ kind: "sync_git", runId, attemptId, commitRef, policy });
      r = B.pushTeacherTrigger(
        ctx,
        r,
        { reason: "attempt_promoted", targetId: attemptId },
        extra,
        synEvents,
      );
      return fin("champion", {
        p: { r, a: { ...a, status: "promoted", metricDelta } },
        extra,
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "attempt.invalidated": {
      const a = s.attempts[e.attemptId];
      if (!run || !a || a.runId !== e.runId) return noop(s);
      const champ = run.championAttemptId === e.attemptId ? undefined : run.championAttemptId;
      const { [e.attemptId]: _dropAudit, ...pendingAudits } = run.pendingAudits;
      const inv: S.AttemptState = { ...a, pendingNeedId: undefined, status: "invalidated" };
      const baseRun: S.RunState = {
        ...run,
        championAttemptId: champ,
        pendingAudits,
        hasInvalidatedAttempt: true,
      };
      const nextRun = GF.recomputeGoalFrontierAfterInvalidation(s, baseRun, e.attemptId);
      return fin("attempt", {
        p: {
          r: nextRun,
          a: inv,
        },
      });
    }
    case "idea.enqueued": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const ideaId = e.ideaId?.trim() || `idea:${e.runId}:${pSeq}`;
      if (s.ideas[ideaId]) return noop(s);
      const dedupeKey = e.dedupeKey?.trim() || I.computeIdeaDedupeKey(run.mode, e.title, e.payload);
      const endorser = I.ideaEndorserKey(e.provenance);
      const effectivePriority: I.IdeaPriority =
        e.provenance.producerKind === "worker" && e.priority === "urgent" ? "high" : e.priority;

      // Dedupe against currently active (queued || claimed) ideas in this run
      let existing: I.IdeaState | undefined;
      for (const cur of Object.values(s.ideas)) {
        if (
          cur.runId === e.runId &&
          cur.dedupeKey === dedupeKey &&
          (cur.status === "queued" || cur.status === "claimed")
        ) {
          existing = cur;
          break;
        }
      }
      const claimLane = e.claimForLaneId?.trim() || undefined;
      const canSelfClaim = claimLane !== undefined && run.status === "running";
      if (existing) {
        const alreadyEndorsed = existing.endorsedBy.includes(endorser);
        const nextPriority = I.maxIdeaPriority(existing.priority, effectivePriority);
        const nextScore =
          e.score !== undefined
            ? existing.score !== undefined
              ? Math.max(existing.score, e.score)
              : e.score
            : existing.score;
        const canClaimExisting =
          canSelfClaim &&
          existing.status === "queued" &&
          (!existing.laneId || existing.laneId === claimLane);
        const alreadyClaimedBySelf =
          canSelfClaim &&
          existing.status === "claimed" &&
          existing.claimedByLaneId === claimLane &&
          run.lanes[claimLane]?.activeIdeaId !== existing.ideaId;
        if (
          alreadyEndorsed &&
          nextPriority === existing.priority &&
          nextScore === existing.score &&
          !canClaimExisting &&
          !alreadyClaimedBySelf
        ) {
          return noop(s);
        }
        const endorsedBy = alreadyEndorsed
          ? existing.endorsedBy
          : [...existing.endorsedBy, endorser];
        const leaseMs = e.leaseMs ?? S.resolveBreakerConfig(run.config).ideaLeaseMs;
        const merged: I.IdeaState = {
          ...existing,
          priority: nextPriority,
          ...(nextScore !== undefined ? { score: nextScore } : {}),
          ...(canClaimExisting && claimLane
            ? {
                status: "claimed" as const,
                claimedByLaneId: claimLane,
                claimToken: e.claimToken ?? pSeq,
                claimedAt: now,
                leaseUntil: now + leaseMs,
              }
            : {}),
          endorsedBy,
          endorsements: endorsedBy.length,
          updatedAt: now,
        };
        const nextRun =
          (canClaimExisting || alreadyClaimedBySelf) && claimLane
            ? setLaneActiveIdea(run, claimLane, existing.ideaId)
            : undefined;
        // Keep original event shape (do NOT overwrite e.ideaId with existing.ideaId)
        // so replay runs the exact same dedupe merge instead of hitting the exact-ideaId no-op guard.
        return fin("idea", { p: { i: merged, ...(nextRun ? { r: nextRun } : {}) } });
      }

      if (!replayingPersisted && !canSelfClaim) {
        let queuedCount = 0;
        for (const cur of Object.values(s.ideas)) {
          if (cur.runId === e.runId && cur.status === "queued") queuedCount += 1;
        }
        if (queuedCount >= I.MAX_QUEUED_IDEAS_PER_RUN) return noop(s);
      }

      const leaseMs = e.leaseMs ?? S.resolveBreakerConfig(run.config).ideaLeaseMs;
      const idea: I.IdeaState = {
        ideaId,
        runId: e.runId,
        title: e.title.trim().slice(0, I.MAX_IDEA_TITLE_CHARS),
        ...(e.body !== undefined ? { body: e.body.slice(0, I.MAX_IDEA_BODY_CHARS) } : {}),
        priority: effectivePriority,
        ...(e.score !== undefined ? { score: e.score } : {}),
        status: canSelfClaim ? "claimed" : "queued",
        ...(e.laneId !== undefined ? { laneId: e.laneId } : {}),
        ...(canSelfClaim && claimLane
          ? {
              claimedByLaneId: claimLane,
              claimToken: e.claimToken ?? pSeq,
              claimedAt: now,
              leaseUntil: now + leaseMs,
            }
          : {}),
        payload: e.payload,
        provenance: e.provenance,
        dedupeKey,
        endorsements: 1,
        endorsedBy: [endorser],
        enqueuedAt: now,
        updatedAt: now,
        releaseRetries: 0,
      };
      const nextRun =
        canSelfClaim && claimLane ? setLaneActiveIdea(run, claimLane, ideaId) : undefined;
      const storedEvent: PersistedDomainEvent = e.ideaId ? e : { ...e, ideaId };
      return fin("idea", { p: { i: idea, ...(nextRun ? { r: nextRun } : {}) }, storedEvent });
    }
    case "idea.updated": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prev = s.ideas[e.ideaId];
      if (!prev || prev.runId !== e.runId || prev.status !== "queued") return noop(s);
      const nextTitle =
        e.title !== undefined ? e.title.trim().slice(0, I.MAX_IDEA_TITLE_CHARS) : prev.title;
      const nextPayload = e.payload ?? prev.payload;
      const { body: _oldBody, score: _oldScore, laneId: _oldLane, ...rest } = prev;
      const nextBody =
        e.body === null
          ? undefined
          : e.body !== undefined
            ? e.body.slice(0, I.MAX_IDEA_BODY_CHARS)
            : prev.body;
      const nextScore = e.score === null ? undefined : e.score !== undefined ? e.score : prev.score;
      const nextLaneId =
        e.laneId === null ? undefined : e.laneId !== undefined ? e.laneId : prev.laneId;
      const nextIdea: I.IdeaState = {
        ...rest,
        title: nextTitle,
        ...(nextBody !== undefined ? { body: nextBody } : {}),
        priority: e.priority ?? prev.priority,
        ...(nextScore !== undefined ? { score: nextScore } : {}),
        ...(nextLaneId !== undefined ? { laneId: nextLaneId } : {}),
        payload: nextPayload,
        dedupeKey: I.computeIdeaDedupeKey(run.mode, nextTitle, nextPayload),
        updatedAt: now,
      };
      return fin("idea", { p: { i: nextIdea } });
    }
    case "idea.claimed": {
      if (run?.status !== "running") return noop(s);
      const target = e.ideaId
        ? (() => {
            const c = s.ideas[e.ideaId];
            return c &&
              c.runId === e.runId &&
              c.status === "queued" &&
              (!c.laneId || c.laneId === e.laneId)
              ? c
              : undefined;
          })()
        : I.selectNextIdea(s, e.runId, e.laneId, now);
      if (!target) return noop(s);
      const leaseMs = e.leaseMs ?? S.resolveBreakerConfig(run.config).ideaLeaseMs;
      const claimed: I.IdeaState = {
        ...target,
        status: "claimed",
        claimedByLaneId: e.laneId,
        claimToken: pSeq,
        claimedAt: now,
        leaseUntil: now + leaseMs,
        updatedAt: now,
      };
      const nextRun = setLaneActiveIdea(run, e.laneId, target.ideaId);
      const storedEvent: PersistedDomainEvent = e.ideaId ? e : { ...e, ideaId: target.ideaId };
      return fin("idea", { p: { i: claimed, r: nextRun }, storedEvent });
    }
    case "idea.renewed": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      const prev = s.ideas[e.ideaId];
      if (
        !prev ||
        prev.runId !== e.runId ||
        prev.status !== "claimed" ||
        prev.claimToken !== e.claimToken ||
        prev.claimedByLaneId !== e.laneId
      ) {
        return noop(s);
      }
      const leaseMs = e.leaseMs ?? S.resolveBreakerConfig(run.config).ideaLeaseMs;
      const renewed: I.IdeaState = {
        ...prev,
        leaseUntil: now + leaseMs,
        updatedAt: now,
      };
      return fin("idea", { p: { i: renewed } });
    }
    case "idea.released": {
      if (!run) return noop(s);
      const prev = s.ideas[e.ideaId];
      if (!prev || prev.runId !== e.runId || prev.status !== "claimed") return noop(s);
      if (e.claimToken !== undefined && prev.claimToken !== e.claimToken) return noop(s);
      const nextIdeas = applyIdeaReleasedMap(s.ideas, prev, now, e.reason, e.infra === true);
      const nextRun = clearLaneActiveIdea(run, prev);
      return fin("idea", { p: { ideas: nextIdeas, ...(nextRun !== run ? { r: nextRun } : {}) } });
    }
    case "idea.completed": {
      if (!run) return noop(s);
      const prev = s.ideas[e.ideaId];
      if (!prev || prev.runId !== e.runId || I.isTerminalIdeaStatus(prev.status)) return noop(s);
      if (
        e.claimToken !== undefined &&
        prev.claimToken !== undefined &&
        prev.claimToken !== e.claimToken
      ) {
        return noop(s);
      }
      const nextIdeas = applyIdeaCompletedMap(s.ideas, prev, now, e.attemptId, e.outcome);
      const nextRun = clearLaneActiveIdea(run, prev);
      return fin("idea", { p: { ideas: nextIdeas, ...(nextRun !== run ? { r: nextRun } : {}) } });
    }
    case "idea.dismissed": {
      if (!run) return noop(s);
      const prev = s.ideas[e.ideaId];
      if (!prev || prev.runId !== e.runId || I.isTerminalIdeaStatus(prev.status)) return noop(s);
      const {
        claimedByLaneId: _cl,
        claimToken: _ct,
        claimedAt: _ca,
        leaseUntil: _lu,
        ...rest
      } = prev;
      const dismissed: I.IdeaState = {
        ...rest,
        status: e.supersededByIdeaId ? "superseded" : "dismissed",
        dismissedReason: e.reason,
        ...(e.supersededByIdeaId !== undefined ? { supersededByIdeaId: e.supersededByIdeaId } : {}),
        dismissedAt: now,
        updatedAt: now,
      };
      const nextIdeas = I.pruneTerminalIdeas(S.put(s.ideas, prev.ideaId, dismissed), e.runId);
      const nextRun = clearLaneActiveIdea(run, prev);
      return fin("idea", { p: { ideas: nextIdeas, ...(nextRun !== run ? { r: nextRun } : {}) } });
    }
    case "teacher.triggered": {
      if (run?.status !== "running" || run.advisorsPaused) return noop(s);
      const mergedRequests = S.mergePendingResearchRequests(
        run.researchRequests,
        e.researchRequests,
      );
      const leaseActive = run.teacherRun !== undefined && now < run.teacherRun.leaseUntil;
      if (e.queueOnly === true || leaseActive) {
        if (!e.researchRequests?.length) return noop(s);
        const nextRun: S.RunState = {
          ...run,
          ...(mergedRequests.length ? { researchRequests: mergedRequests } : {}),
        };
        return fin("advisor", { p: { r: nextRun } });
      }
      const focusTopic = e.focusTopic?.trim() || undefined;
      const consumedIds = mergedRequests.length
        ? mergedRequests.map((reqItem) => reqItem.requestId)
        : undefined;
      const teacherRun: T.TeacherRunLease = {
        token: e.token,
        startedAt: now,
        leaseUntil: e.leaseUntil,
        reason: e.reason,
        ...(focusTopic ? { focusTopic } : {}),
        ...(consumedIds ? { consumedResearchRequestIds: consumedIds } : {}),
      };
      let nextHypothesesForTeacher = run.hypotheses;
      if (
        e.reason === "research_oscillation" &&
        e.targetId !== undefined &&
        run.hypotheses[e.targetId]
      ) {
        const targetHyp = run.hypotheses[e.targetId];
        if (targetHyp) {
          nextHypothesesForTeacher = S.put(run.hypotheses, e.targetId, {
            ...targetHyp,
            oscillationTeacherCycles: (targetHyp.oscillationTeacherCycles ?? 0) + 1,
            lastOscillationTeacherRound: targetHyp.history.length,
          });
        }
      }
      const nextRun: S.RunState = {
        ...run,
        teacherRun,
        teacherLastStartedAt: now,
        advisorLastAt: { ...run.advisorLastAt, teacher: now },
        ...(nextHypothesesForTeacher !== run.hypotheses
          ? { hypotheses: nextHypothesesForTeacher }
          : {}),
        ...(mergedRequests.length ? { researchRequests: mergedRequests } : {}),
      };
      const extra: Effect[] = replayingPersisted
        ? []
        : [
            {
              kind: "trigger_advisor",
              runId: e.runId,
              role: "teacher",
              ...(e.targetId !== undefined ? { targetId: e.targetId } : {}),
              reason: e.reason,
              deadlineAt: e.leaseUntil,
              ...(focusTopic ? { focusTopic } : {}),
              ...(mergedRequests.length ? { researchRequests: mergedRequests } : {}),
            },
          ];
      return fin("advisor", { p: { r: nextRun }, extra });
    }
    case "teacher.timed_out": {
      if (!run?.teacherRun || run.teacherRun.token !== e.token) return noop(s);
      const { teacherRun: _dropTr, ...restRun } = run;
      return fin("advisor", { p: { r: restRun } });
    }
    case "planner.epoch_completed":
      // Retired role (REQ-094): retain replay no-op advancing seq/lastNow for historical logs.
      return { state: { ...s, seq: pSeq, lastNow: Math.max(s.lastNow, now) }, effects: [] };
    case "research.round_recorded": {
      if (!run) return noop(s);
      const res = B.evaluateResearchRound(ctx, run, e);
      const synEvents = [...(res.syntheticEvents ?? [])];
      let nextRun = res.run;
      let nextIdeas = s.ideas;
      if (e.ideaId && !replayingPersisted) {
        const linked = s.ideas[e.ideaId];
        if (linked && linked.runId === e.runId && !I.isTerminalIdeaStatus(linked.status)) {
          const compSeq = ctx.nextSeq();
          synEvents.push({
            seq: compSeq,
            runId: e.runId,
            event: {
              type: "idea.completed",
              runId: e.runId,
              ideaId: linked.ideaId,
              ...(linked.claimToken !== undefined ? { claimToken: linked.claimToken } : {}),
              outcome: e.decision,
            },
          });
          nextIdeas = applyIdeaCompletedMap(s.ideas, linked, now, undefined, e.decision);
          nextRun = clearLaneActiveIdea(nextRun, linked);
        }
      }
      return fin("research", {
        p: { r: nextRun, ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}) },
        extra: res.effects,
        syn: res.syntheticNeeds,
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "research.question_proposed": {
      if (!run || S.isTerminalRun(run) || run.mode !== "research") return noop(s);
      const q = e.question;
      if (run.researchQuestions?.some((existing) => existing.id === q.id)) return noop(s);
      if (S.hasOpenNeed(s, e.runId, "research_question_proposal", { questionId: q.id })) {
        return noop(s);
      }
      const synNeeds: B.SyntheticNeed[] = [];
      if (!replayingPersisted) {
        const needSeq = ctx.nextSeq();
        const needId = e.needId ?? `need:${e.runId}:research_question_proposal:${needSeq}`;
        const summary = e.summary ?? `Proposed research question (${q.id}): ${q.text}`;
        const scope: T.NeedScope = { questionId: q.id };
        const need: S.NeedState = {
          needId,
          runId: e.runId,
          kind: "research_question_proposal",
          scope,
          summary,
          status: "open",
          openedAt: now,
          questionProposal: { ...q, grade: q.grade ?? "unanswered" },
        };
        synNeeds.push({
          seq: needSeq,
          need,
          event: {
            type: "need.opened",
            needId,
            runId: e.runId,
            kind: "research_question_proposal",
            scope,
            summary,
            questionProposal: need.questionProposal,
          },
        });
      }
      return fin("research", { ...(synNeeds.length ? { syn: synNeeds } : {}) });
    }
    case "research.grade_updated": {
      if (!run || S.isTerminalRun(run) || run.mode !== "research") return noop(s);
      const prevQuestions = run.researchQuestions ?? [];
      let found = false;
      let targetGrade: T.AnswerGrade = run.researchTargetGrade ?? "solid";
      let gradeImproved = false;
      const nextQuestions = prevQuestions.map((q) => {
        if (q.id !== e.questionId) return q;
        found = true;
        targetGrade = q.targetGrade ?? targetGrade;
        if (ANSWER_GRADE_RANK[e.grade] > ANSWER_GRADE_RANK[q.grade ?? "unanswered"]) {
          gradeImproved = true;
        }
        return { ...q, grade: e.grade };
      });
      const prevHyp = run.hypotheses[e.questionId];
      if (!found && !prevHyp) return noop(s);
      const meetsTarget = ANSWER_GRADE_RANK[e.grade] >= ANSWER_GRADE_RANK[targetGrade];
      const nextHypStatus: S.HypothesisStatus = meetsTarget
        ? "settled"
        : prevHyp?.status === "stalled"
          ? "stalled"
          : "active";
      const nextHyps =
        prevHyp !== undefined
          ? S.put(
              run.hypotheses,
              e.questionId,
              gradeImproved || meetsTarget
                ? (() => {
                    const {
                      oscillationTeacherCycles: _dc,
                      lastOscillationTeacherRound: _dr,
                      ...hRest
                    } = prevHyp;
                    return { ...hRest, status: nextHypStatus };
                  })()
                : {
                    ...prevHyp,
                    status: nextHypStatus,
                  },
            )
          : run.hypotheses;
      const nextClock = run.researchProgressClock
        ? {
            ...run.researchProgressClock,
            lastProgressAt:
              gradeImproved || !found ? now : run.researchProgressClock.lastProgressAt,
          }
        : undefined;
      const nextRun: S.RunState = {
        ...run,
        ...(found ? { researchQuestions: nextQuestions } : {}),
        ...(nextHyps !== run.hypotheses ? { hypotheses: nextHyps } : {}),
        ...(nextClock ? { researchProgressClock: nextClock } : {}),
      };
      let draft = S.mergeState(s, { r: nextRun });
      if (meetsTarget) {
        draft = autoResolveNeeds(
          draft,
          e.runId,
          (n) => n.kind === "research_oscillation" && n.scope.hypothesisId === e.questionId,
          SYSTEM_ACTOR,
          now,
          "dismiss",
        );
      }
      return fin("research", { draft });
    }
    case "research.wrap_up_requested": {
      if (!run || S.isTerminalRun(run) || run.mode !== "research") return noop(s);
      const baseClock = run.researchProgressClock ?? {
        activeElapsedMs: e.activeElapsedMs,
        ...(run.status === "running" ? { lastResumedAt: now } : {}),
        lastProgressAt: now,
      };
      const wrapUpRequestedAt = baseClock.wrapUpRequestedAt ?? now;
      const wrapUpReason = baseClock.wrapUpReason ?? e.reason;
      const wrapUpMode: T.ResearchWrapUpMode | undefined =
        e.mode === "immediate" || baseClock.wrapUpMode === "immediate"
          ? "immediate"
          : (e.mode ?? baseClock.wrapUpMode);
      const nextRun: S.RunState = {
        ...run,
        researchProgressClock: {
          ...baseClock,
          activeElapsedMs: Math.max(baseClock.activeElapsedMs, e.activeElapsedMs),
          ...(baseClock.lastResumedAt !== undefined ? { lastResumedAt: now } : {}),
          wrapUpRequestedAt,
          wrapUpReason,
          ...(wrapUpMode !== undefined ? { wrapUpMode } : {}),
        },
      };
      return fin("research", { p: { r: nextRun } });
    }
    case "advisor.completed": {
      if (!run) return noop(s);
      const cur = run.activeDirectives;
      let dirs = cur;
      if (e.role === "auditor") {
        // B8 (REQ-199): Auditor observes hidden judge excerpts alongside untrusted diffs;
        // ignore incoming directives so Auditor feedback never leaks via activeDirectives.
      } else if (e.role === "teacher") {
        if (e.directives !== undefined) {
          dirs = S.mergeDirectives(cur, e.directives, "teacher", now, {
            replaceRoles: ["teacher"],
          });
        }
      } else {
        const researchLaneScope =
          run.mode === "research" && e.targetId?.trim() ? e.targetId.trim() : undefined;
        const targetLane =
          (e.targetId ? s.attempts[e.targetId]?.laneId : undefined) ??
          (e.targetId && run.lanes[e.targetId] && S.isConfiguredWorkerLaneId(run, e.targetId)
            ? e.targetId
            : undefined);
        const defaultScopeLane =
          researchLaneScope ?? (e.role === "reviewer" ? targetLane : undefined);
        const incoming = e.directives ?? [];
        const hasStructuredClear = e.directives !== undefined || e.finding?.kind === "clean";
        if (incoming.length > 0 || hasStructuredClear) {
          const scopes = new Set<string | undefined>();
          if (defaultScopeLane) {
            scopes.add(defaultScopeLane);
            for (const d of incoming) scopes.add(d.laneId?.trim() || defaultScopeLane);
          } else if (incoming.length > 0) {
            for (const d of incoming) scopes.add(d.laneId?.trim() || undefined);
          } else {
            if (targetLane) scopes.add(targetLane);
            scopes.add(undefined);
          }
          dirs = S.mergeDirectives(cur, incoming, e.role, now, {
            replaceRoles: [e.role],
            replaceLaneScopes: [...scopes],
            ...(defaultScopeLane ? { defaultLaneId: defaultScopeLane } : {}),
          });
        }
      }
      const withDir = dirs !== cur ? { ...run, activeDirectives: dirs } : run;
      const clearedTeacher =
        e.role === "teacher"
          ? (() => {
              const consumedIds = withDir.teacherRun?.consumedResearchRequestIds
                ? new Set(withDir.teacherRun.consumedResearchRequestIds)
                : null;
              const { teacherRun: _dropTr, researchRequests: prevReqs, ...rest } = withDir;
              const remainingReqs =
                prevReqs?.length && consumedIds
                  ? prevReqs.filter((req) => !consumedIds.has(req.requestId))
                  : prevReqs?.length && withDir.teacherRun === undefined
                    ? prevReqs
                    : [];
              return {
                ...rest,
                teacherLastCompletedAt: now,
                ...(remainingReqs.length > 0 ? { researchRequests: remainingReqs } : {}),
              };
            })()
          : withDir;
      const wasPendingAudit = Boolean(
        e.role === "auditor" && e.targetId && clearedTeacher.pendingAudits[e.targetId],
      );
      const aud = B.evaluateAuditFinding(ctx, clearedTeacher, e);
      const syn = replayingPersisted ? [] : aud.syntheticNeed ? [aud.syntheticNeed] : [];
      let nextRun = replayingPersisted ? (aud.replayRun ?? aud.run) : aud.run;
      let nextIdeas = s.ideas;
      if (
        e.role === "auditor" &&
        e.targetId &&
        wasPendingAudit &&
        !aud.syntheticNeed &&
        !suppressLowDefectFrontierAdvance &&
        nextRun.mode === "goal" &&
        !S.isTerminalRun(nextRun)
      ) {
        const att = s.attempts[e.targetId];
        if (GF.isGoalFrontierEligibleAttempt(nextRun, att) && att.verdict) {
          nextRun = GF.evaluateGoalJudgedOnRun(
            nextRun,
            att,
            att.verdict,
            GF.findGoalAttemptStepResults(s, nextRun.runId, att.attemptId),
          ).run;
          nextIdeas = GF.autoSupersedeMetGoalIdeas(nextIdeas, nextRun, att.verdict, now);
        }
      }
      return fin("advisor", {
        p: {
          r: nextRun,
          a: replayingPersisted ? undefined : aud.attempt,
          ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}),
        },
        syn,
      });
    }
    case "advisor.failed": {
      if (!run) return noop(s);
      if (e.role === "teacher" && run.teacherRun !== undefined) {
        const { teacherRun: _dropTr, ...rest } = run;
        return fin("advisor", { p: { r: rest } });
      }
      return fin("advisor");
    }
    case "audit.timed_out": {
      if (!run) return noop(s);
      let r: S.RunState | undefined;
      let nextIdeas = s.ideas;
      if (run.pendingAudits[e.attemptId]) {
        const { [e.attemptId]: _drop, ...pendingAudits } = run.pendingAudits;
        r = { ...run, pendingAudits };
      }
      if (e.action === "proceed" && r && r.mode === "goal" && !S.isTerminalRun(r)) {
        const att = s.attempts[e.attemptId];
        if (GF.isGoalFrontierEligibleAttempt(r, att) && att.verdict) {
          r = GF.evaluateGoalJudgedOnRun(
            r,
            att,
            att.verdict,
            GF.findGoalAttemptStepResults(s, r.runId, att.attemptId),
          ).run;
          nextIdeas = GF.autoSupersedeMetGoalIdeas(nextIdeas, r, att.verdict, now);
        }
      }
      return fin("audit", { p: { r, ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}) } });
    }
    case "need.opened": {
      if (!run || s.needs[e.needId]) return noop(s);
      const {
        needId,
        runId,
        kind,
        scope,
        summary,
        deadlineAt,
        advisory,
        questionProposal,
        blocker,
      } = e;
      const matchingOpenWorkerBlocked =
        kind === "worker_blocked"
          ? Object.values(s.needs).filter(
              (n) =>
                n.status === "open" &&
                n.runId === runId &&
                n.kind === "worker_blocked" &&
                S.sameScope(n.scope, scope),
            )
          : [];
      if (kind === "worker_blocked") {
        if (advisory === true && matchingOpenWorkerBlocked.length > 0) {
          return noop(s);
        }
        if (advisory !== true && matchingOpenWorkerBlocked.some((n) => n.advisory !== true)) {
          return noop(s);
        }
      }
      const base = {
        needId,
        runId,
        kind,
        scope,
        summary,
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
        ...(advisory !== undefined ? { advisory } : {}),
        ...(questionProposal !== undefined ? { questionProposal } : {}),
        ...(blocker !== undefined ? { blocker } : {}),
      };
      const aid = scope.attemptId;
      const hold = kind === "audit_hold" || kind === "audit_timeout" || kind === "approval";
      const t = aid && hold ? s.attempts[aid] : undefined;
      if (
        hold &&
        (S.isTerminalRun(run) || (t && t.runId === runId && S.isTerminalAttemptStatus(t.status)))
      ) {
        return noop(s);
      }
      const a =
        t && t.runId === runId
          ? { ...t, status: "held" as const, pendingNeedId: needId }
          : undefined;
      let r: S.RunState | undefined;
      if (kind === "audit_timeout" && aid && run.pendingAudits[aid]) {
        const { [aid]: _drop, ...pendingAudits } = run.pendingAudits;
        r = { ...run, pendingAudits };
      }
      if (kind === "audit_hold" || kind === "audit_timeout") {
        const lid = scope.laneId ?? (t && t.runId === runId ? t.laneId : undefined);
        if (lid) {
          const curR = r ?? run;
          r = {
            ...curR,
            lanes: S.put(curR.lanes, lid, {
              ...S.ensureLane(curR, lid),
              status: "paused",
              pauseReason: kind,
            }),
          };
        }
      }
      if (kind === "build_loop" && scope.laneId && !S.isTerminalRun(run)) {
        const curR = r ?? run;
        const curL = S.ensureLane(curR, scope.laneId);
        if (
          curL.status !== "paused" ||
          (curL.pauseReason !== "audit_hold" && curL.pauseReason !== "audit_timeout")
        ) {
          r = {
            ...curR,
            lanes: S.put(curR.lanes, scope.laneId, {
              ...curL,
              status: "paused",
              pauseReason: "build_loop",
            }),
          };
        }
      }
      if (kind === "worker_blocked" && advisory !== true && !S.isTerminalRun(run)) {
        let curR = r ?? run;
        const lid = scope.laneId ?? blocker?.laneId;
        if (lid) {
          const curL = S.ensureLane(curR, lid);
          const isAuditHeld =
            curL.status === "paused" &&
            (curL.pauseReason === "audit_hold" || curL.pauseReason === "audit_timeout");
          curR = {
            ...curR,
            lanes: S.put(curR.lanes, lid, {
              ...curL,
              ...(!isAuditHeld ? { status: "paused" as const, pauseReason: "worker_blocked" } : {}),
              workingPhase: "blocked",
            }),
          };
        }
        const gid = scope.goalId ?? blocker?.goalId;
        if (gid && blocker && isGoalScopedBlockerCategory(blocker.category)) {
          const prevBlocked = curR.blockedGoalIds ?? [];
          if (!prevBlocked.includes(gid)) {
            curR = { ...curR, blockedGoalIds: [...prevBlocked, gid] };
          }
        }
        r = curR;
      }
      if (
        kind === "research_oscillation" &&
        advisory !== true &&
        scope.hypothesisId &&
        !S.isTerminalRun(run)
      ) {
        const curR = r ?? run;
        const curH = curR.hypotheses[scope.hypothesisId];
        if (curH && curH.status === "active") {
          r = {
            ...curR,
            hypotheses: S.put(curR.hypotheses, scope.hypothesisId, {
              ...curH,
              status: "stalled",
            }),
          };
        }
      }
      if (hold && a && (r ?? run).mode === "goal") {
        const curR = r ?? run;
        const evictRun = GF.recomputeGoalFrontierAfterInvalidation(
          { ...s, attempts: S.put(s.attempts, a.attemptId, a) },
          curR,
          a.attemptId,
          { onlyIfReferenced: true },
        );
        if (evictRun !== curR) r = evictRun;
      }
      const openNeed: S.NeedState = { ...base, status: "open", openedAt: now };
      if (kind === "worker_blocked" && advisory !== true && matchingOpenWorkerBlocked.length > 0) {
        const nextNeeds = S.put(
          supersedeAdvisoryWorkerBlockedNeeds(s.needs, runId, scope, now),
          openNeed.needId,
          openNeed,
        );
        return fin("need", { draft: S.mergeState({ ...s, needs: nextNeeds }, { a, r }) });
      }
      return fin("need", { p: { n: openNeed, a, r } });
    }
    case "need.resolved": {
      const prev = s.needs[e.needId];
      if (!prev || prev.status === "resolved") return noop(s);
      if (e.runId !== undefined && e.runId !== prev.runId) return noop(s);
      const { resolution, actor } = e;
      const rel = resolution === "approve" || resolution === "override" || resolution === "resume";
      const unstall =
        rel ||
        (prev.kind === "goal_stalled" && resolution === "dismiss") ||
        (prev.kind === "research_oscillation" && resolution === "dismiss") ||
        prev.kind === "worker_blocked" ||
        prev.kind === "audit_hold" ||
        prev.kind === "audit_timeout";
      const att = prev.scope.attemptId ? s.attempts[prev.scope.attemptId] : undefined;
      const nr = s.runs[prev.runId];
      const n1 = { ...prev, status: "resolved" as const, resolution };
      const n: S.NeedState = { ...n1, resolvedBy: actor, resolvedAt: now };
      const st: S.AttemptStatus = rel ? "judged" : "declined";
      const a =
        att && att.pendingNeedId === prev.needId
          ? { ...att, pendingNeedId: undefined, status: st }
          : undefined;
      let r = nr && unstall ? resolveNeedRun(s, nr, prev, resolution, now, e.action) : undefined;
      const synEvents: B.SyntheticEvent[] = [];
      let nextIdeas = s.ideas;
      if (
        nr &&
        !S.isTerminalRun(nr) &&
        nr.mode === "hill_climb" &&
        (prev.kind === "audit_hold" || prev.kind === "audit_timeout") &&
        !rel &&
        att &&
        att.pendingNeedId === prev.needId
      ) {
        const curR = r ?? nr;
        r = { ...curR, consecutiveFailedAttempts: (curR.consecutiveFailedAttempts ?? 0) + 1 };
      }
      if (
        nr &&
        nr.mode === "goal" &&
        (prev.kind === "audit_hold" || prev.kind === "audit_timeout" || prev.kind === "approval") &&
        a
      ) {
        const curR = r ?? nr;
        if (rel) {
          if (!S.isTerminalRun(curR) && GF.isGoalFrontierEligibleAttempt(curR, a) && a.verdict) {
            r = GF.evaluateGoalJudgedOnRun(
              curR,
              a,
              a.verdict,
              GF.findGoalAttemptStepResults(s, curR.runId, a.attemptId),
            ).run;
            nextIdeas = GF.autoSupersedeMetGoalIdeas(nextIdeas, r, a.verdict, now);
          }
        } else {
          const evictRun = GF.recomputeGoalFrontierAfterInvalidation(
            { ...s, attempts: S.put(s.attempts, a.attemptId, a) },
            curR,
            a.attemptId,
            { onlyIfReferenced: true },
          );
          if (evictRun !== curR) r = evictRun;
        }
      }
      if (
        nr &&
        !S.isTerminalRun(nr) &&
        prev.kind === "research_question_proposal" &&
        resolution === "approve" &&
        prev.questionProposal
      ) {
        const q = prev.questionProposal;
        const curR = r ?? nr;
        const prevQuestions = curR.researchQuestions ?? [];
        const hasQ = prevQuestions.some((existing) => existing.id === q.id);
        const nextQuestions = hasQ
          ? prevQuestions
          : [...prevQuestions, { ...q, grade: q.grade ?? ("unanswered" as const) }];
        const nextClock = curR.researchProgressClock
          ? (() => {
              const {
                wrapUpRequestedAt: _clearWrap,
                wrapUpReason: _clearReason,
                wrapUpMode: _clearMode,
                ...clockRest
              } = curR.researchProgressClock;
              return { ...clockRest, lastProgressAt: now };
            })()
          : undefined;
        r = {
          ...curR,
          researchQuestions: nextQuestions,
          ...(nextClock ? { researchProgressClock: nextClock } : {}),
        };
        if (!replayingPersisted) {
          const ideaSeq = ctx.nextSeq();
          const ideaId = `idea:${prev.runId}:${ideaSeq}`;
          const title = q.text.trim().slice(0, I.MAX_IDEA_TITLE_CHARS) || q.id;
          const payload: I.ResearchIdeaPayload = { mode: "research", questionId: q.id };
          const provenance: I.IdeaProvenance = {
            producerKind: "owner",
            producerId: actor.principalId,
            actor,
          };
          const dedupeKey = I.computeIdeaDedupeKey("research", title, payload);
          const endorser = I.ideaEndorserKey(provenance);
          synEvents.push({
            seq: ideaSeq,
            runId: prev.runId,
            event: {
              type: "idea.enqueued",
              runId: prev.runId,
              ideaId,
              title,
              priority: "high",
              payload,
              provenance,
              dedupeKey,
            },
          });
          const idea: I.IdeaState = {
            ideaId,
            runId: prev.runId,
            title,
            priority: "high",
            status: "queued",
            payload,
            provenance,
            dedupeKey,
            endorsements: 1,
            endorsedBy: [endorser],
            enqueuedAt: now,
            updatedAt: now,
            releaseRetries: 0,
          };
          nextIdeas = S.put(nextIdeas, ideaId, idea);
        }
      }
      return fin("need", {
        p: { n, a, r, ...(nextIdeas !== s.ideas ? { ideas: nextIdeas } : {}) },
        rid: prev.runId,
        ...(synEvents.length ? { synEvents } : {}),
      });
    }
    case "git.sync_finished": {
      if (!run) return noop(s);
      const { attemptId, ok, ref, prUrl, error } = e;
      const gitSync: T.GitSyncStatus = { attemptId, ok, ref, prUrl, error, syncedAt: now };
      const att = s.attempts[attemptId];
      const a = att && att.runId === e.runId ? { ...att, gitSync } : undefined;
      return fin("git", { p: { r: { ...run, lastGitSync: gitSync }, a } });
    }
    case "usage.recorded": {
      if (!run) return noop(s);
      const runUsage = S.addUsage(run.usage, e.usage);
      const r: S.RunState = runUsage ? { ...run, usage: runUsage } : run;
      const att = e.attemptId ? s.attempts[e.attemptId] : undefined;
      const aUsage = att && att.runId === e.runId ? S.addUsage(att.usage, e.usage) : undefined;
      const a = att && aUsage ? { ...att, usage: aUsage } : undefined;
      return fin("usage", { p: { r, a } });
    }
  }
}
