import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { eventHeaders, eventToSubject } from "../src/bus/subjects.ts";
import {
  type AttemptModelProvenance,
  addUsage,
  type ControlState,
  createInitialState,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DOMAIN_EVENT_TYPES,
  type DomainEvent,
  EFFECT_KINDS,
  type Effect,
  EPHEMERAL_EVENT_TYPES,
  isEphemeralEvent,
  isPersistedEvent,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  resolveRunModelSpec,
  type ScopedDirective,
  selectActiveDirectives,
  type UsageTotals,
} from "../src/machine/index.ts";
import type { ActorRef } from "../src/policy/index.ts";

const OWNER: ActorRef = { principalId: "owner-1", principalKind: "owner_session" };
const DELEGATE: ActorRef = {
  principalId: "orchestrator-1",
  principalKind: "delegated_agent",
  grantId: "grant-1",
};

function baseConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "hill_climb",
    live: false,
    gitPolicy: { onChampion: "pr", branch: "thermite/champion", base: "main" },
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function step(
  state: ControlState,
  event: DomainEvent,
  now: number,
): { state: ControlState; effects: readonly Effect[] } {
  deepFreeze(state);
  return reduce(state, event, now);
}

function setupMachineAndRun(opts?: {
  runId?: string;
  machineId?: string;
  config?: Partial<RunConfig>;
}): ControlState {
  const runId = opts?.runId ?? "run-1";
  const machineId = opts?.machineId ?? "m1";
  let s = createInitialState();
  s = step(
    s,
    {
      type: "run.created",
      runId,
      campaignId: "camp-1",
      mode: opts?.config?.mode ?? "hill_climb",
      config: baseConfig(opts?.config),
    },
    1000,
  ).state;
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId,
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1010,
  ).state;
  s = step(
    s,
    {
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: "sha256:proof-ok",
    },
    1020,
  ).state;
  return s;
}

