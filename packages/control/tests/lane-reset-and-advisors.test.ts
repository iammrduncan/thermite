import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CORE_ACTIONS, type InputOf } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import type { HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createMatmulSampleBareRepo, parseCampaignYaml } from "../src/campaigns/index.ts";
import { EXAMPLES } from "../src/door/portal.ts";
import { loadBundledThermySkills } from "../src/plugins/thermy/src/skills.ts";
import * as RT from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const GY =
  'name: g\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nparallelism: { workerLanes: 2 }\ngit: { onChampion: pr, branch: opt, base: main }\ngoals: [{ id: g1, run: "./g1" }]\n';
const HY = "name: h\nmode: hill_climb\ndevice: cpu\nscore: { metric: t }\ncases: { c: { run: x } }";
const RY = "name: r\nmode: research\nobjective: S\nquestions: [Q?]\n";
const errC = (p: Promise<unknown>, c: string) =>
  assert.rejects(p, (e) => isThermiteError(e) && e.code === c);
const auth = (p: "owner" | "operator" | "viewer", ck?: "run_worker" | "run_advisor") => {
  const grant = createGrantFromProfile({ id: p, label: p, profile: p, grantedBy: "t" });
  return { principalId: `${p}:${ck ?? "u"}`, grant, nowMs: 1e12, ...(ck && { callerKind: ck }) };
};
test("W1/W2/W4/W5 lane recovery, prompts, skills & live runs.reset_lane E2E", async () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(RT.computeZeroActionBackoffMs), [0, 0, 15e3, 30e3, 60e3]);
  const qb = [0, 1, 2].map((n) => RT.computeQueueEmptyIdeationGapMs(n, 1e4));
  assert.deepEqual(qb, [6e4, 3e5, 9e5]);
  const rrl = CORE_ACTIONS.find((a) => a.name === "runs.reset_lane");
  assert.equal(rrl?.input.safeParse(EXAMPLES["runs.reset_lane"]).success, true);
  const sks = loadBundledThermySkills().filter((x) => /inspect-run|goal-diagnosis/.test(x.slug));
  const okS = (b: string) =>
    Buffer.byteLength(b) <= 2_800 && /allLanesPaused/.test(b) && /thermite_runs_reset_lane/.test(b);
  assert.ok(sks.length === 2 && sks.every((s) => okS(s.body)));
  const tmp = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "thermite-lr-"));
  const { bareRepoPath: repoUrl } = await createMatmulSampleBareRepo(path.join(tmp, "o"), "lr");
  const [sql, bus] = [await createTestPgSql(), createTestBus()];
  const sigs = new Map<string, () => void>();
  const mk = (k: string) => new Promise<void>((r) => void sigs.set(k, r));
  const [t1P, l2P, t2P, go2] = [mk("t1"), mk("l2"), mk("t2"), mk("go2")];
  const stH = { l1: 0, l2: 0, cap2: false, ok2: false };
  const c0 = { tools: "host_fn" as const, steering: "none" as const, durableResume: false };
  const c1 = { interactiveTerminal: false, compactionControl: "native_only" as const };
  const capabilities = { ...c0, ...c1, supportsResearch: false };
  const steer = async () => ({ id: "s", mode: "queued" as const });
  const base = { steer, cancel: async () => {}, close: async () => {} };
  const openSession: HarnessPlugin["openSession"] = async (spec) => ({
    ...base,
    sessionId: spec.sessionId,
    async *runTurn(prompt, opts) {
      const isW = spec.role === "worker" && spec.sessionId.startsWith("run_");
      if (!isW) return void (yield { type: "turn_end", stopReason: "end_turn" });
      const sig = opts?.signal ?? new AbortController().signal;
      const fn = (n: string, a: Record<string, unknown>) =>
        spec.tools.find((t) => t.name === n)?.execute(a, { callId: n, signal: sig });
      const is2 = spec.sessionId.includes("-lane-2-");
      stH[is2 ? "l2" : "l1"] += 1;
      if (!is2 && stH.l1 === 2) {
        const res = JSON.stringify((await fn("read_file", { path: "src/matmul.mjs" })) ?? "");
        const has = `${spec.instructions}\n${prompt}`.includes("Try SIMD");
        stH.ok2 = has && prompt.includes("WIP Handoff") && res.includes("// t1");
        sigs.get("t2")?.();
        await go2;
        return void (yield { type: "turn_end", stopReason: "end_turn" });
      }
      if (!is2 || stH.cap2) {
        if (is2) stH.cap2 = false;
        await fn("write_file", { path: "src/matmul.mjs", content: is2 ? "// l2\n" : "// t1\n" });
        sigs.get(is2 ? "l2" : "t1")?.();
      }
      const ab = (r: () => void) => sig.addEventListener("abort", () => r(), { once: true });
      if (!sig.aborted) await new Promise<void>(ab);
      yield { type: "turn_end", stopReason: "cancelled" };
    },
  });
  const h0 = { id: "m", name: "m", version: "1", supportsAuth: () => true, capabilities };
  const harness: HarnessPlugin = { ...h0, openSession };
  const o0 = { dataDir: path.join(tmp, "d"), sql, bus, harness, port: 0, trialPollMs: 20 };
  const rt = await RT.bootControlRuntime({ ...o0, noAuthLoopback: true, autoResumeRuns: false });
  try {
    const { door: d, record: rec, providerStore: ps } = rt.server;
    const [own, op, ex, st] = [auth("owner"), auth("operator"), d.execute, () => rec.getState()];
    const rst = (i: InputOf<"runs.reset_lane">, w = op) => ex("runs.reset_lane", i, w);
    const p0 = { id: "p", kind: "ollama", name: "O", authKind: "local_http" as const };
    const p1 = { apiShape: "openai_chat" as const, baseUrl: "http://127.0.0.1:11434/v1" };
    const pc = { ...p0, ...p1, config: { defaultModel: "m", modelIds: ["m"] }, enabled: true };
    if (ps) await ps.setWorkspaceDefaultProviderId((await ps.connectProvider(pc)).id);
    const d0 = { id: "cpu-0", kind: "cpu" as const, name: "C", cpuCores: 4, memoryBytes: 1e9 };
    const m0 = { type: "machine.enrolled" as const, machineId: "m1", wallPlugin: "wall-host" };
    await rec.dispatch({ ...m0, wallVersion: "1", devices: [{ ...d0, capabilities: ["cpu"] }] });
    const w0 = { type: "machine.wall_checked" as const, machineId: "m1", passed: true };
    await rec.dispatch({ ...w0, proofDigest: "ok" });
    const [port, orig] = [bus.createRunnerPort("m1"), bus.dispatchJob.bind(bus)];
    const fl = { outcome: "invalid" as const, exitCode: 1, durationMs: 5 };
    bus.dispatchJob = async (tm, p) => {
      const stepResults = (p.steps ?? []).map((s) => ({ id: s.id, kind: s.kind, ...fl }));
      const out = { jobId: p.jobId, runId: p.runId, machineId: tm, outcome: "ok" as const };
      setTimeout(() => void port.publishJobResult({ ...out, stepResults }), 5);
      return orig(tm, p);
    };
    const gC = await ex("campaigns.create", { name: "g", repoUrl, yaml: GY }, own);
    const runId = (await ex("runs.start", { campaignId: gC.campaignId }, own)).runId;
    const [gMf, r0] = [parseCampaignYaml(GY).manifest, st().runs[runId]];
    const wp = gMf && r0 ? RT.buildWorkerPrompts(gMf, r0, 1, st(), { laneId: "lane-1" }) : null;
    assert.equal(wp?.prompt.split("Git champion delivery:").length, 2);
    await Promise.all([rst({ runId, laneId: "lane-2", mode: "pause" }), t1P]);
    const cfg0 = { live: false, gitPolicy: { onChampion: "none" as const } };
    for (const [id, campaignYaml] of Object.entries({ rr: RY, rh: HY })) {
      const mode: "research" | "hill_climb" = id === "rr" ? "research" : "hill_climb";
      const b = { type: "run.created" as const, runId: id, campaignId: id, mode, campaignYaml };
      await rec.dispatch({ ...b, config: { mode, ...cfg0 } });
    }
    for (const w of [auth("viewer"), auth("owner", "run_worker"), auth("owner", "run_advisor")])
      await errC(rst({ runId, laneId: "lane-1" }, w), "FORBIDDEN");
    await errC(rst({ runId: "run_none", laneId: "lane-1" }), "NOT_FOUND");
    await errC(rst({ runId: "rr", laneId: "lane-1" }), "CONFLICT");
    await errC(rst({ runId, laneId: "bogus" }), "VALIDATION_ERROR");
    await errC(rst({ runId, laneId: "lane-1", mode: "pause", note: "x" }), "VALIDATION_ERROR");
    const r1In = { runId, laneId: "lane-1", note: "Try SIMD", idempotencyKey: "k1" };
    const r1 = await rst(r1In);
    const l0 = r1.lanes[0];
    assert.ok(l0?.abortedInFlightTurn && l0?.queuedNote && l0?.sessionGen === 1);
    assert.deepEqual(await rst(r1In), r1);
    await errC(rst({ ...r1In, note: "Other" }), "CONFLICT");
    await errC(rst({ ...r1In, mode: "discard_wip" }), "CONFLICT");
    await t2P;
    assert.ok(stH.ok2 && st().runs[runId]?.lanes["lane-1"]?.wipCommitRef);
    const a1 = { runId, attemptId: "a1", laneId: "lane-1", commitRef: "c1", summary: "P" };
    const j1 = { type: "attempt.judged" as const, runId, attemptId: "a1", judgePlugin: "g" };
    const n1 = { type: "need.opened" as const, runId, needId: "n1", kind: "audit_hold" as const };
    await rec.dispatch({ type: "attempt.submitted", ...a1 });
    await rec.dispatch({ ...j1, judgeVersion: "1", verdict: { outcome: "pass", confidence: 1 } });
    await rec.dispatch({ ...n1, summary: "H", scope: { laneId: "lane-1", attemptId: "a1" } });
    sigs.get("go2")?.();
    const [r2, before] = [{ runId, laneId: "lane-2", mode: "resume" as const }, stH.l2];
    await rst(r2);
    assert.equal((await rst(r2)).lanes[0]?.skippedReason, "already_active");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(stH.l2, before);
    const pd = await ex("runs.get", { runId }, own);
    const l1 = pd.lanes?.find((l) => l.laneId === "lane-1");
    const okP = pd.allLanesPaused && pd.poolUtilization?.activeWorkerLanes === 0;
    assert.ok(okP && l1?.pauseReason === "audit_hold" && l1?.sessionGen === 1);
    assert.match(pd.progressSummary ?? "", /all lanes paused \(audit review\)/);
    for (const mode of ["pause", "resume"] as const)
      await errC(rst({ runId, laneId: "lane-1", mode }), "CONFLICT");
    const pAll = (await rst({ runId, laneId: "all", mode: "pause" })).lanes;
    assert.ok(pAll[0]?.skippedReason === "need_paused" && pAll[1]?.pauseReason === "manual");
    for (const a of ["runs.pause", "runs.resume"] as const) await ex(a, { runId }, own);
    assert.equal(st().runs[runId]?.lanes["lane-2"]?.pauseReason, "manual");
    const pM = { name: "runs_reset_lane", arguments: r2 };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: pM });
    const mReq = { method: "POST", headers: { "content-type": "application/json" }, body };
    const resM = await fetch(`${rt.server.url}/mcp`, mReq);
    assert.ok(resM.ok && (await resM.text()).includes('\\"status\\":\\"active\\"'));
    stH.cap2 = true;
    await Promise.all([ex("needs.resolve", { needId: "n1", resolution: "decline" }, own), l2P]);
    const rd = (await rst({ runId, laneId: "lane-2", mode: "discard_wip", reason: "C" })).lanes[0];
    assert.ok(rd?.abortedInFlightTurn && rd?.discardedWip);
    const lane2AfterDiscard = st().runs[runId]?.lanes["lane-2"];
    assert.ok((lane2AfterDiscard?.shelvedCount ?? 0) >= 1);
    assert.equal(lane2AfterDiscard?.recentShelved?.at(-1)?.reason, "C");
    await rst({ runId: "rh", laneId: "lane-1", mode: "pause" });
    const hd = await ex("runs.get", { runId: "rh" }, own);
    const { runs } = await ex("runs.list", {}, own);
    const fR = (id: string) => runs.find((r) => r.runId === id);
    assert.ok(hd.allLanesPaused && fR("rr")?.allLanesPaused === false);
    assert.equal(fR("rh")?.progressSummary, hd.progressSummary);
    await ex("runs.close", { runId: "rh" }, own);
    await errC(rst({ runId: "rh", laneId: "lane-1" }), "CONFLICT");
  } finally {
    await Promise.all([rt.close(), sql.end()]);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
