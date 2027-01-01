import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type AuditFinding,
  type AuditFindingSeverity,
  type CampaignManifest,
  CORE_ACTIONS,
  type ControlState,
  type CoreActionHandlers,
  cliCommandPath,
  compileMcpTools,
  createDoorExecutor,
  createGrantFromProfile,
  createInitialState,
  DOMAIN_EVENT_TYPES,
  type DomainEvent,
  eventToSubject,
  formatGitDeliveryNote,
  getCoreAction,
  hasCampaignHiddenEvaluation,
  hasHeldPassingGoalAttempt,
  hasOpenBlockingNeedOnLane,
  isThermiteError,
  type LaneResetMode,
  mcpToolName,
  type NeedKind,
  type NeedScope,
  parseCampaignYaml,
  type ReplayEntry,
  type RunConfig,
  RunDetailSchema,
  RunSummarySchema,
  reduce,
  replay,
  resolveConfiguredWorkerLaneIds,
  summarizeAllLanesPaused,
} from "../src/index.ts";

const NOW = 1_767_170_000_000;
const OWNER = { principalId: "owner-1", principalKind: "owner_session" as const };
const eq = (a: unknown, b: unknown) => assert.equal(a, b);
const deq = (a: unknown, b: unknown) => assert.deepEqual(a, b);
const runOf = (s: ControlState, id: string) => {
  const r = s.runs[id];
  assert.ok(r !== undefined);
  return r;
};
const apply = (s: ControlState, ...evs: DomainEvent[]) =>
  evs.reduce((cur, ev, idx) => reduce(cur, ev, NOW + idx + 1).state, s);
const rst = (
  runId: string,
  laneId: string,
  mode: LaneResetMode,
  sessionGen: number,
  x: Partial<Extract<DomainEvent, { readonly type: "lane.reset" }>> = {},
): DomainEvent => ({ type: "lane.reset", runId, laneId, mode, sessionGen, ...x });
const ned = (
  runId: string,
  needId: string,
  kind: NeedKind,
  scope: NeedScope,
  x: Partial<Extract<DomainEvent, { readonly type: "need.opened" }>> = {},
): DomainEvent => ({ type: "need.opened", runId, needId, kind, scope, summary: kind, ...x });
const resNeed = (runId: string, needId: string, resolution: "approve" | "resume"): DomainEvent => ({
  type: "need.resolved",
  runId,
  needId,
  resolution,
  actor: OWNER,
});
const sub = (runId: string, attemptId: string, laneId: string): DomainEvent => ({
  type: "attempt.submitted",
  runId,
  attemptId,
  laneId,
  commitRef: `sha-${attemptId}`,
  summary: "c",
  judgeEpoch: 1,
});
const passJudge = (runId: string, attemptId: string): DomainEvent => ({
  type: "attempt.judged",
  runId,
  attemptId,
  verdict: {
    outcome: "pass",
    details: { goalChecks: [{ goalId: "g1", passed: true }], stage: "pass" },
  },
  judgePlugin: "goal",
  judgeVersion: "1",
  judgeEpoch: 1,
});
const adv = (runId: string, targetId: string, finding: AuditFinding): DomainEvent => ({
  type: "advisor.completed",
  runId,
  role: "auditor",
  targetId,
  finding,
});
const mkRun = (
  runId: string,
  mode: "goal" | "hill_climb" | "research" = "goal",
  cfg: Partial<RunConfig> = {},
  x: Partial<Extract<DomainEvent, { readonly type: "run.created" }>> = {},
): ControlState => {
  const config: RunConfig = { mode, live: false, gitPolicy: { onChampion: "none" }, ...cfg };
  return reduce(
    createInitialState(),
    { type: "run.created", runId, campaignId: "c1", mode, config, ...x },
    NOW,
  ).state;
};