test("static Sans-I/O purity: zero I/O imports, clocks, randomness, classes, or legacy terms", () => {
  const dir = join(import.meta.dirname, "..", "src", "machine");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 7, "expected all 7 machine module files");

  const forbiddenPatterns: readonly [string, RegExp][] = [
    ["node:* import", /from\s+["']node:/],
    ["pg import", /from\s+["'](?:pg|postgres)["']/],
    ["@nats-io import", /from\s+["']@nats-io\//],
    ["zod import", /from\s+["']zod(?:\/|["'])/],
    ["Date.now", /\bDate\.now\b/],
    ["performance.now", /\bperformance\.now\b/],
    ["Math.random", /\bMath\.random\b/],
    ["fetch call", /\bfetch\s*\(/],
    ["process global", /\bprocess\./],
    ["timers", /\b(?:setTimeout|setInterval|clearTimeout|clearInterval|queueMicrotask)\b/],
    ["class declaration", /^\s*(?:export\s+)?class\s+[A-Za-z_]/m],
    ["legacy topology terms", new RegExp(`\\b${"ri"}gs?\\b`, "i")],
  ];

  const externalImportRe = /^\s*import\s+(type\s+)?[\s\S]*?from\s+["']([^"']+)["'];/gm;

  for (const file of files) {
    const content = readFileSync(join(dir, file), "utf8");
    for (const [label, re] of forbiddenPatterns) {
      assert.equal(re.test(content), false, `${file} violated purity rule: ${label}`);
    }
    for (const match of content.matchAll(externalImportRe)) {
      const isTypeImport = match[1] !== undefined;
      const specifier = match[2] ?? "";
      if (!specifier.startsWith("./")) {
        assert.ok(
          specifier === "../policy/index.ts" ||
            specifier === "../bus/subjects.ts" ||
            specifier === "../plugin/wall.ts",
          `${file} has unexpected external import: ${specifier}`,
        );
        if (specifier === "../policy/index.ts" || specifier === "../plugin/wall.ts") {
          assert.equal(
            isTypeImport,
            true,
            `${file} external ${specifier} import must be type-only`,
          );
        }
      }
    }
  }

  // Also verify imported ../bus/subjects.ts and ../plugin/wall.ts stay 100% pure (zero I/O, clocks, zod, or legacy terms).
  for (const rel of ["bus/subjects.ts", "plugin/wall.ts"]) {
    const depSrc = readFileSync(join(dir, "..", rel), "utf8");
    for (const [label, re] of forbiddenPatterns) {
      assert.equal(re.test(depSrc), false, `${rel} violated purity rule: ${label}`);
    }
  }
});

test("all 57 DomainEvents and all 7 Effects: persisted vs ephemeral separation and live privacy guard", () => {
  assert.equal(DOMAIN_EVENT_TYPES.length, 57);
  assert.deepEqual(EPHEMERAL_EVENT_TYPES, ["machine.heartbeat", "clock.tick"]);
  assert.equal(EFFECT_KINDS.length, 7);

  const seenEvents = new Set<DomainEvent["type"]>();
  const seenEffects = new Set<Effect["kind"]>();

  let state = createInitialState();
  const privateEvents: readonly ReplayEntry[] = [
    {
      now: 1000,
      event: {
        type: "run.created",
        runId: "r-priv",
        campaignId: "c1",
        mode: "hill_climb",
        config: baseConfig({ live: false }),
        initialStatus: "bootstrapping",
      },
    },
    {
      now: 1002,
      event: {
        type: "run.bootstrap_failed",
        runId: "r-priv",
        error: "transient timeout",
      },
    },
    {
      now: 1004,
      event: {
        type: "run.bootstrap_retry",
        runId: "r-priv",
        feedback: "use make test",
        actor: OWNER,
      },
    },
    {
      now: 1006,
      event: {
        type: "run.bootstrap_proposed",
        runId: "r-priv",
        proposal: { yaml: "name: c1\nmode: hill_climb\n", summary: "Detected make bench" },
      },
    },
    {
      now: 1008,
      event: {
        type: "run.bootstrap_confirmed",
        runId: "r-priv",
        yaml: "name: c1\nmode: hill_climb\n",
        actor: OWNER,
      },
    },
    {
      now: 1009,
      event: {
        type: "run.archived_changed",
        runId: "r-priv",
        archived: true,
        actor: OWNER,
      },
    },
    {
      now: 1009,
      event: {
        type: "run.startup_updated",
        runId: "r-priv",
        stage: "preparing_runtime",
        epoch: 1,
        detail: "Preparing image",
      },
    },
    {
      now: 1009,
      event: {
        type: "run.runtime_prepare_updated",
        runId: "r-priv",
        status: "preparing",
        stage: "prepare_image",
        machineId: "m1",
        image: "ghcr.io/acme/cuda:12.9",
      },
    },
    {
      now: 1010,
      event: {
        type: "run.config_updated",
        runId: "r-priv",
        patch: { advisorCooldownMs: 1000 },
        actor: OWNER,
      },
    },
    {
      now: 1012,
      event: {
        type: "run.campaign_updated",
        runId: "r-priv",
        yaml: 'name: c1\nmode: hill_climb\nrun: ./bench\neditable_paths: ["src/**"]\n',
        yamlSha256: "sha256:camp1",
        revision: 2,
        tier: "scope",
        changedFields: ["editable_paths"],
        judgeEpoch: 1,
        epochBumped: false,
        judgeContractDigest: "sha256:judge1",
        actor: OWNER,
      },
    },
    {
      now: 1014,
      event: {
        type: "run.epoch_baseline_recorded",
        runId: "r-priv",
        judgeEpoch: 1,
        campaignRevision: 2,
        baseCommitRef: "HEAD",
        status: "measured",
        primary: 1.25,
        judgeDigest: "sha256:snap1",
      },
    },
    {
      now: 1016,
      event: {
        type: "run.aa_calibrated",
        runId: "r-priv",
        judgeEpoch: 1,
        noiseFloor: 0.01,
        falsePositiveRate: 0.02,
      },
    },
    {
      now: 1020,
      event: {
        type: "machine.enrolled",
        machineId: "m1",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      },
    },
    {
      now: 1030,
      event: {
        type: "machine.heartbeat",
        machineId: "m1",
        devices: [{ id: "cpu0", drained: true, utilizationPct: 5 }],
        activeJobs: [],
      },
    },
    {
      now: 1040,
      event: {
        type: "machine.wall_checked",
        machineId: "m1",
        passed: true,
        proofDigest: "sha256:ok",
      },
    },
    {
      now: 1050,
      event: { type: "machine.status_changed", machineId: "m1", status: "online" },
    },
    {
      now: 1055,
      event: { type: "machine.version_updated", machineId: "m1", runnerVersion: "1.0.0-alpha.0" },
    },
    {
      now: 1060,
      event: {
        type: "planner.epoch_completed",
        runId: "r-priv",
        epoch: 1,
        valid: true,
        assignments: [{ laneId: "lane-1", goal: "optimize matmul" }],
      },
    },
    {
      now: 1070,
      event: {
        type: "job.dispatched",
        jobId: "j1",
        runId: "r-priv",
        laneId: "lane-1",
        machineId: "m1",
        deviceIds: ["cpu0"],
        kind: "build",
        deadlineAt: 2000,
      },
    },
    {
      now: 1080,
      event: {
        type: "job.finished",
        jobId: "j1",
        machineId: "m1",
        outcome: "ok",
        artifactsDigest: "sha256:art1",
      },
    },
    {
      now: 1090,
      event: {
        type: "attempt.submitted",
        runId: "r-priv",
        laneId: "lane-1",
        attemptId: "a1",
        commitRef: "abc123",
        summary: "unroll inner loop",
      },
    },
    {
      now: 1100,
      event: {
        type: "attempt.judged",
        runId: "r-priv",
        attemptId: "a1",
        verdict: { outcome: "improve", metricDelta: 0.12 },
        judgePlugin: "judge-stat",
        judgeVersion: "1.0.0",
      },
    },
    {
      now: 1110,
      event: {
        type: "advisor.completed",
        runId: "r-priv",
        role: "auditor",
        targetId: "a1",
        finding: { kind: "clean", summary: "verified diff" },
      },
    },
    {
      now: 1112,
      event: {
        type: "advisor.failed",
        runId: "r-priv",
        role: "teacher",
        targetId: "lane-1",
        reason: "provider_timeout",
        laneId: "lane-1",
      },
    },
    {
      now: 1113,
      event: {
        type: "attempt.submitted",
        runId: "r-priv",
        laneId: "lane-1",
        attemptId: "a-aborted",
        commitRef: "def456",
        summary: "pre-dispatch abort",
      },
    },
    {
      now: 1114,
      event: {
        type: "attempt.aborted",
        runId: "r-priv",
        attemptId: "a-aborted",
        laneId: "lane-1",
        reason: "no_eligible_machine",
      },
    },
    {
      now: 1115,
      event: {
        type: "audit.timed_out",
        runId: "r-priv",
        attemptId: "a1",
        role: "auditor",
        action: "proceed",
      },
    },
    {
      now: 1120,
      event: {
        type: "attempt.rejudge_requested",
        runId: "r-priv",
        attemptId: "a1",
        reason: "confirm speedup",
        actor: DELEGATE,
      },
    },
    {
      now: 1130,
      event: {
        type: "attempt.promoted",
        runId: "r-priv",
        attemptId: "a1",
        commitRef: "abc123",
        metricDelta: 0.12,
        actor: DELEGATE,
      },
    },
    {
      now: 1140,
      event: {
        type: "git.sync_finished",
        runId: "r-priv",
        attemptId: "a1",
        ok: true,
        ref: "refs/heads/thermite/champion",
        prUrl: "https://example.test/pr/1",
      },
    },
    {
      now: 1145,
      event: {
        type: "usage.recorded",
        runId: "r-priv",
        laneId: "lane-1",
        role: "worker",
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 400,
          cacheWriteTokens: 100,
          reasoningTokens: 50,
          costUsd: 0.0125,
          calls: 2,
        },
      },
    },
    {
      now: 1150,
      event: {
        type: "need.opened",
        needId: "n-manual",
        runId: "r-priv",
        kind: "custom",
        scope: { laneId: "lane-1" },
        summary: "confirm dataset split",
      },
    },
    {
      now: 1160,
      event: {
        type: "need.resolved",
        needId: "n-manual",
        resolution: "approve",
        note: "looks good",
        actor: OWNER,
      },
    },
    {
      now: 1170,
      event: {
        type: "research.round_recorded",
        runId: "r-priv",
        hypothesisId: "h1",
        decision: "support",
        certainty: "medium",
        summary: "benchmark confirms hypothesis",
      },
    },
    {
      now: 1180,
      event: {
        type: "attempt.invalidated",
        runId: "r-priv",
        attemptId: "a1",
        reason: "superseded test",
        actor: OWNER,
      },
    },
    {
      now: 1190,
      event: {
        type: "job.dispatched",
        jobId: "j-timeout",
        runId: "r-priv",
        machineId: "m1",
        deviceIds: ["cpu0"],
        kind: "measure",
        deadlineAt: 1500,
      },
    },
    {
      now: 1960,
      event: {
        type: "run.frontier_updated",
        runId: "r-priv",
        attemptId: null,
        reason: "clear pin",
        actor: OWNER,
      },
    },
    {
      now: 1965,
      event: {
        type: "run.directive_added",
        runId: "r-priv",
        directive: { id: "dir-p1", kind: "focus", instruction: "Keep vectorization" },
        actor: OWNER,
      },
    },
    {
      now: 1968,
      event: {
        type: "advisor.completed",
        runId: "r-priv",
        role: "teacher",
      },
    },
    {
      now: 1970,
      event: {
        type: "teacher.triggered",
        runId: "r-priv",
        token: "teacher:r-priv:manual",
        leaseUntil: 300_000,
        reason: "periodic",
      },
    },
    {
      now: 1975,
      event: {
        type: "teacher.timed_out",
        runId: "r-priv",
        token: "teacher:r-priv:manual",
      },
    },
    {
      now: 1980,
      event: {
        type: "idea.enqueued",
        runId: "r-priv",
        ideaId: "idea-priv-1",
        title: "Tile inner loop",
        priority: "high",
        payload: { mode: "hill_climb", hypothesis: "better cache locality" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
    },
    {
      now: 1982,
      event: {
        type: "idea.updated",
        runId: "r-priv",
        ideaId: "idea-priv-1",
        priority: "urgent",
      },
    },
    {
      now: 1984,
      event: {
        type: "idea.claimed",
        runId: "r-priv",
        ideaId: "idea-priv-1",
        laneId: "lane-1",
        leaseMs: 600_000,
      },
    },
    {
      now: 1986,
      event: {
        type: "run.handoff_recorded",
        runId: "r-priv",
        handoffRef: "handoff/campaign-output.v1.json",
        handoffSummary: "Hill-climb handoff",
      },
    },
    {
      now: 1988,
      event: {
        type: "run.created",
        runId: "r-res-priv",
        campaignId: "c-res",
        mode: "research",
        config: baseConfig({ mode: "research", live: false }),
        researchQuestions: [{ id: "q1", text: "Does INT4 hold?", targetGrade: "solid" }],
      },
    },
    {
      now: 1990,
      event: {
        type: "research.question_proposed",
        runId: "r-res-priv",
        question: { id: "q2", text: "What about INT2?", kind: "question", targetGrade: "solid" },
      },
    },
    {
      now: 1992,
      event: {
        type: "research.grade_updated",
        runId: "r-res-priv",
        questionId: "q1",
        grade: "solid",
      },
    },
    {
      now: 1994,
      event: {
        type: "research.wrap_up_requested",
        runId: "r-res-priv",
        reason: "target_grades_met",
        activeElapsedMs: 60_000,
      },
    },
    {
      now: 2000,
      event: { type: "clock.tick", now: 2000 },
    },
  ];

  const applyOne = (event: DomainEvent, now: number) => {
    seenEvents.add(event.type);
    const res = step(state, event, now);
    state = res.state;
    for (const eff of res.effects) {
      seenEffects.add(eff.kind);
      if (isEphemeralEvent(event)) {
        assert.notEqual(eff.kind, "persist_pg", `${event.type} must never emit persist_pg`);
      }
      if (eff.kind === "notify_live") {
        assert.equal(
          eff.publishPublic,
          false,
          `private run must never leak publishPublic on ${event.type}`,
        );
      }
    }
    if (event.type === "planner.epoch_completed") {
      // Retired P1 role: replay no-op emits zero effects.
      assert.deepEqual(res.effects, []);
    } else if (isPersistedEvent(event)) {
      assert.ok(
        res.effects.some((e) => e.kind === "persist_pg"),
        `${event.type} must emit persist_pg`,
      );
      assert.ok(
        res.effects.some((e) => e.kind === "publish_nats"),
        `${event.type} must emit publish_nats`,
      );
      assert.ok(
        res.effects.some((e) => e.kind === "notify_live"),
        `${event.type} must emit notify_live`,
      );
    }
  };

  for (const { event, now } of privateEvents) {
    applyOne(event, now);
  }

  const claimToken = state.ideas["idea-priv-1"]?.claimToken;
  assert.ok(typeof claimToken === "number");
  applyOne(
    {
      type: "idea.renewed",
      runId: "r-priv",
      ideaId: "idea-priv-1",
      laneId: "lane-1",
      claimToken,
      leaseMs: 600_000,
    },
    2002,
  );
  applyOne(
    {
      type: "idea.released",
      runId: "r-priv",
      ideaId: "idea-priv-1",
      claimToken,
      reason: "worker_yielded",
    },
    2004,
  );
  applyOne(
    {
      type: "idea.completed",
      runId: "r-priv",
      ideaId: "idea-priv-1",
      outcome: "improve",
    },
    2006,
  );
  applyOne(
    {
      type: "idea.enqueued",
      runId: "r-priv",
      ideaId: "idea-priv-2",
      title: "Drop superseded idea",
      priority: "low",
      payload: { mode: "hill_climb" },
      provenance: { producerKind: "owner", producerId: "owner-1" },
    },
    2007,
  );
  applyOne(
    {
      type: "idea.dismissed",
      runId: "r-priv",
      ideaId: "idea-priv-2",
      reason: "no longer needed",
    },
    2008,
  );
  applyOne(
    {
      type: "run.worker_baseline_recorded",
      runId: "r-priv",
      judgeEpoch: 1,
      championCommitRef: "sha-0",
      machineId: "m1",
      deviceIds: ["gpu0"],
      primary: 42.0,
    },
    2008.2,
  );
  applyOne(
    {
      type: "lane.goal_assigned",
      runId: "r-priv",
      laneId: "lane-1",
      goalId: "goal-1",
      competing: false,
    },
    2008.4,
  );
  applyOne(
    {
      type: "lane.wip_updated",
      runId: "r-priv",
      laneId: "lane-1",
      workingPhase: "working",
      wipRef: "refs/thermite/runs/r-priv/draft/lane-1",
      wipCommitRef: "sha-wip-1",
      wipTreeHash: "tree-wip-1",
      incrementWipTurns: true,
    },
    2008.6,
  );
  applyOne(
    {
      type: "lane.wip_shelved",
      runId: "r-priv",
      laneId: "lane-1",
      shelved: {
        seq: 1,
        ref: "refs/thermite/runs/r-priv/shelved/lane-1/1",
        reason: "shelved in test",
        at: 2008.8,
      },
    },
    2008.8,
  );
  applyOne(
    {
      type: "lane.reset",
      runId: "r-priv",
      laneId: "lane-1",
      mode: "fresh_session",
      sessionGen: 2,
      reason: "reset in test",
      actor: OWNER,
    },
    2009,
  );
  applyOne(
    {
      type: "run.status_changed",
      runId: "r-priv",
      status: "completed",
      reason: "done",
      actor: OWNER,
    },
    2010,
  );
  applyOne(
    {
      type: "machine.enrolled",
      machineId: "m-del-ev",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    2014,
  );
  applyOne({ type: "machine.status_changed", machineId: "m-del-ev", status: "retired" }, 2015);
  applyOne(
    { type: "machine.deleted", machineId: "m-del-ev", reason: "decommissioned", actor: OWNER },
    2020,
  );

  // Every single one of the 54 DomainEvents and 7 Effects was exercised!
  assert.equal(seenEvents.size, DOMAIN_EVENT_TYPES.length);
  assert.equal(seenEffects.size, 7);
  assert.equal(state.runs["r-priv"]?.config.caps, undefined, "no default research caps");
  assert.equal(state.runs["r-priv"]?.championAttemptId, undefined, "invalidated champion cleared");

  // Verify live=true enables publishPublic for run events, while machine events stay private.
  const pubRun = step(
    createInitialState(),
    {
      type: "run.created",
      runId: "r-pub",
      campaignId: "c1",
      mode: "goal",
      config: baseConfig({ mode: "goal", live: true }),
    },
    5000,
  );
  const pubLive = pubRun.effects.find((e) => e.kind === "notify_live");
  assert.equal(pubLive?.kind, "notify_live");
  assert.equal(pubLive?.publishPublic, true);

  const toggled = step(
    pubRun.state,
    { type: "run.config_updated", runId: "r-pub", patch: { live: false }, actor: OWNER },
    5010,
  );
  const afterToggle = toggled.effects.find((e) => e.kind === "notify_live");
  assert.equal(afterToggle?.kind, "notify_live");
  assert.equal(afterToggle?.publishPublic, false);
});

test("machine wall-proof gating, job machineId spoof rejection, and clock.tick timeout/heartbeat", () => {
  let s = createInitialState();
  s = step(
    s,
    {
      type: "run.created",
      runId: "r1",
      campaignId: "c1",
      mode: "hill_climb",
      config: baseConfig(),
    },
    1000,
  ).state;
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1010,
  ).state;

  assert.equal(s.machines.m1?.wallPassed, false);

  // Dispatch rejected before wall_checked(passed: true).
  const blockedBefore = step(
    s,
    {
      type: "job.dispatched",
      jobId: "j1",
      runId: "r1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 5000,
    },
    1020,
  );
  assert.equal(blockedBefore.effects.length, 0);
  assert.equal(blockedBefore.state.jobs.j1, undefined);

  // Failed wall check keeps machine gated.
  s = step(
    s,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: false,
      proofDigest: "sha256:bad",
      detail: "egress leak",
    },
    1030,
  ).state;
  assert.equal(s.machines.m1?.wallPassed, false);
  const blockedAfterFail = step(
    s,
    {
      type: "job.dispatched",
      jobId: "j1",
      runId: "r1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 5000,
    },
    1040,
  );
  assert.equal(blockedAfterFail.effects.length, 0);

  // Passing wall check unlocks dispatch.
  s = step(
    s,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: true,
      proofDigest: "sha256:good",
    },
    1050,
  ).state;
  const dispatched = step(
    s,
    {
      type: "job.dispatched",
      jobId: "j1",
      runId: "r1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 5000,
    },
    1060,
  );
  s = dispatched.state;
  assert.ok(s.jobs.j1);
  assert.ok(dispatched.effects.some((e) => e.kind === "dispatch_job"));

  // Spoofed job.finished from another machine MUST be ignored without mutating job or run state.
  const spoofed = step(
    s,
    {
      type: "job.finished",
      jobId: "j1",
      machineId: "m-attacker",
      outcome: "crash_infra",
    },
    1100,
  );
  assert.equal(spoofed.effects.length, 0);
  assert.equal(spoofed.state.jobs.j1?.status, "running");
  assert.equal(spoofed.state.runs.r1?.infraCrashStreak, 0);

  // clock.tick past deadline emits cancel_job(reason: "timeout") once, and zero persist_pg.
  const tick1 = step(s, { type: "clock.tick", now: 5000 }, 5000);
  s = tick1.state;
  assert.equal(
    tick1.effects.some((e) => e.kind === "persist_pg"),
    false,
  );
  const cancel = tick1.effects.find((e) => e.kind === "cancel_job");
  assert.deepEqual(cancel, { kind: "cancel_job", machineId: "m1", jobId: "j1", reason: "timeout" });
  assert.equal(s.jobs.j1?.status, "cancelling");

  // Repeat tick does not duplicate cancel_job.
  const tick2 = step(s, { type: "clock.tick", now: 5100 }, 5100);
  s = tick2.state;
  assert.equal(
    tick2.effects.some((e) => e.kind === "cancel_job"),
    false,
  );

  // Stale heartbeat beyond DEFAULT_HEARTBEAT_TIMEOUT_MS marks machine offline.
  const staleAt = 1010 + DEFAULT_HEARTBEAT_TIMEOUT_MS + 1;
  const staleTick = step(s, { type: "clock.tick", now: staleAt }, staleAt);
  s = staleTick.state;
  assert.equal(s.machines.m1?.status, "offline");
  assert.equal(
    staleTick.effects.some((e) => e.kind === "persist_pg"),
    false,
  );

  // Fresh heartbeat brings offline machine back online.
  const hb = step(
    s,
    { type: "machine.heartbeat", machineId: "m1", devices: [], activeJobs: [] },
    staleAt + 100,
  );
  assert.equal(hb.state.machines.m1?.status, "online");
  assert.equal(
    hb.effects.some((e) => e.kind === "persist_pg"),
    false,
  );
});

test("Breaker 1: infra crash loop pauses run/lane/advisors, degrades host, resets on non-infra finish", () => {
  let s = setupMachineAndRun();
  let t = 2000;

  const runJob = (jobId: string, outcome: "ok" | "crash_infra" | "invalid", machineId = "m1") => {
    t += 100;
    s = step(
      s,
      {
        type: "job.dispatched",
        jobId,
        runId: "run-1",
        laneId: "lane-a",
        machineId,
        deviceIds: ["gpu0"],
        kind: "measure",
        deadlineAt: t + 10_000,
      },
      t,
    ).state;
    t += 100;
    const res = step(s, { type: "job.finished", jobId, machineId, outcome }, t);
    s = res.state;
    return res;
  };

  // 2 consecutive infra crashes -> not paused yet; non-infra resets both streaks to 0.
  runJob("j1", "crash_infra");
  runJob("j2", "crash_infra");
  assert.equal(s.runs["run-1"]?.infraCrashStreak, 2);
  assert.equal(s.machines.m1?.infraCrashStreak, 2);
  assert.equal(s.runs["run-1"]?.status, "running");

  runJob("j3", "ok");
  assert.equal(s.runs["run-1"]?.infraCrashStreak, 0);
  assert.equal(s.machines.m1?.infraCrashStreak, 0);

  // 3 consecutive infra crashes trip breaker.
  runJob("j4", "crash_infra");
  runJob("j5", "crash_infra");
  const trip = runJob("j6", "crash_infra");

  assert.equal(s.runs["run-1"]?.status, "paused");
  assert.equal(s.runs["run-1"]?.advisorsPaused, true);
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
  assert.equal(s.machines.m1?.degraded, true);
  const need = Object.values(s.needs).find((n) => n.kind === "infra_paused");
  assert.ok(need, "expected infra_paused need");
  assert.equal(need.status, "open");
  assert.ok(
    trip.effects.some(
      (e) =>
        e.kind === "persist_pg" && e.events.some((stored) => stored.event.type === "need.opened"),
    ),
  );

  // Dismissing infra_paused followed by run.status_changed(running) must also unpause paused lanes!
  const dismissedState = step(
    s,
    { type: "need.resolved", needId: need.needId, resolution: "dismiss", actor: OWNER },
    t + 50,
  ).state;
  assert.equal(dismissedState.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
  const afterRunResume = step(
    dismissedState,
    {
      type: "run.status_changed",
      runId: "run-1",
      status: "running",
      reason: "operator_resume",
      actor: OWNER,
    },
    t + 60,
  );
  assert.equal(afterRunResume.state.runs["run-1"]?.status, "running");
  assert.equal(afterRunResume.state.runs["run-1"]?.lanes["lane-a"]?.status, "active");
  assert.equal(afterRunResume.state.runs["run-1"]?.lanes["lane-a"]?.pauseReason, undefined);
  const runResumePg = afterRunResume.effects.find((e) => e.kind === "persist_pg");
  assert.ok(
    runResumePg?.projections.some(
      (p) =>
        p.table === "lanes" &&
        p.id === "run-1:lane-a" &&
        (p.data as { status?: string }).status === "active",
    ),
    "expected lanes upsert projection when run.status_changed(running) unpauses lanes",
  );

  // Resolving infra_paused with resume restores running status, advisors, and emits lanes projection!
  const resumeEv: DomainEvent = {
    type: "need.resolved",
    needId: need.needId,
    resolution: "resume",
    actor: OWNER,
  };
  const resumed = step(s, resumeEv, t + 100);
  s = resumed.state;
  assert.equal(s.runs["run-1"]?.status, "running");
  assert.equal(s.runs["run-1"]?.advisorsPaused, false);
  assert.equal(s.runs["run-1"]?.infraCrashStreak, 0);
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "active");
  const resumePub = resumed.effects.find((e) => e.kind === "publish_nats");
  assert.ok(resumePub);
  assert.equal(resumePub.subject, eventToSubject(resumeEv, "run-1"));
  assert.deepEqual(resumePub.headers, eventHeaders(resumeEv));
  const tripJobPub = trip.effects.find((e) => e.kind === "publish_nats");
  assert.ok(tripJobPub);
  assert.equal(
    tripJobPub.subject,
    eventToSubject(
      { type: "job.finished", jobId: "j6", machineId: "m1", outcome: "crash_infra" },
      "run-1",
    ),
  );
  const resumePg = resumed.effects.find((e) => e.kind === "persist_pg");
  assert.ok(resumePg);
  const laneProj = resumePg.projections.find(
    (p) => p.table === "lanes" && p.id === "run-1:lane-a" && p.runId === "run-1",
  );
  assert.ok(laneProj, "expected lanes upsert projection when infra_paused resumes a lane");
  assert.equal((laneProj.data as { status?: string }).status, "active");

  // Multi-machine infra crash across two hosts pauses run without falsely degrading either host.
  s = step(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha256:m1-ok" },
    t + 200,
  ).state;
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m2",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-1" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    t + 210,
  ).state;
  s = step(
    s,
    { type: "machine.wall_checked", machineId: "m2", passed: true, proofDigest: "sha256:m2" },
    t + 220,
  ).state;
  t += 300;
  runJob("j7", "crash_infra", "m1");
  runJob("j8", "crash_infra", "m1");
  runJob("j9", "crash_infra", "m2");
  assert.equal(s.runs["run-1"]?.status, "paused");
  assert.equal(s.machines.m1?.degraded, false);
  assert.equal(s.machines.m2?.degraded, false);
});

test("Breaker 2: explicit identicalBuildLimit pauses ONLY that lane and triggers teacher advisor", () => {
  let s = setupMachineAndRun({ config: { identicalBuildLimit: 5, advisorCooldownMs: 1000 } });
  let t = 2000;

  const finishBuild = (
    jobId: string,
    laneId: string,
    outcome: "ok" | "invalid",
    errorHash?: string,
  ) => {
    t += 100;
    s = step(
      s,
      {
        type: "job.dispatched",
        jobId,
        runId: "run-1",
        laneId,
        machineId: "m1",
        deviceIds: ["gpu0"],
        kind: "build",
        deadlineAt: t + 10_000,
      },
      t,
    ).state;
    t += 100;
    const res = step(
      s,
      {
        type: "job.finished",
        jobId,
        machineId: "m1",
        outcome,
        ...(errorHash !== undefined ? { errorHash } : {}),
      },
      t,
    );
    s = res.state;
    return res;
  };

  // Start lane-b healthy so we prove isolation.
  finishBuild("jb0", "lane-b", "ok");

  // 4 identical hashes, then different hash resets streak to 1, then ok resets to 0.
  for (let i = 1; i <= 4; i += 1) finishBuild(`ja-a${i}`, "lane-a", "invalid", "hash-same");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.identicalInvalidStreak, 4);
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "active");

  finishBuild("ja-diff", "lane-a", "invalid", "hash-other");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.identicalInvalidStreak, 1);

  finishBuild("ja-ok", "lane-a", "ok");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.identicalInvalidStreak, 0);

  // 5 consecutive identical hashes pause ONLY lane-a + open build_loop need + trigger teacher!
  for (let i = 1; i <= 4; i += 1) finishBuild(`ja-loop${i}`, "lane-a", "invalid", "err-dup");
  const tripped = finishBuild("ja-loop5", "lane-a", "invalid", "err-dup");

  assert.equal(s.runs["run-1"]?.status, "running", "run stays running");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
  assert.equal(s.runs["run-1"]?.lanes["lane-b"]?.status, "active");

  const need = Object.values(s.needs).find((n) => n.kind === "build_loop");
  assert.ok(need);
  assert.deepEqual(need.scope, { laneId: "lane-a" });
  const teacher = tripped.effects.find((e) => e.kind === "trigger_advisor");
  assert.equal(teacher?.kind, "trigger_advisor");
  assert.equal(teacher?.role, "teacher");
  assert.equal(teacher?.targetId, "lane-a");

  // Run stays running; lane-a is paused while lane-b stays active and can still claim ideas!
  assert.equal(s.runs["run-1"]?.status, "running");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
  assert.notEqual(s.runs["run-1"]?.lanes["lane-b"]?.status, "paused");
});

test("Breaker 3: first-class rejudge queues without eligible machine, dispatches when wall passes, preserves history", () => {
  let s = createInitialState();
  s = step(
    s,
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "c1",
      mode: "hill_climb",
      config: baseConfig(),
    },
    1000,
  ).state;
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a1",
      commitRef: "deadbeef1234",
      summary: "tiled kernel",
    },
    1010,
  ).state;
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a1",
      verdict: { outcome: "improve", metricDelta: 0.08 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    1020,
  ).state;

  // No eligible machine yet -> rejudge queues on run.pendingRejudges.
  const queued = step(
    s,
    {
      type: "attempt.rejudge_requested",
      runId: "run-1",
      attemptId: "a1",
      reason: "thermal drift check",
      actor: DELEGATE,
    },
    1030,
  );
  s = queued.state;
  assert.deepEqual(s.runs["run-1"]?.pendingRejudges, ["a1"]);
  assert.equal(
    queued.effects.some((e) => e.kind === "dispatch_job"),
    false,
  );

  // Enroll machine -> still queued until wall_checked(passed: true).
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1040,
  ).state;
  assert.deepEqual(s.runs["run-1"]?.pendingRejudges, ["a1"]);

  // Wall proof passes -> pending rejudge automatically dispatches measure job with immutable commitRef!
  const wallOk = step(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha256:p" },
    1050,
  );
  s = wallOk.state;
  assert.deepEqual(s.runs["run-1"]?.pendingRejudges, []);
  const dispatch = wallOk.effects.find((e) => e.kind === "dispatch_job");
  assert.equal(dispatch?.kind, "dispatch_job");
  assert.equal(dispatch?.machineId, "m1");
  assert.equal(dispatch?.job.kind, "measure");
  assert.equal(dispatch?.job.rejudgeOf, "a1");
  assert.equal(dispatch?.job.commitRef, "deadbeef1234");
  const wallPg = wallOk.effects.find((e) => e.kind === "persist_pg");
  assert.ok(wallPg);
  const m1Ops = wallPg.projections.filter((p) => p.table === "machines" && p.id === "m1");
  assert.equal(m1Ops.length, 1, "expected single deduplicated machines upsert on rejudge drain");
  const m1Data = m1Ops[0]?.data as { activeJobs?: readonly string[] } | undefined;
  assert.ok(
    m1Data?.activeJobs?.includes(dispatch?.job.jobId ?? ""),
    "machines upsert projection must reflect activeJobs after rejudge dispatch",
  );

  // Rejudge verdict supersedes active verdict while keeping prior verdicts + rejudges[] history!
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a1",
      rejudgeOf: "a1",
      verdict: { outcome: "improve", metricDelta: 0.11 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.1.0",
    },
    1060,
  ).state;

  const attempt = s.attempts.a1;
  assert.ok(attempt);
  assert.equal(attempt.commitRef, "deadbeef1234");
  assert.equal(attempt.verdict?.metricDelta, 0.11);
  assert.equal(attempt.judgePlugin, "judge-stat");
  assert.equal(attempt.judgeVersion, "1.1.0");
  assert.equal(attempt.verdicts.length, 2);
  assert.equal(attempt.rejudges.length, 1);
  assert.equal(attempt.verdicts[0]?.judgeVersion, "1.0.0");
  assert.equal(attempt.rejudges[0]?.judgeVersion, "1.1.0");
});

