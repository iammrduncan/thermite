import type * as Api from "@thermite/core/api";
import { type CampaignManifest, normalizeManifestResearchQuestions } from "@thermite/core/campaign";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";

type Obj = Record<string, unknown>;
type RevSt = "passed" | "failed" | "pending" | "skipped";
export type LiveResearchSources = Readonly<{
  archived: readonly Readonly<{
    sourceId: string;
    title: string;
    url: string;
    sha256?: string;
    sha256Short?: string;
  }>[];
  blocked: readonly Readonly<{ url: string; reason: string }>[];
}>;
type BaseCtx = Readonly<{
  run: M.RunState;
  state: M.ControlState;
  manifest?: CampaignManifest;
  pluginHost?: P.PluginHost;
}>;
type ListCtx = BaseCtx &
  Readonly<{
    repoUrl?: string | null;
    metricName?: string;
    baselineMetric?: number;
    championMetric?: number;
    championDeltaPct?: number;
    pluginProgress?: Api.CampaignProgressOut;
    pluginProgressResolved?: boolean;
    detailResearch?: Api.ResearchProgress;
    liveResearchSources?: LiveResearchSources;
    kbResearchArchivedCount?: number;
  }>;

const OPS = new Set<M.GuardOp>(["<", "<=", ">", ">=", "=="]);
const P_STATES = new Set<P.CampaignProgressState>(["met", "failing", "running", "pending", "info"]);
const REV_STATES = new Set<RevSt>(["passed", "failed", "pending", "skipped"]);
const NOT_TARGETED_DETAIL = "Not targeted in this attempt";
const CARRIED_FORWARD_DETAIL = "Carried forward (unaffected by diff)";
const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const fin = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const nn = (v: unknown) =>
  fin(v) !== undefined && (v as number) >= 0 ? Math.trunc(v as number) : undefined;
const clip = (v: unknown, n: number) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined;
const pl = (n: number, s: string, p = `${s}s`) => `${n} ${n === 1 ? s : p}`;
const clean = <T extends Obj>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const attsOf = (s: M.ControlState, id: string) =>
  Object.values(s.attempts).filter((a) => a.runId === id);
const epAtts = (r: M.RunState, list: readonly M.AttemptState[]) =>
  list.filter((a) => (a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) === (r.judgeEpoch ?? 1));
const jobsOf = (s: M.ControlState, id: string) =>
  Object.values(s.jobs).filter((j) => j.runId === id && j.status !== "finished");

export const hasPrimaryMetric = (mode: string, mf?: CampaignManifest) =>
  mode === "hill_climb" || mf?.scoreExplicit === true;

export function extractAttemptExtraMetrics(a: M.AttemptState): Record<string, number> | undefined {
  const es = Object.entries(a.verdict?.metrics?.extra ?? {}).filter(
    ([, v]) => fin(v) !== undefined,
  );
  return es.length ? Object.fromEntries(es.slice(0, 32)) : undefined;
}

export function extractAttemptGoalChecks(a: M.AttemptState): Api.GoalCheckSummary[] | undefined {
  const out: Api.GoalCheckSummary[] = [];
  for (const raw of asArr(asObj(a.verdict?.details).goalChecks)) {
    const o = asObj(raw);
    const goalId = clip(o.goalId, 128);
    if (out.length >= 50 || !goalId || typeof o.passed !== "boolean") continue;
    const op = OPS.has(o.op as M.GuardOp) ? (o.op as M.GuardOp) : undefined;
    const command = typeof o.command === "string" ? o.command.slice(0, 200) : "";
    const detail = clip(o.detail, 200);
    const notTargeted =
      o.notTargeted === true || o.jobOutcome === "skipped" || detail === NOT_TARGETED_DETAIL;
    const carriedForward = o.carriedForward === true || detail === CARRIED_FORWARD_DETAIL;
    out.push(
      clean({
        goalId,
        command,
        passed: o.passed,
        notTargeted: notTargeted ? true : undefined,
        carriedForward: carriedForward ? true : undefined,
        metric: clip(o.metric, 128),
        op,
        target: fin(o.target),
        actual: fin(o.actual),
        detail,
      }),
    );
  }
  return out.length ? out : undefined;
}

function clampPluginOut(p: P.CampaignPlugin, raw: unknown): Api.CampaignProgressOut | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Obj;
  const summary = clip(o.summary, 160) ?? clip(p.label, 160) ?? p.mode.slice(0, 160);
  const ms: [string, number | string | boolean][] = [];
  for (const [k, v] of Object.entries(asObj(o.metrics))) {
    if (ms.length >= 24) break;
    if (fin(v) !== undefined || typeof v === "boolean") ms.push([k, v as number | boolean]);
    else if (typeof v === "string") ms.push([k, v.slice(0, 120)]);
  }
  const items: Api.CampaignProgressOut["items"] = Array.isArray(o.items) ? [] : undefined;
  if (items && Array.isArray(o.items)) {
    for (const rawItem of o.items) {
      const it = asObj(rawItem);
      const id = clip(it.id, 80);
      const label = clip(it.label, 120);
      if (items.length >= 50 || !id || !label) continue;
      const state = P_STATES.has(it.state as P.CampaignProgressState)
        ? (it.state as P.CampaignProgressState)
        : "info";
      items.push(
        clean({
          id,
          label,
          state,
          value: clip(it.value, 80),
          target: clip(it.target, 80),
          detail: clip(it.detail, 200),
          attemptId: clip(it.attemptId, 120),
        }),
      );
    }
  }
  return clean({
    pluginId: p.id,
    pluginVersion: p.version,
    modeLabel: p.label,
    summary,
    metrics: ms.length ? Object.fromEntries(ms) : undefined,
    items,
  });
}

