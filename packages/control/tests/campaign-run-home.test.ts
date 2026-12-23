import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import {
  type CampaignPlugin,
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  createCampaignEngine,
  createControlServer,
  createKbBridge,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  fetchAndArchiveSeeds,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(process.cwd(), "packages/cli/src/bin.ts");
const CLI_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", CLI_BIN];
const META_URL = `http://${[169, 254, 169, 254].join(".")}/latest/meta-data/`;
const AA = [
  { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
  { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
  { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
];
const GOAL_YAML = [
  "name: goal-home",
  "mode: goal",
  "objective: Pass unit tests and hit 120 tok/s",
  "device: cpu",
  "goals:",
  '  - { id: tests, run: "ctest --output-on-failure" }',
  '  - { id: speed, run: "./bench --fp16", metric: tok_s, op: ">=", value: 120 }',
  '  - { id: review_doc, run: "check-doc", review: true }',
  "git: { onChampion: none }",
].join("\n");
const GOAL_INVALID_SCORED_YAML =
  'name: goal-scored\nmode: goal\ndevice: cpu\nscore: { metric: lat_ms, direction: min }\ngoals:\n  - { id: ok, run: "pytest" }\ngit: { onChampion: none }';
const RESEARCH_YAML = [
  "name: alloc-research",
  "mode: research",
  "objective: Compare thread-local allocator designs",
  "topic: Allocator tail latency under contention",
  "questions:",
  "  - Which thread-local caching designs avoid lock contention?",
  "seeds:",
  "  - https://research.example.test/allocators",
  "  - https://research.example.test/unfetched-seed",
].join("\n");
const HILL_YAML = [
  "name: matmul-guards",
  "mode: hill_climb",
  "objective: Minimize matmul wall time under 512 MiB",
  "device: cpu",
  "run: node bench.mjs",
  "score: { metric: time_s, direction: min, minEffect: 0.05 }",
  "guards:",
  '  - { metric: mem_mb, op: "<=", value: 512, label: Peak RAM }',
  "secondary_metrics:",
  "  - { metric: p99_ms, direction: min, unit: ms, label: p99 latency }",
  "git: { onChampion: none }",
].join("\n");

const OWNER = { principalId: "owner", principalKind: "owner_session" as const };
const QUOTE_OK = "Thread-local free lists in mimalloc cut lock contention by 92 percent";
const QUOTE_FAKE = "Fabricated claim never present in source document";
const plugMf = (name: string) => ({
  name,
  version: "1.0.0",
  description: `${name} plugin`,
  extensions: { "com.usethermite": { minThermite: "1.0.0" } },
});
const MODEL_CFG = {
  model: { id: "test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: "mock-test-key" }),
};
const USAGE = {
  at: "2026-12-01T00:00:00.000Z",
  tokensIn: 500,
  tokensOut: 120,
  cachedIn: 80,
  cacheWriteIn: 10,
  reasoning: 5,
  firstTokenMs: 10,
  callMs: 50,
  purpose: "agent" as const,
  costUsd: 0.01,
  calls: 1,
};
const isForbidden = (e: unknown) => isThermiteError(e) && e.code === "FORBIDDEN";
const SCALARS = [
  "metricName",
  "metricDirection",
  "baselineMetric",
  "championMetric",
  "championDeltaPct",
  "sparkline",
];
const assertNoScalars = (r: unknown, lbl: string) => {
  const o = r as Record<string, unknown>;
  for (const k of SCALARS) assert.equal(o[k], undefined, `${lbl}: unexpected ${k}`);
};

function makeHarness(): HarnessPlugin {
  return {
    id: "scripted-test",
    name: "Scripted Test",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(prompt, opts): AsyncIterable<HarnessEvent> {
          const sig = { signal: opts?.signal ?? new AbortController().signal, callId: "c1" };
          const wf = spec.tools.find((t) => t.name === "write_file");
          if (wf) await wf.execute({ path: "kernel.txt", content: `att=${spec.attemptId}\n` }, sig);
          if (spec.tools.some((t) => t.name === "submit_attempt")) {
            const goalId = spec.attemptId === "g-att-1" ? "tests" : "speed";
            await submitWorkerTools(spec.tools, {
              goalId,
              summary: `done ${spec.attemptId ?? ""}`,
              prompt,
              instructions: spec.instructions,
              callIdPrefix: `crh-${spec.attemptId ?? "x"}`,
            });
          }
          const cite = spec.tools.find((t) => t.name === "record_citation");
          if (cite) {
            const ls = spec.tools.find((t) => t.name === "list_sources");
            const srcs = (ls ? await ls.execute({}, sig) : []) as { sourceId: string }[];
            const sourceId = srcs[0]?.sourceId ?? "src_none";
            await cite.execute({ sourceId, quote: QUOTE_OK, claim: "cuts contention" }, sig);
            await cite.execute({ sourceId, quote: QUOTE_FAKE, claim: "bogus" }, sig);
          }
          yield { type: "model_usage", usage: USAGE };
          yield { type: "text_delta", delta: `done ${spec.attemptId ?? ""}` };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "s1", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

async function setupServer() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-crh-"));
  const sql = await createTestPgSql();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  await registerDefaultJudge(pluginHost, { aaBlocks: AA });
  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: false });
  const boot = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
  });
  const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
  const tokIn = {
    label: "cli",
    principalKind: "operator_token" as const,
    profile: "owner" as const,
  };
  const token = (await client.call("tokens.create", tokIn)).token;
  const disp = (ev: M.DomainEvent) => ctl.record.dispatch(ev);
  const start = async (name: string, yaml: string) => {
    const cmp = await client.call("campaigns.create", { name, yaml });
    const run = await client.call("runs.start", { campaignId: cmp.campaignId });
    return { campaignId: cmp.campaignId, runId: run.runId };
  };
  const cli = async (...args: string[]) => {
    const env = { ...process.env, THERMITE_URL: ctl.url, THERMITE_TOKEN: token };
    return (await execFileAsync(process.execPath, [...CLI_ARGS, ...args], { env })).stdout;
  };
  const close = async () => {
    await ctl.close();
    await sql.end();
    await fs.rm(tmp, { recursive: true, force: true });
  };
  return { tmp, sql, pluginHost, ctl, cookie, client, token, disp, start, cli, close };
}

describe("Campaign Run Home (Control + CLI)", () => {
  test("goal mode: in-flight goalId measuring, per-goal persistence, REQ-013 states, legacy fallback & primary metric gating", async () => {
    const env = await setupServer();
    try {
      const origin = await createMatmulSampleBareRepo(path.join(env.tmp, "origin"), "goal-repo");
      const wtDirs = { mirrorsDir: path.join(env.tmp, "m"), worktreesDir: path.join(env.tmp, "w") };
      const worktrees = createWorktreeManager(wtDirs);
      await worktrees.ensureBareMirror("goal-repo", origin.bareRepoPath);
      const devices = [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }];
      const enr = { type: "machine.enrolled" as const, machineId: "m1", wallPlugin: "wall-host" };
      await env.disp({ ...enr, wallVersion: "1.0.0", devices });
      await env.disp({
        type: "machine.wall_checked",
        machineId: "m1",
        passed: true,
        proofDigest: "ok",
      });
      const { campaignId, runId } = await env.start("goal-home", GOAL_YAML);

      const pre = await env.client.call("runs.get", { runId });
      assertNoScalars(pre, "goal-pre");
      assert.equal(pre.scoreMinEffect, undefined);
      assert.equal(pre.hasRepository, true);
      assert.equal(pre.objective, "Pass unit tests and hit 120 tok/s");
      assert.deepEqual(pre.goalSummary, {
        met: 0,
        total: 3,
        failing: 0,
        measuring: 0,
        reviewPending: false,
      });
      assert.deepEqual(
        pre.goals?.map((g) => g.status),
        ["unmeasured", "unmeasured", "unmeasured"],
      );
      assert.match(pre.progressSummary ?? "", /^0 \/ 3 goals met/);

      let [sawMeas, tokVal] = [false, 95];
      let [revMode, audMode] = ["pending" as "pending" | "clean", "defect" as "defect" | "clean"];
      const e1 = { record: env.ctl.record, pluginHost: env.pluginHost, harness: makeHarness() };
      const e2 = { wall: createWallToolsPlugin(), worktrees, modelConfig: MODEL_CFG };
      const engine = createCampaignEngine({
        ...e1,
        ...e2,
        scratchRoot: path.join(env.tmp, "s"),
        async runJob(_job, ctx) {
          assert.equal(ctx.steps?.length, 3);
          if (!sawMeas) {
            sawMeas = true;
            const live = await env.client.call("runs.get", { runId });
            assert.equal(live.goals?.find((g) => g.id === "speed")?.status, "measuring");
            assert.equal(live.goalSummary?.measuring, 3);
            assert.match(live.progressSummary ?? "", /3 measuring/);
          }
          const m = { primary: tokVal, extra: { tok_s: tokVal } };
          return {
            outcome: "ok",
            passed: true,
            stepResults: [
              { id: "tests", kind: "goal", outcome: "ok", exitCode: 0 },
              { id: "speed", kind: "goal", outcome: "ok", exitCode: 0, metrics: m },
              { id: "review_doc", kind: "goal", outcome: "ok", exitCode: 0 },
            ],
          };
        },
        async onAdvisor(ef) {
          if (ef.role === "reviewer")
            return revMode === "pending" ? null : { finding: { kind: "clean", summary: "ok" } };
          return ef.role === "auditor" ? { finding: { kind: audMode, summary: "audit" } } : null;
        },
      });
      const goals = [
        { id: "tests", run: "ctest --output-on-failure" },
        { id: "speed", run: "./bench --fp16", metric: "tok_s", op: ">=" as const, value: 120 },
        { id: "review_doc", run: "check-doc", review: true },
      ];
      const req0 = {
        runId,
        repoId: "goal-repo",
        machineId: "m1",
        goals,
        goalValidation: "all" as const,
        instructions: "opt",
        prompt: "go",
      };

      const a1 = await engine.runGoalAttempt({ ...req0, laneId: "lane-1", attemptId: "g-att-1" });
      assert.equal(sawMeas, true);
      assert.ok(a1.verdict);
      assert.equal("metricDelta" in a1.verdict ? a1.verdict.metricDelta : undefined, undefined);
      const after1 = await env.client.call("runs.get", { runId });
      assertNoScalars(after1, "goal-after1");
      assert.equal(after1.goals?.find((g) => g.id === "tests")?.status, "met");
      assert.equal(after1.goals?.find((g) => g.id === "speed")?.status, "failing");
      assert.equal(after1.goals?.find((g) => g.id === "speed")?.actual, 95);
      // review_doc has a deterministic command ("check-doc") that passed while review was skipped:
      // status is "met" (deterministic checks passed, awaiting final review) and reviewPending stays false.
      assert.equal(after1.goals?.find((g) => g.id === "review_doc")?.status, "met");
      assert.equal(after1.goals?.find((g) => g.id === "review_doc")?.reviewStatus, "skipped");
      assert.equal(after1.goalSummary?.reviewPending, false);
      const att1 = (await env.client.call("attempts.list", { runId })).attempts[0];
      assert.equal(att1?.metricDelta, undefined);
      assert.equal(att1?.extraMetrics?.thresholdsPassed, 0);
      assert.equal(att1?.goalChecks?.find((c) => c.goalId === "speed")?.passed, false);

      [tokVal, revMode] = [135, "clean"];
      const a2 = await engine.runGoalAttempt({
        ...req0,
        laneId: "lane-1",
        attemptId: "g-att-2",
        baseRef: a1.commitRef,
        parentId: "g-att-1",
      });
      const after2 = await env.client.call("runs.get", { runId });
      assert.deepEqual(
        after2.goals?.map((g) => g.status),
        ["pending_validation", "pending_validation", "pending_validation"],
      );

      audMode = "clean";
      await engine.runGoalAttempt({
        ...req0,
        laneId: "lane-2",
        attemptId: "g-att-3",
        baseRef: a2.commitRef,
        parentId: "g-att-2",
      });
      const after3 = await env.client.call("runs.get", { runId });
      assert.deepEqual(after3.goalSummary, {
        met: 3,
        total: 3,
        failing: 0,
        measuring: 0,
        reviewPending: false,
      });

      // REQ-013: newly promoted champion missing goalCheck for "speed" must NOT reuse old check
      const r4 = (await env.client.call("runs.start", { campaignId })).runId;
      const jMeta = { judgePlugin: "thermite-stat-judge", judgeVersion: "1.0.0" };
      await env.disp({
        type: "attempt.submitted",
        runId: r4,
        laneId: "lane-1",
        attemptId: "g-att-4-prev",
        commitRef: "abc000",
        summary: "prior speed reading",
      });
      await env.disp({
        type: "attempt.judged",
        runId: r4,
        attemptId: "g-att-4-prev",
        ...jMeta,
        verdict: {
          outcome: "fail",
          details: {
            goalChecks: [
              { goalId: "tests", command: "ctest", passed: false },
              {
                goalId: "speed",
                command: "./bench --fp16",
                passed: true,
                metric: "tok_s",
                op: ">=",
                target: 120,
                actual: 135,
              },
            ],
            reviewRequired: false,
            reviewPassed: true,
          },
        },
      });
      const s4 = {
        type: "attempt.submitted" as const,
        runId: r4,
        laneId: "lane-2",
        attemptId: "g-att-4",
      };
      await env.disp({ ...s4, commitRef: "abc123", summary: "partial" });
      const d4 = {
        goalChecks: [{ goalId: "tests", command: "ctest", passed: true }],
        reviewRequired: false,
        reviewPassed: true,
      };
      await env.disp({
        type: "attempt.judged",
        runId: r4,
        attemptId: "g-att-4",
        ...jMeta,
        verdict: { outcome: "pass", details: d4 },
      });
      await env.disp({
        type: "advisor.completed",
        runId: r4,
        role: "auditor",
        targetId: "g-att-4",
        finding: { kind: "clean", summary: "clean" },
      });
      await env.disp({
        type: "attempt.promoted",
        runId: r4,
        attemptId: "g-att-4",
        commitRef: "abc123",
        metricDelta: 0,
        actor: OWNER,
      });
      const after4 = await env.client.call("runs.get", { runId: r4 });
      assert.equal(after4.goals?.find((g) => g.id === "tests")?.status, "met");
      assert.equal(after4.goals?.find((g) => g.id === "speed")?.status, "pending_validation");
      assert.equal(after4.goals?.find((g) => g.id === "speed")?.actual, undefined);

      // Legacy Goal run (no Verdict.details) + explicit-score Goal run
      const legRun = (await env.client.call("runs.start", { campaignId })).runId;
      await env.disp({
        type: "attempt.submitted",
        runId: legRun,
        laneId: "l1",
        attemptId: "leg-1",
        commitRef: "def456",
        summary: "legacy",
      });
      const legEx = { verifiersPassed: 1, thresholdsPassed: 0, reviewPassed: 1 };
      await env.disp({
        type: "attempt.judged",
        runId: legRun,
        attemptId: "leg-1",
        ...jMeta,
        verdict: { outcome: "fail", metricDelta: 1, metrics: { extra: legEx } },
      });
      const legDet = await env.client.call("runs.get", { runId: legRun });
      assertNoScalars(legDet, "goal-legacy");
      assert.equal(legDet.goals?.find((g) => g.id === "tests")?.status, "met");
      assert.equal(legDet.goals?.find((g) => g.id === "speed")?.status, "failing");
      assert.equal(
        (await env.client.call("attempts.list", { runId: legRun })).attempts[0]?.metricDelta,
        undefined,
      );

      // REQ-100: Goal mode rejects explicit Hill-Climb "score" cleanly
      await assert.rejects(
        () => env.start("goal-scored", GOAL_INVALID_SCORED_YAML),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /does not support explicit Hill-Climb "score"/i.test(err.message),
      );
    } finally {
      await env.close();
    }
  });

  test("research mode: durable attempt + single-counted usage + session-unique aid + hypotheses + kb_items reportItemId", async () => {
    const env = await setupServer();
    try {
      const { campaignId, runId } = await env.start("alloc-research", RESEARCH_YAML);
      const pre = await env.client.call("runs.get", { runId });
      assertNoScalars(pre, "research-pre");
      assert.equal(pre.hasRepository, false);
      assert.equal(pre.research?.sources?.length, 2);
      assert.equal(pre.research?.sources?.[0]?.status, "queued");

      const safeUrl = "https://research.example.test/allocators";
      const safeHtml = `<html><head><title>Allocator Benchmarks</title></head><body><p>${QUOTE_OK} under 64 threads.</p></body></html>`;
      const seedFetch: typeof fetch = async (u) =>
        String(u) === safeUrl
          ? new Response(safeHtml, { status: 200, headers: { "content-type": "text/html" } })
          : Promise.reject(new Error(`unexpected ${String(u)}`));
      const resolveHost = async () => ["203.0.113.10"];
      const expectedSrcId =
        (await fetchAndArchiveSeeds([safeUrl], { fetch: seedFetch, resolveHost })).archived[0]
          ?.sourceId ?? "";
      const kbBridge = createKbBridge(env.ctl.kb);
      const wtDirs = { mirrorsDir: path.join(env.tmp, "m"), worktreesDir: path.join(env.tmp, "w") };
      const e1 = { record: env.ctl.record, pluginHost: env.pluginHost, harness: makeHarness() };
      const e2 = {
        wall: createWallToolsPlugin(),
        worktrees: createWorktreeManager(wtDirs),
        modelConfig: MODEL_CFG,
      };
      const engine = createCampaignEngine({
        ...e1,
        ...e2,
        scratchRoot: path.join(env.tmp, "s"),
        runJob: async () => ({ outcome: "ok" }),
        async onRecordResearch(inp) {
          const cid = env.ctl.record.getState().runs[inp.runId]?.config.kb?.collectionId;
          const base = { collectionId: cid, campaignId, runId: inp.runId };
          for (const s of inp.archived)
            await kbBridge.recordResearchArtifact({
              ...base,
              kind: "source",
              ref: `source:${s.sourceId}`,
              title: s.title,
              content: s.text,
            });
          await kbBridge.recordResearchArtifact({
            ...base,
            kind: "doc",
            ref: `report:${inp.attemptId}`,
            title: `Report: ${inp.topic}`,
            content: inp.report,
          });
        },
      });
      const r1 = await engine.runResearchSession({
        runId,
        topic: "Allocator tail latency under contention",
        questions: ["Which thread-local caching designs avoid lock contention?"],
        seeds: ["http://127.0.0.1:8800/secret", META_URL, safeUrl],
        fetchOptions: { fetch: seedFetch, resolveHost },
        instructions: "Cite verbatim.",
        prompt: "Synthesize.",
        rounds: [
          { hypothesisId: "hyp-osc", decision: "support", certainty: "low", summary: "r1" },
          { hypothesisId: "hyp-osc", decision: "refute", certainty: "low", summary: "r2" },
          { hypothesisId: "hyp-osc", decision: "support", certainty: "low", summary: "r3" },
          {
            hypothesisId: "hyp-ok",
            decision: "support",
            certainty: "verified",
            summary: "Confirmed",
          },
        ],
      });
      assert.equal(r1.attemptId, `${runId}:report`);
      assert.equal(r1.verdict.metricDelta, undefined);
      assert.equal(env.ctl.record.getState().runs[runId]?.usage?.calls, 1);
      assert.equal(env.ctl.record.getState().runs[runId]?.usage?.inputTokens, 500);
      assert.equal(env.ctl.record.getState().attempts[r1.attemptId]?.usage?.inputTokens, 500);

      const det = await env.client.call("runs.get", { runId });
      assertNoScalars(det, "research-post");
      assert.equal(det.hasRepository, false);
      assert.equal(det.research?.evidence.sourcesArchived, 1);
      assert.equal(det.research?.evidence.seedsBlocked, 2);
      assert.equal(det.research?.evidence.verifiedQuotes, 1);
      assert.equal(det.research?.evidence.rejectedQuotes, 1);
      assert.equal(typeof det.research?.evidence.reportItemId, "number");
      assert.equal(
        det.research?.hypotheses.find((h) => h.hypothesisId === "hyp-osc")?.oscillating,
        true,
      );
      const archSrc = det.research?.sources?.find((s) => s.sourceId === expectedSrcId);
      assert.equal(archSrc?.status, "archived");
      assert.equal(typeof archSrc?.kbItemId, "number");
      assert.equal(det.research?.quotes?.length, 1);
      const atts1 = await env.client.call("attempts.list", { runId });
      assert.equal(atts1.attempts.length, 1);
      assert.equal(atts1.attempts[0]?.metricDelta, undefined);
      assert.equal(atts1.attempts[0]?.extraMetrics?.verifiedQuotes, 1);

      const r2 = await engine.runResearchSession({
        runId,
        topic: "Allocator tail latency under contention",
        questions: ["Q1"],
        seeds: [safeUrl],
        fetchOptions: { fetch: seedFetch, resolveHost },
        instructions: "Cite.",
        prompt: "Round 2.",
        rounds: [
          {
            hypothesisId: "hyp-ok",
            decision: "support",
            certainty: "verified",
            summary: "Re-confirmed",
          },
        ],
      });
      assert.equal(r2.attemptId, `${runId}:report:2`);
      assert.equal(env.ctl.record.getState().runs[runId]?.usage?.calls, 2);
      assert.equal((await env.client.call("attempts.list", { runId })).attempts.length, 2);
    } finally {
      await env.close();
    }
  });

  test("hill_climb guards, custom CampaignPlugin clamping/isolation/unload, REST+MCP+CLI parity & PolicyGrant/internal 403", async () => {
    const env = await setupServer();
    try {
      const hc = await env.start("matmul-guards", HILL_YAML);
      const jMeta = { judgePlugin: "thermite-stat-judge", judgeVersion: "1.0.0" };
      await env.disp({
        type: "attempt.submitted",
        runId: hc.runId,
        laneId: "lane-1",
        attemptId: "hc-1",
        commitRef: "111aaa",
        summary: "tiling",
      });
      const hcEx = { baselinePrimary: 10, mem_mb: 310, p99_ms: 12.4, guardsOk: 1 };
      await env.disp({
        type: "attempt.judged",
        runId: hc.runId,
        attemptId: "hc-1",
        ...jMeta,
        verdict: {
          outcome: "improve",
          score: 0.2,
          metricDelta: 20,
          metrics: { primary: 8, extra: hcEx },
        },
      });
      await env.disp({
        type: "advisor.completed",
        runId: hc.runId,
        role: "auditor",
        targetId: "hc-1",
        finding: { kind: "clean", summary: "clean" },
      });
      await env.disp({
        type: "attempt.promoted",
        runId: hc.runId,
        attemptId: "hc-1",
        commitRef: "111aaa",
        metricDelta: 20,
        actor: OWNER,
      });

      const hcGet = await env.client.call("runs.get", { runId: hc.runId });
      assert.equal(hcGet.metricName, "time_s");
      assert.equal(hcGet.scoreMinEffect, 0.05);
      assert.equal(hcGet.guards?.[0]?.metric, "mem_mb");
      assert.equal(hcGet.secondaryMetrics?.[0]?.metric, "p99_ms");
      assert.equal(hcGet.championDeltaPct, 20);
      const hcAtt = (await env.client.call("attempts.list", { runId: hc.runId })).attempts[0];
      assert.equal(hcAtt?.metricDelta, 20);
      assert.equal(hcAtt?.extraMetrics?.mem_mb, 310);

      // Goal campaign + CampaignPlugin override (oversized clamping + async + unload revert)
      const g = await env.start("goal-home", GOAL_YAML);
      const oversized: CampaignPlugin = {
        id: "goal-ext",
        version: "2.0.0",
        mode: "goal",
        label: "Goal Pro",
        hasRepository: false,
        async summarizeRun() {
          const metrics: Record<string, number | string | boolean> = {
            badNan: Number.NaN,
            badInf: Number.POSITIVE_INFINITY,
          };
          for (let i = 0; i < 30; i += 1) metrics[`k${i}`] = i;
          const items = Array.from({ length: 60 }, (_, i) => ({
            id: `i${i}`,
            label: `Item ${i}`,
            state: (i === 0 ? "bogus" : "met") as "met",
          }));
          return { summary: "S".repeat(250), metrics, items };
        },
      };
      await env.pluginHost.load({
        manifest: plugMf("goal-ext"),
        setup: (t) => t.registerCampaign(oversized),
      });
      const gOver = await env.client.call("runs.get", { runId: g.runId });
      assert.equal(gOver.campaignProgress?.pluginId, "goal-ext");
      assert.equal(gOver.campaignProgress?.summary.length, 160);
      assert.equal(Object.keys(gOver.campaignProgress?.metrics ?? {}).length, 24);
      assert.equal(gOver.campaignProgress?.items?.length, 50);
      assert.equal(gOver.campaignProgress?.items?.[0]?.state, "info");
      assert.equal(gOver.hasRepository, false);
      const listHit = (await env.client.call("runs.list", {})).runs.find(
        (r) => r.runId === g.runId,
      );
      assert.equal(listHit?.progressSummary?.length, 160);

      await env.pluginHost.unload("goal-ext");
      const gRev = await env.client.call("runs.get", { runId: g.runId });
      assert.equal(gRev.campaignProgress, undefined);
      assert.equal(gRev.hasRepository, true);
      assert.match(gRev.progressSummary ?? "", /^0 \/ 3 goals met/);

      // Custom mode slug ("ab_test") + throwing plugin fault isolation
      const abCfg = {
        mode: "hill_climb" as const,
        live: false,
        gitPolicy: { onChampion: "none" as const },
      };
      await env.disp({
        type: "run.created",
        runId: "run-ab-1",
        campaignId: "cmp-ab",
        mode: "ab_test" as M.RunMode,
        config: abCfg,
      });
      const abPlug: CampaignPlugin = {
        id: "ab-plug",
        version: "1.0.0",
        mode: "ab_test",
        label: "A/B Test",
        hasRepository: false,
        summarizeRun: () => ({
          summary: "Variant B +4.2%",
          metrics: { lift: 4.2 },
          items: [{ id: "b", label: "Arm B", state: "met" }],
        }),
      };
      await env.pluginHost.load({
        manifest: plugMf("ab-plug"),
        setup: (t) => t.registerCampaign(abPlug),
      });
      const abGet = await env.client.call("runs.get", { runId: "run-ab-1" });
      assertNoScalars(abGet, "custom-ab");
      assert.equal(abGet.mode, "ab_test");
      assert.equal(abGet.hasRepository, false);
      assert.equal(abGet.progressSummary, "Variant B +4.2%");

      await env.pluginHost.unload("ab-plug");
      let brokenCalls = 0;
      const broken: CampaignPlugin = {
        id: "ab-broken",
        version: "1.0.0",
        mode: "ab_test",
        label: "Broken",
        async summarizeRun() {
          brokenCalls += 1;
          throw new Error("plugin exploded");
        },
      };
      await env.pluginHost.load({
        manifest: plugMf("ab-broken"),
        setup: (t) => t.registerCampaign(broken),
      });
      const abSafe = await env.client.call("runs.get", { runId: "run-ab-1" });
      assert.equal(abSafe.campaignProgress, undefined);
      assert.equal(abSafe.progressSummary, "0 attempts");
      assert.equal(brokenCalls, 1);
      await env.client.call("runs.list", {});
      assert.equal(brokenCalls, 2);

      // REST + MCP + CLI parity (thermite status + thermite runs get)
      const restRes = await fetch(`${env.ctl.url}/v1/runs/${g.runId}`, {
        headers: { cookie: env.cookie },
      });
      assert.equal(restRes.status, 200);
      assert.equal(((await restRes.json()) as { goals?: unknown[] }).goals?.length, 3);

      const mcpBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "runs_get", arguments: { runId: g.runId } },
      });
      const mcpRes = await fetch(`${env.ctl.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.token}` },
        body: mcpBody,
      });
      assert.equal(mcpRes.status, 200);
      const mcpTxt =
        ((await mcpRes.json()) as { result: { content: { text: string }[] } }).result.content[0]
          ?.text ?? "{}";
      const mcpRun = JSON.parse(mcpTxt) as { goals?: unknown[]; progressSummary?: string };
      assert.equal(mcpRun.goals?.length, 3);
      assert.equal(mcpRun.progressSummary, gRev.progressSummary);

      const stTxt = await env.cli("status");
      assert.ok(stTxt.includes("PROGRESSSUMMARY") && stTxt.includes("0 / 3 goals met"));
      const rgTxt = await env.cli("runs", "get", g.runId);
      assert.ok(
        /goals\s*:/.test(rgTxt) && rgTxt.includes("review_doc") && rgTxt.includes("STATUS"),
      );
      assert.equal(
        (JSON.parse(await env.cli("runs", "get", g.runId, "--json")) as { goals?: unknown[] }).goals
          ?.length,
        3,
      );

      // PolicyGrant run + campaign scoping and internal run_worker/run_advisor 403 FORBIDDEN
      const runTok = await env.client.call("tokens.create", {
        label: "r-v",
        principalKind: "operator_token",
        profile: "viewer",
        scope: { runIds: [g.runId] },
      });
      const rCli = createThermiteClient({ baseUrl: env.ctl.url, token: runTok.token });
      assert.equal((await rCli.call("runs.get", { runId: g.runId })).runId, g.runId);
      await assert.rejects(() => rCli.call("runs.get", { runId: hc.runId }), isForbidden);

      const cmpTok = await env.client.call("tokens.create", {
        label: "c-v",
        principalKind: "operator_token",
        profile: "viewer",
        scope: { campaignIds: [g.campaignId] },
      });
      const cCli = createThermiteClient({ baseUrl: env.ctl.url, token: cmpTok.token });
      assert.equal((await cCli.call("runs.list", { campaignId: g.campaignId })).runs.length, 1);
      await assert.rejects(
        () => cCli.call("runs.list", { campaignId: hc.campaignId }),
        isForbidden,
      );

      const ownG = createGrantFromProfile({
        id: "g-own",
        label: "o",
        profile: "owner",
        grantedBy: "test",
      });
      for (const callerKind of ["run_worker", "run_advisor"] as const) {
        const ctx = { principalId: callerKind, grant: ownG, callerKind, nowMs: Date.now() };
        await assert.rejects(
          () => env.ctl.door.execute("runs.get", { runId: g.runId }, ctx),
          isForbidden,
        );
        await assert.rejects(() => env.ctl.door.execute("runs.list", {}, ctx), isForbidden);
        await assert.rejects(
          () => env.ctl.door.execute("attempts.list", { runId: g.runId }, ctx),
          isForbidden,
        );
      }
    } finally {
      await env.close();
    }
  });
});