test("P1 retired planner.epoch_completed is a deterministic replay no-op (REQ-094)", () => {
  let s = setupMachineAndRun();
  const prevSeq = s.seq;

  // Historical valid and invalid planner.epoch_completed events advance seq/lastNow with zero effects and zero planner_failed Needs.
  const e1 = step(
    s,
    { type: "planner.epoch_completed", runId: "run-1", epoch: 1, valid: false, error: "bad json" },
    2000,
  );
  assert.equal(e1.state.seq, prevSeq + 1);
  assert.equal(e1.state.lastNow, 2000);
  assert.deepEqual(e1.effects, []);
  assert.equal(Object.keys(e1.state.needs).length, 0);
  s = e1.state;

  const e2 = step(
    s,
    {
      type: "planner.epoch_completed",
      runId: "run-1",
      epoch: 2,
      valid: true,
      assignments: [{ laneId: "lane-1", goal: "try vectorize" }],
    },
    2010,
  );
  assert.equal(e2.state.seq, prevSeq + 2);
  assert.equal(e2.state.lastNow, 2010);
  assert.deepEqual(e2.effects, []);
});

test("Breaker 5: research oscillation freezes ONLY oscillating hypothesis, allows monotonic certainty gain", () => {
  let s = setupMachineAndRun({ config: { mode: "research", oscillationRounds: 3 } });

  // hyp-progress: flip-flops decision BUT strictly gains certainty (low -> medium -> high) => NOT stalled!
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-progress",
      decision: "support",
      certainty: "low",
      summary: "initial hint",
    },
    2000,
  ).state;
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-progress",
      decision: "refute",
      certainty: "medium",
      summary: "counter evidence",
    },
    2100,
  ).state;
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-progress",
      decision: "support",
      certainty: "high",
      summary: "resolved with deeper source",
    },
    2200,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-progress"]?.status, "active");

  // hyp-loop: cycles support(medium) -> refute(low) -> support(medium) without monotonic gain => STALLED!
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "support",
      certainty: "medium",
      summary: "r1",
    },
    2300,
  ).state;
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "refute",
      certainty: "low",
      summary: "r2",
    },
    2400,
  ).state;
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "support",
      certainty: "medium",
      summary: "r3",
    },
    2500,
  ).state;

  assert.equal(s.runs["run-1"]?.status, "running");
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.status, "stalled");
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-progress"]?.status, "active");
  const need = Object.values(s.needs).find((n) => n.kind === "research_oscillation");
  assert.ok(need);
  assert.deepEqual(need.scope, { hypothesisId: "hyp-loop" });
  assert.match(need.summary, /support\(medium\) -> refute\(low\) -> support\(medium\)/);

  // Resuming stalled hypothesis records resumedAtRound without erasing full history,
  // does NOT re-stall on the very next round, and DOES stall again on a fresh 3-round cycle.
  s = step(
    s,
    { type: "need.resolved", needId: need.needId, resolution: "resume", actor: OWNER },
    2600,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.status, "active");
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.resumedAtRound, 3);
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.history.length, 3);

  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "refute",
      certainty: "low",
      summary: "r4 after resume",
    },
    2700,
  ).state;
  assert.equal(
    s.runs["run-1"]?.hypotheses["hyp-loop"]?.status,
    "active",
    "must not immediately re-stall on first round after resume",
  );

  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "support",
      certainty: "low",
      summary: "r5",
    },
    2800,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.status, "active");

  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-loop",
      decision: "refute",
      certainty: "low",
      summary: "r6 fresh cycle",
    },
    2900,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.status, "stalled");
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-loop"]?.history.length, 6);
});

test("Breaker 6: narrowed non-blocking audit holds + auditor timeout (proceed and need_owner)", () => {
  // Part A: gaming/defect finding holds ONLY that attempt while other lanes keep promoting.
  let s = setupMachineAndRun({ config: { auditTimeoutMs: 5000, onAuditTimeout: "need_owner" } });
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-a",
      attemptId: "a-suspect",
      commitRef: "ref-a",
      summary: "suspect patch",
    },
    2000,
  ).state;
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-b",
      attemptId: "b-clean",
      commitRef: "ref-b",
      summary: "clean patch",
    },
    2010,
  ).state;

  // Reviewer (goal review panel) returning a defect finding must NOT open an audit_hold
  // or mark the attempt held — only role="auditor" creates audit_hold holds.
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "reviewer",
      targetId: "b-clean",
      finding: { kind: "defect", summary: "acceptance checks not yet met" },
    },
    2015,
  ).state;
  assert.equal(s.attempts["b-clean"]?.status, "submitted");
  assert.equal(s.attempts["b-clean"]?.pendingNeedId, undefined);
  assert.equal(
    Object.values(s.needs).filter((n) => n.kind === "audit_hold").length,
    0,
    "reviewer defect finding must not open an audit_hold need",
  );

  // Judge a-suspect as promotion-eligible ("improve") before Auditor flags gaming.
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a-suspect",
      verdict: { outcome: "improve", metricDelta: 0.5 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    2018,
  ).state;

  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "a-suspect",
      finding: { kind: "gaming", summary: "skips benchmark validation" },
    },
    2020,
  ).state;

  assert.equal(s.attempts["a-suspect"]?.status, "held");
  const holdNeedId = s.attempts["a-suspect"]?.pendingNeedId;
  assert.ok(holdNeedId);
  assert.equal(s.runs["run-1"]?.status, "running");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
  assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.pauseReason, "audit_hold");
  assert.equal(s.runs["run-1"]?.lanes["lane-b"]?.status, "active");

  // Promotion of held attempt is blocked while need is open.
  const blockedPromote = step(
    s,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "a-suspect",
      commitRef: "ref-a",
      metricDelta: 0.5,
      actor: DELEGATE,
    },
    2030,
  );
  assert.equal(blockedPromote.effects.length, 0);
  assert.equal(s.runs["run-1"]?.championAttemptId, undefined);

  // Other lane's attempt judges cleanly and promotes without being blocked!
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "b-clean",
      verdict: { outcome: "improve", metricDelta: 0.1 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    2032,
  ).state;
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "b-clean",
      finding: { kind: "clean", summary: "verified" },
    },
    2035,
  ).state;
  const promotedB = step(
    s,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "b-clean",
      commitRef: "ref-b",
      metricDelta: 0.1,
      actor: DELEGATE,
    },
    2040,
  );
  s = promotedB.state;
  assert.equal(s.runs["run-1"]?.championAttemptId, "b-clean");
  assert.ok(promotedB.effects.some((e) => e.kind === "sync_git"));

  // Resolving held need with "approve" releases the hold so promotion can succeed; "decline" declines cleanly.
  s = step(
    s,
    { type: "need.resolved", needId: holdNeedId, resolution: "approve", actor: OWNER },
    2050,
  ).state;
  assert.equal(s.attempts["a-suspect"]?.status, "judged");
  assert.equal(s.attempts["a-suspect"]?.pendingNeedId, undefined);

  // Part B: Auditor timeout with onAuditTimeout = "need_owner" holds ONLY timed-out attempt,
  // persists ONLY the synthetic need.opened event (never clock.tick!), and publishes matching NATS headers.
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-a",
      attemptId: "a-to",
      commitRef: "ref-to",
      summary: "candidate",
    },
    3000,
  ).state;
  const judgedTo = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a-to",
      verdict: { outcome: "improve", metricDelta: 0.2 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    3010,
  );
  s = judgedTo.state;
  assert.ok(judgedTo.effects.some((e) => e.kind === "trigger_advisor" && e.role === "auditor"));
  assert.ok(s.runs["run-1"]?.pendingAudits["a-to"]);

  const seqBeforeTick = s.seq;
  const stateBeforeTick = s;
  const toTick = step(s, { type: "clock.tick", now: 8010 }, 8010);
  s = toTick.state;
  assert.equal(s.seq, seqBeforeTick + 1, "synthetic need.opened advances seq");
  const tickPg = toTick.effects.find((e) => e.kind === "persist_pg");
  assert.ok(tickPg, "expected persist_pg for synthetic audit_timeout need.opened");
  assert.equal(tickPg.events.length, 1);
  const synEv = tickPg.events[0]?.event;
  assert.equal(synEv?.type, "need.opened", "never persist clock.tick; only synthetic need.opened");
  assert.equal(synEv?.kind, "audit_timeout");
  const tickPub = toTick.effects.find((e) => e.kind === "publish_nats");
  assert.ok(tickPub && synEv);
  assert.equal(tickPub.subject, eventToSubject(synEv, "run-1"));
  assert.deepEqual(tickPub.headers, eventHeaders(synEv));
  assert.equal(tickPub.headers?.["Thermite-Attempt"], "a-to");
  assert.equal(s.runs["run-1"]?.pendingAudits["a-to"], undefined);
  assert.equal(s.attempts["a-to"]?.status, "held");
  const timeoutNeedId = s.attempts["a-to"]?.pendingNeedId;
  assert.ok(timeoutNeedId);
  assert.equal(s.needs[timeoutNeedId]?.kind, "audit_timeout");

  // Replaying the persisted synthetic need.opened + subsequent need.resolved reproduces held -> declined!
  const declineEv: DomainEvent = {
    type: "need.resolved",
    needId: timeoutNeedId,
    resolution: "decline",
    actor: OWNER,
  };
  s = step(s, declineEv, 8020).state;
  assert.equal(s.attempts["a-to"]?.status, "declined");
  assert.equal(s.attempts["a-to"]?.pendingNeedId, undefined);
  const replayedOpen = replay(stateBeforeTick, [{ event: synEv, now: 8010 }]);
  assert.equal(
    replayedOpen.runs["run-1"]?.pendingAudits["a-to"],
    undefined,
    "replaying audit_timeout need.opened must clear pendingAudits",
  );
  const afterRestartTick = step(replayedOpen, { type: "clock.tick", now: 9000 }, 9000);
  assert.equal(
    afterRestartTick.effects.some((e) => e.kind === "persist_pg"),
    false,
    "follow-up clock.tick after replay must not fire duplicate audit_timeout need",
  );
  assert.equal(
    Object.keys(afterRestartTick.state.needs).length,
    Object.keys(replayedOpen.needs).length,
  );
  const replayed = replay(replayedOpen, [{ event: declineEv, now: 8020 }]);
  assert.equal(replayed.attempts["a-to"]?.status, "declined");
  assert.equal(replayed.needs[timeoutNeedId]?.status, "resolved");
  assert.equal(replayed.needs[timeoutNeedId]?.resolution, "decline");

  // Part C: Auditor timeout with onAuditTimeout = "proceed" releases pending audit without opening need.
  let sp = setupMachineAndRun({
    runId: "run-proceed",
    config: { auditTimeoutMs: 2000, onAuditTimeout: "proceed" },
  });
  sp = step(
    sp,
    {
      type: "attempt.submitted",
      runId: "run-proceed",
      laneId: "lane-1",
      attemptId: "ap1",
      commitRef: "ref-p1",
      summary: "candidate",
    },
    10_000,
  ).state;
  sp = step(
    sp,
    {
      type: "attempt.judged",
      runId: "run-proceed",
      attemptId: "ap1",
      verdict: { outcome: "improve", metricDelta: 0.15 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    10_010,
  ).state;
  const proceedTick = step(sp, { type: "clock.tick", now: 12_010 }, 12_010);
  sp = proceedTick.state;
  assert.equal(sp.runs["run-proceed"]?.pendingAudits.ap1, undefined);
  assert.equal(sp.attempts.ap1?.status, "judged");
  assert.equal(Object.keys(sp.needs).length, 0);

  // Promotion proceeds cleanly after timeout!
  const promotedProceed = step(
    sp,
    {
      type: "attempt.promoted",
      runId: "run-proceed",
      attemptId: "ap1",
      commitRef: "ref-p1",
      metricDelta: 0.15,
      actor: DELEGATE,
    },
    12_020,
  );
  assert.equal(promotedProceed.state.runs["run-proceed"]?.championAttemptId, "ap1");
});

test("Breaker 7: cooldown-gated advisors and active ScopedDirective / AVOID carve-outs on harness turns", () => {
  let s = setupMachineAndRun({
    config: { advisorCooldownMs: 10_000, gitPolicy: { onChampion: "none" } },
  });

  // Submit two attempts to test strategist cooldown on promotion + regression.
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a1",
      commitRef: "c1",
      summary: "s1",
    },
    2000,
  ).state;
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-2",
      attemptId: "a2",
      commitRef: "c2",
      summary: "s2",
    },
    2010,
  ).state;

  // Judge + audit a1 cleanly before promoting.
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a1",
      verdict: { outcome: "improve", metricDelta: 0.05 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    2020,
  ).state;
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "a1",
      finding: { kind: "clean", summary: "ok" },
    },
    2030,
  ).state;

  // First promotion triggers bounded teacher (and skips sync_git because onChampion === "none").
  const p1 = step(
    s,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "a1",
      commitRef: "c1",
      metricDelta: 0.05,
      actor: OWNER,
    },
    3000,
  );
  s = p1.state;
  assert.equal(
    p1.effects.some((e) => e.kind === "sync_git"),
    false,
  );
  assert.equal(
    p1.effects.some((e) => e.kind === "trigger_advisor" && e.role === "teacher"),
    true,
  );
  assert.ok(s.runs["run-1"]?.teacherRun);

  // Finish the teacher run so lease clears, then verify cooldown window still suppresses regression trigger.
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "teacher",
    },
    3500,
  ).state;
  assert.equal(s.runs["run-1"]?.teacherRun, undefined);

  // Regression inside cooldown window (3000 + 5000 < 13000) is suppressed!
  const regSuppressed = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a2",
      verdict: { outcome: "regress", metricDelta: -0.04 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    8000,
  );
  s = regSuppressed.state;
  assert.equal(
    regSuppressed.effects.some((e) => e.kind === "trigger_advisor" && e.role === "teacher"),
    false,
  );

  // After cooldown window (13_500 >= 3000 + 10_000), teacher triggers again!
  const regTriggered = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a2",
      verdict: { outcome: "regress", metricDelta: -0.05 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    13_500,
  );
  s = regTriggered.state;
  assert.equal(
    regTriggered.effects.some((e) => e.kind === "trigger_advisor" && e.role === "teacher"),
    true,
  );

  // Advisor emits ScopedDirectives (historical role="strategist" replay also supported):
  const directives: readonly ScopedDirective[] = [
    {
      id: "d-avoid",
      kind: "avoid",
      pathPattern: "src/kernel/**",
      condition: "unless cache aligned",
      instruction: "Avoid unaligned loads in inner kernel",
    },
    {
      id: "d-lane1",
      kind: "focus",
      laneId: "lane-1",
      instruction: "Tune block size 32..64",
    },
    {
      id: "d-expiring",
      kind: "constraint",
      instruction: "Temporary flag",
      expiresAt: 15_000,
    },
  ];
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "teacher",
      directives,
    },
    14_000,
  ).state;

  const runAfterDir = s.runs["run-1"];
  assert.ok(runAfterDir);
  // Before expiry (14_500): lane-1 gets all 3; lane-2 gets d-avoid + d-expiring (not d-lane1).
  assert.deepEqual(
    selectActiveDirectives(runAfterDir, "lane-1", 14_500).map((d) => d.id),
    ["d-avoid", "d-lane1", "d-expiring"],
  );
  assert.deepEqual(
    selectActiveDirectives(runAfterDir, "lane-2", 14_500).map((d) => d.id),
    ["d-avoid", "d-expiring"],
  );

  // After expiry (15_500): d-expiring is excluded!
  assert.deepEqual(
    selectActiveDirectives(runAfterDir, "lane-1", 15_500).map((d) => d.id),
    ["d-avoid", "d-lane1"],
  );
});

test("deterministic multi-mode replay produces byte-identical JSON in < 10 ms without mutating input state", () => {
  const stream: ReplayEntry[] = [
    {
      now: 1000,
      event: {
        type: "run.created",
        runId: "r-hc",
        campaignId: "c1",
        mode: "hill_climb",
        config: baseConfig({ live: true }),
      },
    },
    {
      now: 1010,
      event: {
        type: "run.created",
        runId: "r-res",
        campaignId: "c2",
        mode: "research",
        config: baseConfig({ mode: "research", live: false }),
      },
    },
    {
      now: 1020,
      event: {
        type: "machine.enrolled",
        machineId: "m1",
        devices: [{ id: "metal0", kind: "metal", name: "Apple GPU" }],
        wallPlugin: "wall-microsandbox",
        wallVersion: "1.0.0",
      },
    },
    {
      now: 1030,
      event: { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "d1" },
    },
  ];

  for (let i = 1; i <= 10; i += 1) {
    const base = 2000 + i * 1000;
    stream.push(
      {
        now: base,
        event: {
          type: "planner.epoch_completed",
          runId: "r-hc",
          epoch: i,
          valid: true,
          assignments: [{ laneId: "lane-1", goal: `step ${i}` }],
        },
      },
      {
        now: base + 100,
        event: {
          type: "attempt.submitted",
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: `a${i}`,
          commitRef: `sha-${i}`,
          summary: `attempt ${i}`,
          usage: {
            inputTokens: 1000 + i * 10,
            outputTokens: 200,
            cacheReadTokens: 400,
            cacheWriteTokens: 50,
            costUsd: i % 2 === 0 ? 0.01 : null,
            calls: 1,
          },
        },
      },
      {
        now: base + 200,
        event: {
          type: "attempt.judged",
          runId: "r-hc",
          attemptId: `a${i}`,
          verdict: { outcome: i % 2 === 0 ? "improve" : "neutral", metricDelta: i * 0.01 },
          judgePlugin: "judge-stat",
          judgeVersion: "1.0.0",
        },
      },
      {
        now: base + 250,
        event: {
          type: "advisor.completed",
          runId: "r-hc",
          role: "auditor",
          targetId: `a${i}`,
          finding: { kind: "clean", summary: "ok" },
        },
      },
    );
    if (i % 2 === 0) {
      stream.push(
        {
          now: base + 300,
          event: {
            type: "attempt.promoted",
            runId: "r-hc",
            attemptId: `a${i}`,
            commitRef: `sha-${i}`,
            metricDelta: i * 0.01,
            actor: DELEGATE,
          },
        },
        {
          now: base + 350,
          event: {
            type: "git.sync_finished",
            runId: "r-hc",
            attemptId: `a${i}`,
            ok: true,
            ref: `refs/heads/champ-${i}`,
          },
        },
      );
    }
  }

  stream.push(
    {
      now: 15_000,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "support",
        certainty: "low",
        summary: "round 1",
      },
    },
    {
      now: 15_100,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "refute",
        certainty: "low",
        summary: "round 2",
      },
    },
    {
      now: 15_200,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "support",
        certainty: "low",
        summary: "round 3",
      },
    },
    {
      now: 15_250,
      event: {
        type: "usage.recorded",
        runId: "r-res",
        laneId: "research",
        role: "research",
        usage: {
          inputTokens: 2400,
          outputTokens: 600,
          cacheReadTokens: 800,
          cacheWriteTokens: 100,
          reasoningTokens: 120,
          costUsd: 0.025,
          calls: 3,
        },
      },
    },
    { now: 16_000, event: { type: "clock.tick", now: 16_000 } },
  );

  // Verify immutability at every single step via deepFreeze.
  let checked = createInitialState();
  for (const entry of stream) {
    checked = step(checked, entry.event, entry.now).state;
  }

  // Time two full replays and compare serialized JSON byte-for-byte.
  const t0 = performance.now();
  const r1 = replay(createInitialState(), stream);
  const r2 = replay(createInitialState(), stream);
  const elapsedMs = performance.now() - t0;

  const json1 = JSON.stringify(r1);
  const json2 = JSON.stringify(r2);
  assert.equal(json1, json2);
  assert.equal(json1, JSON.stringify(checked));
  assert.ok(elapsedMs < 10, `expected replay < 10 ms, got ${elapsedMs.toFixed(2)} ms`);
});

