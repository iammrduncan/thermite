import A from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createInitialState, type DomainEvent, reduce } from "@thermite/core/machine";
import * as P from "@thermite/core/plugin";
import * as C from "../src/index.ts";
import * as Slot from "../src/lib/coordinator-slot.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

type Obj = Record<string, unknown>;
type Ev = P.HarnessEvent;
type Spec = P.HarnessSessionSpec;
type Sch = { properties?: { finding?: { properties?: { severity?: { enum?: string[] } } } } };
const deq: typeof A.deepEqual = A.deepEqual;
const [N, U, T, F] = [null, undefined, true, false] as const;
const [tc, s0] = [{ callId: "c", signal: new AbortController().signal }, createInitialState()];
const end: Ev = { type: "turn_end", stopReason: "end_turn" };
const can: Ev = { type: "turn_end", stopReason: "cancelled" };
const u0 = { at: "2026-12-31T00:00:00Z", calls: 1, tokensOut: 200, cachedIn: N, cacheWriteIn: N };
const uEv = (purpose: "compaction" | "agent", tokensIn: number): Ev => ({
  type: "model_usage",
  usage: { ...u0, reasoning: N, firstTokenMs: N, callMs: N, tokensIn, purpose },
});
const [k, a] = [(n: number) => uEv("compaction", n), (n: number) => uEv("agent", n)];
const t0 = { type: "tool_start" as const, callId: "c" };
const ts = (name: string, p?: string): Ev => ({ ...t0, name, ...(p ? { inputPreview: p } : {}) });
const exT = (s: Spec, n: string, a: unknown) => s.tools.find((x) => x.name === n)?.execute(a, tc);
const p1 = { id: "p", authKind: "chatgpt_plan", apiShape: "plan", baseUrl: "http://x" } as const;
const [m0, cr] = [{ id: "m", contextWindow: 4e5 }, async () => ({ accessToken: "t" })];
const modelCfg: C.HarnessModelConfig = { model: m0, provider: p1, credentials: cr };
const cA = { tools: "host_fn", steering: "live", durableResume: T, supportsResearch: F } as const;
const cB = { interactiveTerminal: F, compactionControl: "native_only" } as const;
const capabilities: P.HarnessCapabilities = { ...cA, ...cB };
const h0 = { id: "m", name: "m", version: "1", supportsAuth: () => T, capabilities };
const [steer, close] = [async () => ({ id: "s", mode: "queued" as const }), async () => {}];
const chk = (evs: Ev[], exp: unknown[], p?: [number, number], m?: string) => {
  const ps = p ? { priorSession: { compactions: p[0], consecutiveCompactingTurns: p[1] } } : {};
  const t = C.createSessionContextTracker({ contextWindow: 4e5, ...ps, modelId: m ?? "x" });
  const step = (es: Ev[], ex: unknown[]) => {
    for (const e of es) t.observe(e);
    const s = t.snapshot();
    const a = [s.compactions, s.sessionCompactions, s.consecutiveCompactingTurns];
    const b = [s.compactionIneffective, s.shouldCancelMidTurn, s.shouldRotateSession];
    deq([...a, ...b, s.rotateReason], ex);
    return step;
  };
  return step(evs, exp);
};

