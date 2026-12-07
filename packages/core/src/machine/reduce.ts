import * as B from "./breakers.ts";
import { buildEventPublishEffect, type Effect, liveEffect, type ReduceResult } from "./effects.ts";
import type { DomainEvent, PersistedDomainEvent, StoredEvent } from "./events.ts";
import * as GF from "./goal-frontier.ts";
import * as S from "./state.ts";
import type * as T from "./types.ts";
import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  MAX_CAMPAIGN_REVISIONS,
} from "./types.ts";

const BUILD_EVAL_FIELDS = new Set(["build", "run", "check", "goals"]);
const SYSTEM_ACTOR = { principalId: "system", principalKind: "system" as const };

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
  if (!job.attemptId || job.rejudgeOf !== undefined || job.kind === "worker_preview") {
    return undefined;
  }
  const att = attempts[job.attemptId];
  if (!att || att.runId !== job.runId || att.status !== "submitted") return undefined;
  const detail = S.sanitizeJobError(error, 160);
  const abortedReason = detail ? `${outcome}: ${detail}` : outcome;
  return { ...att, status: "aborted", abortedReason, pendingNeedId: undefined };
}

export type ReplayEntry = Readonly<{ seq?: number; event: DomainEvent; now: number }>;
const noop = (state: S.ControlState): ReduceResult => ({ state, effects: [] });