test("resolveRunModelSpec: 5-level precedence, cross-provider non-inheritance, and legacy compat", () => {
  const cfg = baseConfig({
    models: {
      default: {
        providerId: "prv_anth",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4-5",
        effort: "medium",
      },
      fallback: { modelId: "claude-haiku-4-5" },
      roles: {
        worker: { effort: "high" },
        advisor: { providerId: "prv_openai" },
        research: { providerKind: "ollama" },
      },
      lanes: {
        "lane-1": { modelId: "claude-sonnet-4-6" },
        "lane-2": { providerId: "prv_local" },
        "lane-3": { effort: "low" },
      },
    },
  });

  // Lane override (worker only): same provider inherits providerId/providerKind/effort
  assert.deepEqual(resolveRunModelSpec(cfg, "worker", "lane-1"), {
    providerId: "prv_anth",
    providerKind: "anthropic",
    modelId: "claude-sonnet-4-6",
    effort: "high",
  });
  // Lane override with effort only inherits worker/default provider & modelId
  assert.deepEqual(resolveRunModelSpec(cfg, "worker", "lane-3"), {
    providerId: "prv_anth",
    providerKind: "anthropic",
    modelId: "claude-sonnet-4-5",
    effort: "low",
  });
  // Cross-provider non-inheritance: lane-2 sets different providerId without modelId -> NO default modelId/providerKind bleed!
  assert.deepEqual(resolveRunModelSpec(cfg, "worker", "lane-2"), {
    providerId: "prv_local",
    effort: "high",
  });
  // Worker without matching lane override uses roles.worker merged over default
  assert.deepEqual(resolveRunModelSpec(cfg, "worker", "lane-other"), {
    providerId: "prv_anth",
    providerKind: "anthropic",
    modelId: "claude-sonnet-4-5",
    effort: "high",
  });
  // Advisor switching providerId without modelId does NOT inherit default.modelId or default.providerKind
  assert.deepEqual(resolveRunModelSpec(cfg, "advisor"), {
    providerId: "prv_openai",
    effort: "medium",
  });
  // Research switching providerKind without modelId does NOT inherit default.providerId or default.modelId
  assert.deepEqual(resolveRunModelSpec(cfg, "research"), {
    providerKind: "ollama",
    effort: "medium",
  });
  // When roles.research is absent, "research" aliases to roles.worker
  const researchAliasCfg = baseConfig({
    models: {
      default: { providerId: "prv_anth", modelId: "default-m", effort: "low" },
      roles: { worker: { modelId: "worker-m", effort: "high" } },
    },
  });
  assert.deepEqual(resolveRunModelSpec(researchAliasCfg, "research"), {
    providerId: "prv_anth",
    modelId: "worker-m",
    effort: "high",
  });
  assert.deepEqual(resolveRunModelSpec(baseConfig(), "worker", "lane-1"), {});
});

test("run.config_updated: deep-merges models/caps/resources/gitPolicy and supports null clears", () => {
  let s = setupMachineAndRun({
    config: {
      caps: { maxAttempts: 10, maxTurns: 20 },
      resources: { cpuCores: 4, memoryMb: 8192 },
      models: {
        default: {
          providerId: "prv_anth",
          providerKind: "anthropic",
          modelId: "claude-sonnet-4-5",
          effort: "medium",
        },
        fallback: { modelId: "claude-haiku-4-5" },
        roles: {
          advisor: { modelId: "claude-opus-4-1", effort: "high" },
          worker: { effort: "low" },
        },
        lanes: {
          "lane-1": { modelId: "claude-sonnet-4-6" },
          "lane-2": { effort: "xhigh" },
        },
      },
    },
  });

  // Partial patch (worker role + partial caps/resources/gitPolicy) preserves siblings
  const r1 = step(
    s,
    {
      type: "run.config_updated",
      runId: "run-1",
      applyMode: "next_attempt",
      patch: {
        caps: { maxAttempts: 25 },
        resources: { gpuCount: 1 },
        gitPolicy: { onChampion: "push" },
        models: {
          roles: { worker: { effort: "high" } },
          lanes: { "lane-2": null },
          fallback: null,
        },
      },
      actor: OWNER,
    },
    2030,
  );
  s = r1.state;
  const run1 = s.runs["run-1"];
  assert.ok(run1);
  assert.deepEqual(run1.config.caps, { maxAttempts: 25, maxTurns: 20 });
  assert.deepEqual(run1.config.resources, { cpuCores: 4, memoryMb: 8192, gpuCount: 1 });
  assert.deepEqual(run1.config.gitPolicy, {
    onChampion: "push",
    branch: "thermite/champion",
    base: "main",
  });
  assert.equal(run1.config.models?.fallback, undefined);
  assert.deepEqual(run1.config.models?.roles?.worker, { effort: "high" });
  assert.deepEqual(run1.config.models?.roles?.advisor, {
    modelId: "claude-opus-4-1",
    effort: "high",
  });
  assert.deepEqual(run1.config.models?.lanes, { "lane-1": { modelId: "claude-sonnet-4-6" } });
  assert.equal("applyMode" in run1.config, false);

  // Clearing roles.advisor falls back to models.default, and cross-provider default switch drops stale modelId/providerKind
  s = step(
    s,
    {
      type: "run.config_updated",
      runId: "run-1",
      patch: { models: { roles: { advisor: null }, default: { providerId: "prv_openai" } } },
      actor: OWNER,
    },
    2050,
  ).state;
  assert.deepEqual(s.runs["run-1"]?.config.models?.default, {
    providerId: "prv_openai",
    effort: "medium",
  });
  assert.equal(s.runs["run-1"]?.config.models?.roles?.advisor, undefined);
});

test("attempt.submitted: worker/lane model resolution and immutable AttemptModelProvenance", () => {
  let s = setupMachineAndRun({
    config: {
      models: {
        default: { providerId: "prv_1", modelId: "worker-default", effort: "medium" },
        roles: { advisor: { modelId: "advisor-frontier" } },
        lanes: { "lane-2": { modelId: "worker-lane-2" } },
      },
    },
  });

  const runCfg = s.runs["run-1"]?.config;
  assert.ok(runCfg);
  assert.equal(resolveRunModelSpec(runCfg, "worker", "lane-1").modelId, "worker-default");
  assert.equal(resolveRunModelSpec(runCfg, "worker", "lane-2").modelId, "worker-lane-2");
  assert.equal(resolveRunModelSpec(runCfg, "advisor").modelId, "advisor-frontier");

  // attempt.submitted stamps immutable AttemptModelProvenance that survives later model switches
  const prov1: AttemptModelProvenance = {
    providerId: "prv_1",
    providerKind: "anthropic",
    providerName: "Anthropic",
    modelId: "worker-default",
    effort: "medium",
    harness: "libfx",
  };
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      attemptId: "att-1",
      laneId: "lane-1",
      commitRef: "abc1111",
      summary: "attempt on old model",
      model: prov1,
    },
    2100,
  ).state;
  s = step(
    s,
    {
      type: "run.config_updated",
      runId: "run-1",
      patch: { models: { default: { modelId: "worker-new", effort: "xhigh" } } },
      actor: OWNER,
    },
    2200,
  ).state;
  assert.deepEqual(s.attempts["att-1"]?.model, prov1);
});

test("addUsage, attempt.submitted usage, and usage.recorded reduction & replay semantics", () => {
  // addUsage: undefined handling, null vs numeric costUsd, float noise rounding, negative/NaN clamping
  assert.equal(addUsage(undefined, undefined), undefined);

  const unknownCost: UsageTotals = {
    inputTokens: 500,
    outputTokens: 100,
    cacheReadTokens: 200,
    cacheWriteTokens: 50,
    costUsd: null,
    calls: 1,
  };
  const meteredA: UsageTotals = {
    inputTokens: 800,
    outputTokens: 150,
    cacheReadTokens: 300,
    cacheWriteTokens: 25,
    reasoningTokens: 40,
    costUsd: 0.1,
    calls: 2,
  };
  const meteredB: UsageTotals = {
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    reasoningTokens: 20,
    costUsd: 0.2,
    calls: 1,
  };

  // null + null stays null, reasoningTokens omitted when neither side specifies it
  assert.deepEqual(addUsage(unknownCost, unknownCost), {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 400,
    cacheWriteTokens: 100,
    costUsd: null,
    calls: 2,
  });
  assert.equal(Object.hasOwn(addUsage(unknownCost, unknownCost) ?? {}, "reasoningTokens"), false);

  // null + numeric yields numeric; 0.1 + 0.2 rounds cleanly to 0.3
  assert.deepEqual(addUsage(unknownCost, meteredA), {
    inputTokens: 1300,
    outputTokens: 250,
    cacheReadTokens: 500,
    cacheWriteTokens: 75,
    reasoningTokens: 40,
    costUsd: 0.1,
    calls: 3,
  });
  assert.equal(addUsage(meteredA, meteredB)?.costUsd, 0.3);
  assert.equal(addUsage(meteredA, meteredB)?.reasoningTokens, 60);

  // Explicit $0 (e.g. local_http) + null remains numeric 0; negative/NaN inputs clamp safely
  assert.equal(addUsage({ ...unknownCost, costUsd: 0 }, unknownCost)?.costUsd, 0);
  assert.deepEqual(
    addUsage(
      {
        inputTokens: -10,
        outputTokens: Number.NaN,
        cacheReadTokens: Number.POSITIVE_INFINITY,
        cacheWriteTokens: 12.9,
        costUsd: -0.5,
        calls: -3,
      },
      undefined,
    ),
    {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 12,
      costUsd: null,
      calls: 0,
    },
  );

  // Reducer: attempt.submitted sets attempt.usage + accumulates run.usage (zero double-counting)
  let s = setupMachineAndRun({ runId: "run-u1" });
  s = step(
    s,
    {
      type: "run.created",
      runId: "run-u2",
      campaignId: "camp-1",
      mode: "hill_climb",
      config: baseConfig(),
    },
    1100,
  ).state;

  const entries: ReplayEntry[] = [
    {
      now: 2000,
      event: {
        type: "attempt.submitted",
        runId: "run-u1",
        laneId: "lane-1",
        attemptId: "att-u1",
        commitRef: "sha-u1",
        summary: "first metered attempt",
        usage: meteredA,
      },
    },
    // Attempt without usage leaves run.usage intact and omits attempt.usage
    {
      now: 2100,
      event: {
        type: "attempt.submitted",
        runId: "run-u1",
        laneId: "lane-1",
        attemptId: "att-u2",
        commitRef: "sha-u2",
        summary: "unmetered attempt",
      },
    },
    // usage.recorded for non-existent attemptId (aborted/failed turn) updates run.usage only
    {
      now: 2200,
      event: {
        type: "usage.recorded",
        runId: "run-u1",
        attemptId: "att-aborted",
        laneId: "lane-1",
        role: "worker",
        usage: unknownCost,
      },
    },
    // usage.recorded attached to existing same-run attempt accumulates on BOTH run and attempt
    {
      now: 2300,
      event: {
        type: "usage.recorded",
        runId: "run-u1",
        attemptId: "att-u1",
        role: "advisor",
        usage: meteredB,
      },
    },
    // Cross-run attemptId on usage.recorded must NOT mutate att-u1 from run-u2
    {
      now: 2400,
      event: {
        type: "usage.recorded",
        runId: "run-u2",
        attemptId: "att-u1",
        role: "worker",
        usage: meteredB,
      },
    },
  ];

  const baseState = s;
  for (const entry of entries) s = step(s, entry.event, entry.now).state;

  assert.deepEqual(s.attempts["att-u1"]?.usage, {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 400,
    cacheWriteTokens: 25,
    reasoningTokens: 60,
    costUsd: 0.3,
    calls: 3,
  });
  assert.equal(s.attempts["att-u2"]?.usage, undefined);
  assert.equal(s.attempts["att-aborted"], undefined);
  assert.deepEqual(s.runs["run-u1"]?.usage, {
    inputTokens: 1500,
    outputTokens: 300,
    cacheReadTokens: 600,
    cacheWriteTokens: 75,
    reasoningTokens: 60,
    costUsd: 0.3,
    calls: 4,
  });
  assert.deepEqual(s.runs["run-u2"]?.usage, meteredB);

  // Unknown runId is a pure noop
  const unknownRes = step(
    s,
    { type: "usage.recorded", runId: "run-missing", usage: meteredA },
    2500,
  );
  assert.equal(unknownRes.effects.length, 0);
  assert.equal(unknownRes.state, s);

  // Replay produces byte-identical state
  const replayed = replay(baseState, entries);
  assert.equal(JSON.stringify(replayed), JSON.stringify(s));
});

test("CRIT-01: evaluateAuditTimeouts ignores paused/completed/closed runs, persists audit.timed_out on proceed, and supports skipHeartbeatExpiry", () => {
  // 1. Paused, completed, and closed runs MUST NOT fire evaluateAuditTimeouts on clock.tick.
  for (const status of ["paused", "completed", "closed"] as const) {
    let s = setupMachineAndRun({
      runId: `run-${status}`,
      config: { auditTimeoutMs: 1_000, onAuditTimeout: "need_owner" },
    });
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: `run-${status}`,
        laneId: "lane-1",
        attemptId: `a-${status}`,
        commitRef: "ref-1",
        summary: "candidate",
      },
      2_000,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: `run-${status}`,
        attemptId: `a-${status}`,
        verdict: { outcome: "improve", metricDelta: 0.1 },
        judgePlugin: "judge-stat",
        judgeVersion: "1.0.0",
      },
      2_010,
    ).state;
    assert.ok(s.runs[`run-${status}`]?.pendingAudits[`a-${status}`]);
    s = step(
      s,
      {
        type: "run.status_changed",
        runId: `run-${status}`,
        status,
        reason: "test_transition",
        actor: OWNER,
      },
      2_020,
    ).state;

    const tick = step(s, { type: "clock.tick", now: 10_000 }, 10_000);
    assert.equal(
      Object.values(tick.state.needs).some((n) => n.kind === "audit_timeout"),
      false,
      `${status} run must not open audit_timeout Need on clock.tick`,
    );
    assert.equal(
      tick.effects.some((e) => e.kind === "persist_pg"),
      false,
      `${status} run must not persist audit timeout events on clock.tick`,
    );
  }

  // 2. onAuditTimeout === "proceed" persists audit.timed_out and survives replay without resurrection.
  let sp = setupMachineAndRun({
    runId: "run-proc",
    config: { auditTimeoutMs: 2_000, onAuditTimeout: "proceed" },
  });
  sp = step(
    sp,
    {
      type: "attempt.submitted",
      runId: "run-proc",
      laneId: "lane-1",
      attemptId: "ap-1",
      commitRef: "ref-p",
      summary: "candidate",
    },
    5_000,
  ).state;
  sp = step(
    sp,
    {
      type: "attempt.judged",
      runId: "run-proc",
      attemptId: "ap-1",
      verdict: { outcome: "improve", metricDelta: 0.2 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    5_010,
  ).state;
  const beforeTick = sp;
  const tickProceed = step(sp, { type: "clock.tick", now: 7_010 }, 7_010);
  const pg = tickProceed.effects.find((e) => e.kind === "persist_pg");
  assert.ok(pg, 'onAuditTimeout="proceed" must emit persist_pg with audit.timed_out');
  assert.equal(pg.events.length, 1);
  const storedEv = pg.events[0];
  assert.equal(storedEv?.event.type, "audit.timed_out");
  assert.equal(tickProceed.state.seq, beforeTick.seq + 1);
  assert.equal(tickProceed.state.runs["run-proc"]?.pendingAudits["ap-1"], undefined);
  assert.equal(Object.keys(tickProceed.state.needs).length, 0);
  const pub = tickProceed.effects.find((e) => e.kind === "publish_nats");
  assert.ok(pub);
  assert.equal(pub.headers?.["Thermite-Attempt"], "ap-1");

  // Replaying persisted audit.timed_out produces byte-identical state and does not resurrect pendingAudits.
  const replayed = replay(beforeTick, [
    { seq: storedEv.seq, event: storedEv.event, now: storedEv.at },
  ]);
  assert.equal(JSON.stringify(replayed), JSON.stringify(tickProceed.state));
  const followUpTick = step(replayed, { type: "clock.tick", now: 9_000 }, 9_000);
  assert.equal(
    followUpTick.effects.some((e) => e.kind === "persist_pg"),
    false,
    "follow-up clock.tick after replay must not re-fire audit.timed_out",
  );

  // 3. clock.tick with skipHeartbeatExpiry: true preserves online machines during boot grace.
  const graceBase = setupMachineAndRun({ runId: "run-grace", machineId: "m-grace" });
  const staleNow = 1_010 + DEFAULT_HEARTBEAT_TIMEOUT_MS + 5_000;
  const graceTick = step(
    graceBase,
    { type: "clock.tick", now: staleNow, skipHeartbeatExpiry: true },
    staleNow,
  );
  assert.equal(
    graceTick.state.machines["m-grace"]?.status,
    "online",
    "skipHeartbeatExpiry must keep machine online during boot grace window",
  );
});

