import type * as Api from "@thermite/core/api";
import type { CampaignManifest } from "@thermite/core/campaign";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";

type Obj = Record<string, unknown>;
type RevSt = "passed" | "failed" | "pending";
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
  }>;

const OPS = new Set<M.GuardOp>(["<", "<=", ">", ">=", "=="]);
const P_STATES = new Set<P.CampaignProgressState>(["met", "failing", "running", "pending", "info"]);
const REV_STATES = new Set<RevSt>(["passed", "failed", "pending"]);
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
    out.push(
      clean({
        goalId,
        command,
        passed: o.passed,
        metric: clip(o.metric, 128),
        op,
        target: fin(o.target),
        actual: fin(o.actual),
        detail: clip(o.detail, 200),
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

function buildGoalProgress(run: M.RunState, state: M.ControlState, mf?: CampaignManifest) {
  const activeRunJobs = jobsOf(state, run.runId);
  const jobByGoal = new Map<string, M.JobState>();
  for (const j of activeRunJobs) if (j.goalId) jobByGoal.set(j.goalId, j);
  const activeMultiStepJob =
    jobByGoal.size === 0 ? activeRunJobs.find((j) => j.kind === "experiment") : undefined;
  const latest = [...epAtts(run, attsOf(state, run.runId))].reverse().find((a) => a.verdict);
  const det = asObj(latest?.verdict?.details);
  const ex = latest?.verdict?.metrics?.extra;
  const checks = latest ? (extractAttemptGoalChecks(latest) ?? []) : [];
  const chkByGoal = new Map(checks.map((c) => [c.goalId, c]));
  const lid = latest?.attemptId ?? "";
  const held = Boolean(latest && (latest.status === "held" || latest.pendingNeedId !== undefined));
  const pending =
    held || Boolean(lid && (run.pendingAudits[lid] || run.pendingRejudges.includes(lid)));
  const detReq = typeof det.reviewRequired === "boolean" ? det.reviewRequired : undefined;
  const detRs: RevSt | undefined = REV_STATES.has(det.reviewStatus as RevSt)
    ? (det.reviewStatus as RevSt)
    : typeof det.reviewPassed === "boolean"
      ? det.reviewPassed
        ? "passed"
        : "failed"
      : undefined;
  const specs = mf?.goals?.length
    ? mf.goals.slice(0, 50)
    : checks.map((c) => ({
        id: c.goalId,
        run: c.command,
        metric: c.metric,
        op: c.op,
        value: c.target,
        review: false,
      }));
  const goals: Api.GoalProgress[] = specs.map((g) => {
    const chk = chkByGoal.get(g.id);
    const job = jobByGoal.get(g.id) ?? activeMultiStepJob;
    const revReq = Boolean(g.review || mf?.reviewPanel || detReq);
    const exRs: RevSt =
      ex?.reviewPassed === 1 ? "passed" : ex?.reviewPassed === 0 ? "failed" : "pending";
    const revSt: RevSt | undefined = revReq && latest ? (detRs ?? exRs) : undefined;
    const settle = (ok: boolean): Api.GoalProgressStatus =>
      !ok || (revReq && revSt === "failed")
        ? "failing"
        : (revReq && revSt === "pending") || pending
          ? "pending_validation"
          : "met";
    let status: Api.GoalProgressStatus = "unmeasured";
    if (job) status = "measuring";
    else if (latest) {
      const champ = latest.attemptId === run.championAttemptId || latest.status === "promoted";
      const hasAgg = ex && (ex.verifiersPassed !== undefined || ex.thresholdsPassed !== undefined);
      const hasTh = Boolean(g.metric && g.op && g.value !== undefined);
      if (chk) status = settle(chk.passed);
      else if (checks.length) status = champ || pending ? "pending_validation" : "unmeasured";
      else if (hasAgg)
        status = settle(ex.verifiersPassed === 1 && (!hasTh || ex.thresholdsPassed === 1));
      else if (latest.verdict?.outcome === "pass")
        status =
          pending || (revReq && revSt === "pending" && latest.status !== "promoted")
            ? "pending_validation"
            : "met";
      else if (latest.verdict?.outcome === "fail") status = "failing";
    }
    return clean({
      id: g.id,
      command: g.run,
      status,
      metric: g.metric ?? chk?.metric,
      op: g.op ?? chk?.op,
      target: g.value ?? chk?.target,
      actual: chk?.actual,
      reviewRequired: revReq || undefined,
      reviewStatus: revSt,
      lastAttemptId:
        job?.attemptId ?? (latest && (chk || !checks.length) ? latest.attemptId : undefined),
      detail: chk?.detail,
    });
  });
  const count = (st: Api.GoalProgressStatus) => goals.filter((g) => g.status === st).length;
  const reviewPending = goals.some(
    (g) => g.status === "pending_validation" || g.reviewStatus === "pending",
  );
  return {
    goals,
    goalSummary: {
      met: count("met"),
      total: goals.length,
      failing: count("failing"),
      measuring: count("measuring"),
      reviewPending,
    },
  };
}

function buildResearchProgress(
  run: M.RunState,
  state: M.ControlState,
  mf?: CampaignManifest,
  kbRows: readonly Obj[] = [],
): Api.ResearchProgress {
  const all = attsOf(state, run.runId);
  const ep = epAtts(run, all);
  const latest = [...(ep.length ? ep : all)].reverse().find((a) => a.verdict);
  const res = asObj(asObj(latest?.verdict?.details).research);
  const extra = latest?.verdict?.metrics?.extra;
  const hypotheses: Api.ResearchProgress["hypotheses"] = Object.values(run.hypotheses)
    .slice(0, 50)
    .map((h) => {
      const l = h.history.at(-1);
      return clean({
        hypothesisId: h.hypothesisId,
        status: h.status,
        roundsCount: h.history.length,
        latestDecision: l?.decision,
        latestCertainty: l?.certainty,
        latestSummary: l?.summary.slice(0, 240),
        oscillating: h.status === "stalled" ? true : undefined,
      });
    });
  const qBySrc = new Map<string, number>();
  const quotes: NonNullable<Api.ResearchProgress["quotes"]> = [];
  for (const raw of asArr(res.verifiedCitations)) {
    const o = asObj(raw);
    const sourceId = clip(o.sourceId, 80);
    const quote = clip(o.quote, 300);
    if (quotes.length >= 20 || !sourceId || !quote) continue;
    const url = clip(o.url, 500) ?? "";
    qBySrc.set(sourceId, (qBySrc.get(sourceId) ?? 0) + 1);
    quotes.push(
      clean({ sourceId, title: clip(o.title, 200) ?? url, url, quote, claim: clip(o.claim, 200) }),
    );
  }
  type ResSrc = NonNullable<Api.ResearchProgress["sources"]>[number];
  const sources: ResSrc[] = [];
  const rawArch = asArr(res.archived);
  const rawBlk = asArr(res.blocked);
  const srcKb = new Map<string, number>();
  const seen = new Set<string>();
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
      const sid = (ref.startsWith("source:") ? ref.slice(7) : ref).slice(0, 80);
      if (sid && !srcKb.has(sid)) srcKb.set(sid, id);
      if (sid && !rawArch.length)
        addSrc({
          sourceId: sid,
          title: String(r.title ?? "").slice(0, 200),
          url: "",
          status: "archived",
          verifiedQuotes: qBySrc.get(sid) ?? 0,
          kbItemId: id,
        });
    } else if (kind === "doc") {
      anyDoc ??= id;
      if ((wantRef && ref === wantRef) || (reportItemId === undefined && ref.startsWith("report:")))
        reportItemId = id;
    }
  }
  for (const raw of rawArch) {
    const o = asObj(raw);
    const sourceId = clip(o.sourceId, 80);
    const url = clip(o.url, 500);
    if (!sourceId || !url) continue;
    seen.add(url);
    addSrc({
      sourceId,
      title: clip(o.title, 200) ?? url,
      url,
      status: "archived",
      verifiedQuotes: qBySrc.get(sourceId) ?? 0,
      sha256Short: clip(o.sha256Short, 32),
      kbItemId: srcKb.get(sourceId),
    });
  }
  rawBlk.forEach((raw, i) => {
    const o = asObj(raw);
    const url = clip(o.url, 500);
    if (!url) return;
    seen.add(url);
    addSrc({
      sourceId: `blocked_${i + 1}`,
      title: url.slice(0, 200),
      url,
      status: "blocked",
      verifiedQuotes: 0,
      reason: clip(o.reason, 200),
    });
  });
  (mf?.seeds ?? []).forEach((url, i) => {
    if (seen.has(url)) return;
    seen.add(url);
    addSrc({
      sourceId: `seed_${i + 1}`,
      title: url.slice(0, 200),
      url: url.slice(0, 500),
      status: "queued",
      verifiedQuotes: 0,
    });
  });
  const evidence = clean({
    sourcesArchived:
      rawArch.length ||
      nn(extra?.sourcesArchived) ||
      sources.filter((s) => s.status === "archived").length,
    seedsBlocked: rawBlk.length,
    verifiedQuotes: Math.max(quotes.length, nn(extra?.verifiedQuotes) ?? 0),
    rejectedQuotes: Math.max(asArr(res.rejectedCitations).length, nn(extra?.fabricatedQuotes) ?? 0),
    reportItemId: reportItemId ?? anyDoc,
  });
  return clean({
    topic: mf?.topic ?? clip(res.topic, 200) ?? run.campaignId,
    questions: (mf?.questions ?? []).slice(0, 30),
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
  let goalSummary: Api.GoalSummary | undefined;
  let sum = pl(atts.length, "attempt");
  if (run.mode === "goal") {
    goalSummary = buildGoalProgress(run, state, mf).goalSummary;
    const { met, total, failing, measuring, reviewPending } = goalSummary;
    const base = `${met} / ${total} goals met`;
    sum = !total
      ? atts.length
        ? pl(atts.length, "attempt")
        : "No goals configured"
      : measuring
        ? `${base} · ${measuring} measuring`
        : reviewPending
          ? `${base} · review pending`
          : failing && met < total
            ? `${base} · ${failing} failing`
            : !met && !epAtts(run, atts).length
              ? `${base} · pending`
              : base;
  } else if (run.mode === "research") {
    const rp = buildResearchProgress(run, state, mf);
    const { verifiedQuotes: vq, sourcesArchived: sa } = rp.evidence;
    const [h, qs, sn] = [rp.hypotheses.length, rp.questions.length, mf?.seeds?.length ?? 0];
    sum =
      vq || sa
        ? `${pl(vq, "verified quote")} · ${pl(sa, "source")}${h ? ` · ${h} hyp` : ""}`
        : h
          ? `${pl(h, "hypothesis", "hypotheses")} active`
          : qs
            ? `${pl(qs, "question")}${sn ? ` · ${pl(sn, "seed")}` : ""}`
            : mf?.topic?.trim() || "Research queued";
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
  return clean({
    progressSummary: (pProg?.summary ?? sum).slice(0, 160),
    hasRepository,
    goalSummary,
  });
}

export async function buildRunDetailProgress(ctx: BaseCtx & Readonly<{ kbRows?: readonly Obj[] }>) {
  const { run, state, manifest: mf, kbRows } = ctx;
  const campaignProgress = await resolveCampaignPluginProgress(ctx);
  return clean({
    objective: mf?.objective?.trim() || undefined,
    scoreMinEffect: hasPrimaryMetric(run.mode, mf) ? fin(mf?.score?.minEffect) : undefined,
    guards: mf?.guards?.length ? mf.guards.slice(0, 20).map((g) => ({ ...g })) : undefined,
    secondaryMetrics: mf?.secondaryMetrics?.length
      ? mf.secondaryMetrics.slice(0, 20).map((m) => ({ ...m }))
      : undefined,
    goals: run.mode === "goal" ? buildGoalProgress(run, state, mf).goals : undefined,
    research: run.mode === "research" ? buildResearchProgress(run, state, mf, kbRows) : undefined,
    campaignProgress,
  });
}