const pluginCtx = (c: BaseCtx): P.CampaignSummaryContext => ({
  run: c.run,
  attempts: attsOf(c.state, c.run.runId),
  activeJobs: jobsOf(c.state, c.run.runId),
  ...(c.manifest ? { manifest: c.manifest as Readonly<Obj> } : {}),
});

export async function resolveCampaignPluginProgress(c: BaseCtx) {
  const plugin = c.pluginHost?.campaigns.get(c.run.mode);
  if (!plugin) return undefined;
  try {
    return clampPluginOut(plugin, await plugin.summarizeRun(pluginCtx(c)));
  } catch {
    // Fault-isolate throwing CampaignPlugin.summarizeRun so runs.get/runs.list degrade cleanly.
    return undefined;
  }
}

export async function resolvePluginProgressMap(
  runs: readonly M.RunState[],
  state: M.ControlState,
  getMf: (r: M.RunState) => CampaignManifest | undefined,
  pluginHost?: P.PluginHost,
) {
  const out = new Map<string, Api.CampaignProgressOut>();
  if (!pluginHost?.campaigns.size) return out;
  const hit = runs.filter((r) => pluginHost.campaigns.has(r.mode));
  const vals = await Promise.all(
    hit.map((run) =>
      resolveCampaignPluginProgress({ run, state, manifest: getMf(run), pluginHost }),
    ),
  );
  vals.forEach((p, i) => {
    if (p && hit[i]) out.set(hit[i].runId, p);
  });
  return out;
}

const isIgnoredGoalJob = (j: M.JobState): boolean =>
  j.kind === "worker_preview" ||
  j.executionRole === "worker_preview" ||
  j.executionRole === "baseline" ||
  j.executionRole === "prepare" ||
  j.laneId === "prepare-runtime" ||
  j.laneId === "epoch-baseline" ||
  j.jobId.includes(":prep_");

export function buildGoalFrontierSummary(run: M.RunState): Api.GoalFrontierSummary {
  const wipLimit = M.resolveBreakerConfig(run.config).goalWipRepairLimit;
  const epochBaseCommitRef = run.epochBaseCommitRef ?? run.epochBaseline?.baseCommitRef;
  return clean({
    frontierAttemptId: run.frontierAttemptId,
    frontierStage: run.frontierStage,
    frontierMetMask: run.frontierMetMask ? [...run.frontierMetMask.slice(0, 64)] : undefined,
    frontierGeneration: run.frontierGeneration ?? 0,
    wipHeadAttemptId: run.wipHeadAttemptId,
    wipStreak: run.wipStreak ?? 0,
    wipLimit,
    noProgressStreak: run.noProgressStreak ?? 0,
    bestFrontierAttemptId: run.bestFrontierAttemptId,
    pinnedBaseAttemptId: run.pinnedBaseAttemptId,
    epochBaseCommitRef,
  });
}