test("CRIT-04 & CRIT-05: ephemeral heartbeats do not perturb selectEligibleMachine, rejudge persists synthetic job.dispatched, and replay is byte-identical", () => {
  let s = setupMachineAndRun({ runId: "run-1", machineId: "m1" });
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m2",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-1" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_030,
  ).state;
  s = step(
    s,
    { type: "machine.wall_checked", machineId: "m2", passed: true, proofDigest: "sha256:m2" },
    1_040,
  ).state;
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a1",
      commitRef: "commit-a1",
      summary: "candidate",
    },
    1_050,
  ).state;

  const baseState = s;
  const persistedLog: ReplayEntry[] = [];

  // Ephemeral heartbeat reporting busy activeJobs on m1 MUST write reportedActiveJobs, NOT persisted activeJobs.
  const hb = step(
    s,
    {
      type: "machine.heartbeat",
      machineId: "m1",
      devices: [{ id: "gpu0", drained: false }],
      activeJobs: ["ephemeral-job-1", "ephemeral-job-2"],
    },
    1_060,
  );
  s = hb.state;
  assert.deepEqual(
    s.machines.m1?.activeJobs,
    [],
    "ephemeral heartbeat must not overwrite persisted m.activeJobs",
  );
  assert.deepEqual(s.machines.m1?.reportedActiveJobs, ["ephemeral-job-1", "ephemeral-job-2"]);

  // Rejudge request picks m1 deterministically (machineId tie-break on persisted activeJobs=[]),
  // AND persists BOTH attempt.rejudge_requested AND synthetic job.dispatched with full dispatch_job payload!
  const rej = step(
    s,
    {
      type: "attempt.rejudge_requested",
      runId: "run-1",
      attemptId: "a1",
      reason: "verify_determinism",
      actor: DELEGATE,
    },
    1_070,
  );
  s = rej.state;
  const rejPg = rej.effects.find((e) => e.kind === "persist_pg");
  assert.ok(rejPg);
  assert.equal(
    rejPg.events.length,
    2,
    "rejudge_requested with eligible machine must persist synthetic job.dispatched",
  );
  assert.equal(rejPg.events[0]?.event.type, "attempt.rejudge_requested");
  assert.equal(rejPg.events[1]?.event.type, "job.dispatched");
  assert.equal(rejPg.events[1]?.seq, (rejPg.events[0]?.seq ?? 0) + 1);
  for (const ev of rejPg.events) {
    persistedLog.push({ seq: ev.seq, event: ev.event, now: ev.at });
  }

  const disp = rej.effects.find((e) => e.kind === "dispatch_job");
  assert.ok(disp);
  assert.equal(disp.machineId, "m1");
  assert.equal(disp.job.rejudgeOf, "a1");
  assert.equal(disp.job.commitRef, "commit-a1");
  assert.equal(disp.job.reason, "verify_determinism");
  assert.equal(disp.job.laneId, "lane-1");
  const jobId = disp.job.jobId;

  // Finish the rejudge job on m1.
  const fin = step(s, { type: "job.finished", jobId, machineId: "m1", outcome: "ok" }, 1_080);
  s = fin.state;
  assert.equal(s.jobs[jobId]?.status, "finished");
  const finPg = fin.effects.find((e) => e.kind === "persist_pg");
  assert.ok(finPg);
  for (const ev of finPg.events) {
    persistedLog.push({ seq: ev.seq, event: ev.event, now: ev.at });
  }

  // Replaying ONLY persisted events (no heartbeat!) deduplicates synthetic job.dispatched by seq
  // and produces finished job + identical persisted state!
  const replayed = replay(baseState, persistedLog);
  assert.equal(replayed.seq, s.seq);
  assert.equal(replayed.jobs[jobId]?.status, "finished");
  assert.equal(replayed.jobs[jobId]?.machineId, "m1");
  assert.deepEqual(replayed.machines.m1?.activeJobs, []);
  assert.deepEqual(replayed.machines.m2?.activeJobs, []);

  // Also verify replay parity when ephemeral clock.tick forced live rejudge onto m2 while m1 looked offline:
  let s2 = baseState;
  const staleAt = 1_010 + DEFAULT_HEARTBEAT_TIMEOUT_MS + 100;
  // Refresh m2 heartbeat so only m1 expires on clock.tick
  s2 = step(
    s2,
    { type: "machine.heartbeat", machineId: "m2", devices: [], activeJobs: [] },
    staleAt - 10,
  ).state;
  s2 = step(s2, { type: "clock.tick", now: staleAt }, staleAt).state;
  assert.equal(s2.machines.m1?.status, "offline");
  assert.equal(s2.machines.m2?.status, "online");

  const log2: ReplayEntry[] = [];
  const rej2 = step(
    s2,
    {
      type: "attempt.rejudge_requested",
      runId: "run-1",
      attemptId: "a1",
      reason: "failover_to_m2",
      actor: DELEGATE,
    },
    staleAt + 10,
  );
  s2 = rej2.state;
  const disp2 = rej2.effects.find((e) => e.kind === "dispatch_job");
  assert.equal(disp2?.machineId, "m2");
  const pg2 = rej2.effects.find((e) => e.kind === "persist_pg");
  assert.ok(pg2);
  for (const ev of pg2.events) log2.push({ seq: ev.seq, event: ev.event, now: ev.at });

  const jobId2 = disp2?.job.jobId ?? "";
  const fin2 = step(
    s2,
    { type: "job.finished", jobId: jobId2, machineId: "m2", outcome: "ok" },
    staleAt + 20,
  );
  s2 = fin2.state;
  const fin2Pg = fin2.effects.find((e) => e.kind === "persist_pg");
  assert.ok(fin2Pg);
  for (const ev of fin2Pg.events) log2.push({ seq: ev.seq, event: ev.event, now: ev.at });

  // Replaying log2 from baseState (where m1 is online because ephemeral clock.tick wasn't persisted!)
  // MUST apply persisted job.dispatched (m2) so job.finished(m2) succeeds instead of no-oping!
  const replayed2 = replay(baseState, log2);
  assert.equal(replayed2.seq, s2.seq);
  assert.equal(replayed2.jobs[jobId2]?.machineId, "m2");
  assert.equal(replayed2.jobs[jobId2]?.status, "finished");
  assert.deepEqual(replayed2.machines.m1?.activeJobs, []);
  assert.deepEqual(replayed2.machines.m2?.activeJobs, []);

  // CRIT-05 phantom-job regression: when ephemeral clock.tick marks ALL machines offline before
  // attempt.rejudge_requested (queued at seq N with NO synthetic job.dispatched), a real persisted
  // event at seq N + 1 (e.g. run.status_changed) MUST NOT be dropped by a phantom synthetic job on replay!
  let sOff = setupMachineAndRun({ runId: "run-off", machineId: "m-only" });
  sOff = step(
    sOff,
    {
      type: "attempt.submitted",
      runId: "run-off",
      laneId: "lane-1",
      attemptId: "a-off",
      commitRef: "sha-off",
      summary: "candidate",
    },
    1_050,
  ).state;
  const offBase = sOff;
  const offStaleAt = 1_010 + DEFAULT_HEARTBEAT_TIMEOUT_MS + 100;
  sOff = step(sOff, { type: "clock.tick", now: offStaleAt }, offStaleAt).state;
  assert.equal(sOff.machines["m-only"]?.status, "offline");

  const offLog: ReplayEntry[] = [];
  const offRej = step(
    sOff,
    {
      type: "attempt.rejudge_requested",
      runId: "run-off",
      attemptId: "a-off",
      reason: "queued_while_offline",
      actor: DELEGATE,
    },
    offStaleAt + 10,
  );
  sOff = offRej.state;
  assert.deepEqual(sOff.runs["run-off"]?.pendingRejudges, ["a-off"]);
  const offRejPg = offRej.effects.find((ef) => ef.kind === "persist_pg");
  assert.equal(offRejPg?.events.length, 1);
  for (const ev of offRejPg?.events ?? [])
    offLog.push({ seq: ev.seq, event: ev.event, now: ev.at });

  const offPause = step(
    sOff,
    {
      type: "run.status_changed",
      runId: "run-off",
      status: "paused",
      reason: "operator_pause_after_rejudge_queue",
      actor: OWNER,
    },
    offStaleAt + 20,
  );
  sOff = offPause.state;
  const offPausePg = offPause.effects.find((ef) => ef.kind === "persist_pg");
  assert.equal(offPausePg?.events.length, 1);
  for (const ev of offPausePg?.events ?? [])
    offLog.push({ seq: ev.seq, event: ev.event, now: ev.at });

  // Replay without ephemeral clock.tick (so m-only is still "online" in offBase!):
  // MUST NOT synthesize a phantom job.dispatched at seq N+1 or drop run.status_changed("paused")!
  const replayedOff = replay(offBase, offLog);
  assert.equal(replayedOff.seq, sOff.seq);
  assert.deepEqual(replayedOff.runs["run-off"]?.pendingRejudges, ["a-off"]);
  assert.equal(replayedOff.runs["run-off"]?.status, "paused");
  assert.deepEqual(Object.keys(replayedOff.jobs), []);
  assert.deepEqual(replayedOff.machines["m-only"]?.activeJobs, []);

  // Pinned run.config.resources.machineId restricts rejudge scheduling to that machine,
  // and draining pendingRejudges on wall_checked persists [machine.wall_checked, job.dispatched] with zero seq gaps.
  let sPinned = createInitialState();
  const pinnedLog: ReplayEntry[] = [];
  const recStep = (ev: DomainEvent, now: number) => {
    const res = step(sPinned, ev, now);
    sPinned = res.state;
    const pg = res.effects.find((ef) => ef.kind === "persist_pg");
    if (pg) {
      for (const se of pg.events) pinnedLog.push({ seq: se.seq, event: se.event, now: se.at });
    }
    return res;
  };
  recStep(
    {
      type: "run.created",
      runId: "run-pin",
      campaignId: "camp-1",
      mode: "hill_climb",
      config: baseConfig({ resources: { machineId: "m-pinned" } }),
    },
    1_000,
  );
  recStep(
    {
      type: "machine.enrolled",
      machineId: "m-other",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_010,
  );
  recStep(
    { type: "machine.wall_checked", machineId: "m-other", passed: true, proofDigest: "sha256:o" },
    1_020,
  );
  recStep(
    {
      type: "attempt.submitted",
      runId: "run-pin",
      laneId: "lane-1",
      attemptId: "a-pin",
      commitRef: "sha-pin",
      summary: "pinned candidate",
    },
    1_030,
  );
  // m-other is eligible, but run-pin pins m-pinned -> must queue in pendingRejudges with 1 persisted event (no seq gap).
  const queuedPin = recStep(
    {
      type: "attempt.rejudge_requested",
      runId: "run-pin",
      attemptId: "a-pin",
      reason: "pin_check",
      actor: DELEGATE,
    },
    1_040,
  );
  assert.deepEqual(sPinned.runs["run-pin"]?.pendingRejudges, ["a-pin"]);
  assert.equal(queuedPin.effects.find((ef) => ef.kind === "persist_pg")?.events.length, 1);

  recStep(
    {
      type: "machine.enrolled",
      machineId: "m-pinned",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-P" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_050,
  );
  const drainedPin = recStep(
    { type: "machine.wall_checked", machineId: "m-pinned", passed: true, proofDigest: "sha256:p" },
    1_060,
  );
  const drainPg = drainedPin.effects.find((ef) => ef.kind === "persist_pg");
  assert.equal(drainPg?.events.length, 2);
  assert.equal(drainPg?.events[0]?.event.type, "machine.wall_checked");
  assert.equal(drainPg?.events[1]?.event.type, "job.dispatched");
  assert.equal(drainPg?.events[1]?.seq, (drainPg?.events[0]?.seq ?? 0) + 1);
  assert.equal(drainedPin.effects.find((ef) => ef.kind === "dispatch_job")?.machineId, "m-pinned");
  const replayedPinned = replay(createInitialState(), pinnedLog);
  assert.equal(JSON.stringify(replayedPinned), JSON.stringify(sPinned));

  // Defense-in-depth (CRIT-02): need.resolved with mismatched runId is a no-op in reduce().
  const withNeed = step(
    baseState,
    {
      type: "need.opened",
      needId: "need-run1",
      runId: "run-1",
      kind: "custom",
      scope: {},
      summary: "check",
    },
    2_000,
  ).state;
  const forgedRes = step(
    withNeed,
    {
      type: "need.resolved",
      needId: "need-run1",
      runId: "run-other",
      resolution: "approve",
      actor: OWNER,
    },
    2_010,
  );
  assert.equal(forgedRes.effects.length, 0);
  assert.equal(forgedRes.state.needs["need-run1"]?.status, "open");
});

test("HIGH-01: terminal runs, retired machines, terminal attempts, and unjudged/pending-audit promotions", () => {
  // 1. Terminal runs (closed & completed) cannot be resurrected by status_changed, late crash_infra, or need.resolved.
  for (const terminalStatus of ["closed", "completed"] as const) {
    let s = setupMachineAndRun({
      runId: `run-${terminalStatus}`,
      config: { infraCrashLimit: 1 },
    });
    // Dispatch an active job + open infra_paused/build_loop/planner_failed needs before closing.
    s = step(
      s,
      {
        type: "job.dispatched",
        jobId: `j-${terminalStatus}`,
        runId: `run-${terminalStatus}`,
        laneId: "lane-1",
        machineId: "m1",
        deviceIds: ["gpu0"],
        kind: "measure",
        deadlineAt: 9_999,
      },
      2_000,
    ).state;
    s = step(
      s,
      {
        type: "need.opened",
        needId: `n-infra-${terminalStatus}`,
        runId: `run-${terminalStatus}`,
        kind: "infra_paused",
        scope: { laneId: "lane-1" },
        summary: "infra paused",
      },
      2_010,
    ).state;
    s = step(
      s,
      {
        type: "run.status_changed",
        runId: `run-${terminalStatus}`,
        status: terminalStatus,
        reason: "finished",
        actor: OWNER,
      },
      2_020,
    ).state;
    assert.equal(s.runs[`run-${terminalStatus}`]?.status, terminalStatus);

    // run.status_changed("running" | "paused") must no-op on terminal run.
    const resurrect = step(
      s,
      {
        type: "run.status_changed",
        runId: `run-${terminalStatus}`,
        status: "running",
        reason: "late_resume",
        actor: OWNER,
      },
      2_030,
    );
    assert.equal(resurrect.effects.length, 0);
    assert.equal(resurrect.state.runs[`run-${terminalStatus}`]?.status, terminalStatus);

    // Late job.finished(crash_infra) still closes job & cleans m1.activeJobs, but NEVER pauses run or opens infra_paused Need.
    const lateCrash = step(
      s,
      {
        type: "job.finished",
        jobId: `j-${terminalStatus}`,
        machineId: "m1",
        outcome: "crash_infra",
      },
      2_040,
    );
    assert.equal(lateCrash.state.jobs[`j-${terminalStatus}`]?.status, "finished");
    assert.deepEqual(lateCrash.state.machines.m1?.activeJobs, []);
    assert.equal(lateCrash.state.runs[`run-${terminalStatus}`]?.status, terminalStatus);
    assert.equal(lateCrash.state.runs[`run-${terminalStatus}`]?.infraCrashStreak, 0);
    assert.equal(
      Object.values(lateCrash.state.needs).filter((n) => n.kind === "infra_paused").length,
      1,
    );

    // Resolving infra_paused Need on terminal run must NOT resurrect run status to "running".
    const resNeed = step(
      lateCrash.state,
      {
        type: "need.resolved",
        needId: `n-infra-${terminalStatus}`,
        resolution: "resume",
        actor: OWNER,
      },
      2_050,
    );
    assert.equal(resNeed.state.runs[`run-${terminalStatus}`]?.status, terminalStatus);

    // Late advisor.completed(auditor, defect/gaming) on a judged attempt in a terminal run
    // must NOT open an audit_hold Need or overwrite the attempt to "held".
    let sAud = setupMachineAndRun({ runId: `run-aud-${terminalStatus}` });
    sAud = step(
      sAud,
      {
        type: "attempt.submitted",
        runId: `run-aud-${terminalStatus}`,
        laneId: "lane-1",
        attemptId: `a-judged-${terminalStatus}`,
        commitRef: "sha-j",
        summary: "judged before close",
      },
      2_000,
    ).state;
    sAud = step(
      sAud,
      {
        type: "attempt.judged",
        runId: `run-aud-${terminalStatus}`,
        attemptId: `a-judged-${terminalStatus}`,
        verdict: { outcome: "improve", metricDelta: 0.1 },
        judgePlugin: "judge-stat",
        judgeVersion: "1.0.0",
      },
      2_010,
    ).state;
    sAud = step(
      sAud,
      {
        type: "run.status_changed",
        runId: `run-aud-${terminalStatus}`,
        status: terminalStatus,
        reason: "finished",
        actor: OWNER,
      },
      2_020,
    ).state;
    const lateAudTerm = step(
      sAud,
      {
        type: "advisor.completed",
        runId: `run-aud-${terminalStatus}`,
        role: "auditor",
        targetId: `a-judged-${terminalStatus}`,
        finding: { kind: "defect", summary: "late defect after close" },
      },
      2_030,
    );
    assert.equal(lateAudTerm.state.attempts[`a-judged-${terminalStatus}`]?.status, "judged");
    assert.equal(
      lateAudTerm.state.attempts[`a-judged-${terminalStatus}`]?.pendingNeedId,
      undefined,
    );
    assert.equal(
      Object.values(lateAudTerm.state.needs).filter((n) => n.kind === "audit_hold").length,
      0,
    );
  }

  // 2. Retired machines cannot be resurrected by machine.status_changed, machine.enrolled, or machine.heartbeat.
  let ms = setupMachineAndRun();
  ms = step(
    ms,
    { type: "machine.status_changed", machineId: "m1", status: "retired" },
    2_000,
  ).state;
  assert.equal(ms.machines.m1?.status, "retired");
  const statusResurrect = step(
    ms,
    { type: "machine.status_changed", machineId: "m1", status: "online" },
    2_010,
  );
  assert.equal(statusResurrect.effects.length, 0);
  assert.equal(statusResurrect.state.machines.m1?.status, "retired");

  const enrollResurrect = step(
    ms,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    2_020,
  );
  assert.equal(enrollResurrect.effects.length, 0);
  assert.equal(enrollResurrect.state.machines.m1?.status, "retired");

  // 3. attempt.promoted rejects unjudged submitted attempts AND attempts with active pendingAudits.
  let as = setupMachineAndRun({ config: { auditTimeoutMs: 5_000, onAuditTimeout: "need_owner" } });
  as = step(
    as,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a-unjudged",
      commitRef: "sha-u",
      summary: "unjudged",
    },
    2_000,
  ).state;
  const unjudgedProm = step(
    as,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "a-unjudged",
      commitRef: "sha-u",
      metricDelta: 0.1,
      actor: OWNER,
    },
    2_010,
  );
  assert.equal(unjudgedProm.effects.length, 0);
  assert.equal(unjudgedProm.state.attempts["a-unjudged"]?.status, "submitted");
  assert.equal(unjudgedProm.state.runs["run-1"]?.championAttemptId, undefined);

  // Judged attempt with active pendingAudits["a-unjudged"] MUST also be rejected until auditor completes.
  as = step(
    as,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "a-unjudged",
      verdict: { outcome: "improve", metricDelta: 0.1 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    2_020,
  ).state;
  assert.ok(as.runs["run-1"]?.pendingAudits["a-unjudged"]);
  const pendingAuditProm = step(
    as,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "a-unjudged",
      commitRef: "sha-u",
      metricDelta: 0.1,
      actor: OWNER,
    },
    2_030,
  );
  assert.equal(pendingAuditProm.effects.length, 0);
  assert.equal(pendingAuditProm.state.attempts["a-unjudged"]?.status, "judged");

  // Once auditor clears pendingAudits, promotion succeeds.
  as = step(
    as,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "a-unjudged",
      finding: { kind: "clean", summary: "ok" },
    },
    2_040,
  ).state;
  as = step(
    as,
    {
      type: "attempt.promoted",
      runId: "run-1",
      attemptId: "a-unjudged",
      commitRef: "sha-u",
      metricDelta: 0.1,
      actor: OWNER,
    },
    2_050,
  ).state;
  assert.equal(as.attempts["a-unjudged"]?.status, "promoted");

  // 4. promoted & invalidated attempts cannot be overwritten to held by late advisor.completed, clock.tick, or need.opened.
  const lateAuditOnPromoted = step(
    as,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "a-unjudged",
      finding: { kind: "gaming", summary: "late finding" },
    },
    2_060,
  );
  assert.equal(lateAuditOnPromoted.state.attempts["a-unjudged"]?.status, "promoted");
  assert.equal(lateAuditOnPromoted.state.attempts["a-unjudged"]?.pendingNeedId, undefined);
  assert.equal(Object.keys(lateAuditOnPromoted.state.needs).length, 0);

  for (const kind of ["audit_hold", "audit_timeout", "approval"] as const) {
    const lateNeed = step(
      as,
      {
        type: "need.opened",
        needId: `n-late-${kind}`,
        runId: "run-1",
        kind,
        scope: { attemptId: "a-unjudged" },
        summary: "late hold",
      },
      2_070,
    );
    assert.equal(lateNeed.effects.length, 0);
    assert.equal(lateNeed.state.attempts["a-unjudged"]?.status, "promoted");
  }

  // Invalidated attempt with synthetic lingering pendingAudit cannot be overwritten to held on clock.tick or advisor.completed.
  let invS = step(
    as,
    {
      type: "attempt.invalidated",
      runId: "run-1",
      attemptId: "a-unjudged",
      reason: "bad data",
      actor: OWNER,
    },
    2_080,
  ).state;
  assert.equal(invS.attempts["a-unjudged"]?.status, "invalidated");
  const lateAuditOnInv = step(
    invS,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "a-unjudged",
      finding: { kind: "defect", summary: "late" },
    },
    2_090,
  );
  assert.equal(lateAuditOnInv.state.attempts["a-unjudged"]?.status, "invalidated");
  assert.equal(Object.keys(lateAuditOnInv.state.needs).length, 0);

  // Force a stale pendingAudits entry for an already-invalidated attempt and verify clock.tick does NOT hold it.
  const invRun = invS.runs["run-1"];
  assert.ok(invRun);
  invS = {
    ...invS,
    runs: {
      ...invS.runs,
      "run-1": {
        ...invRun,
        pendingAudits: {
          "a-unjudged": { targetId: "a-unjudged", role: "auditor", deadlineAt: 2_100 },
        },
      },
    },
  };
  const tickOnInv = step(invS, { type: "clock.tick", now: 3_000 }, 3_000);
  assert.equal(tickOnInv.state.attempts["a-unjudged"]?.status, "invalidated");
  assert.equal(tickOnInv.state.attempts["a-unjudged"]?.pendingNeedId, undefined);
  assert.equal(Object.keys(tickOnInv.state.needs).length, 0);
});

