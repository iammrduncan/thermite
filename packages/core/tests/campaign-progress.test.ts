import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  CAMPAIGN_MODE_RE,
  type CampaignPlugin,
  createDoorExecutor,
  createGrantFromProfile,
  createInitialState,
  createPluginHost,
  getCoreAction,
  isThermiteError,
  PLUGIN_UI_SLOTS,
  parsePluginManifest,
  type ReplayEntry,
  reduce,
  replay,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const GRANT = createGrantFromProfile({
  id: "g-owner",
  label: "Owner",
  profile: "owner",
  grantedBy: "owner-1",
});
const mf = (name: string, uiSlots?: readonly string[]) => ({
  name,
  version: "1.0.0",
  description: `${name} plugin`,
  extensions: { "com.usethermite": { minThermite: "1.0.0", ...(uiSlots ? { uiSlots } : {}) } },
});
const camp = (mode: string, id = `camp-${mode}`): CampaignPlugin => ({
  id,
  version: "1.0.0",
  mode,
  label: `Custom ${mode}`,
  hasRepository: false,
  summarizeRun: ({ run, attempts }) => ({
    summary: `${run.runId}: ${attempts.length} attempts`,
    metrics: { attempts: attempts.length, active: run.status === "running" },
    items: [{ id: "s1", label: "Stage 1", state: "met", value: "100%", target: "100%" }],
  }),
});