describe("Wave 0: lane.reset reducer, Need walls & Q4A manual pause preservation", () => {
  it("handles all 4 lane.reset modes deterministically with live-vs-replay parity", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();
    const push = (ev: DomainEvent, now: number) => {
      const res = reduce(s, ev, now);
      const pg = res.effects.find((ef) => ef.kind === "persist_pg");
      if (pg) for (const st of pg.events) log.push({ seq: st.seq, event: st.event, now: st.at });
      s = res.state;
    };
    const cfg: RunConfig = {
      mode: "goal",
      live: false,
      gitPolicy: { onChampion: "none" },
      parallelism: { workerLanes: 2 },
    };
    const ideaEv: DomainEvent = {
      type: "idea.enqueued",
      runId: "r1",
      ideaId: "idea-1",
      title: "Fix",
      priority: "high",
      payload: { mode: "goal", targetGoalIds: ["g1"] },
      provenance: { producerKind: "owner", producerId: "owner-1" },
    };
    const wipEv: DomainEvent = {
      type: "lane.wip_updated",
      runId: "r1",
      laneId: "lane-1",
      workingPhase: "working",
      wipRef: "refs/thermite/runs/r1/wip/lane-1",
      wipCommitRef: "sha-wip-1",
      wipTreeHash: "tree-1",
      wipBaseCommitRef: "sha-base",
      wipSummary: "partial",
      wipTurns: 2,
      sessionGen: 1,
      noSubmitTurns: 3,
      previewErrorHash: "err-1",
    };
    push({ type: "run.created", runId: "r1", campaignId: "c1", mode: "goal", config: cfg }, 1_000);
    push(
      { type: "lane.goal_assigned", runId: "r1", laneId: "lane-1", goalId: "g1", competing: true },
      1_100,
    );
    push(ideaEv, 1_150);
    push({ type: "idea.claimed", runId: "r1", ideaId: "idea-1", laneId: "lane-1" }, 1_200);
    push(wipEv, 1_300);

    // 1. fresh_session preserves WIP/goal/idea, bumps sessionGen, resets preview error streak
    push(rst("r1", "lane-1", "fresh_session", 2, { actor: OWNER }), 1_400);
    let l1 = runOf(s, "r1").lanes["lane-1"];
    assert.ok(l1);
    deq(
      [l1.workingPhase, l1.sessionGen, l1.wipCommitRef, l1.wipTurns],
      ["idle", 2, "sha-wip-1", 2],
    );
    deq([l1.activeGoalId, l1.activeIdeaId, l1.identicalPreviewErrorStreak], ["g1", "idea-1", 0]);
    deq([l1.identicalPreviewErrorHash, s.runs.r1?.lastWorkerActivityAt], [undefined, 1_400]);

    // 2. discard_wip without shelved & clearActiveIdea=false: strips WIP, no fake shelvedCount
    push(rst("r1", "lane-1", "discard_wip", 3, { clearActiveIdea: false }), 1_500);
    l1 = runOf(s, "r1").lanes["lane-1"];
    assert.ok(l1);
    deq(
      [l1.sessionGen, l1.wipCommitRef, l1.activeGoalId, l1.activeIdeaId],
      [3, undefined, "g1", "idea-1"],
    );
    deq([l1.activeGoalCompeting, l1.noSubmitTurns, l1.shelvedCount], [true, 0, undefined]);

    // 3. discard_wip with shelved & clearActiveIdea=true: appends shelved, clears activeIdeaId
    const sh = { seq: 1, ref: "refs/thermite/runs/r1/shelved/lane-1/1", reason: "op", at: 1_600 };
    push(rst("r1", "lane-1", "discard_wip", 4, { clearActiveIdea: true, shelved: sh }), 1_600);
    l1 = runOf(s, "r1").lanes["lane-1"];
    assert.ok(l1);
    deq(
      [l1.sessionGen, l1.activeGoalId, l1.activeIdeaId, l1.shelvedCount],
      [4, "g1", undefined, 1],
    );
    eq(l1.recentShelved?.[0]?.ref, sh.ref);

    // 4. pause sets manual pause, never touches lastWorkerActivityAt; Q4A preserves manual on resume
    push(rst("r1", "lane-1", "pause", 4), 1_700);
    eq(runOf(s, "r1").lanes["lane-1"]?.pauseReason, "manual");
    eq(s.runs.r1?.lastWorkerActivityAt, 1_600);
    push(
      { type: "run.status_changed", runId: "r1", status: "paused", reason: "op", actor: OWNER },
      1_750,
    );
    push(
      { type: "run.status_changed", runId: "r1", status: "running", reason: "op", actor: OWNER },
      1_800,
    );
    const lManual = runOf(s, "r1").lanes["lane-1"];
    deq([lManual?.status, lManual?.pauseReason], ["paused", "manual"]);

    // 5. resume unpauses manual lane, clears pauseReason, bumps sessionGen, updates activity
    push(rst("r1", "lane-1", "resume", 5), 1_900);
    l1 = runOf(s, "r1").lanes["lane-1"];
    assert.ok(l1);
    deq([l1.status, l1.pauseReason, l1.sessionGen, l1.noSubmitTurns], ["active", undefined, 5, 0]);
    eq(s.runs.r1?.lastWorkerActivityAt, 1_900);
    deq(replay(createInitialState(), log), s);
    eq(eventToSubject(rst("r1", "lane-1", "pause", 5), "r1"), "t.run.r1.ev.lane_reset");
  });

  it("blocks pause->resume audit_hold bypass, non-manual resume, research mode & preserves awaiting_verdict", () => {
    let s = apply(
      mkRun("rs", "goal", { parallelism: { workerLanes: 2 } }),
      sub("rs", "a1", "lane-1"),
    );
    const modes: readonly [LaneResetMode, number][] = [
      ["fresh_session", 1],
      ["discard_wip", 2],
      ["pause", 2],
      ["resume", 3],
    ];
    for (const [m, g] of modes) {
      s = apply(s, rst("rs", "lane-1", m, g));
      eq(runOf(s, "rs").lanes["lane-1"]?.workingPhase, "awaiting_verdict");
    }
    s = apply(s, ned("rs", "n-ah", "audit_hold", { attemptId: "a1", laneId: "lane-1" }));
    const p1 = reduce(s, rst("rs", "lane-1", "pause", 3), NOW + 60);
    const p2 = reduce(p1.state, rst("rs", "lane-1", "resume", 4), NOW + 70);
    deq([p1.effects, p1.state.runs.rs?.lanes["lane-1"]?.pauseReason], [[], "audit_hold"]);
    deq([p2.effects, p2.state.runs.rs?.lanes["lane-1"]?.pauseReason], [[], "audit_hold"]);
    deq(reduce(s, rst("rs", "lane-2", "resume", 1), NOW + 80).effects, []);
    deq(
      reduce(mkRun("rr", "research"), rst("rr", "lane-1", "fresh_session", 1), NOW + 90).effects,
      [],
    );
  });
});