test("HIGH-05: dismissing research_oscillation unstalls hypothesis and infra_paused respects sibling blocking needs", () => {
  let s = setupMachineAndRun({ config: { mode: "research", oscillationRounds: 3 } });
  for (const [i, decision] of (["support", "refute", "support"] as const).entries()) {
    s = step(
      s,
      {
        type: "research.round_recorded",
        runId: "run-1",
        hypothesisId: "hyp-d",
        decision,
        certainty: "low",
        summary: `r${i + 1}`,
      },
      2_000 + i * 100,
    ).state;
  }
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-d"]?.status, "stalled");
  const oscNeed = Object.values(s.needs).find((n) => n.kind === "research_oscillation");
  assert.ok(oscNeed);

  // Resolving research_oscillation with "dismiss" settles the hypothesis cleanly (HIGH-05 / MED-06)
  s = step(
    s,
    { type: "need.resolved", needId: oscNeed.needId, resolution: "dismiss", actor: OWNER },
    2_500,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-d"]?.status, "settled");

  // Resolving research_oscillation with "resume" returns hypothesis to active with resumedAtRound
  let sRes = setupMachineAndRun({ config: { mode: "research", oscillationRounds: 3 } });
  for (const [i, decision] of (["support", "refute", "support"] as const).entries()) {
    sRes = step(
      sRes,
      {
        type: "research.round_recorded",
        runId: "run-1",
        hypothesisId: "hyp-r",
        decision,
        certainty: "low",
        summary: `r${i + 1}`,
      },
      2_000 + i * 100,
    ).state;
  }
  const oscNeed2 = Object.values(sRes.needs).find((n) => n.kind === "research_oscillation");
  assert.ok(oscNeed2);
  sRes = step(
    sRes,
    { type: "need.resolved", needId: oscNeed2.needId, resolution: "resume", actor: OWNER },
    2_500,
  ).state;
  assert.equal(sRes.runs["run-1"]?.hypotheses["hyp-r"]?.status, "active");
  assert.equal(sRes.runs["run-1"]?.hypotheses["hyp-r"]?.resumedAtRound, 3);

  // Sibling blocking need guard: resolving infra_paused while a custom blocking need is still open keeps run paused.
  let s2 = setupMachineAndRun({ config: { infraCrashLimit: 1 } });
  s2 = step(
    s2,
    {
      type: "job.dispatched",
      jobId: "j-c1",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 9_000,
    },
    2_000,
  ).state;
  s2 = step(
    s2,
    { type: "job.finished", jobId: "j-c1", machineId: "m1", outcome: "crash_infra" },
    2_100,
  ).state;
  const infraNeed = Object.values(s2.needs).find((n) => n.kind === "infra_paused");
  assert.ok(infraNeed);
  s2 = step(
    s2,
    {
      type: "need.opened",
      needId: "n-custom-blocker",
      runId: "run-1",
      kind: "custom",
      scope: {},
      summary: "operator check required",
    },
    2_200,
  ).state;
  s2 = step(
    s2,
    { type: "need.resolved", needId: infraNeed.needId, resolution: "override", actor: OWNER },
    2_300,
  ).state;
  assert.equal(s2.runs["run-1"]?.status, "paused");
});

test("HIGH-12: epoch-tagged runtime_prepare_updated, multi-machine pendingArtifactSync barrier, and Tier-3 carry-forward", () => {
  let s = setupMachineAndRun();
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a1",
      commitRef: "sha-1",
      summary: "base",
    },
    1_500,
  ).state;
  // Tier 3 edit bumps Epoch 1 -> 2 with multi-machine pendingArtifactSync.
  s = step(
    s,
    {
      type: "run.campaign_updated",
      runId: "run-1",
      yaml: "name: c\nmode: hill_climb\nrun: ./bench\n",
      yamlSha256: "sha-y2",
      tier: "judge",
      changedFields: ["runtime"],
      epochBumped: true,
      judgeContractDigest: "jcd-2",
      pendingArtifactSync: {
        judgeEpoch: 2,
        mountsDigest: "sha-mounts-2",
        delta: [{ artifact: "ml/m1", kind: "added", nextDigest: "d1" }],
        requiredMachineIds: ["m1", "m2"],
      },
      actor: OWNER,
    },
    2_000,
  ).state;
  assert.equal(s.runs["run-1"]?.pendingArtifactSync?.judgeEpoch, 2);

  // Stale epoch ready event MUST NOT clear or advance pendingArtifactSync.
  s = step(
    s,
    {
      type: "run.runtime_prepare_updated",
      runId: "run-1",
      status: "ready",
      stage: "ready",
      machineId: "m1",
      judgeEpoch: 1,
    },
    2_010,
  ).state;
  assert.equal(s.runs["run-1"]?.pendingArtifactSync?.judgeEpoch, 2);
  assert.deepEqual(s.runs["run-1"]?.pendingArtifactSync?.readyMachineIds, undefined);

  // m1 ready for epoch 2 advances readyMachineIds to ["m1"], keeping barrier open until m2 is ready.
  s = step(
    s,
    {
      type: "run.runtime_prepare_updated",
      runId: "run-1",
      status: "ready",
      stage: "ready",
      machineId: "m1",
      judgeEpoch: 2,
    },
    2_020,
  ).state;
  assert.ok(s.runs["run-1"]?.pendingArtifactSync);
  assert.deepEqual(s.runs["run-1"]?.pendingArtifactSync?.readyMachineIds, ["m1"]);

  // Second Tier 3 edit bumps Epoch 2 -> 3 without new pendingArtifactSync: must carry forward pendingArtifactSync to Epoch 3!
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "a2",
      commitRef: "sha-2",
      summary: "e2",
    },
    2_025,
  ).state;
  s = step(
    s,
    {
      type: "run.campaign_updated",
      runId: "run-1",
      yaml: "name: c\nmode: hill_climb\nrun: ./bench2\n",
      yamlSha256: "sha-y3",
      tier: "judge",
      changedFields: ["run"],
      epochBumped: true,
      judgeContractDigest: "jcd-3",
      actor: OWNER,
    },
    2_030,
  ).state;
  assert.equal(s.runs["run-1"]?.judgeEpoch, 3);
  assert.equal(s.runs["run-1"]?.pendingArtifactSync?.judgeEpoch, 3);

  // Epoch 2 ready from m2 does NOT clear Epoch 3 barrier; Epoch 3 ready from m1 + m2 clears it!
  s = step(
    s,
    {
      type: "run.runtime_prepare_updated",
      runId: "run-1",
      status: "ready",
      machineId: "m2",
      judgeEpoch: 2,
    },
    2_040,
  ).state;
  assert.equal(s.runs["run-1"]?.pendingArtifactSync?.judgeEpoch, 3);

  s = step(
    s,
    {
      type: "run.runtime_prepare_updated",
      runId: "run-1",
      status: "ready",
      machineId: "m1",
      judgeEpoch: 3,
    },
    2_050,
  ).state;
  assert.ok(s.runs["run-1"]?.pendingArtifactSync);
  s = step(
    s,
    {
      type: "run.runtime_prepare_updated",
      runId: "run-1",
      status: "ready",
      machineId: "m2",
      judgeEpoch: 3,
    },
    2_060,
  ).state;
  assert.equal(s.runs["run-1"]?.pendingArtifactSync, undefined);
});

test("HIGH-13: duplicate creation guards and run.campaign_updated expectedRevision CAS", () => {
  let s = setupMachineAndRun();
  // Duplicate run.created no-ops without overwriting existing run.
  const dupRun = step(
    s,
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "camp-hijack",
      mode: "goal",
      config: baseConfig({ mode: "goal" }),
    },
    2_000,
  );
  assert.equal(dupRun.effects.length, 0);
  assert.equal(dupRun.state.runs["run-1"]?.campaignId, "camp-1");

  // Duplicate machine.enrolled no-ops without resetting wallPassed.
  const dupMach = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [],
      wallPlugin: "other",
      wallVersion: "0.0.1",
    },
    2_010,
  );
  assert.equal(dupMach.effects.length, 0);
  assert.equal(dupMach.state.machines.m1?.wallPassed, true);

  // Duplicate attempt.submitted no-ops and NEVER double-counts run.usage.
  const u: UsageTotals = {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.05,
    calls: 1,
  };
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "att-dup",
      commitRef: "sha-1",
      summary: "orig",
      usage: u,
    },
    2_020,
  ).state;
  const dupAtt = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "att-dup",
      commitRef: "sha-2",
      summary: "overwrite",
      usage: u,
    },
    2_030,
  );
  assert.equal(dupAtt.effects.length, 0);
  assert.equal(dupAtt.state.attempts["att-dup"]?.summary, "orig");
  assert.equal(dupAtt.state.runs["run-1"]?.usage?.calls, 1);
  assert.equal(dupAtt.state.runs["run-1"]?.usage?.costUsd, 0.05);

  // Duplicate need.opened no-ops.
  s = step(
    s,
    {
      type: "need.opened",
      needId: "n-dup",
      runId: "run-1",
      kind: "custom",
      scope: {},
      summary: "first",
    },
    2_040,
  ).state;
  const dupNeed = step(
    s,
    {
      type: "need.opened",
      needId: "n-dup",
      runId: "run-1",
      kind: "custom",
      scope: {},
      summary: "second",
    },
    2_050,
  );
  assert.equal(dupNeed.effects.length, 0);
  assert.equal(dupNeed.state.needs["n-dup"]?.summary, "first");

  // run.campaign_updated with mismatched expectedRevision no-ops (CAS).
  const badCas = step(
    s,
    {
      type: "run.campaign_updated",
      runId: "run-1",
      yaml: "name: c\nmode: hill_climb\nrun: ./b\n",
      yamlSha256: "sha-cas",
      expectedRevision: 99,
      tier: "scope",
      changedFields: ["name"],
      judgeContractDigest: "jcd-1",
      actor: OWNER,
    },
    2_060,
  );
  assert.equal(badCas.effects.length, 0);
  assert.equal(badCas.state.runs["run-1"]?.campaignRevision, undefined);
});

test("HIGH-14: auto-resolve superseded breaker Needs on resume/build-edit (never audit/approval) and dedup audit_hold", () => {
  // 1. run.status_changed("running") resolves open infra_paused / build_loop / historical planner_failed Needs,
  //    preserves open audit_hold / audit_timeout / approval Needs, and allows subsequent breaker re-trips!
  let s = setupMachineAndRun({
    config: { infraCrashLimit: 1, identicalBuildLimit: 1 },
  });
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "att-hold",
      commitRef: "sha-h",
      summary: "cand",
    },
    2_000,
  ).state;
  s = step(
    s,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: "att-hold",
      verdict: { outcome: "improve", metricDelta: 0.2 },
      judgePlugin: "judge-stat",
      judgeVersion: "1.0.0",
    },
    2_005,
  ).state;
  // Open audit_hold + planner_failed + build_loop + infra_paused.
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "att-hold",
      finding: { kind: "defect", summary: "bug 1" },
    },
    2_010,
  ).state;
  const firstHoldId = s.attempts["att-hold"]?.pendingNeedId;
  assert.ok(firstHoldId);

  // Duplicate auditor defect on same attempt MUST NOT open a second audit_hold Need or overwrite pendingNeedId!
  const dupAudit = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "auditor",
      targetId: "att-hold",
      finding: { kind: "gaming", summary: "bug 2" },
    },
    2_015,
  );
  s = dupAudit.state;
  assert.equal(s.attempts["att-hold"]?.pendingNeedId, firstHoldId);
  assert.equal(Object.values(s.needs).filter((n) => n.kind === "audit_hold").length, 1);

  // Historical planner_failed Need opened directly still auto-resolves on run.status_changed("running")
  s = step(
    s,
    {
      type: "need.opened",
      needId: "need-hist-planner",
      runId: "run-1",
      kind: "planner_failed",
      scope: {},
      summary: "historical planner failed need",
    },
    2_020,
  ).state;
  s = step(
    s,
    {
      type: "job.dispatched",
      jobId: "jb-1",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "build",
      deadlineAt: 9_999,
    },
    2_030,
  ).state;
  s = step(
    s,
    {
      type: "job.finished",
      jobId: "jb-1",
      machineId: "m1",
      outcome: "invalid",
      errorHash: "h1",
    },
    2_040,
  ).state;
  s = step(
    s,
    {
      type: "job.dispatched",
      jobId: "ji-1",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 9_999,
    },
    2_050,
  ).state;
  s = step(
    s,
    { type: "job.finished", jobId: "ji-1", machineId: "m1", outcome: "crash_infra" },
    2_060,
  ).state;

  // Directly resume via run.status_changed("running").
  s = step(
    s,
    {
      type: "run.status_changed",
      runId: "run-1",
      status: "running",
      reason: "manual_resume",
      actor: OWNER,
    },
    2_100,
  ).state;
  for (const kind of ["infra_paused", "build_loop", "planner_failed"] as const) {
    const all = Object.values(s.needs).filter((n) => n.kind === kind);
    assert.ok(all.length >= 1, `expected ${kind} need`);
    assert.equal(
      all.every((n) => n.status === "resolved"),
      true,
      `open ${kind} must auto-resolve on run.status_changed("running")`,
    );
  }
  assert.equal(
    s.needs[firstHoldId]?.status,
    "open",
    "audit_hold Need must NEVER auto-resolve on run.status_changed('running')",
  );

  // 2. Editing build field auto-resolves open build_loop Need so a second build_loop trip opens a fresh Need!
  s = step(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha:ok" },
    2_110,
  ).state;
  s = step(
    s,
    {
      type: "job.dispatched",
      jobId: "jb-2",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "build",
      deadlineAt: 9_999,
    },
    2_120,
  ).state;
  s = step(
    s,
    {
      type: "job.finished",
      jobId: "jb-2",
      machineId: "m1",
      outcome: "invalid",
      errorHash: "h2",
    },
    2_130,
  ).state;
  const openBuildLoops1 = Object.values(s.needs).filter(
    (n) => n.kind === "build_loop" && n.status === "open",
  );
  assert.equal(openBuildLoops1.length, 1);

  s = step(
    s,
    {
      type: "run.campaign_updated",
      runId: "run-1",
      yaml: "name: c\nmode: hill_climb\nbuild: make -j2\nrun: ./b\n",
      yamlSha256: "sha-b2",
      tier: "judge",
      changedFields: ["build"],
      judgeContractDigest: "jcd-b2",
      actor: OWNER,
    },
    2_140,
  ).state;
  const firstBuildLoopNeed = openBuildLoops1[0];
  assert.ok(firstBuildLoopNeed);
  assert.equal(s.needs[firstBuildLoopNeed.needId]?.status, "resolved");

  // Re-trip build_loop -> must open a fresh open build_loop Need!
  s = step(
    s,
    {
      type: "job.dispatched",
      jobId: "jb-3",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "build",
      deadlineAt: 9_999,
    },
    2_150,
  ).state;
  s = step(
    s,
    {
      type: "job.finished",
      jobId: "jb-3",
      machineId: "m1",
      outcome: "invalid",
      errorHash: "h3",
    },
    2_160,
  ).state;
  const openBuildLoops2 = Object.values(s.needs).filter(
    (n) => n.kind === "build_loop" && n.status === "open",
  );
  assert.equal(openBuildLoops2.length, 1);
  assert.notEqual(openBuildLoops2[0]?.needId, openBuildLoops1[0]?.needId);
});