test("W1/W2 unit: compaction, priorSession, Q5A tool_loop, slot & steer", () => {
  A.equal(C.COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS, 32_000);
  const [TH, IN, TL] = ["compaction_thrash", "compaction_ineffective", "tool_loop"];
  const c1: Ev = { type: "compacted", tokensBefore: 215_184, tokensAfter: 869 };
  const [rA, rB] = [ts("read_file", '{"a":1,"b":2}'), ts("read_file", '{"b":2,"a":1}')];
  const tr = ts("read_file", `{"p":"${"a".repeat(500)}…`);
  const ro = ts("bash", '{"command":"cat a"}');
  const muts = ['{"command":"chmod +x"}', '{"command":"a > b"}', '{"command":"a >> b"}', "x"];
  const bMut = muts.flatMap((m) => [ro, ro, ro, ts("bash", m)]);
  const l1 = [k(215_184), c1, a(210_073)];
  chk(l1, [1, 1, 1, T, F, T, IN], U, "gpt-6-luna")([k(214_500)], [2, 2, 1, T, T, T, TH]);
  chk([k(2e4), a(19_500), k(2e4), a(19_500), k(2e4)], [3, 3, 1, F, F, T, TH]);
  chk([k(6e4), a(2e4), k(6e4), a(2e4)], [2, 2, 1, F, F, F, N])([k(6e4)], [3, 3, 1, F, T, T, TH]);
  chk([a(80_000)], [0, 1, 0, F, F, F, N], [1, 1]);
  chk([k(120_000), a(40_000)], [1, 2, 2, F, F, T, TH], [1, 1]);
  chk([k(90_000)], [1, 3, 1, F, T, T, TH], [2, 0]);
  chk([rA, rB, rA], [0, 0, 0, F, F, F, N])([rB], [0, 0, 0, F, T, T, TL]);
  chk([rA, rA, rA, ts("edit_file", '{"p":"a"}'), rA, rA, rA], [0, 0, 0, F, F, F, N]);
  chk([rA, k(120_000), a(30_000)], [1, 1, 1, F, F, F, N])([rA], [1, 1, 1, F, T, T, TL]);
  chk([k(120_000), rA, rA], [1, 1, 1, F, F, F, N]);
  chk([...Array(4).fill(tr), ...Array(4).fill(ts("read_file"))], [0, 0, 0, F, F, F, N]);
  chk([...bMut, ro, ro, ro], [0, 0, 0, F, F, F, N])([ro], [0, 0, 0, F, T, T, TL]);
  const [sc, done] = [C.createTaskScope({ label: "s" }), Promise.resolve()];
  const lh: Slot.LaneHandle = { laneId: "l1", laneScope: sc, draining: F, done };
  const sA = { state: "running" as const, epoch: 1, runScope: sc, lanes: new Map([["l1", lh]]) };
  const sB = { fallbackTurns: new Map(), topology: [{ laneId: "l1" }], spawnLane: () => F, done };
  const slot: Slot.RunCoordinatorSlot = { ...sA, ...sB, reconcileTopology() {}, restartQueued: F };
  Slot.setSlotTrialDone(slot, "l1", done);
  deq([Slot.getSlotTrialDone(slot, "l1"), Slot.getSlotTrialDone(slot, "l2")], [done, U]);
  Slot.setSlotTrialDone(slot, "l1", U);
  Slot.setSlotTrialDone({ state: "idle" }, "l1", done);
  deq([Slot.getSlotTrialDone(slot, "l1"), Slot.getSlotTrialDone(U, "l1")], [U, U]);
  const reg = new C.RunSteeringRegistry();
  const actor = { principalId: "own", principalKind: "owner_session" as const };
  reg.queuePendingSteer("r1", { laneId: "l1", data: "Focus", actor, atMs: 12 });
  const got = [reg.consumePendingSteers("r1", "l2").length, reg.consumePendingSteers("r1", "l1")];
  deq(got, [0, [{ data: "Focus", actor: "own", atMs: 12, laneId: "l1" }]]);
});