test("registerCampaign validates mode slugs, enforces CONFLICT, and cleans up on unload", async () => {
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  for (const ok of ["hill_climb", "ab-test_1", "a".repeat(64)])
    assert.equal(CAMPAIGN_MODE_RE.test(ok), true);
  for (const bad of ["", "BadMode", "1abc", "a b", "a".repeat(65)]) {
    assert.equal(CAMPAIGN_MODE_RE.test(bad), false);
    await assert.rejects(
      () => host.load({ manifest: mf("bad-camp"), setup: (t) => t.registerCampaign(camp(bad)) }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  }
  assert.equal(host.campaigns.size, 0);

  await host.load({
    manifest: mf("ab-plugin", ["run.summary.main"]),
    setup: (t) => t.registerCampaign(camp("ab_test")),
  });
  await host.load({
    manifest: mf("goal-override"),
    setup: (t) => t.registerCampaign(camp("goal", "goal-custom")),
  });
  assert.equal(host.campaigns.get("ab_test")?.id, "camp-ab_test");
  assert.equal(host.campaigns.get("goal")?.id, "goal-custom");

  await assert.rejects(
    () =>
      host.load({
        manifest: mf("dup-ab"),
        setup: (t) => t.registerCampaign(camp("ab_test", "other")),
      }),
    (e) => isThermiteError(e) && e.code === "CONFLICT",
  );
  assert.equal(host.getPlugin("dup-ab"), null);
  assert.equal(host.campaigns.get("ab_test")?.id, "camp-ab_test");

  await host.unload("ab-plugin");
  assert.equal(host.campaigns.get("ab_test"), undefined);
  await host.load({
    manifest: mf("ab-v2"),
    setup: (t) => t.registerCampaign(camp("ab_test", "camp-v2")),
  });
  assert.equal(host.campaigns.get("ab_test")?.id, "camp-v2");
});

test("PLUGIN_UI_SLOTS includes run.summary.main and manifest accepts it", () => {
  assert.equal(PLUGIN_UI_SLOTS.includes("run.summary.main"), true);
  assert.equal(PLUGIN_UI_SLOTS.length, 11);
  const parsed = parsePluginManifest(mf("custom-home", ["run.summary.main"]));
  assert.deepEqual(parsed.extensions["com.usethermite"].uiSlots, ["run.summary.main"]);
});

test("reduce propagates JobSpec.goalId and replays legacy events without goalId or Verdict.details", () => {
  const cfg = { mode: "goal" as const, live: false, gitPolicy: { onChampion: "none" as const } };
  const dev = [{ id: "cpu0", kind: "cpu", name: "CPU" }];
  const legacy: ReplayEntry[] = [
    {
      now: 10,
      event: { type: "run.created", runId: "r1", campaignId: "c1", mode: "goal", config: cfg },
    },
    {
      now: 20,
      event: {
        type: "machine.enrolled",
        machineId: "m1",
        devices: dev,
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      },
    },
    {
      now: 30,
      event: { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "ok" },
    },
    {
      now: 40,
      event: {
        type: "attempt.submitted",
        runId: "r1",
        laneId: "l1",
        attemptId: "a1",
        commitRef: "c01",
        summary: "legacy",
      },
    },
    {
      now: 50,
      event: {
        type: "job.dispatched",
        jobId: "j0",
        runId: "r1",
        attemptId: "a1",
        machineId: "m1",
        deviceIds: ["cpu0"],
        kind: "measure",
        deadlineAt: 9000,
      },
    },
    {
      now: 60,
      event: {
        type: "attempt.judged",
        runId: "r1",
        attemptId: "a1",
        verdict: { outcome: "fail", summary: "legacy" },
        judgePlugin: "judge-core",
        judgeVersion: "1.0.0",
      },
    },
  ];
  const base = replay(createInitialState(), legacy);
  assert.equal("goalId" in (base.jobs.j0 ?? {}), false);
  assert.equal(base.attempts.a1?.verdict?.details, undefined);

  const dEv = {
    type: "job.dispatched" as const,
    jobId: "j1",
    runId: "r1",
    attemptId: "a1",
    goalId: "latency_p99",
    machineId: "m1",
    deviceIds: ["cpu0"],
    kind: "measure" as const,
    deadlineAt: 9500,
  };
  const disp = reduce(base, dEv, 70);
  assert.equal(disp.state.jobs.j1?.goalId, "latency_p99");
  assert.equal(disp.effects.find((e) => e.kind === "dispatch_job")?.job.goalId, "latency_p99");

  const details = { goalChecks: [{ goalId: "latency_p99", passed: true, actual: 18.2 }] };
  const judged = reduce(
    disp.state,
    {
      type: "attempt.judged",
      runId: "r1",
      attemptId: "a1",
      verdict: { outcome: "pass", details },
      judgePlugin: "judge-core",
      judgeVersion: "1.0.0",
    },
    80,
  );
  assert.deepEqual(judged.state.attempts.a1?.verdict?.details, details);
});

test("Door validates extended runs.list, runs.get, attempts.list schemas and bounds", async () => {
  const baseRun = {
    runId: "run-1",
    campaignId: "camp-1",
    mode: "ab_test",
    status: "running" as const,
    live: false,
    createdAt: "2026-12-04T00:00:00Z",
    progressSummary: "2 / 3 goals met",
    hasRepository: true,
    goalSummary: { met: 2, total: 3, failing: 1, measuring: 0, reviewPending: false },
  };
  const hyp = {
    hypothesisId: "h1",
    status: "active" as const,
    roundsCount: 2,
    latestDecision: "support",
    latestCertainty: "high",
    oscillating: false,
  };
  const src = {
    sourceId: "s1",
    title: "Paper A",
    url: "https://example.test/a",
    status: "archived" as const,
    verifiedQuotes: 2,
    sha256Short: "abcd1234",
    kbItemId: 41,
  };
  const goal = {
    id: "g1",
    command: "npm test",
    status: "met" as const,
    metric: "pass_rate",
    op: ">=" as const,
    target: 1,
    actual: 1,
    reviewRequired: true,
    reviewStatus: "passed" as const,
    lastAttemptId: "att-1",
  };
  const research = {
    topic: "Cache blocking",
    questions: ["Does tiling cut L2 misses?"],
    hypotheses: [hyp],
    evidence: {
      sourcesArchived: 3,
      seedsBlocked: 1,
      verifiedQuotes: 4,
      rejectedQuotes: 0,
      reportItemId: 42,
    },
    sources: [src],
    quotes: [
      { sourceId: "s1", title: "Paper A", url: "https://example.test/a", quote: "14% drop." },
    ],
  };
  const campaignProgress = {
    pluginId: "ab-plugin",
    pluginVersion: "1.0.0",
    modeLabel: "A/B Test",
    summary: "Variant B leads +4.2%",
    metrics: { liftPct: 4.2, significant: true, arm: "B" },
    items: [{ id: "arm-b", label: "Arm B", state: "met" as const, value: "+4.2%" }],
  };
  const att = {
    attemptId: "att-1",
    runId: "run-1",
    laneId: "lane-1",
    commitRef: "abc123",
    summary: "check goals",
    status: "judged",
    promoted: false,
    extraMetrics: { p99_ms: 14.2, guardsOk: 1 },
    goalChecks: [
      { goalId: "g1", command: "npm test", passed: true, metric: "pass_rate", actual: 1 },
    ],
  };
  const door = createDoorExecutor({
    handlers: {
      "runs.list": () => ({ runs: [baseRun] }),
      "runs.get": () => ({
        ...baseRun,
        config: { live: false },
        objective: "Hit latency targets",
        scoreMinEffect: 0.03,
        guards: [{ metric: "mem_mb", op: "<=" as const, value: 512 }],
        secondaryMetrics: [{ metric: "p99_ms", direction: "min" as const, unit: "ms" }],
        goals: [goal],
        research,
        campaignProgress,
      }),
      "attempts.list": () => ({ attempts: [att] }),
    },
  });

  const ctx = { principalId: "owner-1", grant: GRANT, nowMs: NOW };
  assert.equal((await door.execute("runs.list", {}, ctx)).runs[0]?.mode, "ab_test");
  const detail = await door.execute("runs.get", { runId: "run-1" }, ctx);
  assert.equal(detail.goals?.[0]?.status, "met");
  assert.equal(detail.research?.evidence.reportItemId, 42);
  assert.equal(detail.campaignProgress?.pluginId, "ab-plugin");
  const atts = await door.execute("attempts.list", { runId: "run-1" }, ctx);
  assert.equal(atts.attempts[0]?.extraMetrics?.p99_ms, 14.2);
  assert.equal(atts.attempts[0]?.goalChecks?.[0]?.passed, true);

  const runsGetOut = getCoreAction("runs.get").output;
  const attListOut = getCoreAction("attempts.list").output;
  const createOut = getCoreAction("campaigns.create").output;
  const rec = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
  assert.equal(runsGetOut.safeParse({ ...baseRun, mode: "BAD MODE", config: {} }).success, false);
  assert.equal(
    runsGetOut.safeParse({ ...baseRun, progressSummary: "x".repeat(161), config: {} }).success,
    false,
  );
  assert.equal(
    runsGetOut.safeParse({
      ...baseRun,
      config: {},
      campaignProgress: { ...campaignProgress, metrics: rec(25) },
    }).success,
    false,
  );
  assert.equal(
    attListOut.safeParse({ attempts: [{ ...att, extraMetrics: rec(33) }] }).success,
    false,
  );
  assert.equal(
    createOut.safeParse({
      campaignId: "c1",
      name: "X",
      mode: "ab_test",
      createdAt: "2026-12-04T00:00:00Z",
    }).success,
    false,
  );
  for (const name of ["runs.list", "runs.get", "attempts.list"] as const)
    assert.equal(z.toJSONSchema(getCoreAction(name).output).type, "object");
});