test("MED-07: RunState.startedAt, pendingAACalibrationEpoch, and persisted run.aa_calibrated survive replay", () => {
  // 1. Bootstrapping run has startedAt=undefined until bootstrap_confirmed; running run initializes startedAt on run.created.
  let s = step(
    createInitialState(),
    {
      type: "run.created",
      runId: "r-boot",
      campaignId: "c1",
      mode: "hill_climb",
      config: baseConfig(),
      initialStatus: "bootstrapping",
    },
    1_000,
  ).state;
  assert.equal(s.runs["r-boot"]?.startedAt, undefined);
  s = step(
    s,
    {
      type: "run.bootstrap_proposed",
      runId: "r-boot",
      proposal: { yaml: "name: c1\nmode: hill_climb\n", summary: "ok" },
    },
    1_100,
  ).state;
  s = step(
    s,
    {
      type: "run.bootstrap_confirmed",
      runId: "r-boot",
      yaml: "name: c1\nmode: hill_climb\n",
      actor: OWNER,
    },
    1_500,
  ).state;
  assert.equal(s.runs["r-boot"]?.startedAt, 1_500);

  // Pause & resume MUST preserve original startedAt (never reset maxDurationMs).
  s = step(
    s,
    { type: "run.status_changed", runId: "r-boot", status: "paused", reason: "p", actor: OWNER },
    2_000,
  ).state;
  s = step(
    s,
    { type: "run.status_changed", runId: "r-boot", status: "running", reason: "r", actor: OWNER },
    3_000,
  ).state;
  assert.equal(s.runs["r-boot"]?.startedAt, 1_500);

  // Direct running run initializes startedAt on run.created.
  let s2 = setupMachineAndRun({ runId: "r-aa" });
  assert.equal(s2.runs["r-aa"]?.startedAt, 1_000);

  // Tier 3 edit with calibrateAA: true persists pendingAACalibrationEpoch across failed baseline,
  // and run.aa_calibrated records aaCalibratedEpoch + clears pendingAACalibrationEpoch.
  s2 = step(
    s2,
    {
      type: "attempt.submitted",
      runId: "r-aa",
      laneId: "lane-1",
      attemptId: "a1",
      commitRef: "sha-1",
      summary: "e1",
    },
    1_200,
  ).state;
  const log: ReplayEntry[] = [];
  const base2 = s2;
  const rec2 = (ev: DomainEvent, now: number) => {
    const res = step(s2, ev, now);
    s2 = res.state;
    const pg = res.effects.find((ef) => ef.kind === "persist_pg");
    if (pg) {
      for (const se of pg.events) log.push({ seq: se.seq, event: se.event, now: se.at });
    }
    return res;
  };
  rec2(
    {
      type: "run.campaign_updated",
      runId: "r-aa",
      yaml: "name: c\nmode: hill_climb\nrun: ./b2\n",
      yamlSha256: "sha-y2",
      tier: "judge",
      changedFields: ["run"],
      epochBumped: true,
      calibrateAA: true,
      judgeContractDigest: "jcd-2",
      actor: OWNER,
    },
    2_000,
  );
  assert.equal(s2.runs["r-aa"]?.pendingAACalibrationEpoch, 2);

  // Failed baseline must keep pendingAACalibrationEpoch=2 intact for retry.
  rec2(
    {
      type: "run.epoch_baseline_recorded",
      runId: "r-aa",
      judgeEpoch: 2,
      campaignRevision: 1,
      baseCommitRef: "HEAD",
      status: "failed",
      detail: "transient",
    },
    2_100,
  );
  assert.equal(s2.runs["r-aa"]?.pendingAACalibrationEpoch, 2);

  // Persisted run.aa_calibrated updates aaCalibratedEpoch, clears pendingAACalibrationEpoch, and publishes cleanly.
  const aaEv: DomainEvent = {
    type: "run.aa_calibrated",
    runId: "r-aa",
    judgeEpoch: 2,
    noiseFloor: 0.015,
    falsePositiveRate: 0.02,
  };
  const aaRes = rec2(aaEv, 2_200);
  assert.equal(s2.runs["r-aa"]?.aaCalibratedEpoch, 2);
  assert.equal(s2.runs["r-aa"]?.pendingAACalibrationEpoch, undefined);
  const pub = aaRes.effects.find((ef) => ef.kind === "publish_nats");
  assert.equal(pub?.subject, "t.run.r-aa.ev.run_aa_calibrated");
  assert.equal(eventToSubject(aaEv, "r-aa"), "t.run.r-aa.ev.run_aa_calibrated");
  assert.deepEqual(eventHeaders(aaEv), {});

  // Replay reproduces byte-identical state.
  const replayed = replay(base2, log);
  assert.equal(JSON.stringify(replayed), JSON.stringify(s2));
});

test("MED-04: selectActiveDirectives filters dismissed and expired directives (including historical strategist replay)", () => {
  let s = setupMachineAndRun();
  s = step(
    s,
    {
      type: "advisor.completed",
      runId: "run-1",
      role: "strategist",
      directives: [
        { id: "d-keep", kind: "focus", instruction: "Keep vectorization", expiresAt: 10_000 },
        { id: "d-dismiss", kind: "avoid", instruction: "Dismissed idea", expiresAt: 10_000 },
        { id: "d-exp", kind: "constraint", instruction: "Expired idea", expiresAt: 1_500 },
      ],
    },
    1_200,
  ).state;
  s = step(
    s,
    {
      type: "run.config_updated",
      runId: "run-1",
      patch: { dismissedDirectiveIds: ["d-dismiss"] },
      actor: OWNER,
    },
    1_300,
  ).state;

  const run1 = s.runs["run-1"];
  assert.ok(run1);
  const active = selectActiveDirectives(run1, "lane-1", 2_000);
  assert.deepEqual(
    active.map((d) => d.id),
    ["d-keep"],
  );
});

test("MED-06: Breaker 5 detects flat stagnation per-hypothesis and wires HypothesisStatus='settled'", () => {
  let s = setupMachineAndRun({ config: { mode: "research", oscillationRounds: 3 } });

  // Increasing certainty on inconclusive does NOT stall
  for (const [i, cert] of (["low", "medium", "high"] as const).entries()) {
    s = step(
      s,
      {
        type: "research.round_recorded",
        runId: "run-1",
        hypothesisId: "hyp-gain",
        decision: "inconclusive",
        certainty: cert,
        summary: `g${i + 1}`,
      },
      2_000 + i * 100,
    ).state;
  }
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-gain"]?.status, "active");

  // Flat stagnation: 3 consecutive identical 'inconclusive' rounds with no certainty gain stalls ONLY hyp-flat
  for (let i = 0; i < 3; i += 1) {
    s = step(
      s,
      {
        type: "research.round_recorded",
        runId: "run-1",
        hypothesisId: "hyp-flat",
        decision: "inconclusive",
        certainty: "low",
        summary: `flat-${i + 1}`,
      },
      3_000 + i * 100,
    ).state;
  }
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-flat"]?.status, "stalled");
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-gain"]?.status, "active");
  const stagNeed = Object.values(s.needs).find(
    (n) => n.kind === "research_oscillation" && n.scope.hypothesisId === "hyp-flat",
  );
  assert.ok(stagNeed, "flat stagnation must open research_oscillation Need scoped to hyp-flat");

  // REQ-099: worker `settled: true` can NEVER self-settle a research hypothesis;
  // only Judge `research.grade_updated` (grade >= targetGrade) or owner dismiss settles it.
  s = step(
    s,
    {
      type: "research.round_recorded",
      runId: "run-1",
      hypothesisId: "hyp-gain",
      decision: "support",
      certainty: "verified",
      summary: "Confirmed with citations",
      settled: true,
    },
    4_000,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-gain"]?.status, "active");

  s = step(
    s,
    {
      type: "research.grade_updated",
      runId: "run-1",
      questionId: "hyp-gain",
      grade: "solid",
    },
    4_100,
  ).state;
  assert.equal(s.runs["run-1"]?.hypotheses["hyp-gain"]?.status, "settled");
});

test("MED-10: cancelling job force-finishes after grace, pool-wide degraded limit, unhashed invalid reset, rejudge pool match, pendingRejudges drain, planner.paused & wallDetail clear", () => {
  // 1. Stuck cancelling job force-finishes on clock.tick after 30s grace, clearing activeJobs and replaying identically
  let s = setupMachineAndRun();
  const base0 = s;
  const log: ReplayEntry[] = [];
  const push = (ev: DomainEvent, now: number) => {
    const res = step(s, ev, now);
    s = res.state;
    const pg = res.effects.find((ef) => ef.kind === "persist_pg");
    if (pg) {
      for (const se of pg.events) log.push({ seq: se.seq, event: se.event, now: se.at });
    }
    return res;
  };
  push(
    {
      type: "job.dispatched",
      jobId: "j-stuck",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 5_000,
    },
    2_000,
  );
  push({ type: "clock.tick", now: 5_000 }, 5_000);
  assert.equal(s.jobs["j-stuck"]?.status, "cancelling");
  assert.equal(s.jobs["j-stuck"]?.cancelEmittedAt, 5_000);
  assert.ok(s.machines.m1?.activeJobs.includes("j-stuck"));

  // Before 30s grace -> still cancelling
  push({ type: "clock.tick", now: 34_999 }, 34_999);
  assert.equal(s.jobs["j-stuck"]?.status, "cancelling");

  // At 5_000 + 30_000 -> force-finished & removed from m1.activeJobs & persisted for replay
  push({ type: "clock.tick", now: 35_000 }, 35_000);
  assert.equal(s.jobs["j-stuck"]?.status, "finished");
  assert.equal(s.jobs["j-stuck"]?.outcome, "cancelled");
  assert.equal(s.machines.m1?.activeJobs.includes("j-stuck"), false);
  const replayed = replay(base0, log);
  assert.equal(replayed.jobs["j-stuck"]?.status, "finished");
  assert.equal(replayed.jobs["j-stuck"]?.outcome, "cancelled");
  assert.equal(replayed.machines.m1?.activeJobs.includes("j-stuck"), false);

  // 2. Pool-wide infraCrashLimit = 3 for m.degraded (run with infraCrashLimit: 1 pauses run without degrading shared machine on crash #1)
  let sDeg = setupMachineAndRun({ config: { infraCrashLimit: 1 } });
  sDeg = step(
    sDeg,
    {
      type: "job.dispatched",
      jobId: "j-deg1",
      runId: "run-1",
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["gpu0"],
      kind: "measure",
      deadlineAt: 9_000,
    },
    2_000,
  ).state;
  sDeg = step(
    sDeg,
    { type: "job.finished", jobId: "j-deg1", machineId: "m1", outcome: "crash_infra" },
    2_100,
  ).state;
  assert.equal(sDeg.runs["run-1"]?.status, "paused");
  assert.equal(sDeg.machines.m1?.degraded, false, "1 crash must not degrade shared machine");

  // 3. Unhashed invalid jobs do not collide or accumulate identicalInvalidStreak
  let sInv = setupMachineAndRun({ config: { identicalBuildLimit: 2 } });
  for (let i = 1; i <= 3; i += 1) {
    sInv = step(
      sInv,
      {
        type: "job.dispatched",
        jobId: `j-inv-${i}`,
        runId: "run-1",
        laneId: "lane-1",
        machineId: "m1",
        deviceIds: ["gpu0"],
        kind: "build",
        deadlineAt: 9_000,
      },
      2_000 + i * 100,
    ).state;
    sInv = step(
      sInv,
      { type: "job.finished", jobId: `j-inv-${i}`, machineId: "m1", outcome: "invalid" },
      2_050 + i * 100,
    ).state;
  }
  assert.equal(sInv.runs["run-1"]?.lanes["lane-1"]?.identicalInvalidStreak, 0);
  assert.equal(sInv.runs["run-1"]?.lanes["lane-1"]?.status, "active");

  // 4. scheduleRejudgeJob honors devicePool & pinned deviceIds, and pendingRejudges drains on run resume & heartbeat recovery
  let sRej = createInitialState();
  sRej = step(
    sRej,
    {
      type: "machine.enrolled",
      machineId: "m-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)" }],
      wallPlugin: "wall-c",
      wallVersion: "1.0.0",
    },
    1_000,
  ).state;
  sRej = step(
    sRej,
    { type: "machine.wall_checked", machineId: "m-cpu", passed: true, proofDigest: "ok-cpu" },
    1_010,
  ).state;
  sRej = step(
    sRej,
    {
      type: "machine.enrolled",
      machineId: "m-cuda",
      devices: [
        { id: "gpu-0", kind: "cuda", name: "GPU 0" },
        { id: "gpu-1", kind: "cuda", name: "GPU 1" },
      ],
      wallPlugin: "wall-c",
      wallVersion: "1.0.0",
    },
    1_020,
  ).state;
  sRej = step(
    sRej,
    { type: "machine.wall_checked", machineId: "m-cuda", passed: true, proofDigest: "ok-cuda" },
    1_030,
  ).state;
  sRej = step(
    sRej,
    {
      type: "run.created",
      runId: "r-cuda",
      campaignId: "c-cuda",
      mode: "hill_climb",
      devicePool: "cuda",
      config: {
        mode: "hill_climb",
        live: false,
        gitPolicy: { onChampion: "none" },
        resources: { machines: [{ machineId: "m-cuda", deviceIds: ["gpu-1"], gpuCount: 1 }] },
      },
    },
    1_040,
  ).state;
  sRej = step(
    sRej,
    {
      type: "attempt.submitted",
      runId: "r-cuda",
      laneId: "lane-1",
      attemptId: "a-cuda",
      commitRef: "sha-cuda",
      summary: "cuda attempt",
    },
    1_050,
  ).state;
  const rejRes = step(
    sRej,
    {
      type: "attempt.rejudge_requested",
      runId: "r-cuda",
      attemptId: "a-cuda",
      reason: "verify",
      actor: OWNER,
    },
    1_060,
  );
  const rejEf = rejRes.effects.find((ef) => ef.kind === "dispatch_job");
  assert.ok(rejEf && rejEf.kind === "dispatch_job");
  assert.equal(rejEf.machineId, "m-cuda");
  assert.deepEqual(rejEf.job.deviceIds, ["gpu-1"]);

  // Queue pending rejudge while m-cuda is offline; heartbeat bringing m-cuda online drains it
  let sDrain = step(
    sRej,
    { type: "machine.status_changed", machineId: "m-cuda", status: "offline" },
    1_070,
  ).state;
  sDrain = step(
    sDrain,
    {
      type: "attempt.rejudge_requested",
      runId: "r-cuda",
      attemptId: "a-cuda",
      reason: "queued",
      actor: OWNER,
    },
    1_080,
  ).state;
  assert.deepEqual(sDrain.runs["r-cuda"]?.pendingRejudges, ["a-cuda"]);
  const hbDrain = step(
    sDrain,
    { type: "machine.heartbeat", machineId: "m-cuda", devices: [], activeJobs: [] },
    1_090,
  );
  assert.deepEqual(hbDrain.state.runs["r-cuda"]?.pendingRejudges, []);
  assert.ok(hbDrain.effects.some((ef) => ef.kind === "dispatch_job" && ef.machineId === "m-cuda"));

  // 5. Passing wall_checked clears stale wallDetail
  let sPlan = setupMachineAndRun();

  sPlan = step(
    sPlan,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: false,
      proofDigest: "fail-1",
      detail: "old failure detail",
    },
    2_200,
  ).state;
  assert.equal(sPlan.machines.m1?.wallDetail, "old failure detail");
  sPlan = step(
    sPlan,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "pass-2" },
    2_300,
  ).state;
  assert.equal(sPlan.machines.m1?.wallDetail, undefined);
});