test("W1/W2 scheduler & W3/W4 advisors: tool_loop, reset WIP, discard_wip, rubric & Q6A", async (t) => {
  const [sql, root] = [await createTestPgSql(), await fs.mkdtemp(path.join(os.tmpdir(), "t-w1-"))];
  t.after(() => Promise.all([sql.end(), fs.rm(root, { recursive: T, force: T })]));
  const [steering, d] = [new C.RunSteeringRegistry(), (x: string) => path.join(root, x)];
  await Promise.all([C.migrateControlDb(sql), fs.mkdir(d("sn"), { recursive: T })]);
  const record = await C.createControlRecord({ sql });
  const [repo, wall] = [await C.createMatmulSampleBareRepo(d("r")), C.createWallToolsPlugin()];
  const wt = C.createWorktreeManager({ mirrorsDir: d("r"), worktreesDir: d("w") });
  const host = P.createPluginHost({ thermiteVersion: "1.0.0", callAction: () => Promise.reject() });
  await C.registerDefaultJudge(host, { aaBlocks: Array(3).fill({ a1: [10, 10], a2: [10, 10] }) });
  const dev = [{ id: "cpu-0", kind: "cpu" as const, name: "CPU", cpuCores: 4 }];
  const m1 = { machineId: "m1", wallPlugin: wall.id, wallVersion: wall.version, devices: dev };
  const cfg = { mode: "goal" as const, live: F, gitPolicy: { onChampion: "none" as const } };
  const dp0 = (e: DomainEvent) => record.dispatch(e);
  await dp0({ type: "machine.enrolled", ...m1 });
  await dp0({ type: "machine.wall_checked", machineId: "m1", passed: T, proofDigest: "ok" });
  await dp0({ type: "run.created", runId: "rw1", campaignId: "cw1", mode: "goal", config: cfg });
  const cancels: string[] = [];
  const h: { s?: Spec; evs: Ev[]; l: Obj; act?: (s: Spec) => unknown } = { evs: [], l: {} };
  const harness: P.HarnessPlugin = {
    ...h0,
    async openSession(spec) {
      h.s = spec;
      const n0 = cancels.length;
      const cancel = async (r?: string) => void cancels.push(r ?? "");
      async function* runTurn() {
        if (h.act) h.l = ((await h.act(spec)) ?? {}) as Obj;
        for (const ev of h.evs) {
          yield ev;
          if (cancels.length > n0 && ev.type !== "turn_end") return void (yield can);
        }
      }
      return { sessionId: spec.sessionId, runTurn, cancel, steer, close };
    },
  };
  const runJob = async () => ({ outcome: "ok" as const, metrics: { primary: 1 } });
  const eA = { record, pluginHost: host, wall, worktrees: wt, scratchRoot: d("s"), steering };
  const engine = C.createCampaignEngine({ ...eA, harness, modelConfig: modelCfg, runJob });
  const bA = { runId: "rw1", laneId: "lane-1", repoId: repo.repoId, baseRef: repo.initialCommit };
  const bB = { machineId: "m1", deviceIds: ["cpu-0"], editablePaths: ["src/**"], prompt: "W" };
  const g1 = [{ id: "g1", run: "true" }];
  const base = { ...bA, ...bB, instructions: "T", snapshotDir: d("sn"), goals: g1 };
  const run = (attemptId: string, ex?: Partial<C.GoalAttemptRequest>) =>
    engine.runGoalAttempt({ ...base, attemptId, ...ex }) as Promise<Obj>;
  const ln = () => record.getState().runs.rw1?.lanes["lane-1"];
  const stN = () => steering.peekPendingSteers("rw1").length;
  const rd = () => wt.readWipDraftRef(repo.repoId, "rw1", "lane-1");
  const dWip = (s: Spec) => exT(s, "discard_wip", { reason: "x" });
  const sOpt = { sessionId: "rw1-g0", resumeSession: T };
  h.evs = [...Array(4).fill(ts("read_file", '{"p":"a"}')), can];
  const rL = await run("a1", sOpt);
  const rLg = [cancels, rL.contextFull, rL.sessionRotateReason, rL.turnCompactions];
  deq(rLg, [["handoff"], T, "tool_loop", 0]);
  h.evs = [k(120_000), a(35_000), end];
  const pC = { compactions: 1, consecutiveCompactingTurns: 1 };
  const rP = await run("a2", { ...sOpt, priorSessionCompaction: pC });
  deq([rP.contextFull, rP.sessionRotateReason, rP.turnCompactions], [T, "compaction_thrash", 1]);
  h.evs = [end];
  h.act = dWip;
  const rN = await run("a3");
  const nG = [h.l.noop, h.l.shelved, rN.turnOutcome, rN.zeroActionTurn, ln()?.shelvedCount ?? 0];
  deq(nG, [T, F, "wip_checkpointed", T, 0]);
  h.act = (s) => exT(s, "write_file", { path: "src/w.mjs", content: "//w\n" });
  await run("a4").then(() => A.ok(ln()?.wipCommitRef));
  h.act = (s) => fs.rm(path.join(s.workspaceDir ?? "", "src/w.mjs")).then(() => dWip(s));
  const rV = await run("a5");
  const vG = [rV.turnOutcome, h.l.shelved, ln()?.wipCommitRef, ln()?.shelvedCount ?? 0];
  deq([...vG, await rd()], ["discarded", F, U, 0, N]);
  h.evs = [can];
  const shR = C.runShelvedWipRefName("rw1", "lane-1", 1);
  const drR = C.runWipDraftRefName("rw1", "lane-1");
  for (const m of ["fresh", "pause", "err", "discard"] as const) {
    const ac = new AbortController();
    const rs = m === "err" ? "lane_reset_discard" : (`lane_reset_${m}` as const);
    steering.consumePendingSteers("rw1", "lane-1");
    steering.queuePendingSteer("rw1", { laneId: "lane-1", data: m });
    h.act = async (s) => {
      if (m === "err") await fs.rm(s.workspaceDir ?? "", { recursive: T, force: T });
      else await exT(s, "write_file", { path: "src/w.mjs", content: `//${m}\n` });
      ac.abort(rs);
    };
    const r = await run(`a_${m}`, { turnSignal: ac.signal, resumeSession: T });
    deq([r.abortedBySwitch, r.turnAbortReason, stN()], [T, rs, m === "fresh" ? 1 : 0]);
    const has = !!(await wt.readRefCommit(repo.repoId, m === "discard" ? shR : drR))?.commitRef;
    const dr = await rd();
    if (m === "err") deq([r.shelvedWip, dr !== N], [U, T]);
    else if (m === "discard") deq([Boolean((r.shelvedWip as Obj)?.ref), has, dr], [T, T, N]);
    else deq([r.checkpointedWip, Boolean(ln()?.wipCommitRef), has], [T, T, T]);
  }
  let sev = "CRITICAL";
  const r4 = { runId: "r4" } as const;
  const s1 = { ...r4, type: "attempt.submitted", commitRef: "s1", summary: "ok" } as const;
  const j0 = { ...r4, type: "attempt.judged", attemptId: "att-h", judgePlugin: "g" } as const;
  const f0 = { ...r4, type: "advisor.completed", role: "auditor", targetId: "att-h" } as const;
  const rest: DomainEvent[] = [
    { ...s1, laneId: "lane-1", attemptId: "att-h" },
    { ...j0, judgeVersion: "1", verdict: { outcome: "pass", summary: "ok" } },
    { ...f0, finding: { kind: "defect", severity: "high", summary: "SECRET_42" } },
    { ...s1, laneId: "lane-2", attemptId: "att-s" },
  ];
  const mkS = (y?: string, mode: "goal" | "research" = "goal") => {
    const c = { mode, live: F, gitPolicy: { onChampion: "pr" as const, branch: "a", base: "m" } };
    const c0 = { ...r4, type: "run.created" as const, campaignId: "c4", mode, config: c };
    const cr: DomainEvent = y ? { ...c0, campaignYaml: y } : c0;
    return [cr, ...rest].reduce((s, e, i) => reduce(s, e, 1_000 + i * 100).state, s0);
  };
  const g0 = 'name: p\nmode: goal\ndevice: cpu\ngoals:\n  - { id: g1, run: "true" }\n';
  const pubY = `${g0}git: { onChampion: pr, branch: a, base: main }`;
  const sPub = mkS(pubY);
  const fObj = () => ({ finding: { kind: "defect", severity: sev, summary: "b" } });
  h.act = (s) => (s.role === "auditor" ? exT(s, "submit_advisor_output", fObj()) : U);
  h.evs = [{ type: "text_delta", delta: '{"directives":[]}' }, end];
  const rm = async () => ({ config: modelCfg, provenance: { providerId: "p", modelId: "m" } });
  const [dp, now] = [async (e: DomainEvent) => reduce(sPub, e, 2_000), () => 2_000];
  const adv = C.createAdvisorRunner({ harness, resolveModel: rm, dispatch: dp, now });
  const ef0 = { kind: "trigger_advisor" as const, runId: "r4", targetId: "att-h", reason: "a" };
  const ef = { ...ef0, role: "auditor" as const, deadlineAt: 60_000 };
  A.equal((await adv.runAdvisor(ef, sPub))?.finding?.severity, "critical");
  A.ok(h.s);
  A.match(h.s.instructions, /Blocking vs advisory rubric[\s\S]*prompt injection.*kind='gaming'/i);
  A.ok(!h.s.tools.some((x) => x.name === "kb_write" || x.name === "propose_idea"));
  const st = h.s.tools.find((x) => x.name === "submit_advisor_output")?.inputSchema as Sch;
  deq(st?.properties?.finding?.properties?.severity?.enum, ["low", "medium", "high", "critical"]);
  sev = "bad";
  A.equal((await adv.runAdvisor(ef, sPub))?.finding?.severity, U);
  await adv.runAdvisor({ ...ef, role: "teacher" }, sPub);
  A.match(h.s.instructions, /Never forbid workers.*audit_hold[\s\S]*advisoryBlocker Need.*Git/i);
  const ctx = (role: "teacher" | "reviewer" | "auditor", s: ReturnType<typeof mkS>) =>
    C.buildRunSummaryContext({ ...ef, role }, s.runs.r4 as NonNullable<typeof s.runs.r4>, s, 1_500);
  const h1 = `${g0}  - { id: h1, run: "true", hidden: true }\n`;
  const h2 = 'name: h2\nmode: hill_climb\nrun: "true"\ncases:\n  c1: { hidden: true }\n';
  const h3 = `${g0}judge: { hidden: { repo: { url: "https://example.test/h.git" } } }\n`;
  const h4 = `${g0}judge: { hidden: { mounts: [{ artifact: "ds", target: "/data/h" }] } }\n`;
  const must =
    /Git champion delivery: Control \(git-sync\)[\s\S]*att-h \[lane-1\]: pass \(0\) \[status=held\][\s\S]*att-s \[lane-2\]: submitted —[\s\S]*- lane-1 \(paused\): pauseReason=audit_hold[\s\S]*Open audit\/promotion holds:[\s\S]*Auditor flagged defect; awaiting owner review/;
  for (const y of [U, "name: [bad", h1, h2, h3, h4]) {
    if (y && !y.includes("[")) A.ok(parseCampaignYaml(y).manifest);
    for (const c of [ctx("teacher", mkS(y)), ctx("reviewer", mkS(y))]) {
      A.match(c, must);
      A.doesNotMatch(c, /\[status=submitted\]|SECRET_42/);
    }
  }
  A.ok(parseCampaignYaml(pubY).manifest);
  A.match(ctx("teacher", sPub), /SECRET_42/);
  A.match(ctx("auditor", mkS(h1)), /SECRET_42/);
  A.doesNotMatch(ctx("teacher", mkS(U, "research")), /Git champion delivery:/);
});