function buildGoalProgress(run: M.RunState, state: M.ControlState, mf?: CampaignManifest) {
  const activeRunJobs = jobsOf(state, run.runId).filter((j) => !isIgnoredGoalJob(j));
  const jobByGoal = new Map<string, M.JobState>();
  for (const j of activeRunJobs) if (j.goalId) jobByGoal.set(j.goalId, j);
  const activeMultiStepJob =
    jobByGoal.size === 0 ? activeRunJobs.find((j) => j.kind === "experiment") : undefined;
  const activeJobAtt = activeMultiStepJob?.attemptId
    ? state.attempts[activeMultiStepJob.attemptId]
    : undefined;
  const activeTargetSet =
    activeMultiStepJob?.cleanRoom === true
      ? undefined
      : activeMultiStepJob?.goalIds && activeMultiStepJob.goalIds.length > 0
        ? new Set(activeMultiStepJob.goalIds)
        : mf?.goalValidation !== "all" &&
            activeJobAtt?.targetGoalIds &&
            activeJobAtt.targetGoalIds.length > 0
          ? new Set(activeJobAtt.targetGoalIds)
          : undefined;

  const curEpoch = run.judgeEpoch ?? 1;
  const epochAttempts = epAtts(run, attsOf(state, run.runId));
  const priorEvaluatedByGoal = new Map<
    string,
    Readonly<{ attempt: M.AttemptState; check: Api.GoalCheckSummary }>
  >();
  for (let i = epochAttempts.length - 1; i >= 0; i -= 1) {
    const att = epochAttempts[i];
    if (
      !att?.verdict ||
      att.status === "aborted" ||
      att.status === "invalidated" ||
      att.status === "declined"
    ) {
      continue;
    }
    const attDet = asObj(att.verdict.details);
    if (attDet.blockedByBuild === true || attDet.buildPassed === false) continue;
    for (const c of extractAttemptGoalChecks(att) ?? []) {
      if (c.notTargeted) continue;
      if (!priorEvaluatedByGoal.has(c.goalId)) {
        priorEvaluatedByGoal.set(c.goalId, { attempt: att, check: c });
      }
    }
  }
  const latest = [...epochAttempts]
    .reverse()
    .find(
      (a) =>
        a.verdict &&
        a.status !== "aborted" &&
        a.status !== "invalidated" &&
        a.status !== "declined",
    );
  const frontierAtt = run.frontierAttemptId
    ? epochAttempts.find(
        (a) =>
          a.attemptId === run.frontierAttemptId &&
          a.verdict &&
          a.status !== "aborted" &&
          a.status !== "invalidated" &&
          a.status !== "declined",
      )
    : undefined;
  const epochBaseline =
    run.epochBaseline &&
    run.epochBaseline.judgeEpoch === curEpoch &&
    run.epochBaseline.status === "measured"
      ? run.epochBaseline
      : undefined;

  const isAttPending = (att: M.AttemptState | undefined): boolean => {
    if (!att) return false;
    const aid = att.attemptId;
    return Boolean(
      att.status === "held" ||
        att.pendingNeedId !== undefined ||
        run.pendingAudits[aid] ||
        run.pendingRejudges.includes(aid),
    );
  };

  const latestPending = isAttPending(latest);
  const frontierPending = isAttPending(frontierAtt);
  const latestDet = asObj(latest?.verdict?.details);
  const latestEx = latest?.verdict?.metrics?.extra;
  const latestChecks = latest ? (extractAttemptGoalChecks(latest) ?? []) : [];
  const latestChkByGoal = new Map(latestChecks.map((c) => [c.goalId, c]));
  const frontierChecks = frontierAtt ? (extractAttemptGoalChecks(frontierAtt) ?? []) : [];
  const frontierChkByGoal = new Map(frontierChecks.map((c) => [c.goalId, c]));

  const latestJob = latest
    ? [...Object.values(state.jobs)]
        .reverse()
        .find(
          (j) => j.runId === run.runId && j.attemptId === latest.attemptId && !isIgnoredGoalJob(j),
        )
    : undefined;
  const latestStepByGoal = new Map<string, M.JobStepResult>();
  for (const sr of latestJob?.stepResults ?? []) {
    if (sr.kind === "goal") latestStepByGoal.set(sr.id, sr);
  }
  const latestBuildStep = latestJob?.stepResults?.find((sr) => sr.kind === "build");
  const latestCheckStep = latestJob?.stepResults?.find((sr) => sr.kind === "check");
  const latestBlockedByBuild = Boolean(
    latest &&
      (latestDet.blockedByBuild === true ||
        latestDet.buildPassed === false ||
        (latestBuildStep !== undefined && latestBuildStep.outcome !== "ok")),
  );
  const latestCheckFailed = Boolean(
    latest &&
      !latestBlockedByBuild &&
      (latestDet.checkPassed === false ||
        (latestCheckStep !== undefined && latestCheckStep.outcome !== "ok")),
  );
  const baselineBlockedByBuild = !latest && epochBaseline?.stage === "build_fail";
  const baselineCheckFailed = !latest && epochBaseline?.stage === "build_ok_check_fail";

  const carriedForwardSet = new Set<string>(
    asArr(latestDet.carriedForwardGoalIds).filter((x): x is string => typeof x === "string"),
  );
  const frontierMetSet = new Set<string>(run.frontierMetMask ?? epochBaseline?.passedGoalIds ?? []);
  const detReq =
    typeof latestDet.reviewRequired === "boolean" ? latestDet.reviewRequired : undefined;
  const detReviewGoalIds = Array.isArray(latestDet.reviewGoalIds)
    ? new Set(latestDet.reviewGoalIds.filter((x): x is string => typeof x === "string"))
    : undefined;
  const detFailed =
    latestEx?.verifiersPassed === 0 || latestEx?.thresholdsPassed === 0 || latestBlockedByBuild;
  const resolveAttemptRevSt = (
    att: M.AttemptState | undefined,
    blockedByBuild: boolean,
  ): RevSt | undefined => {
    if (!att) return undefined;
    const det = asObj(att.verdict?.details);
    const ex = att.verdict?.metrics?.extra;
    const detFail = ex?.verifiersPassed === 0 || ex?.thresholdsPassed === 0 || blockedByBuild;
    if (REV_STATES.has(det.reviewStatus as RevSt)) return det.reviewStatus as RevSt;
    if (typeof det.reviewPassed === "boolean") {
      return det.reviewPassed ? "passed" : detFail ? "skipped" : "failed";
    }
    if (ex?.reviewPassed === 1) return "passed";
    if (ex?.reviewPassed === 0) return detFail ? "skipped" : "failed";
    return "pending";
  };
  const frontierDet = asObj(frontierAtt?.verdict?.details);
  const frontierBlockedByBuild = Boolean(
    frontierAtt && (frontierDet.blockedByBuild === true || frontierDet.buildPassed === false),
  );
  const frontierRevStRaw = resolveAttemptRevSt(frontierAtt, frontierBlockedByBuild);
  const detRs: RevSt | undefined = REV_STATES.has(latestDet.reviewStatus as RevSt)
    ? (latestDet.reviewStatus as RevSt)
    : typeof latestDet.reviewPassed === "boolean"
      ? latestDet.reviewPassed
        ? "passed"
        : detFailed
          ? "skipped"
          : "failed"
      : undefined;

  const hiddenGoalIdSet = new Set<string>(
    asArr(latestDet.hiddenGoalIds).filter((x): x is string => typeof x === "string"),
  );
  const specs = mf?.goals?.length
    ? mf.goals.slice(0, 50)
    : (latestChecks.length ? latestChecks : frontierChecks).map((c) => ({
        id: c.goalId,
        run: c.command,
        kind: undefined as Api.GoalProgress["kind"],
        hidden: hiddenGoalIdSet.has(c.goalId) || undefined,
        metric: c.metric,
        op: c.op,
        value: c.target,
        review: detReviewGoalIds ? detReviewGoalIds.has(c.goalId) : false,
        dependsOn: undefined as readonly string[] | undefined,
      }));
  const activeStageStatus: Api.GoalProgressStatus = mf?.build?.trim()
    ? "building"
    : mf?.check?.trim()
      ? "checking"
      : "measuring";

  const activeLaneByGoal = new Map<string, string>();
  const focusedLanes = Object.values(run.lanes)
    .filter((l): l is M.LaneState & { activeGoalId: string } => Boolean(l.activeGoalId))
    .sort((a, b) => {
      const compDiff =
        Number(a.activeGoalCompeting === true) - Number(b.activeGoalCompeting === true);
      if (compDiff !== 0) return compDiff;
      const statusDiff = Number(a.status !== "active") - Number(b.status !== "active");
      if (statusDiff !== 0) return statusDiff;
      return a.laneId.localeCompare(b.laneId);
    });
  for (const lane of focusedLanes) {
    if (!activeLaneByGoal.has(lane.activeGoalId)) {
      activeLaneByGoal.set(lane.activeGoalId, lane.laneId);
    }
  }

  const blockedNeedByGoal = new Map<string, string>();
  const openBlockedNeeds = Object.values(state.needs)
    .filter(
      (n) =>
        n.runId === run.runId &&
        n.status === "open" &&
        n.kind === "worker_blocked" &&
        n.advisory !== true,
    )
    .sort((a, b) => a.openedAt - b.openedAt || a.needId.localeCompare(b.needId));
  for (const need of openBlockedNeeds) {
    const gid = need.scope.goalId ?? need.blocker?.goalId;
    if (gid && !blockedNeedByGoal.has(gid)) {
      blockedNeedByGoal.set(gid, need.needId);
    }
  }

  const rawGoals: Api.GoalProgress[] = specs.map((g) => {
    const chk = latestChkByGoal.get(g.id);
    const fChk = frontierChkByGoal.get(g.id);
    const step = latestStepByGoal.get(g.id);
    const goalJob = jobByGoal.get(g.id);
    const revReq = mf?.goals?.length
      ? Boolean(mf.reviewPanel || g.review)
      : detReviewGoalIds
        ? detReviewGoalIds.has(g.id)
        : Boolean(detReq);
    const exRs: RevSt =
      latestEx?.reviewPassed === 1
        ? "passed"
        : latestEx?.reviewPassed === 0
          ? detFailed
            ? "skipped"
            : "failed"
          : "pending";
    const revSt: RevSt | undefined = revReq && latest ? (detRs ?? exRs) : undefined;
    const frontierRevSt: RevSt | undefined = revReq && frontierAtt ? frontierRevStRaw : undefined;
    const hasDetCmd = Boolean((g.run ?? "").trim());
    const cleanChk = (c?: Api.GoalCheckSummary) => (c && !c.notTargeted ? c : undefined);
    const isFrontierMet =
      frontierMetSet.has(g.id) &&
      (!revReq ||
        (frontierRevSt !== "failed" &&
          frontierRevSt !== "pending" &&
          (frontierRevSt !== "skipped" || hasDetCmd)));
    const frontierMetUsable =
      isFrontierMet &&
      !frontierPending &&
      !(latest && latest.attemptId === frontierAtt?.attemptId && latestPending);

    const settleLatest = (ok: boolean): Api.GoalProgressStatus => {
      if (!ok || (revReq && revSt === "failed")) return "failing";
      if (revReq && revSt === "skipped") return hasDetCmd ? "met" : "skipped";
      if ((revReq && revSt === "pending") || latestPending) return "pending_validation";
      return "met";
    };

    let status: Api.GoalProgressStatus = "unmeasured";
    let displayChk: Api.GoalCheckSummary | undefined = cleanChk(chk);
    let lastAttemptId: string | undefined;

    if (goalJob) {
      status = "measuring";
      displayChk = undefined;
      lastAttemptId = goalJob.attemptId;
    } else if (
      activeMultiStepJob &&
      (frontierMetUsable || !activeTargetSet || activeTargetSet.has(g.id))
    ) {
      if (frontierMetUsable) {
        status = "met";
        displayChk = cleanChk(fChk) ?? cleanChk(chk);
        lastAttemptId = frontierAtt?.attemptId ?? latest?.attemptId;
      } else {
        status = activeStageStatus;
        displayChk = undefined;
        lastAttemptId = activeMultiStepJob.attemptId;
      }
    } else if (carriedForwardSet.has(g.id) && !latestPending) {
      status = "carried_forward";
      displayChk = cleanChk(fChk) ?? cleanChk(chk);
      lastAttemptId = frontierAtt?.attemptId ?? latest?.attemptId;
    } else if (latestBlockedByBuild) {
      if (frontierMetUsable) {
        status = "met";
        displayChk = cleanChk(fChk) ?? cleanChk(chk);
        lastAttemptId = frontierAtt?.attemptId;
      } else {
        status = "blocked_by_build";
        displayChk = cleanChk(chk);
        lastAttemptId = latest?.attemptId;
      }
    } else if (latestCheckFailed) {
      if (frontierMetUsable) {
        status = "met";
        displayChk = cleanChk(fChk) ?? cleanChk(chk);
        lastAttemptId = frontierAtt?.attemptId;
      } else {
        status = "skipped";
        displayChk = cleanChk(chk);
        lastAttemptId = latest?.attemptId;
      }
    } else if (latest) {
      const champ = latest.attemptId === run.championAttemptId || latest.status === "promoted";
      const hasAgg =
        latestEx &&
        (latestEx.verifiersPassed !== undefined || latestEx.thresholdsPassed !== undefined);
      const hasTh = Boolean(g.metric && g.op && g.value !== undefined);
      if (step?.outcome === "skipped") {
        if (frontierMetUsable) {
          status = "met";
          displayChk = cleanChk(fChk) ?? cleanChk(chk);
          lastAttemptId = frontierAtt?.attemptId;
        } else {
          status = "skipped";
          displayChk = cleanChk(chk);
          lastAttemptId = latest.attemptId;
        }
      } else if (chk && !chk.notTargeted) {
        const sLatest = settleLatest(chk.passed);
        if (
          sLatest === "failing" &&
          frontierMetUsable &&
          frontierAtt?.attemptId !== latest.attemptId
        ) {
          status = "met";
          displayChk = cleanChk(fChk) ?? cleanChk(chk);
          lastAttemptId = frontierAtt?.attemptId;
        } else {
          status = sLatest;
          displayChk = chk;
          lastAttemptId = latest.attemptId;
        }
      } else if (chk?.notTargeted || latestChecks.length) {
        if (champ || latestPending) {
          status = "pending_validation";
          displayChk = undefined;
          lastAttemptId = latest.attemptId;
        } else if (frontierMetUsable) {
          status = "met";
          displayChk = cleanChk(fChk);
          lastAttemptId = frontierAtt?.attemptId;
        } else {
          const prior = priorEvaluatedByGoal.get(g.id);
          if (prior && !prior.check.passed) {
            status = "failing";
            displayChk = prior.check;
            lastAttemptId = prior.attempt.attemptId;
          } else {
            status = "unmeasured";
            displayChk = undefined;
            lastAttemptId = undefined;
          }
        }
      } else if (hasAgg) {
        status = settleLatest(
          latestEx.verifiersPassed === 1 && (!hasTh || latestEx.thresholdsPassed === 1),
        );
        lastAttemptId = latest.attemptId;
      } else if (latest.verdict?.outcome === "pass") {
        status =
          latestPending || (revReq && revSt === "pending" && latest.status !== "promoted")
            ? "pending_validation"
            : "met";
        lastAttemptId = latest.attemptId;
      } else if (latest.verdict?.outcome === "fail") {
        status = frontierMetUsable ? "met" : "failing";
        lastAttemptId = frontierMetUsable ? frontierAtt?.attemptId : latest.attemptId;
      }
    } else if (baselineBlockedByBuild) {
      status = "blocked_by_build";
    } else if (baselineCheckFailed) {
      status = "skipped";
    } else if (epochBaseline) {
      status = frontierMetSet.has(g.id) ? "met" : "failing";
    }

    const dependsOn = g.dependsOn?.length ? [...g.dependsOn.slice(0, 64)] : undefined;
    const activeLaneId = activeLaneByGoal.get(g.id);
    const blockedByNeedId = blockedNeedByGoal.get(g.id);

    return clean({
      id: g.id,
      command: g.run ?? "",
      kind: g.kind,
      hidden: g.hidden ? true : undefined,
      status,
      metric: g.metric ?? displayChk?.metric,
      op: g.op ?? displayChk?.op,
      target: g.value ?? displayChk?.target,
      actual: displayChk?.actual,
      reviewRequired: revReq || undefined,
      reviewStatus: revSt,
      lastAttemptId,
      detail: displayChk?.notTargeted ? undefined : displayChk?.detail,
      dependsOn,
      activeLaneId,
      blockedByNeedId,
    });
  });

  const specIds = new Set(rawGoals.map((g) => g.id));
  const metGoalIds = new Set<string>();
  for (const g of rawGoals) {
    if (g.status === "met" || g.status === "carried_forward") {
      metGoalIds.add(g.id);
    }
  }
  for (const gid of frontierMetSet) {
    if (!specIds.has(gid)) metGoalIds.add(gid);
  }
  const goals: Api.GoalProgress[] = rawGoals.map((g) => {
    if (!g.dependsOn?.length || g.status === "met" || g.status === "carried_forward") {
      return g;
    }
    const waitingOn = g.dependsOn.filter((depId) => !metGoalIds.has(depId)).slice(0, 64);
    return waitingOn.length > 0 ? { ...g, waitingOnGoalIds: waitingOn } : g;
  });
  const count = (st: Api.GoalProgressStatus) => goals.filter((g) => g.status === st).length;
  const reviewPending = goals.some(
    (g) => g.status === "pending_validation" || g.reviewStatus === "pending",
  );
  return {
    goals,
    building: count("building"),
    checking: count("checking"),
    blockedByBuild: count("blocked_by_build"),
    goalSummary: {
      met: count("met") + count("carried_forward"),
      total: goals.length,
      failing: count("failing"),
      measuring: count("measuring"),
      reviewPending,
    },
  };
}