test("replay preserves authoritative persisted seq across historical no-ops, seq gaps, and stricter breaker evolution", () => {
  // 1. Historical events that now return noop(s) (e.g. need.resolved after P1 autoResolveNeeds on run.status_changed,
  // or need.opened on a terminal run, or seq gaps) MUST still advance state.seq to the persisted seq watermark.
  const entries: ReplayEntry[] = [
    {
      seq: 1,
      now: 1_000,
      event: {
        type: "machine.enrolled",
        machineId: "m1",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      },
    },
    {
      seq: 2,
      now: 1_010,
      event: { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha:1" },
    },
    {
      seq: 3,
      now: 1_020,
      event: {
        type: "run.created",
        runId: "r-hist",
        campaignId: "c-hist",
        mode: "goal",
        config: baseConfig({ mode: "goal", infraCrashLimit: 1 }),
      },
    },
    {
      seq: 4,
      now: 1_030,
      event: {
        type: "job.dispatched",
        jobId: "j1",
        runId: "r-hist",
        machineId: "m1",
        deviceIds: ["cpu0"],
        kind: "build",
        deadlineAt: 60_000,
      },
    },
    {
      seq: 5,
      now: 1_040,
      event: {
        type: "job.finished",
        jobId: "j1",
        runId: "r-hist",
        machineId: "m1",
        outcome: "crash_infra",
      },
    },
    {
      seq: 6,
      now: 1_040,
      event: {
        type: "need.opened",
        needId: "need:r-hist:infra_paused:6",
        runId: "r-hist",
        kind: "infra_paused",
        scope: {},
        summary: "Paused after 1 infra crashes",
      },
    },
    // P1 auto-resolves infra_paused on run.status_changed("running"), making historical seq=8 need.resolved a noop.
    {
      seq: 7,
      now: 1_050,
      event: {
        type: "run.status_changed",
        runId: "r-hist",
        status: "running",
        reason: "resume",
        actor: OWNER,
      },
    },
    {
      seq: 8,
      now: 1_060,
      event: {
        type: "need.resolved",
        needId: "need:r-hist:infra_paused:6",
        runId: "r-hist",
        resolution: "dismiss",
        actor: OWNER,
      },
    },
    // Historical seq gap (seq=8 -> seq=12) + legacy attempt.promoted while pendingAudits was still populated.
    {
      seq: 12,
      now: 1_070,
      event: {
        type: "attempt.submitted",
        runId: "r-hist",
        laneId: "lane-1",
        attemptId: "a1",
        commitRef: "sha-a1",
        summary: "legacy candidate",
      },
    },
    {
      seq: 13,
      now: 1_080,
      event: {
        type: "attempt.judged",
        runId: "r-hist",
        attemptId: "a1",
        verdict: { outcome: "improve", score: 1, metricDelta: 1, summary: "pass" },
        judgePlugin: "judge",
        judgeVersion: "1.0.0",
      },
    },
    {
      seq: 14,
      now: 1_090,
      event: {
        type: "attempt.promoted",
        runId: "r-hist",
        attemptId: "a1",
        commitRef: "sha-a1",
        metricDelta: 1,
        actor: OWNER,
      },
    },
    // Historical audit_hold opened on an already-promoted attempt (noop under stricter P1 guard).
    {
      seq: 15,
      now: 1_100,
      event: {
        type: "need.opened",
        needId: "need:r-hist:audit_hold:15",
        runId: "r-hist",
        kind: "audit_hold",
        scope: { attemptId: "a1" },
        summary: "legacy late hold",
      },
    },
  ];
  const replayed = replay(createInitialState(), entries);
  assert.equal(
    replayed.seq,
    15,
    "replay must advance seq to highest persisted seq even after no-ops/gaps",
  );
  assert.equal(
    replayed.runs["r-hist"]?.championAttemptId,
    "a1",
    "legacy persisted promotion must be preserved",
  );
  assert.equal(replayed.needs["need:r-hist:infra_paused:6"]?.status, "resolved");

  // 2. Stricter breaker evolution (e.g. P3 stagnation detection on research.round_recorded) MUST NOT synthesize
  // a phantom need.opened during persisted replay and skip the real persisted event at seq+1.
  const resEntries: ReplayEntry[] = [
    {
      seq: 1,
      now: 2_000,
      event: {
        type: "run.created",
        runId: "r-res",
        campaignId: "c-res",
        mode: "research",
        config: baseConfig({ mode: "research", oscillationRounds: 3 }),
      },
    },
    {
      seq: 2,
      now: 2_010,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "inconclusive",
        certainty: "low",
        summary: "r1",
      },
    },
    {
      seq: 3,
      now: 2_020,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "inconclusive",
        certainty: "low",
        summary: "r2",
      },
    },
    // Written by an older release that did NOT emit synthetic research_oscillation on flat stagnation.
    {
      seq: 4,
      now: 2_030,
      event: {
        type: "research.round_recorded",
        runId: "r-res",
        hypothesisId: "h1",
        decision: "inconclusive",
        certainty: "low",
        summary: "r3",
      },
    },
    // Real persisted event at seq=5 MUST NOT be skipped!
    {
      seq: 5,
      now: 2_040,
      event: {
        type: "run.status_changed",
        runId: "r-res",
        status: "paused",
        reason: "operator_pause_after_round_3",
        actor: OWNER,
      },
    },
  ];
  const replayedRes = replay(createInitialState(), resEntries);
  assert.equal(replayedRes.seq, 5);
  assert.equal(
    replayedRes.runs["r-res"]?.status,
    "paused",
    "real persisted event at seq+1 must not be skipped by newly-added synthetic breaker needs",
  );
  assert.deepEqual(
    Object.keys(replayedRes.needs),
    [],
    "persisted replay must not fabricate unpersisted synthetic needs",
  );
});

test("Wave B replay-safe runnerVersion plumbing across enrolled, wall_checked, version_updated, and heartbeat", () => {
  assert.equal(DOMAIN_EVENT_TYPES.includes("machine.version_updated"), true);
  assert.equal(
    (EPHEMERAL_EVENT_TYPES as readonly string[]).includes("machine.version_updated"),
    false,
  );
  const verEv: DomainEvent = {
    type: "machine.version_updated",
    machineId: "m-ver",
    runnerVersion: "1.0.1",
  };
  assert.equal(isPersistedEvent(verEv), true);
  assert.equal(isEphemeralEvent(verEv), false);
  assert.equal(eventToSubject(verEv), "t.machine.m-ver.ev.machine_version_updated");

  const persisted: ReplayEntry[] = [];
  let s = createInitialState();
  const applyTrack = (event: DomainEvent, now: number) => {
    const res = step(s, event, now);
    s = res.state;
    const pg = res.effects.find((ef) => ef.kind === "persist_pg");
    if (pg) {
      for (const st of pg.events) {
        persisted.push({ seq: st.seq, now: st.at, event: st.event });
      }
    }
    return res;
  };

  // 1. Enroll with initial runnerVersion
  applyTrack(
    {
      type: "machine.enrolled",
      machineId: "m-ver",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      runnerVersion: "1.0.0-alpha.0",
    },
    1000,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.0-alpha.0");

  // 2. wall_checked without runnerVersion preserves existing version
  applyTrack(
    {
      type: "machine.wall_checked",
      machineId: "m-ver",
      passed: true,
      proofDigest: "sha256:wall-1",
    },
    1010,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.0-alpha.0");

  // 3. wall_checked WITH newer runnerVersion updates persisted state
  applyTrack(
    {
      type: "machine.wall_checked",
      machineId: "m-ver",
      passed: true,
      proofDigest: "sha256:wall-2",
      runnerVersion: "1.0.0-alpha.1",
    },
    1020,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.0-alpha.1");

  // 4. Live ephemeral heartbeat updates in-memory runnerVersion without emitting persist_pg
  const hbRes = applyTrack(
    {
      type: "machine.heartbeat",
      machineId: "m-ver",
      devices: [],
      activeJobs: [],
      runnerVersion: "1.0.0",
    },
    1030,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.0");
  assert.equal(
    hbRes.effects.some((ef) => ef.kind === "persist_pg"),
    false,
    "machine.heartbeat must remain ephemeral",
  );

  // 5. Heartbeat omitting runnerVersion (legacy runner) preserves existing version
  applyTrack(
    {
      type: "machine.heartbeat",
      machineId: "m-ver",
      devices: [],
      activeJobs: [],
    },
    1040,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.0");

  // 6. Control-dispatched machine.version_updated persists cleanly and is idempotent on same version
  // First simulate a Control restart replay (dropping ephemeral heartbeats): version reverts to 1.0.0-alpha.1
  const replayedBeforeVersionEv = replay(createInitialState(), persisted);
  assert.equal(replayedBeforeVersionEv.machines["m-ver"]?.runnerVersion, "1.0.0-alpha.1");

  // Now persist machine.version_updated -> 1.0.1
  const verRes = applyTrack(
    {
      type: "machine.version_updated",
      machineId: "m-ver",
      runnerVersion: " 1.0.1 ",
    },
    1050,
  );
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.1");
  assert.equal(
    verRes.effects.some((ef) => ef.kind === "persist_pg"),
    true,
    "machine.version_updated must emit persist_pg",
  );

  // Duplicate machine.version_updated with unchanged version is a clean noop (no redundant DB write)
  const dupRes = applyTrack(
    {
      type: "machine.version_updated",
      machineId: "m-ver",
      runnerVersion: "1.0.1",
    },
    1060,
  );
  assert.deepEqual(dupRes.effects, []);

  // Blank or oversized (> 64 chars) runnerVersion is rejected as noop
  const blankRes = applyTrack(
    { type: "machine.version_updated", machineId: "m-ver", runnerVersion: "   " },
    1065,
  );
  assert.deepEqual(blankRes.effects, []);
  const hugeRes = applyTrack(
    { type: "machine.version_updated", machineId: "m-ver", runnerVersion: "1".repeat(65) },
    1066,
  );
  assert.deepEqual(hugeRes.effects, []);
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.1");

  // Simulated Control restart replay over persisted events ONLY retains 1.0.1!
  const replayedAfterRestart = replay(createInitialState(), persisted);
  assert.equal(replayedAfterRestart.machines["m-ver"]?.runnerVersion, "1.0.1");
  assert.equal(replayedAfterRestart.seq, s.seq);

  // Retired machine ignores machine.version_updated
  applyTrack({ type: "machine.status_changed", machineId: "m-ver", status: "retired" }, 1070);
  const retiredRes = applyTrack(
    { type: "machine.version_updated", machineId: "m-ver", runnerVersion: "2.0.0" },
    1080,
  );
  assert.deepEqual(retiredRes.effects, []);
  assert.equal(s.machines["m-ver"]?.runnerVersion, "1.0.1");

  // Unknown machine ignores machine.version_updated
  const unknownRes = applyTrack(
    { type: "machine.version_updated", machineId: "m-missing", runnerVersion: "1.0.0" },
    1090,
  );
  assert.deepEqual(unknownRes.effects, []);
});

test("run.archived_changed archives and unarchives active or closed runs idempotently without changing run status", () => {
  const actor = { principalId: "owner-1", principalKind: "owner_session" as const };
  let s = createInitialState();
  s = step(
    s,
    {
      type: "run.created",
      runId: "r-arch",
      campaignId: "cmp-arch",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      actor,
    },
    1_000,
  ).state;

  // Archive an active run: sets archivedAt without mutating status
  const r1 = step(
    s,
    { type: "run.archived_changed", runId: "r-arch", archived: true, actor },
    2_000,
  );
  s = r1.state;
  assert.equal(s.runs["r-arch"]?.archivedAt, 2_000);
  assert.equal(s.runs["r-arch"]?.status, "running");
  assert.ok(
    r1.effects.some(
      (ef) => ef.kind === "persist_pg" && ef.projections.some((p) => p.table === "runs"),
    ),
  );

  // Repeating archive is idempotent noop (preserves original archivedAt)
  const r2 = step(
    s,
    { type: "run.archived_changed", runId: "r-arch", archived: true, actor },
    3_000,
  );
  assert.equal(r2.state, s);
  assert.equal(r2.effects.length, 0);
  assert.equal(s.runs["r-arch"]?.archivedAt, 2_000);

  // Unarchive clears archivedAt cleanly
  const r3 = step(
    s,
    { type: "run.archived_changed", runId: "r-arch", archived: false, actor },
    4_000,
  );
  s = r3.state;
  assert.equal(s.runs["r-arch"]?.archivedAt, undefined);
  assert.equal(s.runs["r-arch"]?.status, "running");

  // Repeating unarchive is idempotent noop
  const r4 = step(
    s,
    { type: "run.archived_changed", runId: "r-arch", archived: false, actor },
    5_000,
  );
  assert.equal(r4.state, s);
  assert.equal(r4.effects.length, 0);

  // Archiving a closed run works and preserves status === "closed"
  s = step(
    s,
    { type: "run.status_changed", runId: "r-arch", status: "closed", reason: "done", actor },
    6_000,
  ).state;
  const r5 = step(
    s,
    { type: "run.archived_changed", runId: "r-arch", archived: true, actor },
    7_000,
  );
  s = r5.state;
  assert.equal(s.runs["r-arch"]?.status, "closed");
  assert.equal(s.runs["r-arch"]?.archivedAt, 7_000);

  // Unknown runId is a pure noop
  const rMissing = step(
    s,
    { type: "run.archived_changed", runId: "r-unknown", archived: true, actor },
    8_000,
  );
  assert.equal(rMissing.state, s);
  assert.equal(rMissing.effects.length, 0);
});

test("machine.deleted removes retired machines with zero active jobs, emits deleteOp, preserves historical jobs, and replays deterministically", () => {
  assert.equal(DOMAIN_EVENT_TYPES.includes("machine.deleted"), true);
  assert.equal((EPHEMERAL_EVENT_TYPES as readonly string[]).includes("machine.deleted"), false);
  assert.equal(
    eventToSubject({ type: "machine.deleted", machineId: "m-del", reason: "done", actor: OWNER }),
    "t.machine.m-del.ev.machine_deleted",
  );

  const history: ReplayEntry[] = [];
  let s = createInitialState();
  const applyTrack = (event: DomainEvent, now: number) => {
    const res = step(s, event, now);
    if (res.effects.some((ef) => ef.kind === "persist_pg")) {
      history.push({ seq: res.state.seq, event, now });
    }
    s = res.state;
    return res;
  };

  // Enroll m-del + create a run and dispatch a job
  applyTrack(
    {
      type: "run.created",
      runId: "r-del",
      campaignId: "c-del",
      mode: "goal",
      config: baseConfig({ mode: "goal" }),
    },
    1_000,
  );
  applyTrack(
    {
      type: "machine.enrolled",
      machineId: "m-del",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU 0", capabilities: ["cpu"] }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_010,
  );
  applyTrack(
    {
      type: "machine.wall_checked",
      machineId: "m-del",
      passed: true,
      proofDigest: "sha256:del-ok",
    },
    1_020,
  );

  // Unknown or non-retired (online, draining, offline) machines MUST no-op on machine.deleted
  for (const target of ["m-missing", "m-del"] as const) {
    const noDel = step(s, { type: "machine.deleted", machineId: target, actor: OWNER }, 1_025);
    assert.equal(noDel.state, s);
    assert.equal(noDel.effects.length, 0);
  }
  for (const status of ["draining", "offline", "online"] as const) {
    applyTrack({ type: "machine.status_changed", machineId: "m-del", status }, 1_030);
    const noDel = step(s, { type: "machine.deleted", machineId: "m-del", actor: OWNER }, 1_031);
    assert.equal(noDel.state, s);
    assert.equal(noDel.effects.length, 0);
  }

  // Dispatch a job + submit attempt referencing m-del
  applyTrack(
    {
      type: "attempt.submitted",
      runId: "r-del",
      attemptId: "att-del-1",
      laneId: "lane-1",
      commitRef: "abc1234",
      summary: "candidate",
    },
    1_040,
  );
  applyTrack(
    {
      type: "job.dispatched",
      jobId: "j-del-1",
      runId: "r-del",
      attemptId: "att-del-1",
      laneId: "lane-1",
      machineId: "m-del",
      deviceIds: ["cpu0"],
      kind: "measure",
      deadlineAt: 5_000,
    },
    1_050,
  );

  // Retiring moves j-del-1 to cancelling; machine.deleted MUST still refuse while non-finished job exists
  applyTrack({ type: "machine.status_changed", machineId: "m-del", status: "retired" }, 1_060);
  assert.equal(s.machines["m-del"]?.status, "retired");
  assert.equal(s.jobs["j-del-1"]?.status, "cancelling");
  const blockedActive = step(
    s,
    { type: "machine.deleted", machineId: "m-del", actor: OWNER },
    1_070,
  );
  assert.equal(blockedActive.state, s);
  assert.equal(blockedActive.effects.length, 0);
  assert.ok(s.machines["m-del"]);

  // Finish the job -> now retired machine has 0 active jobs and deletes cleanly
  applyTrack(
    {
      type: "job.finished",
      jobId: "j-del-1",
      runId: "r-del",
      machineId: "m-del",
      outcome: "cancelled",
      error: "machine_retired",
    },
    1_080,
  );
  const delRes = applyTrack(
    { type: "machine.deleted", machineId: "m-del", reason: "decommissioned", actor: OWNER },
    1_090,
  );
  assert.equal(s.machines["m-del"], undefined);
  assert.equal(s.jobs["j-del-1"]?.machineId, "m-del", "historical job must remain intact");
  assert.equal(s.jobs["j-del-1"]?.status, "finished");
  assert.equal(
    s.attempts["att-del-1"]?.attemptId,
    "att-del-1",
    "historical attempt must remain intact",
  );
  const pgEff = delRes.effects.find((ef) => ef.kind === "persist_pg");
  assert.ok(pgEff && pgEff.kind === "persist_pg");
  assert.ok(
    pgEff.projections.some((p) => p.table === "machines" && p.op === "delete" && p.id === "m-del"),
    "diffProjections must emit deleteOp('machines', 'm-del')",
  );

  // Subsequent events for the deleted machine are safe no-ops
  for (const stale of [
    { type: "machine.deleted", machineId: "m-del", actor: OWNER } as DomainEvent,
    { type: "machine.status_changed", machineId: "m-del", status: "online" } as DomainEvent,
    { type: "machine.heartbeat", machineId: "m-del", devices: [], activeJobs: [] } as DomainEvent,
    { type: "machine.version_updated", machineId: "m-del", runnerVersion: "9.9.9" } as DomainEvent,
  ]) {
    const staleRes = step(s, stale, 1_100);
    assert.equal(staleRes.state, s);
    assert.equal(staleRes.effects.length, 0);
  }

  // Full event replay produces identical state (machine absent, historical jobs/attempts preserved)
  const replayed = replay(createInitialState(), history);
  assert.deepEqual(replayed, s);
});