export function replay(initial: S.ControlState, events: readonly ReplayEntry[]): S.ControlState {
  let cur = initial;
  for (const e of events) {
    if (e.seq !== undefined) {
      if (e.seq <= cur.seq) continue;
      if (e.seq > cur.seq + 1) cur = { ...cur, seq: e.seq - 1 };
      if (e.event.type === "machine.heartbeat") {
        cur = reduceHeartbeat(cur, e.event, e.now).state;
      } else if (e.event.type === "clock.tick") {
        cur = reduceClockTick(cur, e.event).state;
      } else {
        cur = reducePersisted(cur, e.event, e.now, true).state;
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
  const upd: S.MachineState = {
    ...m,
    status,
    telemetry,
    reportedActiveJobs: activeJobs,
    lastHeartbeatAt: now,
    ...(ev.runtimeCapabilities !== undefined
      ? { runtimeCapabilities: ev.runtimeCapabilities }
      : {}),
    ...(ev.artifacts !== undefined ? { artifacts: ev.artifacts } : {}),
  };
  const hbLive = liveEffect(`machine.${m.machineId}`, { ...ev, status });
  const cameOnline = m.status === "offline" && status === "online";
  if (cameOnline && S.isMachineEligible(upd)) {
    let seq = s.seq;
    const ctx: B.BreakerCtx = { state: s, now, nextSeq: () => (seq += 1) };
    const drained = applyMachineUpdate(ctx, upd);
    if (drained.synJobs.length > 0) {
      const next: S.ControlState = {
        ...drained.state,
        seq,
        lastNow: Math.max(s.lastNow, now),
      };
      const stored: StoredEvent[] = [];
      const pubs: Effect[] = [];
      for (const item of drained.synJobs) {
        const stEv: StoredEvent = { seq: item.seq, at: now, event: item.event };
        stored.push(stEv);
        pubs.push(buildEventPublishEffect(stEv, item.job.runId));
      }
      const projections = S.diffProjections(s, next);
      const pg: Effect = { kind: "persist_pg", events: stored, projections };
      return { state: next, effects: [pg, ...pubs, ...drained.effects, hbLive] };
    }
  }
  const next = { ...S.mergeState(s, { m: upd }), lastNow: Math.max(s.lastNow, now) };
  return { state: next, effects: [hbLive] };
}

type TickEv = Extract<DomainEvent, { readonly type: "clock.tick" }>;
function reduceClockTick(s: S.ControlState, ev: TickEv): ReduceResult {
  const t = ev.now;
  let { seq, jobs, machines, runs, attempts } = s;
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
  for (const r of Object.values(runs)) {
    const active = r.activeDirectives.filter((d) => !d.expiresAt || d.expiresAt > t);
    if (active.length !== r.activeDirectives.length)
      runs = S.put(runs, r.runId, { ...r, activeDirectives: active });
  }
  const base = { ...s, seq, lastNow: Math.max(s.lastNow, t), jobs, machines, runs, attempts };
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
  k === "infra_paused" || k === "build_loop" || k === "planner_failed";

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
    return {
      ...run,
      status: "running",
      startedAt: run.startedAt ?? now,
      advisorsPaused: false,
      infraCrashStreak: 0,
      lanes,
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
  if (kind === "planner_failed")
    return { ...run, planner: { ...run.planner, paused: false, invalidEpochStreak: 0 } };
  if (kind === "research_oscillation" && scope.hypothesisId) {
    const h = run.hypotheses[scope.hypothesisId];
    if (!h) return undefined;
    const res: S.HypothesisState =
      resolution === "dismiss"
        ? { ...h, status: "settled" }
        : { ...h, status: "active", resumedAtRound: h.history.length };
    return { ...run, hypotheses: S.put(run.hypotheses, h.hypothesisId, res) };
  }
  return undefined;
}

function applyRunConfigPatch(run: S.RunState, patch: T.RunConfigPatch): S.RunState {
  const c0 = run.config;
  const gitPolicy = patch.gitPolicy ? { ...c0.gitPolicy, ...patch.gitPolicy } : c0.gitPolicy;
  const caps = patch.caps ? { ...c0.caps, ...patch.caps } : c0.caps;
  const resources = patch.resources ? { ...c0.resources, ...patch.resources } : c0.resources;
  const kb = patch.kb ? { ...c0.kb, ...patch.kb } : c0.kb;
  const models =
    patch.models !== undefined ? S.patchRunModelConfig(c0.models, patch.models) : c0.models;
  const { models: _dropM, ...base } = { ...c0, ...patch, gitPolicy };
  const rest = {
    ...(caps && { caps }),
    ...(resources && { resources }),
    ...(kb && { kb }),
    ...(models && { models }),
  };
  const config: T.RunConfig = { ...base, ...rest, mode: run.mode };
  const mp = patch.models;
  const updP =
    patch.plannerModel !== undefined ||
    mp === null ||
    mp?.default !== undefined ||
    mp?.roles === null ||
    mp?.roles?.planner !== undefined;
  const activeModel = updP ? S.resolveRunModelSpec(config, "planner").modelId : undefined;
  const planner = updP
    ? { ...run.planner, activeModel, paused: false, usedFallback: false, invalidEpochStreak: 0 }
    : run.planner;
  return { ...run, mode: run.mode, config, planner };
}

type FO1 = { p?: S.StatePatch; draft?: S.ControlState; rid?: string };
type FinOpts = FO1 & {
  extra?: readonly Effect[];
  syn?: readonly B.SyntheticNeed[];
  synJobs?: readonly B.SyntheticJob[];
};

function reducePersisted(
  s: S.ControlState,
  e: PersistedDomainEvent,
  now: number,
  replayingPersisted = false,
): ReduceResult {
  const pSeq = s.seq + 1;
  let seq = pSeq;
  const ctx: B.BreakerCtx = { state: s, now, nextSeq: () => (seq += 1) };
  const eRid = "runId" in e ? e.runId : undefined;
  const run = eRid ? s.runs[eRid] : undefined;
  const fin = (tag: string, o: FinOpts = {}): ReduceResult => {
    const rid = o.rid ?? eRid;
    const base = o.draft ?? (o.p ? S.mergeState(s, o.p) : s);
    let needs = base.needs;
    const primary: StoredEvent = { seq: pSeq, at: now, event: e };
    const stored: StoredEvent[] = [primary];
    const pubs: Effect[] = [buildEventPublishEffect(primary, rid)];
    const synNeeds = replayingPersisted ? [] : (o.syn ?? []);
    const synJobs = replayingPersisted ? [] : (o.synJobs ?? []);
    for (const item of synNeeds) {
      needs = S.put(needs, item.need.needId, item.need);
      const sn: StoredEvent = { seq: item.seq, at: now, event: item.event };
      stored.push(sn);
      pubs.push(buildEventPublishEffect(sn, item.need.runId));
    }
    for (const item of synJobs) {
      const sj: StoredEvent = { seq: item.seq, at: now, event: item.event };
      stored.push(sj);
      pubs.push(buildEventPublishEffect(sj, item.job.runId));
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
    return { state: next, effects: [pg, ...pubs, ...extra, liveEffect(scope, e, rid, pub)] };
  };
  const finM = (m: S.MachineState) => {
    if (replayingPersisted) return fin(m.machineId, { p: { m } });
    const res = applyMachineUpdate(ctx, m);
    return fin(m.machineId, { draft: res.state, extra: res.effects, synJobs: res.synJobs });
  };
  const finB = (res: B.BreakerOut, tag: string) =>
    fin(tag, { p: { r: res.run }, extra: res.effects, syn: res.syntheticNeeds });

  switch (e.type) {
    case "run.created": {
      if (s.runs[e.runId]) return noop(s);
      const { runId, campaignId, mode } = e;
      const p = { lastEpoch: 0, invalidEpochStreak: 0, paused: false, usedFallback: false };
      const activeModel = S.resolveRunModelSpec(e.config, "planner").modelId;
      const planner: S.PlannerState = { ...p, activeModel };
      const status: T.RunStatus = e.initialStatus ?? "running";
      const bootstrap: T.RunBootstrapState | undefined =
        e.bootstrap ??
        (status === "bootstrapping"
          ? { status: "running", attempt: 1, startedAt: now, updatedAt: now }
          : undefined);
      const a = { runId, campaignId, mode, status };
      const b = { config: { ...e.config, mode }, infraCrashStreak: 0, advisorsPaused: false };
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
      const d = {
        pendingRejudges: [],
        planner,
        lanes: {},
        hypotheses: {},
        ...(status === "running" ? { startedAt: now } : {}),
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
        ...(initRevs ? { campaignRevisions: initRevs } : {}),
      };
      return fin("status", { p: { r: { ...a, ...b, ...c, ...d } } });
    }
    case "run.status_changed": {
      if (!run || S.isTerminalRun(run)) return noop(s);
      let nextRun: S.RunState = { ...run, status: e.status };
      if (e.status === "running") {
        let lanes = run.lanes;
        for (const l of Object.values(run.lanes)) {
          if (l.status !== "paused") continue;
          if (
            (l.pauseReason === "audit_hold" || l.pauseReason === "audit_timeout") &&
            hasOpenAuditHoldOnLane(s, e.runId, l.laneId)
          ) {
            continue;
          }
          lanes = S.put(lanes, l.laneId, {
            ...l,
            status: "active",
            pauseReason: undefined,
            identicalInvalidStreak: 0,
            lastInvalidHash: undefined,
          });
        }
        const planner = run.planner.paused
          ? { ...run.planner, paused: false, invalidEpochStreak: 0 }
          : run.planner;
        nextRun = {
          ...nextRun,
          startedAt: run.startedAt ?? now,
          advisorsPaused: false,
          infraCrashStreak: 0,
          lanes,
          planner,
        };
      } else if (S.isTerminalRunStatus(e.status)) {
        const { promotionSweepInFlightAttemptId: _dropSweep, ...termRest } = nextRun;
        nextRun = { ...termRest, pendingAudits: {} };
      }
      let draft = S.mergeState(s, { r: nextRun });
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
        ...withoutCarry
      } = patched;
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
          ? { pendingAudits: {} }
          : patched.championAttemptId !== undefined
            ? { championAttemptId: patched.championAttemptId }
            : {}),
        mode: run.mode,
        lanes,
        campaignYaml: e.yaml,
        campaignRevision: nextRev,
        judgeEpoch: nextEpoch,
        judgeContractDigest: e.judgeContractDigest,
        campaignRevisions,
        ...(epochChampions ? { epochChampions } : {}),
        ...(epochBaseAttemptId !== undefined ? { epochBaseAttemptId } : {}),
        ...(epochBaseCommitRef !== undefined ? { epochBaseCommitRef } : {}),
        ...(epochBaseline ? { epochBaseline } : {}),
        ...(nextPendingSync !== undefined ? { pendingArtifactSync: nextPendingSync } : {}),
        ...(nextPendingAA !== undefined ? { pendingAACalibrationEpoch: nextPendingAA } : {}),
      };
      const nextRun = epochBumped ? GF.clearGoalFrontierForEpochBump(builtNextRun) : builtNextRun;
      let draft = S.mergeState(s, { r: nextRun });
      if (resetBuildStreaks) {
        draft = autoResolveNeeds(draft, e.runId, (n) => n.kind === "build_loop", e.actor, now);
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
      return fin("status", {
        p: {
          r: {
            ...patched,
            status: "running",
            startedAt: patched.startedAt ?? now,
            advisorsPaused: false,
            infraCrashStreak: 0,
            bootstrap,
            campaignYaml: e.yaml,
            campaignRevision: nextRev,
            judgeEpoch: nextEpoch,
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
    case "machine.enrolled": {
      if (s.machines[e.machineId]) return noop(s);
      const { machineId, wallPlugin, wallVersion, devices } = e;
      const m1 = { machineId, status: "online" as const, degraded: false, wallPlugin, wallVersion };
      const m2 = { wallPassed: false, devices, telemetry: [], activeJobs: [], infraCrashStreak: 0 };
      const mOpt = {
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
        ...(e.detail !== undefined ? { wallDetail: e.detail } : {}),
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
        let draft = S.mergeState(s, { m: { ...m, status: "retired" } });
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
    case "job.dispatched": {
      const m = s.machines[e.machineId];
      const machineOk = replayingPersisted ? m !== undefined : S.isMachineEligible(m);
      if (!run || !m || !machineOk || s.jobs[e.jobId]) return noop(s);
      const a = e.attemptId ? s.attempts[e.attemptId] : undefined;
      const { jobId, runId, attemptId, machineId, deviceIds, kind, deadlineAt, goalId, rejudgeOf } =
        e;
      const s1 = { jobId, runId, attemptId, laneId: e.laneId ?? a?.laneId, deviceIds, kind };
      const spec = { ...s1, deadlineAt, ...(goalId ? { goalId } : {}), rejudgeOf };
      const activeJobs = m.activeJobs.includes(jobId) ? m.activeJobs : [...m.activeJobs, jobId];
      const rUpd =
        rejudgeOf !== undefined && run.pendingRejudges.includes(rejudgeOf)
          ? { ...run, pendingRejudges: run.pendingRejudges.filter((id) => id !== rejudgeOf) }
          : undefined;
      const p = {
        ...(rUpd ? { r: rUpd } : {}),
        m: { ...m, activeJobs },
        j: { ...spec, machineId, status: "running" as const },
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
        outcome,
        errorHash,
        ...(error !== undefined ? { error } : {}),
        ...(e.runtimeImageDigest !== undefined ? { runtimeImageDigest: e.runtimeImageDigest } : {}),
        ...(e.runtimeCacheHit !== undefined ? { runtimeCacheHit: e.runtimeCacheHit } : {}),
        ...(e.stepResults !== undefined ? { stepResults: e.stepResults } : {}),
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
      const p = { r: nextRun, m: b.machine, j: done, ...(nextAtt ? { a: nextAtt } : {}) };
      return fin("job", { p, rid: jr.runId, extra: b.effects, syn: b.syntheticNeeds });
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
      const a: S.AttemptState = {
        ...base,
        ...mOpt,
        ...uOpt,
        ...(e.baseCommitRef !== undefined ? { baseCommitRef: e.baseCommitRef } : {}),
        ...(e.changedFiles !== undefined ? { changedFiles: [...e.changedFiles] } : {}),
        ...(campaignRevision !== undefined ? { campaignRevision } : {}),
        ...(judgeEpoch !== undefined ? { judgeEpoch } : {}),
        status: "submitted",
        verdicts: [],
        rejudges: [],
      };
      const lane = { ...S.ensureLane(run, laneId), lastAttemptId: attemptId };
      const runUsage = aUsage ? S.addUsage(run.usage, aUsage) : run.usage;
      const r: S.RunState = {
        ...run,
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
      return fin("attempt", { p: { a: nextAtt, r } });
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
      if (
        r.mode === "goal" &&
        !S.isTerminalRun(r) &&
        rejudgeOf === undefined &&
        (judgeEpoch ?? 1) === (r.judgeEpoch ?? 1)
      ) {
        const jobStepResults = Object.values(s.jobs).find(
          (j) =>
            j.runId === r.runId &&
            j.attemptId === tid &&
            j.rejudgeOf === undefined &&
            j.kind !== "worker_preview" &&
            j.stepResults !== undefined,
        )?.stepResults;
        r = GF.applyGoalJudgedToRun(r, a, verdict, jobStepResults);
      }
      const o = verdict.outcome;
      const cand = o === "improve" || (run.mode === "goal" && o === "pass");
      const role = cand ? "auditor" : o === "regress" ? "strategist" : null;
      const reason = cand ? "candidate_audit" : "attempt_regressed";
      const extra: Effect[] = [];
      if (role) r = B.pushAdvisor(r, { role, reason, now, tid }, extra);
      return fin("attempt", { p: { r, a }, extra });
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
      const { promotionSweepInFlightAttemptId: prevSweep, ...runRest } = run;
      const { runId, attemptId, commitRef, metricDelta } = e;
      let r: S.RunState = {
        ...runRest,
        ...(prevSweep !== undefined && prevSweep !== attemptId && run.mode !== "goal"
          ? { promotionSweepInFlightAttemptId: prevSweep }
          : {}),
        championAttemptId: attemptId,
        pendingAudits,
      };
      const policy = r.config.gitPolicy;
      const extra: Effect[] = [];
      if (policy.onChampion !== "none")
        extra.push({ kind: "sync_git", runId, attemptId, commitRef, policy });
      const req = { role: "strategist" as const, reason: "attempt_promoted", now, tid: attemptId };
      r = B.pushAdvisor(r, req, extra);
      return fin("champion", { p: { r, a: { ...a, status: "promoted", metricDelta } }, extra });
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
    case "planner.epoch_completed":
      return run ? finB(B.evaluatePlannerEpoch(ctx, run, e), "planner") : noop(s);
    case "research.round_recorded":
      return run ? finB(B.evaluateResearchRound(ctx, run, e), "research") : noop(s);
    case "advisor.completed": {
      if (!run) return noop(s);
      const cur = run.activeDirectives;
      const dirs = e.directives?.length ? S.mergeDirectives(cur, e.directives, e.role, now) : cur;
      const withDir = dirs !== cur ? { ...run, activeDirectives: dirs } : run;
      const aud = B.evaluateAuditFinding(ctx, withDir, e);
      const syn = replayingPersisted ? [] : aud.syntheticNeed ? [aud.syntheticNeed] : [];
      const nextRun = replayingPersisted ? (aud.replayRun ?? aud.run) : aud.run;
      return fin("advisor", {
        p: { r: nextRun, a: replayingPersisted ? undefined : aud.attempt },
        syn,
      });
    }
    case "advisor.failed": {
      if (!run) return noop(s);
      return fin("advisor");
    }
    case "audit.timed_out": {
      if (!run) return noop(s);
      let r: S.RunState | undefined;
      if (run.pendingAudits[e.attemptId]) {
        const { [e.attemptId]: _drop, ...pendingAudits } = run.pendingAudits;
        r = { ...run, pendingAudits };
      }
      return fin("audit", { p: { r } });
    }
    case "need.opened": {
      if (!run || s.needs[e.needId]) return noop(s);
      const { needId, runId, kind, scope, summary, deadlineAt } = e;
      const base = {
        needId,
        runId,
        kind,
        scope,
        summary,
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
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
      return fin("need", { p: { n: { ...base, status: "open", openedAt: now }, a, r } });
    }
    case "need.resolved": {
      const prev = s.needs[e.needId];
      if (!prev || prev.status === "resolved") return noop(s);
      if (e.runId !== undefined && e.runId !== prev.runId) return noop(s);
      const { resolution, actor } = e;
      const rel = resolution === "approve" || resolution === "override" || resolution === "resume";
      const unstall =
        rel ||
        (prev.kind === "research_oscillation" && resolution === "dismiss") ||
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
      const r = nr && unstall ? resolveNeedRun(s, nr, prev, resolution, now) : undefined;
      return fin("need", { p: { n, a, r }, rid: prev.runId });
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