describe("Wave 0: topology, blocking Needs, all-lanes-paused, git note & hidden eval helpers", () => {
  it("resolveConfiguredWorkerLaneIds matches topology and rejects bogus/research lanes", () => {
    deq(resolveConfiguredWorkerLaneIds(runOf(mkRun("r0", "research"), "r0")), []);
    const exp = runOf(mkRun("r1", "goal", { parallelism: { workerLanes: 2 } }), "r1");
    deq(resolveConfiguredWorkerLaneIds(exp), ["lane-1", "lane-2"]);
    eq(resolveConfiguredWorkerLaneIds(exp).includes("bogus"), false);
    deq(resolveConfiguredWorkerLaneIds(exp, 3), ["lane-1", "lane-2", "lane-3"]);
    eq(resolveConfiguredWorkerLaneIds(exp, 99).length, 64);
    const pools = [
      { poolId: "p1", role: { laneId: "lane-1" }, machineId: "m1" },
      { poolId: "p2", role: { laneId: "lane-2" }, machineId: "m1" },
      { poolId: "pj", role: "judge" as const, machineId: "m2" },
    ];
    deq(
      resolveConfiguredWorkerLaneIds(
        runOf(mkRun("r2", "hill_climb", { resources: { pools } }), "r2"),
      ),
      ["lane-1", "lane-2"],
    );
    const machines = [{ machineId: "m1" }, { machineId: "m2" }];
    deq(
      resolveConfiguredWorkerLaneIds(
        runOf(mkRun("r3", "hill_climb", { resources: { machines } }), "r3"),
      ),
      ["lane-1", "lane-2"],
    );
    deq(resolveConfiguredWorkerLaneIds(runOf(mkRun("r4", "goal"), "r4")), ["lane-1"]);
  });

  it("hasOpenBlockingNeedOnLane checks blocking kinds, attempt-derived laneId & ignores advisory/resolved", () => {
    const r0 = mkRun("rn", "goal", { parallelism: { workerLanes: 2 } });
    let s = apply(
      r0,
      sub("rn", "a1", "lane-1"),
      ned("rn", "n1", "worker_blocked", { laneId: "lane-1" }, { advisory: true }),
      ned("rn", "n2", "approval", { attemptId: "a1", laneId: "lane-1" }),
    );
    eq(hasOpenBlockingNeedOnLane(s, "rn", "lane-1"), null);
    s = apply(s, ned("rn", "n3", "audit_hold", { attemptId: "a1" }));
    deq(hasOpenBlockingNeedOnLane(s, "rn", "lane-1"), { needId: "n3", kind: "audit_hold" });
    eq(hasOpenBlockingNeedOnLane(s, "rn", "lane-2"), null);
    s = apply(s, resNeed("rn", "n3", "approve"));
    eq(hasOpenBlockingNeedOnLane(s, "rn", "lane-1"), null);
    s = apply(s, ned("rn", "n4", "infra_paused", {}));
    deq(hasOpenBlockingNeedOnLane(s, "rn", "lane-2"), { needId: "n4", kind: "infra_paused" });
  });

  it("summarizeAllLanesPaused & hasHeldPassingGoalAttempt cover Goal, Hill-Climb, Research & unmaterialized", () => {
    const rs = mkRun("rr", "research");
    deq(summarizeAllLanesPaused(rs, runOf(rs, "rr")), { allPaused: false });

    const g0 = mkRun("rg", "goal", { parallelism: { workerLanes: 2 } });
    const g1 = apply(g0, rst("rg", "lane-1", "pause", 0));
    deq(summarizeAllLanesPaused(g1, runOf(g1, "rg")), { allPaused: false });
    const g2 = apply(g1, rst("rg", "lane-2", "pause", 0));
    deq(summarizeAllLanesPaused(g2, runOf(g2, "rg")), {
      allPaused: true,
      label: "all lanes paused (manual)",
    });
    const gp = apply(g2, {
      type: "run.status_changed",
      runId: "rg",
      status: "paused",
      reason: "op",
      actor: OWNER,
    });
    deq(summarizeAllLanesPaused(gp, runOf(gp, "rg")), { allPaused: false });

    const hs = apply(
      mkRun("rh", "goal", { parallelism: { workerLanes: 2 } }),
      sub("rh", "ap", "lane-1"),
      passJudge("rh", "ap"),
      ned("rh", "nah", "audit_hold", { attemptId: "ap", laneId: "lane-1" }),
    );
    const auditExpect = {
      allPaused: true,
      label: "all lanes paused (audit review)",
      parkedOnAuditHold: true,
    };
    eq(hasHeldPassingGoalAttempt(hs, runOf(hs, "rh")), true);
    deq(summarizeAllLanesPaused(hs, runOf(hs, "rh")), auditExpect);

    const hc1 = apply(
      mkRun("rhc", "hill_climb", { parallelism: { workerLanes: 2 } }),
      ned("rhc", "b1", "build_loop", { laneId: "lane-1" }),
      ned("rhc", "b2", "build_loop", { laneId: "lane-2" }),
    );
    deq(summarizeAllLanesPaused(hc1, runOf(hc1, "rhc")), {
      allPaused: true,
      label: "all lanes paused (breaker)",
    });
    const hc2 = apply(hc1, resNeed("rhc", "b2", "resume"), rst("rhc", "lane-2", "pause", 0));
    deq(summarizeAllLanesPaused(hc2, runOf(hc2, "rhc")), {
      allPaused: true,
      label: "all lanes paused",
    });

    const ha = apply(
      mkRun("rha", "hill_climb", { parallelism: { workerLanes: 1 } }),
      ned("rha", "at", "audit_timeout", { laneId: "lane-1" }),
    );
    deq(summarizeAllLanesPaused(ha, runOf(ha, "rha")), auditExpect);
  });

  it("formatGitDeliveryNote & hasCampaignHiddenEvaluation cover all modes and all 5 hidden sources", () => {
    const rRes = runOf(
      mkRun("rr", "research", { gitPolicy: { onChampion: "pr", branch: "b" } }),
      "rr",
    );
    eq(formatGitDeliveryNote(rRes), "");
    const prCfg = { gitPolicy: { onChampion: "pr" as const, branch: "t/opt", base: "main" } };
    const rPr = runOf(mkRun("rpr", "goal", prCfg, { gitMode: "remote_push" }), "rpr");
    assert.match(formatGitDeliveryNote(rPr), /git-sync.*"pr".*t\/opt.*main.*worker_blocked/i);
    assert.match(
      formatGitDeliveryNote(runOf(mkRun("rn", "hill_climb"), "rn")),
      /bare mirror.*worker_blocked/i,
    );
    const pushCfg = { gitPolicy: { onChampion: "push" as const, branch: "b" } };
    const rMir = runOf(mkRun("rm", "goal", pushCfg, { gitMode: "internal_mirror" }), "rm");
    assert.match(
      formatGitDeliveryNote(rMir),
      /internal_mirror.*bare mirror without remote pushes/i,
    );

    eq(hasCampaignHiddenEvaluation(undefined), false);
    eq(hasCampaignHiddenEvaluation(null), false);
    const pub = parseCampaignYaml("name: pub\nmode: hill_climb\nrun: ./b.sh\n").manifest;
    assert.ok(pub);
    eq(hasCampaignHiddenEvaluation(pub), false);
    const hidList: (CampaignManifest | undefined)[] = [
      { ...pub, judge: { hidden: { repo: { url: "https://example.test/h.git" } } } },
      { ...pub, judge: { hidden: { mounts: [{ artifact: "ds", target: "/h" }] } } },
      {
        ...pub,
        judge: { hidden: { dynamic: { script: "./g.py" } } },
      } as unknown as CampaignManifest,
      parseCampaignYaml(
        "name: g\nmode: goal\ngoals:\n  - id: g1\n    run: ./t.sh\n    hidden: true\n",
      ).manifest,
      parseCampaignYaml("name: c\nmode: hill_climb\nrun: ./b.sh\ncases:\n  h:\n    hidden: true\n")
        .manifest,
    ];
    for (const m of hidList) eq(hasCampaignHiddenEvaluation(m), true);
  });
});