function parseRowMeta(raw: unknown): Obj {
  if (typeof raw === "string") {
    try {
      return asObj(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return asObj(raw);
}

function buildResearchProgress(
  run: M.RunState,
  state: M.ControlState,
  mf?: CampaignManifest,
  kbRows: readonly Obj[] = [],
  opts?: Readonly<{
    liveResearchSources?: LiveResearchSources;
    kbResearchArchivedCount?: number;
  }>,
): Api.ResearchProgress {
  const all = attsOf(state, run.runId);
  const ep = epAtts(run, all);
  const latest = [...(ep.length ? ep : all)].reverse().find((a) => a.verdict);
  const res = asObj(asObj(latest?.verdict?.details).research);
  const extra = latest?.verdict?.metrics?.extra;
  const currentEpoch = run.judgeEpoch ?? 1;
  const rawOsc = run.config.oscillationRounds;
  const oscWindow =
    rawOsc !== undefined && Number.isFinite(rawOsc) && Math.trunc(rawOsc) >= 1
      ? Math.max(3, Math.trunc(rawOsc))
      : M.DEFAULT_RESEARCH_OSCILLATION_TEACHER_WINDOW;
  const hypotheses: Api.ResearchProgress["hypotheses"] = Object.values(run.hypotheses)
    .slice(0, 50)
    .map((h) => {
      const l = h.history.at(-1);
      const slice = h.resumedAtRound ? h.history.slice(h.resumedAtRound) : h.history;
      const isOscillating =
        h.status === "stalled" ||
        (h.status === "active" && M.detectResearchOscillation(slice, oscWindow) !== null);
      return clean({
        hypothesisId: h.hypothesisId,
        status: h.status,
        roundsCount: h.history.length,
        latestDecision: l?.decision,
        latestCertainty: l?.certainty,
        latestSummary: l?.summary.slice(0, 240),
        oscillating: isOscillating ? true : undefined,
      });
    });

  const qBySrc = new Map<string, number>();
  const citedMeta = new Map<string, { url: string; title: string }>();
  const seenCiteKeys = new Set<string>();
  let totalVerifiedQuotes = 0;
  const quotes: NonNullable<Api.ResearchProgress["quotes"]> = [];
  const recordQuote = (raw: {
    sourceId?: unknown;
    quote?: unknown;
    url?: unknown;
    title?: unknown;
    claim?: unknown;
  }) => {
    const sourceId = clip(raw.sourceId, 80);
    const quoteRaw = typeof raw.quote === "string" ? raw.quote.replace(/\s+/g, " ").trim() : "";
    const quote = quoteRaw ? quoteRaw.slice(0, 300) : undefined;
    if (!sourceId || !quote) return;
    const key = `${sourceId}\0${quoteRaw}`;
    if (seenCiteKeys.has(key)) return;
    seenCiteKeys.add(key);
    totalVerifiedQuotes += 1;
    const url = clip(raw.url, 500) ?? "";
    const title = clip(raw.title, 200) ?? url;
    if (!citedMeta.has(sourceId) && (url || title)) {
      citedMeta.set(sourceId, { url, title: title || sourceId });
    }
    qBySrc.set(sourceId, (qBySrc.get(sourceId) ?? 0) + 1);
    if (quotes.length < 20) {
      quotes.push(clean({ sourceId, title, url, quote, claim: clip(raw.claim, 200) }));
    }
  };

  for (const raw of asArr(res.verifiedCitations)) {
    recordQuote(asObj(raw));
  }
  let roundRejectedTotal = 0;
  for (const h of Object.values(run.hypotheses)) {
    for (const entry of h.history) {
      if (entry.verifiedCitations?.length) {
        for (const vc of entry.verifiedCitations) recordQuote(vc);
      }
      if (entry.rejectedCitationsCount && entry.rejectedCitationsCount > 0) {
        roundRejectedTotal += entry.rejectedCitationsCount;
      }
    }
  }

  type ResSrc = NonNullable<Api.ResearchProgress["sources"]>[number];
  const sources: ResSrc[] = [];
  const rawArch = asArr(res.archived);
  const rawBlk = asArr(res.blocked);
  const srcKb = new Map<string, number>();
  const kbSources: {
    id: number;
    sourceId: string;
    title: string;
    url: string;
    sha256Short?: string;
  }[] = [];
  const seenArchivedIds = new Set<string>();
  const seenUrls = new Set<string>();
  let archivedTotal = 0;
  let blockedTotal = 0;
  const addSrc = (s: ResSrc) => {
    if (sources.length < 40) sources.push(clean(s));
  };
  let reportItemId: number | undefined;
  let anyDoc: number | undefined;
  const wantRef = clip(res.reportRef, 160);
  for (const r of kbRows) {
    const id = nn(Number(r.id));
    const kind = String(r.kind ?? "");
    const ref = String(r.ref ?? "");
    if (id === undefined) continue;
    if (kind === "source") {
      const meta = parseRowMeta(r.meta);
      const rowEpoch = nn(meta.judgeEpoch);
      if (rowEpoch !== undefined && rowEpoch !== currentEpoch) continue;
      if (rowEpoch === undefined && currentEpoch !== 1 && rawArch.length === 0) continue;
      const sid = (
        clip(meta.sourceId, 80) ?? (ref.startsWith("source:") ? ref.slice(7) : ref)
      ).slice(0, 80);
      if (!sid) continue;
      if (!srcKb.has(sid)) srcKb.set(sid, id);
      const url = clip(meta.url, 500) ?? "";
      const sha256Short =
        clip(meta.sha256Short, 32) ??
        (typeof meta.sha256 === "string" && meta.sha256.trim()
          ? meta.sha256.trim().slice(0, 12)
          : undefined);
      kbSources.push({
        id,
        sourceId: sid,
        title: clip(r.title, 200) ?? (url || sid),
        url,
        ...(sha256Short ? { sha256Short } : {}),
      });
    } else if (kind === "doc") {
      anyDoc ??= id;
      if ((wantRef && ref === wantRef) || (reportItemId === undefined && ref.startsWith("report:")))
        reportItemId = id;
    }
  }
  kbSources.sort((a, b) => a.id - b.id);

  const registerArchived = (entry: {
    sourceId: string;
    title: string;
    url: string;
    sha256Short?: string;
    kbItemId?: number;
  }) => {
    if (seenArchivedIds.has(entry.sourceId)) return;
    seenArchivedIds.add(entry.sourceId);
    if (entry.url) seenUrls.add(entry.url);
    archivedTotal += 1;
    addSrc({
      sourceId: entry.sourceId,
      title: entry.title || entry.url || entry.sourceId,
      url: entry.url,
      status: "archived",
      verifiedQuotes: qBySrc.get(entry.sourceId) ?? 0,
      ...(entry.sha256Short ? { sha256Short: entry.sha256Short } : {}),
      kbItemId: entry.kbItemId ?? srcKb.get(entry.sourceId),
    });
  };

  for (const raw of rawArch) {
    const o = asObj(raw);
    const sourceId = clip(o.sourceId, 80);
    const url = clip(o.url, 500);
    if (!sourceId || !url) continue;
    registerArchived({
      sourceId,
      title: clip(o.title, 200) ?? url,
      url,
      sha256Short: clip(o.sha256Short, 32),
    });
  }
  for (const live of opts?.liveResearchSources?.archived ?? []) {
    const sourceId = clip(live.sourceId, 80);
    const url = clip(live.url, 500) ?? "";
    if (!sourceId) continue;
    const sha256Short =
      clip(live.sha256Short, 32) ??
      (typeof live.sha256 === "string" && live.sha256.trim()
        ? live.sha256.trim().slice(0, 12)
        : undefined);
    registerArchived({
      sourceId,
      title: clip(live.title, 200) ?? (url || sourceId),
      url,
      sha256Short,
    });
  }
  for (const ks of kbSources) {
    registerArchived({
      sourceId: ks.sourceId,
      title: ks.title,
      url: ks.url,
      sha256Short: ks.sha256Short,
      kbItemId: ks.id,
    });
  }
  for (const [sourceId, meta] of citedMeta) {
    if (seenArchivedIds.has(sourceId)) continue;
    if (meta.url && seenUrls.has(meta.url)) continue;
    registerArchived({
      sourceId,
      title: meta.title,
      url: meta.url,
    });
  }

  const registerBlocked = (urlRaw: unknown, reasonRaw: unknown) => {
    const url = clip(urlRaw, 500);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    blockedTotal += 1;
    addSrc({
      sourceId: `blocked_${blockedTotal}`,
      title: url.slice(0, 200),
      url,
      status: "blocked",
      verifiedQuotes: 0,
      reason: clip(reasonRaw, 200),
    });
  };
  for (const raw of rawBlk) {
    const o = asObj(raw);
    registerBlocked(o.url, o.reason);
  }
  for (const liveBlk of opts?.liveResearchSources?.blocked ?? []) {
    registerBlocked(liveBlk.url, liveBlk.reason);
  }
  (mf?.seeds ?? []).forEach((url, i) => {
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    addSrc({
      sourceId: `seed_${i + 1}`,
      title: url.slice(0, 200),
      url: url.slice(0, 500),
      status: "queued",
      verifiedQuotes: 0,
    });
  });
  const evidence = clean({
    sourcesArchived: Math.max(
      archivedTotal,
      nn(extra?.sourcesArchived) ?? 0,
      opts?.kbResearchArchivedCount ?? 0,
    ),
    seedsBlocked: Math.max(blockedTotal, rawBlk.length),
    verifiedQuotes: Math.max(totalVerifiedQuotes, nn(extra?.verifiedQuotes) ?? 0),
    rejectedQuotes: Math.max(
      asArr(res.rejectedCitations).length,
      nn(extra?.fabricatedQuotes) ?? 0,
      roundRejectedTotal,
    ),
    reportItemId: reportItemId ?? anyDoc,
  });
  const normalizedQuestions = run.researchQuestions?.length
    ? run.researchQuestions
    : mf
      ? normalizeManifestResearchQuestions(mf)
      : [];
  return clean({
    topic: mf?.objective?.trim() || mf?.topic?.trim() || clip(res.topic, 200) || run.campaignId,
    questions: normalizedQuestions.map((q) => q.text).slice(0, 30),
    hypotheses,
    evidence,
    sources: sources.length ? sources : undefined,
    quotes: quotes.length ? quotes : undefined,
  });
}

export function summarizeRunForList(ctx: ListCtx) {
  const { run, state, manifest: mf } = ctx;
  const plugin = ctx.pluginHost?.campaigns.get(run.mode);
  let pProg = ctx.pluginProgress;
  if (!ctx.pluginProgressResolved && !pProg && plugin) {
    try {
      const out = plugin.summarizeRun(pluginCtx(ctx));
      if (out && typeof (out as PromiseLike<unknown>).then === "function")
        void Promise.resolve(out).catch(() => {
          // Fault-isolate async plugin rejection when caller uses synchronous summarizeRunForList.
        });
      else pProg = clampPluginOut(plugin, out);
    } catch {
      // Fault-isolate throwing CampaignPlugin.summarizeRun so sync list callers degrade cleanly.
    }
  }
  const hasRepository =
    plugin?.hasRepository ??
    (run.mode === "research" ? Boolean(mf?.repo?.trim() || ctx.repoUrl?.trim()) : true);
  const atts = attsOf(state, run.runId);
  const pausedInfo = M.summarizeAllLanesPaused(state, run, mf?.parallelism?.workerLanes);
  let goalSummary: Api.GoalSummary | undefined;
  let sum = pl(atts.length, "attempt");
  if (run.mode === "goal") {
    const gp = buildGoalProgress(run, state, mf);
    goalSummary = gp.goalSummary;
    const { met, total, failing, measuring, reviewPending } = goalSummary;
    const base = `${met} / ${total} goals met`;
    sum = !total
      ? atts.length
        ? pl(atts.length, "attempt")
        : "No goals configured"
      : gp.building
        ? `${base} · building`
        : gp.checking
          ? `${base} · checking`
          : measuring
            ? `${base} · ${measuring} measuring`
            : gp.blockedByBuild && met < total
              ? `${base} · blocked by build`
              : reviewPending
                ? `${base} · review pending`
                : failing && met < total
                  ? `${base} · ${failing} failing`
                  : !met && !epAtts(run, atts).length
                    ? `${base} · pending`
                    : base;
  } else if (run.mode === "research") {
    const rp =
      ctx.detailResearch ??
      buildResearchProgress(run, state, mf, [], {
        ...(ctx.liveResearchSources ? { liveResearchSources: ctx.liveResearchSources } : {}),
        ...(ctx.kbResearchArchivedCount !== undefined
          ? { kbResearchArchivedCount: ctx.kbResearchArchivedCount }
          : {}),
      });
    const { verifiedQuotes: vq, sourcesArchived: sa } = rp.evidence;
    const [h, qs, sn] = [rp.hypotheses.length, rp.questions.length, mf?.seeds?.length ?? 0];
    sum =
      vq || sa
        ? `${pl(vq, "verified quote")} · ${pl(sa, "source")}${h ? ` · ${h} hyp` : ""}`
        : h
          ? `${pl(h, "hypothesis", "hypotheses")} active`
          : qs
            ? `${pl(qs, "question")}${sn ? ` · ${pl(sn, "seed")}` : ""}`
            : mf?.objective?.trim() || mf?.topic?.trim() || "Research queued";
  } else if (hasPrimaryMetric(run.mode, mf)) {
    const mn = ctx.metricName ?? mf?.score?.metric ?? "time_s";
    const { championDeltaPct: d, championMetric: cm, baselineMetric: bm } = ctx;
    sum =
      d !== undefined
        ? `${mn}: ${cm !== undefined ? `${cm} ` : ""}(${d >= 0 ? "+" : ""}${d.toFixed(1)}%)`
        : cm !== undefined
          ? `${mn}: ${cm}`
          : bm !== undefined
            ? `Baseline ${mn}: ${bm}`
            : atts.length
              ? `${pl(atts.length, "attempt")} · no champion yet`
              : `Awaiting baseline (${mn})`;
  }
  if (pausedInfo.allPaused && pausedInfo.label && run.mode !== "research")
    sum = `${sum} · ${pausedInfo.label}`;
  return clean({
    progressSummary: (pProg?.summary ?? sum).slice(0, 160),
    hasRepository,
    allLanesPaused: pausedInfo.allPaused,
    goalSummary,
  });
}

export async function buildRunDetailProgress(
  ctx: BaseCtx &
    Readonly<{
      kbRows?: readonly Obj[];
      liveResearchSources?: LiveResearchSources;
    }>,
) {
  const { run, state, manifest: mf, kbRows, liveResearchSources } = ctx;
  const campaignProgress = await resolveCampaignPluginProgress(ctx);
  return clean({
    objective: mf?.objective?.trim() || undefined,
    scoreMinEffect: hasPrimaryMetric(run.mode, mf) ? fin(mf?.score?.minEffect) : undefined,
    guards: mf?.guards?.length ? mf.guards.slice(0, 20).map((g) => ({ ...g })) : undefined,
    secondaryMetrics: mf?.secondaryMetrics?.length
      ? mf.secondaryMetrics.slice(0, 20).map((m) => ({ ...m }))
      : undefined,
    goals: run.mode === "goal" ? buildGoalProgress(run, state, mf).goals : undefined,
    goalFrontier: run.mode === "goal" ? buildGoalFrontierSummary(run) : undefined,
    research:
      run.mode === "research"
        ? buildResearchProgress(run, state, mf, kbRows, {
            ...(liveResearchSources ? { liveResearchSources } : {}),
          })
        : undefined,
    campaignProgress,
  });
}