describe("Wave 0: evaluateAuditFinding severity matrix & CORE_ACTIONS runs.reset_lane parity", () => {
  const pendingAudit = (rid: string) =>
    apply(
      mkRun(rid, "goal", { parallelism: { workerLanes: 1 } }),
      sub(rid, "a1", "lane-1"),
      passJudge(rid, "a1"),
    );

  it("keeps defect+low non-blocking with replay parity while holding defect(medium|high|critical|unset) & gaming", () => {
    const base = pendingAudit("r-low");
    const low = reduce(
      base,
      adv("r-low", "a1", { kind: "defect", severity: "low", summary: "nit" }),
      NOW + 10,
    );
    const rLow = runOf(low.state, "r-low");
    deq(
      [rLow.pendingAudits.a1, low.state.attempts.a1?.status, rLow.frontierAttemptId],
      [undefined, "judged", "a1"],
    );
    eq(Object.keys(low.state.needs).length, 0);
    const pg = low.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(pg);
    deq(
      replay(
        base,
        pg.events.map((st) => ({ seq: st.seq, event: st.event, now: st.at })),
      ),
      low.state,
    );

    // Historical v1.0.0-alpha.5 Goal logs persisted advisor.completed(defect, low) followed by
    // need.opened(audit_hold); replay() must not prematurely advance Goal frontier or supersede
    // queued Goal ideas before applying the trailing audit_hold need.
    const baseWithGoalIdea = apply(
      mkRun("r-legacy-low", "goal", { parallelism: { workerLanes: 1 } }),
      sub("r-legacy-low", "a0", "lane-1"),
      {
        type: "attempt.judged",
        runId: "r-legacy-low",
        attemptId: "a0",
        verdict: {
          outcome: "fail",
          details: { goalChecks: [{ goalId: "g1", passed: false }], stage: "partial" },
        },
        judgePlugin: "goal",
        judgeVersion: "1",
        judgeEpoch: 1,
      },
      {
        type: "run.frontier_updated",
        runId: "r-legacy-low",
        attemptId: "a0",
        reason: "owner pin",
        actor: OWNER,
      },
      sub("r-legacy-low", "a1", "lane-1"),
      passJudge("r-legacy-low", "a1"),
      {
        type: "idea.enqueued",
        runId: "r-legacy-low",
        ideaId: "idea-g1",
        title: "Refine goal g1",
        priority: "normal",
        dedupeKey: "k-g1",
        provenance: { producerKind: "owner", producerId: "o" },
        payload: { mode: "goal", targetGoalIds: ["g1"] },
      },
    );
    const prevRun = runOf(baseWithGoalIdea, "r-legacy-low");
    eq(prevRun.pinnedBaseAttemptId, "a0");
    const legacySeq = baseWithGoalIdea.seq;
    const legacyReplayed = replay(baseWithGoalIdea, [
      {
        seq: legacySeq + 1,
        now: NOW + 10,
        event: adv("r-legacy-low", "a1", {
          kind: "defect",
          severity: "low",
          summary: "legacy nit",
        }),
      },
      {
        seq: legacySeq + 2,
        now: NOW + 10,
        event: {
          type: "need.opened",
          needId: "need-legacy-hold",
          runId: "r-legacy-low",
          kind: "audit_hold",
          summary: "legacy low defect hold",
          scope: { laneId: "lane-1", attemptId: "a1" },
        },
      },
    ]);
    const legacyRun = runOf(legacyReplayed, "r-legacy-low");
    eq(legacyReplayed.ideas["idea-g1"]?.status, "queued");
    eq(legacyRun.frontierAttemptId, prevRun.frontierAttemptId);
    eq(legacyRun.pinnedBaseAttemptId, "a0");
    eq(legacyRun.frontierGeneration, prevRun.frontierGeneration);
    eq(legacyReplayed.attempts.a1?.status, "held");
    eq(legacyReplayed.needs["need-legacy-hold"]?.status, "open");

    const holds: readonly [kind: "defect" | "gaming", sev?: AuditFindingSeverity][] = [
      ["defect", "medium"],
      ["defect", "high"],
      ["defect", "critical"],
      ["defect"],
      ["gaming", "low"],
      ["gaming", "critical"],
      ["gaming"],
    ];
    for (const [idx, [kind, sev]] of holds.entries()) {
      const rid = `r-h-${idx}`;
      const f: AuditFinding = { kind, ...(sev ? { severity: sev } : {}), summary: "flag" };
      const res = reduce(pendingAudit(rid), adv(rid, "a1", f), NOW + 10);
      deq(
        [res.state.attempts.a1?.status, runOf(res.state, rid).lanes["lane-1"]?.pauseReason],
        ["held", "audit_hold"],
      );
    }
    for (const kind of ["clean", "note"] as const) {
      const rid = `r-${kind}`;
      const res = reduce(
        pendingAudit(rid),
        adv(rid, "a1", { kind, severity: "high", summary: "ok" }),
        NOW + 10,
      );
      eq(res.state.attempts.a1?.status, "judged");
    }
  });

  it("registers runs.reset_lane (CORE_ACTIONS=98, DOMAIN_EVENT_TYPES=57), PolicyGrant walls & additive Run schemas", async () => {
    deq(
      [CORE_ACTIONS.length, DOMAIN_EVENT_TYPES.length, DOMAIN_EVENT_TYPES.includes("lane.reset")],
      [98, 57, true],
    );
    const def = getCoreAction("runs.reset_lane");
    deq(
      [def.http.method, def.http.path, def.capability, def.idempotent],
      ["POST", "/v1/runs/:runId/lanes/:laneId/reset", "runs:write", true],
    );
    deq([mcpToolName(def), cliCommandPath(def)], ["runs_reset_lane", "thermite runs reset-lane"]);
    deq(def.extractScope?.({ runId: "r-42", laneId: "lane-1" }), { runId: "r-42" });
    const req = { runId: "r1", laneId: "lane-1" };
    eq(def.input.safeParse(req).success, true);
    eq(def.input.safeParse({ ...req, mode: "pause", note: "no" }).success, false);
    eq(def.input.safeParse({ ...req, note: "x".repeat(2_001) }).success, false);
    eq(def.input.safeParse({ ...req, reason: "x".repeat(501) }).success, false);

    const mkG = (p: "viewer" | "operator" | "owner") =>
      createGrantFromProfile({ id: `g-${p}`, label: p, profile: p, grantedBy: "o" });
    const [viewer, op, owner] = [mkG("viewer"), mkG("operator"), mkG("owner")];
    const hasReset = (g: typeof viewer) =>
      compileMcpTools(CORE_ACTIONS, g, NOW).some(
        (t) => t.name === "runs_reset_lane" && t.annotations.idempotentHint,
      );
    deq([hasReset(viewer), hasReset(op)], [false, true]);
    deq(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_worker" }), []);
    deq(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_advisor" }), []);

    const handlers: CoreActionHandlers = {
      "runs.reset_lane": (i) => ({
        runId: i.runId,
        mode: i.mode ?? "fresh_session",
        lanes: [
          {
            laneId: i.laneId,
            status: "active",
            pauseReason: null,
            previousSessionGen: 1,
            sessionGen: 2,
            abortedInFlightTurn: true,
            discardedWip: false,
            queuedNote: Boolean(i.note),
            skippedReason: null,
          },
        ],
      }),
    };
    const door = createDoorExecutor({
      handlers: handlers as Partial<CoreActionHandlers> & Record<string, never>,
    });
    const isForb = (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN";
    await assert.rejects(
      () => door.execute("runs.reset_lane", req, { principalId: "v", grant: viewer, nowMs: NOW }),
      isForb,
    );
    await assert.rejects(
      () =>
        door.execute("runs.reset_lane", req, {
          principalId: "w",
          grant: owner,
          callerKind: "run_worker",
          nowMs: NOW,
        }),
      isForb,
    );
    const out = await door.execute(
      "runs.reset_lane",
      { ...req, mode: "fresh_session", note: "Try smaller diff" },
      { principalId: "op", grant: op, nowMs: NOW },
    );
    deq([out.lanes[0]?.sessionGen, out.lanes[0]?.queuedNote], [2, true]);

    const summary = RunSummarySchema.parse({
      runId: "r1",
      campaignId: "c1",
      mode: "goal",
      status: "running",
      live: false,
      createdAt: "2026-12-31T00:00:00Z",
      allLanesPaused: true,
    });
    const detail = RunDetailSchema.parse({
      ...summary,
      config: {},
      lanes: [{ laneId: "lane-1", status: "paused", pauseReason: "manual", sessionGen: 3 }],
    });
    deq(
      [summary.allLanesPaused, detail.lanes?.[0]?.pauseReason, detail.lanes?.[0]?.sessionGen],
      [true, "manual", 3],
    );
  });
});
