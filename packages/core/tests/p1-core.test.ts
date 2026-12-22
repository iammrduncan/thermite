import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  type ActionHandler,
  actionToJsonSchema,
  CORE_ACTIONS,
  type CoreActionHandlers,
  type CoreActionName,
  createDoorExecutor,
  GoalProgressSchema,
  getCoreAction,
  isValidBuildCacheMountPath,
  isValidHiddenMountAt,
  MAX_KB_UPLOAD_BODY_BYTES,
} from "../src/api/index.ts";
import { THERMITE_HEADERS } from "../src/bus/index.ts";
import {
  applyCampaignManifestPatch,
  classifyCampaignDiff,
  DEFAULT_GLOBAL_TRIGGER_PATHS,
  extractCommandPathHints,
  manifestToRunConfig,
  matchSafeGlob,
  parseCampaignYaml,
  patchCampaignYamlTopLevel,
  renderCampaignYaml,
  selectGoalsForAttempt,
} from "../src/campaign/index.ts";
import { isThermiteError } from "../src/errors.ts";
import {
  ATTEMPT_LOG_PREFIX,
  DEFAULT_KIND_AUTHORITY,
  fuseMixedRrf,
  isAttemptLogPath,
  listAncestorPaths,
  MAX_KB_PATH_LEN,
  normalizeKbPath,
  parentKbPath,
  parseKbQuery,
  validateKbPath,
} from "../src/kb/index.ts";
import {
  clampWorkerIdeaPriority,
  computeIdeaDedupeKey,
  createInitialState,
  DEFAULT_TEACHER_INTERVAL_MS,
  DEFAULT_TEACHER_LEASE_MS,
  type DomainEvent,
  diffProjections,
  type Effect,
  type ExecutionRole,
  MAX_IDEA_RELEASE_RETRIES,
  MAX_TERMINAL_IDEAS_PER_RUN,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  selectActiveDirectives,
  selectNextIdea,
  stripLegacyRunConfig,
  stripLegacyRunModelConfig,
  stripLegacyRunModelConfigPatch,
} from "../src/machine/index.ts";
import {
  type HarnessSessionSpec,
  isSafeBuildCacheVolumeName,
  type KbCompiledQuery,
  type KbExtractMeta,
  type KbScopeFilter,
  SAFE_BUILD_CACHE_VOLUME_RE,
  type WallCacheMount,
  type ZoneSpec,
} from "../src/plugin/index.ts";
import {
  type ActorRef,
  CORE_CAPABILITIES,
  CORE_CAPABILITY_PREFIXES,
  createGrantFromProfile,
  evaluatePolicy,
} from "../src/policy/index.ts";

const OWNER: ActorRef = { principalId: "owner-1", principalKind: "owner_session" };
const NOW = Date.parse("2026-12-07T10:00:00Z");

function baseConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

function setupRun(opts?: { runId?: string; config?: Partial<RunConfig>; now?: number }) {
  const runId = opts?.runId ?? "run-1";
  const t = opts?.now ?? 1_000;
  let s = createInitialState();
  s = reduce(
    s,
    {
      type: "run.created",
      runId,
      campaignId: "camp-1",
      mode: opts?.config?.mode ?? "goal",
      config: baseConfig(opts?.config),
    },
    t,
  ).state;
  s = reduce(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU 0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    t + 10,
  ).state;
  s = reduce(
    s,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: true,
      proofDigest: "sha256:wall-ok",
    },
    t + 20,
  ).state;
  return s;
}

describe("P1.1 Additive Plugin Seams, Build Cache Volume Contract & Job Types (REQ-093..096)", () => {
  it("keeps plugin-breaks.json strictly empty ([]) and preserves deprecated harness planner role", () => {
    const breaksPath = join(import.meta.dirname, "..", "src", "plugin", "plugin-breaks.json");
    const parsed = JSON.parse(readFileSync(breaksPath, "utf8")) as {
      version: string;
      breaks: unknown[];
    };
    assert.deepEqual(parsed.breaks, []);

    const deprecatedPlannerSpec: HarnessSessionSpec = {
      sessionId: "sess-compat-1",
      role: "planner",
      laneId: "lane-1",
      model: { id: "claude-sonnet-4-5" },
      provider: { id: "p-anth", authKind: "api_key", apiShape: "anthropic_messages" },
      instructions: "compat check",
      credentials: async () => ({ apiKey: "sk-placeholder" }),
      workspaceDir: "/workspace",
      tools: [],
    };
    assert.equal(deprecatedPlannerSpec.role, "planner");
  });

  it("validates SAFE_BUILD_CACHE_VOLUME_RE distinctly from ML artifact volumes (thermite-art-*)", () => {
    assert.equal(SAFE_BUILD_CACHE_VOLUME_RE.test("thermite-bcache-run1-e1-lane1"), true);
    assert.equal(isSafeBuildCacheVolumeName("thermite-bcache-run1-e1-lane1"), true);
    assert.equal(isSafeBuildCacheVolumeName("thermite-bcache-a.b_c-0"), true);
    assert.equal(isSafeBuildCacheVolumeName(`thermite-bcache-${"a".repeat(112)}`), true);

    for (const bad of [
      "thermite-art-model-weights",
      "thermite-bcache-",
      "thermite-bcache-UPPER",
      "thermite-bcache-a..b",
      "thermite-bcache-a/b",
      "thermite-bcache-a b",
      `thermite-bcache-${"a".repeat(113)}`,
      "bcache-run1",
      "",
    ]) {
      assert.equal(isSafeBuildCacheVolumeName(bad), false, `must reject "${bad}"`);
    }

    const mount: WallCacheMount = {
      volumeName: "thermite-bcache-run1-e1-lane1",
      mountPath: "/cache/cargo",
      readOnly: false,
      labels: { "thermite.run_id": "run-1" },
    };
    const zoneSpec: ZoneSpec = {
      runId: "run-1",
      laneId: "lane-1",
      workspaceDir: "/tmp/ws",
      scratchDir: "/tmp/scratch",
      cacheMounts: [mount],
      limits: { memoryMb: 4096, diskMb: 2048 },
    };
    assert.equal(zoneSpec.cacheMounts?.length, 1);

    const roles: readonly ExecutionRole[] = [
      "judge",
      "worker_preview",
      "baseline",
      "clean_room",
      "prepare",
    ];
    assert.equal(roles.length, 5);

    const kbQuery: KbCompiledQuery = {
      raw: "path:lessons/ scope:general",
      terms: [],
      phrases: [],
      excluded: [],
      filters: {
        pathPrefixes: ["lessons/"],
        scopes: ["general"],
        collections: ["col-1"],
      },
    };
    const kbFilter: KbScopeFilter = {
      collectionIds: ["col-1"],
      pathPrefix: "lessons/",
      excludeWorkerSlots: true,
    };
    const extractMeta: KbExtractMeta = { mime: "application/pdf", filename: "paper.pdf" };
    assert.equal(kbQuery.filters.pathPrefixes?.[0], "lessons/");
    assert.equal(kbFilter.excludeWorkerSlots, true);
    assert.equal(extractMeta.filename, "paper.pdf");
  });
});

describe("P1.2 Priority Idea Queue, diffProjections Delete Ops & Replay Parity (REQ-094)", () => {
  it("derives mode-isolated dedupe keys without crypto and enforces worker priority clamps", () => {
    const k1 = computeIdeaDedupeKey("goal", "  Unroll  Inner-Loop! ", {
      mode: "goal",
      targetGoalIds: ["g2", "g1", "g2"],
    });
    const k2 = computeIdeaDedupeKey("goal", "unroll inner-loop", {
      mode: "goal",
      targetGoalIds: ["g1", "g2"],
    });
    assert.equal(k1, k2);
    assert.notEqual(
      k1,
      computeIdeaDedupeKey("goal", "unroll inner-loop", {
        mode: "goal",
        targetGoalIds: ["g3"],
      }),
    );
    assert.notEqual(
      computeIdeaDedupeKey("research", "Test cache", {
        mode: "research",
        questionId: "q1",
        hypothesisId: "h1",
      }),
      computeIdeaDedupeKey("research", "Test cache", {
        mode: "research",
        questionId: "q2",
        hypothesisId: "h1",
      }),
    );

    assert.equal(clampWorkerIdeaPriority("urgent", false), "normal");
    assert.equal(clampWorkerIdeaPriority("urgent", true), "high");
    assert.equal(clampWorkerIdeaPriority("high", false), "normal");
    assert.equal(clampWorkerIdeaPriority("high", true), "high");
    assert.equal(clampWorkerIdeaPriority("low", false), "low");
  });

  it("handles dedupe, idempotent endorsement, worker urgent clamp, filesHint anti-collision, lease expiry, retries -> stalled, and replay parity", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();

    const apply = (event: DomainEvent, now: number): readonly Effect[] => {
      const res = reduce(s, event, now);
      s = res.state;
      for (const ef of res.effects) {
        if (ef.kind === "persist_pg") {
          for (const stored of ef.events) {
            log.push({ event: stored.event, now: stored.at });
          }
        }
      }
      return res.effects;
    };

    apply(
      {
        type: "run.created",
        runId: "run-1",
        campaignId: "camp-1",
        mode: "goal",
        config: baseConfig({ ideaLeaseMs: 10_000 }),
      },
      1_000,
    );

    // Worker enqueueing "urgent" clamps to "high"
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-1",
        title: "Optimize matrix kernel",
        priority: "urgent",
        score: 50,
        payload: { mode: "goal", targetGoalIds: ["g1"], filesHint: ["src/kernel.c"] },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      },
      1_100,
    );
    assert.equal(s.ideas["idea-1"]?.priority, "high");
    assert.deepEqual(s.ideas["idea-1"]?.endorsedBy, ["worker:lane-1"]);

    // Exact ideaId re-enqueue is an idempotent no-op
    const dupIdEffects = apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-1",
        title: "Optimize matrix kernel",
        priority: "urgent",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
      1_110,
    );
    assert.deepEqual(dupIdEffects, []);

    // Same producer + same/lower priority dedupe is a no-op
    const dupEndorserEffects = apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        title: "  optimize matrix kernel!! ",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      },
      1_120,
    );
    assert.deepEqual(dupEndorserEffects, []);

    // Owner endorsing same dedupeKey raises priority to "urgent", bumps score, adds unique endorser
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        title: "Optimize matrix kernel",
        priority: "urgent",
        score: 90,
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
      1_130,
    );
    assert.equal(s.ideas["idea-1"]?.priority, "urgent");
    assert.equal(s.ideas["idea-1"]?.score, 90);
    assert.equal(s.ideas["idea-1"]?.endorsements, 2);
    assert.deepEqual(s.ideas["idea-1"]?.endorsedBy, ["worker:lane-1", "owner:owner-1"]);

    // Enqueue two more ideas to test filesHint anti-collision penalty:
    // idea-2 touches src/kernel.c (same file as claimed idea-1) at "high"
    // idea-3 touches src/parser.c (disjoint) at "normal"
    // idea-4 touches src/lexer.c (disjoint) at "high"
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-2",
        title: "Touch same kernel file",
        priority: "high",
        payload: { mode: "goal", filesHint: ["src/kernel.c"] },
        provenance: { producerKind: "teacher", producerId: "t-1" },
      },
      1_140,
    );
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-3",
        title: "Refactor parser",
        priority: "normal",
        payload: { mode: "goal", filesHint: ["src/parser.c"] },
        provenance: { producerKind: "teacher", producerId: "t-1" },
      },
      1_150,
    );
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-4",
        title: "Speed up lexer",
        priority: "high",
        payload: { mode: "goal", filesHint: ["src/lexer.c"] },
        provenance: { producerKind: "teacher", producerId: "t-1" },
      },
      1_160,
    );

    // Lane-1 claims top idea -> idea-1 (urgent)
    apply({ type: "idea.claimed", runId: "run-1", laneId: "lane-1" }, 1_200);
    assert.equal(s.ideas["idea-1"]?.status, "claimed");
    assert.equal(s.ideas["idea-1"]?.claimedByLaneId, "lane-1");
    const claimToken1 = s.ideas["idea-1"]?.claimToken;
    assert.ok(typeof claimToken1 === "number");

    // Lane-2 selection: idea-2 collides with lane-1's src/kernel.c (-1 tier -> effective normal),
    // so disjoint high idea-4 MUST be selected first!
    assert.equal(selectNextIdea(s, "run-1", "lane-2", 1_210)?.ideaId, "idea-4");

    // Stale claimToken on idea.renewed is rejected (no-op); valid claimToken extends lease
    const staleRenew = apply(
      {
        type: "idea.renewed",
        runId: "run-1",
        ideaId: "idea-1",
        laneId: "lane-1",
        claimToken: claimToken1 + 999,
        leaseMs: 10_000,
      },
      2_000,
    );
    assert.deepEqual(staleRenew, []);
    apply(
      {
        type: "idea.renewed",
        runId: "run-1",
        ideaId: "idea-1",
        laneId: "lane-1",
        claimToken: claimToken1,
        leaseMs: 10_000,
      },
      2_000,
    );
    assert.equal(s.ideas["idea-1"]?.leaseUntil, 12_000);

    // Active submitted attempt linked to (idea-1, claimToken1) prevents clock.tick lease expiry!
    apply(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "implement idea-1",
        ideaId: "idea-1",
        ideaClaimToken: claimToken1,
        targetGoalIds: ["g1"],
      },
      3_000,
    );
    const tickWhileActive = apply({ type: "clock.tick", now: 20_000 }, 20_000);
    assert.equal(s.ideas["idea-1"]?.status, "claimed");
    assert.equal(
      tickWhileActive.some((ef) => ef.kind === "persist_pg"),
      false,
    );

    // Judging att-1 automatically emits persisted idea.completed!
    apply(
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-1",
        verdict: { outcome: "pass" },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      21_000,
    );
    assert.equal(s.ideas["idea-1"]?.status, "completed");
    assert.equal(s.ideas["idea-1"]?.completedAttemptId, "att-1");

    // Dedupe does NOT merge against completed ideas — re-enqueueing same title creates a fresh idea
    apply(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-1-followup",
        title: "Optimize matrix kernel",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
      21_100,
    );
    assert.equal(s.ideas["idea-1-followup"]?.status, "queued");

    // Lease expiry with NO active attempt/preview emits persisted synthetic idea.released via tickStored,
    // infra release does not increment releaseRetries, and 3 non-infra releases -> "stalled"
    apply({ type: "idea.claimed", runId: "run-1", ideaId: "idea-2", laneId: "lane-2" }, 22_000);
    // Infra release keeps releaseRetries = 0
    apply(
      {
        type: "idea.released",
        runId: "run-1",
        ideaId: "idea-2",
        reason: "runner_restarted",
        infra: true,
      },
      22_500,
    );
    assert.equal(s.ideas["idea-2"]?.status, "queued");
    assert.equal(s.ideas["idea-2"]?.releaseRetries, 0);

    // 3 lease expirations via clock.tick -> hits MAX_IDEA_RELEASE_RETRIES (3) -> "stalled"
    let tickTime = 23_000;
    for (let retry = 1; retry <= MAX_IDEA_RELEASE_RETRIES; retry += 1) {
      apply({ type: "idea.claimed", runId: "run-1", ideaId: "idea-2", laneId: "lane-2" }, tickTime);
      tickTime += 15_000;
      const tickEffs = apply({ type: "clock.tick", now: tickTime }, tickTime);
      assert.equal(
        tickEffs.some((ef) => ef.kind === "persist_pg"),
        true,
        `retry ${retry} expiry must emit persist_pg`,
      );
      assert.equal(s.ideas["idea-2"]?.releaseRetries, retry);
      assert.equal(
        s.ideas["idea-2"]?.status,
        retry < MAX_IDEA_RELEASE_RETRIES ? "queued" : "stalled",
      );
      tickTime += 1_000;
    }

    // Dismiss with supersededByIdeaId -> status "superseded"
    apply(
      {
        type: "idea.dismissed",
        runId: "run-1",
        ideaId: "idea-3",
        reason: "replaced by idea-4",
        supersededByIdeaId: "idea-4",
        actor: OWNER,
      },
      tickTime + 100,
    );
    assert.equal(s.ideas["idea-3"]?.status, "superseded");

    // Live-vs-replay parity check: replaying every persisted event reproduces byte-identical state!
    const replayed = replay(createInitialState(), log);
    assert.equal(JSON.stringify(replayed), JSON.stringify(s));
  });

  it("upgrades diffProjections with reference fast-path and op:'delete', prunes terminal ideas past 200, and purges on runs.close", () => {
    let s = setupRun({ runId: "run-prune", now: 1_000 });
    // Also create a second run whose ideas must stay untouched on run-prune close
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "run-keep",
        campaignId: "camp-1",
        mode: "goal",
        config: baseConfig(),
      },
      1_050,
    ).state;
    s = reduce(
      s,
      {
        type: "idea.enqueued",
        runId: "run-keep",
        ideaId: "keep-idea-1",
        title: "Other run idea",
        priority: "normal",
        payload: { mode: "goal" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
      },
      1_060,
    ).state;

    // Reference fast-path: identical state produces zero diffs
    assert.deepEqual(diffProjections(s, s), []);

    // Enqueue + dismiss 205 ideas on run-prune -> rolling terminal cap prunes oldest 5 with op:'delete'
    let deletedFromCap = 0;
    let t = 2_000;
    for (let i = 1; i <= MAX_TERMINAL_IDEAS_PER_RUN + 5; i += 1) {
      const ideaId = `p-idea-${String(i).padStart(3, "0")}`;
      s = reduce(
        s,
        {
          type: "idea.enqueued",
          runId: "run-prune",
          ideaId,
          title: `Idea number ${i}`,
          priority: "low",
          payload: { mode: "goal" },
          provenance: { producerKind: "owner", producerId: "owner-1" },
        },
        t,
      ).state;
      const dis = reduce(
        s,
        {
          type: "idea.dismissed",
          runId: "run-prune",
          ideaId,
          reason: "done",
        },
        t + 1,
      );
      const pg = dis.effects.find((ef) => ef.kind === "persist_pg");
      if (pg) {
        deletedFromCap += pg.projections.filter(
          (p) => p.table === "ideas" && p.op === "delete" && p.data === null,
        ).length;
      }
      s = dis.state;
      t += 10;
    }
    assert.equal(deletedFromCap, 5);
    const remainingPruneIdeas = Object.values(s.ideas).filter((x) => x.runId === "run-prune");
    assert.equal(remainingPruneIdeas.length, MAX_TERMINAL_IDEAS_PER_RUN);
    assert.equal(s.ideas["p-idea-001"], undefined);
    assert.ok(s.ideas[`p-idea-${MAX_TERMINAL_IDEAS_PER_RUN + 5}`]);

    // Closing run-prune purges all remaining run-prune ideas with op:'delete' while keeping run-keep's idea
    const closed = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "run-prune",
        status: "closed",
        reason: "finished",
        actor: OWNER,
      },
      t + 100,
    );
    const closePg = closed.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(closePg);
    const closeDeletes = closePg.projections.filter(
      (p) => p.table === "ideas" && p.op === "delete" && p.data === null,
    );
    assert.equal(closeDeletes.length, MAX_TERMINAL_IDEAS_PER_RUN);
    assert.equal(
      Object.values(closed.state.ideas).filter((x) => x.runId === "run-prune").length,
      0,
    );
    assert.ok(closed.state.ideas["keep-idea-1"]);
  });
});

describe("P1.3 Periodic Bounded Teacher, Frontier Pinning, Directives & worker_preview Isolation (REQ-094, REQ-095)", () => {
  it("enforces periodic Teacher cadence, non-overlapping teacherRun lease, clock timeout, and status/completion clears", () => {
    assert.equal(DEFAULT_TEACHER_INTERVAL_MS, 3_600_000);
    assert.equal(DEFAULT_TEACHER_LEASE_MS, 300_000);

    let s = setupRun({
      config: { teacherIntervalMs: 60_000, teacherLeaseMs: 20_000, advisorCooldownMs: 5_000 },
      now: 1_000,
    });

    // Before interval elapses -> no teacher trigger
    const tEarly = reduce(s, { type: "clock.tick", now: 50_000 }, 50_000);
    assert.equal(tEarly.state.runs["run-1"]?.teacherRun, undefined);
    assert.equal(
      tEarly.effects.some((ef) => ef.kind === "trigger_advisor"),
      false,
    );

    // After teacherIntervalMs (1_000 + 60_000 = 61_000) -> emits persisted teacher.triggered + trigger_advisor
    const tPeriodic = reduce(s, { type: "clock.tick", now: 61_000 }, 61_000);
    s = tPeriodic.state;
    assert.ok(s.runs["run-1"]?.teacherRun);
    assert.equal(s.runs["run-1"]?.teacherRun?.reason, "periodic");
    assert.equal(s.runs["run-1"]?.teacherRun?.leaseUntil, 81_000);
    assert.equal(
      tPeriodic.effects.some((ef) => ef.kind === "trigger_advisor" && ef.role === "teacher"),
      true,
    );
    const pgTrig = tPeriodic.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(pgTrig?.events.some((ev) => ev.event.type === "teacher.triggered"));

    // Overlapping periodic tick before lease expires does NOT trigger a second teacher
    const tOverlap = reduce(s, { type: "clock.tick", now: 70_000 }, 70_000);
    assert.equal(
      tOverlap.effects.some((ef) => ef.kind === "trigger_advisor"),
      false,
    );

    // Lease timeout at 81_000 emits persisted teacher.timed_out and clears teacherRun
    const tTimeout = reduce(s, { type: "clock.tick", now: 81_000 }, 81_000);
    s = tTimeout.state;
    assert.equal(s.runs["run-1"]?.teacherRun, undefined);
    const pgTo = tTimeout.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(pgTo?.events.some((ev) => ev.event.type === "teacher.timed_out"));

    // advisor.failed clears active teacherRun; pausing run also clears active teacherRun
    const t2 = reduce(s, { type: "clock.tick", now: 121_000 }, 121_000);
    s = t2.state;
    assert.ok(s.runs["run-1"]?.teacherRun);
    s = reduce(
      s,
      { type: "advisor.failed", runId: "run-1", role: "teacher", reason: "provider 503" },
      122_000,
    ).state;
    assert.equal(s.runs["run-1"]?.teacherRun, undefined);

    const t3 = reduce(s, { type: "clock.tick", now: 182_000 }, 182_000);
    s = t3.state;
    assert.ok(s.runs["run-1"]?.teacherRun);
    s = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "run-1",
        status: "paused",
        reason: "owner pause",
        actor: OWNER,
      },
      183_000,
    ).state;
    assert.equal(s.runs["run-1"]?.teacherRun, undefined);
  });

  it("gates periodic Teacher when all configured worker lanes are paused or no worker activity happened, prunes ghost lanes on shrink, and clears stale pause directives on worker_blocked resume", () => {
    let s = setupRun({
      config: {
        teacherIntervalMs: 60_000,
        teacherLeaseMs: 20_000,
        advisorCooldownMs: 5_000,
        parallelism: { workerLanes: 2 },
      },
      now: 1_000,
    });

    // Seed lane-1 and lane-2 as active
    s = reduce(
      s,
      { type: "lane.wip_updated", runId: "run-1", laneId: "lane-1", workingPhase: "working" },
      1_500,
    ).state;
    s = reduce(
      s,
      { type: "lane.wip_updated", runId: "run-1", laneId: "lane-2", workingPhase: "idle" },
      1_600,
    ).state;
    assert.ok(s.runs["run-1"]?.lanes["lane-2"]);

    // Shrink workerLanes 2 -> 1: idle ghost lane-2 must be pruned from run.lanes
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-1",
        patch: { parallelism: { workerLanes: 1 } },
        actor: OWNER,
      },
      2_000,
    ).state;
    assert.equal(
      s.runs["run-1"]?.lanes["lane-2"],
      undefined,
      "shrinking workerLanes 2 -> 1 must prune idle ghost lane-2",
    );

    // Pause lane-1 via worker_blocked need + add both owner and stale teacher directives
    s = reduce(
      s,
      {
        type: "need.opened",
        needId: "need:run-1:worker_blocked:lane-1:10",
        runId: "run-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "short" },
        summary: "No CUDA device detected",
      },
      3_000,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "paused");

    // Inject an owner directive and a stale Teacher "remain paused" directive
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-1",
        directive: {
          id: "owner-dir-1",
          kind: "focus",
          instruction: "Keep owner pin verified",
          sourceRole: "owner",
          createdAt: 3_100,
        },
        actor: OWNER,
      },
      3_100,
    ).state;
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-1",
        role: "teacher",
        directives: [
          {
            id: "t-lane1-pause",
            kind: "focus",
            laneId: "lane-1",
            instruction: "Remain paused awaiting resolution of need:run-1:worker_blocked:lane-1:10",
            sourceRole: "teacher",
            createdAt: 3_200,
          },
          {
            id: "t-global-need",
            kind: "constraint",
            instruction:
              "Wait until need:run-1:worker_blocked:lane-1:10 is resolved before previewing",
            sourceRole: "teacher",
            createdAt: 3_200,
          },
        ],
      },
      3_200,
    ).state;

    // Periodic tick while ALL configured worker lanes (lane-1) are paused -> MUST NOT trigger Teacher
    const tickWhilePaused = reduce(s, { type: "clock.tick", now: 100_000 }, 100_000);
    assert.equal(
      tickWhilePaused.state.runs["run-1"]?.teacherRun,
      undefined,
      "periodic Teacher must not fire when every configured worker lane is paused",
    );
    assert.equal(
      tickWhilePaused.effects.some((ef) => ef.kind === "trigger_advisor"),
      false,
    );

    // Resolving worker_blocked with resume unpauses lane-1 AND prunes stale Teacher pause directives (keeping owner directive)
    s = reduce(
      tickWhilePaused.state,
      {
        type: "need.resolved",
        needId: "need:run-1:worker_blocked:lane-1:10",
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      105_000,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    const remainingIds = (s.runs["run-1"]?.activeDirectives ?? []).map((d) => d.id);
    assert.ok(
      remainingIds.includes("owner-dir-1"),
      "owner directives must survive need resolution",
    );
    assert.equal(
      remainingIds.includes("t-lane1-pause"),
      false,
      "stale Teacher directive scoped to resumed lane must be pruned",
    );
    assert.equal(
      remainingIds.includes("t-global-need"),
      false,
      "stale Teacher directive referencing resolved needId must be pruned",
    );

    // With lane-1 active + activity at 105_000 (after teacherLastCompletedAt=3_200), periodic Teacher fires at 170_000
    const tActive = reduce(s, { type: "clock.tick", now: 170_000 }, 170_000);
    s = tActive.state;
    assert.equal(s.runs["run-1"]?.teacherRun?.reason, "periodic");
    s = reduce(
      s,
      { type: "advisor.completed", runId: "run-1", role: "teacher", directives: [] },
      171_000,
    ).state;
    assert.equal(s.runs["run-1"]?.teacherRun, undefined);

    // Another full interval with ZERO new worker activity -> MUST NOT re-fire periodic Teacher
    const tIdle = reduce(s, { type: "clock.tick", now: 240_000 }, 240_000);
    assert.equal(
      tIdle.state.runs["run-1"]?.teacherRun,
      undefined,
      "periodic Teacher must not re-fire on unchanged state with zero worker activity since last completion",
    );
    assert.equal(
      tIdle.effects.some((ef) => ef.kind === "trigger_advisor"),
      false,
    );

    // Once real worker activity happens (wip update), the next interval DOES trigger periodic Teacher again
    s = reduce(
      tIdle.state,
      { type: "lane.wip_updated", runId: "run-1", laneId: "lane-1", workingPhase: "working" },
      245_000,
    ).state;
    const tAfterWork = reduce(s, { type: "clock.tick", now: 310_000 }, 310_000);
    assert.equal(tAfterWork.state.runs["run-1"]?.teacherRun?.reason, "periodic");
  });

  it("includes scrubbed lastPreview.error, failedStepId, and wipSummary in Stage 2 worker_blocked Need evidence when goalStallLimit is opted in", () => {
    let s = setupRun({ config: { mode: "goal", goalStallLimit: 8 }, now: 1_000 });
    s = reduce(
      s,
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-1", goalId: "short" },
      1_050,
    ).state;
    s = reduce(
      s,
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        workingPhase: "working",
        wipSummary:
          "Kernel image gated to min_sm=80; bearer Authorization=Bearer sk-secret-1234567890",
        lastPreview: {
          treeHash: "tree-abc",
          commitRef: "commit-abc",
          targetGoalId: "short",
          outcome: "invalid",
          buildPassed: true,
          checkPassed: true,
          passedGoalIds: [],
          failedGoalIds: ["short"],
          errorHash: "err-empty-img",
          error: "error: empty GPU image (Bearer sk-secret-1234567890)",
          failedStepId: "short",
          at: 1_100,
        },
        noSubmitTurns: 7,
      },
      1_100,
    ).state;

    // 8th turn without verified submission trips Stage 2 worker_blocked Need
    const blocked = reduce(
      s,
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        workingPhase: "working",
        incrementNoSubmitTurns: true,
      },
      1_200,
    );
    const need = Object.values(blocked.state.needs).find(
      (n) => n.runId === "run-1" && n.kind === "worker_blocked" && n.status === "open",
    );
    assert.ok(need, "Stage 2 stagnation must open a worker_blocked Need");
    assert.ok(
      need.blocker?.evidence.includes("[short] error: empty GPU image"),
      `blocker.evidence must include failedStepId and lastPreview.error; got: ${need.blocker?.evidence}`,
    );
    assert.ok(
      need.blocker?.evidence.includes("Kernel image gated to min_sm=80"),
      `blocker.evidence must include wipSummary; got: ${need.blocker?.evidence}`,
    );
    assert.equal(
      need.blocker?.evidence.includes("sk-secret-1234567890"),
      false,
      "blocker.evidence must redact secret-shaped tokens",
    );
  });

  it("isolates worker_preview jobs from Breaker 2 (build_loop), wipStreak, AttemptState, and attempt.aborted", () => {
    let s = setupRun({ config: { identicalBuildLimit: 2 }, now: 1_000 });
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "real candidate",
      },
      1_100,
    ).state;

    // Dispatch & fail 4 identical worker_preview jobs (both by kind and by executionRole)
    let t = 1_200;
    for (let i = 1; i <= 4; i += 1) {
      const jobId = `prev-${i}`;
      s = reduce(
        s,
        {
          type: "job.dispatched",
          jobId,
          runId: "run-1",
          laneId: "lane-1",
          attemptId: "att-1",
          machineId: "m1",
          deviceIds: ["cpu0"],
          kind: i % 2 === 0 ? "build" : "worker_preview",
          executionRole: "worker_preview",
          deadlineAt: t + 10_000,
        },
        t,
      ).state;
      const fin = reduce(
        s,
        {
          type: "job.finished",
          jobId,
          machineId: "m1",
          outcome: i === 4 ? "timeout" : "invalid",
          errorHash: "same-preview-err",
        },
        t + 100,
      );
      s = fin.state;
      const pg = fin.effects.find((ef) => ef.kind === "persist_pg");
      assert.equal(
        pg?.events.some((ev) => ev.event.type === "attempt.aborted"),
        false,
        "worker_preview must never emit attempt.aborted",
      );
      t += 500;
    }

    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.identicalInvalidStreak, 0);
    assert.equal(s.attempts["att-1"]?.status, "submitted");
    assert.equal(Object.keys(s.needs).length, 0);
  });

  it("triggers Teacher rescue on Goal rollback and opens goal_stalled Need when explicit goalStallLimit is reached", () => {
    let s = setupRun({
      config: { mode: "goal", goalWipRepairLimit: 1, goalStallLimit: 2, advisorCooldownMs: 0 },
      now: 1_000,
    });

    // Establish initial frontier with g1 met
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-base",
        commitRef: "sha-base",
        summary: "meet g1",
      },
      1_100,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-base",
        verdict: {
          outcome: "fail",
          details: { stage: "check_ok_partial_goals", passedGoalIds: ["g1"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_200,
    ).state;

    // 2 consecutive no-progress rollbacks (explicit goalStallLimit = 2):
    // 1st rollback triggers teacher rescue; 2nd opens goal_stalled Need
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-stall-1",
        commitRef: "sha-s1",
        summary: "regressed",
      },
      1_300,
    ).state;
    const rb1 = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-stall-1",
        verdict: {
          outcome: "fail",
          details: { stage: "build_fail", passedGoalIds: [] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_400,
    );
    s = rb1.state;
    assert.equal(
      rb1.effects.some(
        (ef) =>
          ef.kind === "trigger_advisor" && ef.role === "teacher" && ef.reason === "goal_stalled",
      ),
      true,
    );
    assert.equal(
      Object.values(s.needs).some((n) => n.kind === "goal_stalled"),
      false,
    );

    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-stall-2",
        commitRef: "sha-s2",
        summary: "still stalled",
      },
      1_500,
    ).state;
    const rb2 = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-stall-2",
        verdict: {
          outcome: "fail",
          details: { stage: "build_fail", passedGoalIds: [] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_600,
    );
    s = rb2.state;
    const stalledNeed = Object.values(s.needs).find((n) => n.kind === "goal_stalled");
    assert.ok(stalledNeed);
    assert.equal(stalledNeed.status, "open");
    assert.deepEqual(stalledNeed.scope, { laneId: "lane-1" });
  });

  it("handles run.frontier_updated (frontierGeneration guard, metGoals reset, lane pin, never goal_achieved) and run.directive_added", () => {
    let s = setupRun({ config: { mode: "goal", goalWipRepairLimit: 2 }, now: 1_000 });

    // Submit & judge att-1 (meets g1) and att-2 (meets g1 + g2)
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "meet g1",
        frontierGeneration: 0,
      },
      1_100,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-1",
        verdict: {
          outcome: "fail",
          details: { stage: "check_ok_partial_goals", passedGoalIds: ["g1"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_200,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-2",
        commitRef: "sha-2",
        summary: "meet g1+g2",
        frontierGeneration: 0,
      },
      1_300,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-2",
        verdict: {
          outcome: "fail",
          details: { stage: "check_ok_partial_goals", passedGoalIds: ["g1", "g2"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_400,
    ).state;
    assert.equal(s.runs["run-1"]?.frontierAttemptId, "att-2");
    assert.deepEqual(s.runs["run-1"]?.frontierMetMask, ["g1", "g2"]);

    const prePinGen = s.runs["run-1"]?.frontierGeneration ?? 0;
    // Pin frontier back to att-1: increments frontierGeneration, sets pinnedBaseAttemptId, resets metGoals to ["g1"], never completes run
    s = reduce(
      s,
      {
        type: "run.frontier_updated",
        runId: "run-1",
        attemptId: "att-1",
        reason: "escape dead end",
        actor: OWNER,
      },
      1_500,
    ).state;
    const pinGen = prePinGen + 1;
    assert.equal(s.runs["run-1"]?.frontierGeneration, pinGen);
    assert.equal(s.runs["run-1"]?.pinnedBaseAttemptId, "att-1");
    assert.equal(s.runs["run-1"]?.frontierAttemptId, "att-1");
    assert.deepEqual(s.runs["run-1"]?.frontierMetMask, ["g1"]);
    assert.equal(s.runs["run-1"]?.championAttemptId, undefined);
    assert.equal(s.runs["run-1"]?.status, "running");

    // Stale in-flight attempt from pre-pin frontierGeneration MUST NOT clobber pinnedBaseAttemptId!
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-2",
        attemptId: "att-stale",
        commitRef: "sha-stale",
        summary: "stale work",
        frontierGeneration: prePinGen,
      },
      1_510,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-stale",
        verdict: {
          outcome: "fail",
          details: { stage: "check_ok_partial_goals", passedGoalIds: ["g1", "g2"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_520,
    ).state;
    assert.equal(s.runs["run-1"]?.pinnedBaseAttemptId, "att-1");
    assert.equal(s.runs["run-1"]?.frontierAttemptId, "att-1");

    // Post-pin attempt with current frontierGeneration (pinGen) that advances clears pinnedBaseAttemptId!
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-fresh",
        commitRef: "sha-fresh",
        summary: "fresh advance",
        frontierGeneration: pinGen,
      },
      1_600,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-fresh",
        verdict: {
          outcome: "fail",
          details: { stage: "check_ok_partial_goals", passedGoalIds: ["g1", "g2"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_700,
    ).state;
    assert.equal(s.runs["run-1"]?.pinnedBaseAttemptId, undefined);
    assert.equal(s.runs["run-1"]?.frontierAttemptId, "att-fresh");

    // Lane-scoped pin + unpin (attemptId: null)
    s = reduce(
      s,
      {
        type: "run.frontier_updated",
        runId: "run-1",
        attemptId: "att-1",
        laneId: "lane-2",
        reason: "branch lane-2",
        actor: OWNER,
      },
      1_800,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-2"]?.pinnedBaseAttemptId, "att-1");
    assert.equal(s.runs["run-1"]?.frontierAttemptId, "att-fresh");

    s = reduce(
      s,
      {
        type: "run.frontier_updated",
        runId: "run-1",
        attemptId: null,
        laneId: "lane-2",
        actor: OWNER,
      },
      1_900,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-2"]?.pinnedBaseAttemptId, undefined);

    // run.directive_added records steering directive without strategist role
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-1",
        directive: { id: "dir-owner-1", kind: "focus", instruction: "Use SIMD intrinsics" },
        actor: OWNER,
      },
      2_000,
    ).state;
    const runAfterDir = s.runs["run-1"];
    assert.ok(runAfterDir);
    assert.deepEqual(
      selectActiveDirectives(runAfterDir, "lane-1", 2_010).map((d) => d.id),
      ["dir-owner-1"],
    );

    // Legacy config strippers drop planner / strategist cleanly
    const strippedModels = stripLegacyRunModelConfig({
      default: { modelId: "m1" },
      roles: { worker: { effort: "high" }, planner: { modelId: "old-planner" } },
      advisors: { reviewer: { modelId: "r1" }, strategist: { modelId: "old-strat" } },
    });
    assert.equal("planner" in (strippedModels?.roles ?? {}), false);
    assert.equal("strategist" in (strippedModels?.advisors ?? {}), false);
    assert.deepEqual(strippedModels?.roles?.worker, { effort: "high" });
    assert.deepEqual(strippedModels?.advisors?.reviewer, { modelId: "r1" });

    const strippedPatch = stripLegacyRunModelConfigPatch({
      roles: { planner: null, worker: { effort: "low" } },
      advisors: { strategist: null },
    });
    assert.equal("planner" in (strippedPatch?.roles ?? {}), false);
    assert.equal("strategist" in (strippedPatch?.advisors ?? {}), false);

    const strippedCfg = stripLegacyRunConfig({
      mode: "goal",
      live: false,
      plannerModel: "old",
      plannerFallbackModel: "old-fb",
      plannerInvalidEpochLimit: 2,
    } as unknown as RunConfig);
    assert.equal("plannerModel" in strippedCfg, false);
    assert.equal("plannerFallbackModel" in strippedCfg, false);
    assert.equal("plannerInvalidEpochLimit" in strippedCfg, false);
  });
});

describe("P1.4 Targetable Goals, ReDoS-Proof matchSafeGlob, selectGoalsForAttempt, buildCache & judge.hidden (REQ-093, REQ-095)", () => {
  it("matches globs accurately and survives pathological ReDoS patterns in < 20ms", () => {
    assert.equal(matchSafeGlob("src/**/*.c", "src/kernels/gemm/avx.c"), true);
    assert.equal(matchSafeGlob("src/**/*.c", "src/avx.c"), true);
    assert.equal(matchSafeGlob("src/**/*.c", "tests/avx.c"), false);
    assert.equal(matchSafeGlob("Cargo.toml", "crates/foo/Cargo.toml"), true);
    assert.equal(matchSafeGlob("Dockerfile*", "docker/Dockerfile.cuda"), true);
    assert.equal(matchSafeGlob("*.mk", "build/rules.mk"), true);
    assert.equal(matchSafeGlob("src/?.c", "src/a.c"), true);
    assert.equal(matchSafeGlob("src/?.c", "src/ab.c"), false);
    assert.equal(matchSafeGlob("./src/*.c", "src/main.c"), true);

    // Rejects excessive length or excessive wildcards
    assert.equal(matchSafeGlob("a".repeat(513), "a".repeat(513)), false);
    assert.equal(matchSafeGlob("*".repeat(33), "abc"), false);

    // ReDoS stress: exponential patterns for naive regex engines complete instantaneously
    const t0 = performance.now();
    assert.equal(matchSafeGlob("*a*a*a*a*a*a*a*a*a*a*a*a*b", `${"a".repeat(200)}c`), false);
    assert.equal(matchSafeGlob("**/**/**/**/**/**/**/**/**/x", `${"seg/".repeat(60)}y`), false);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 20, `matchSafeGlob ReDoS check took ${elapsedMs.toFixed(2)}ms`);

    assert.ok(DEFAULT_GLOBAL_TRIGGER_PATHS.includes("Cargo.toml"));
    assert.ok(DEFAULT_GLOBAL_TRIGGER_PATHS.includes("package.json"));
    assert.deepEqual(extractCommandPathHints("pytest tests/test_parser.py -q"), [
      "tests/test_parser.py",
    ]);
  });

  it("selects targeted goals, affected met regressions, carried_forward stamps, hidden filtering, and conservative fallbacks", () => {
    const manifest = {
      build: "make -j",
      check: "make smoke",
      goalValidation: "affected" as const,
      goals: [
        {
          id: "g-parser",
          name: "Parser",
          run: "pytest tests/parser/test_p.py",
          watchPaths: ["src/parser/**"],
        },
        {
          id: "g-lexer",
          name: "Lexer",
          run: "pytest tests/lexer/test_l.py",
          watchPaths: ["src/lexer/**"],
        },
        { id: "g-codegen", name: "Codegen", run: "pytest tests/codegen/test_cg.py" },
        { id: "g-opaque", name: "Opaque", run: "make verify" },
        { id: "g-hidden", name: "Hidden", run: "pytest /judge-hidden/test.py", hidden: true },
      ],
    };

    // 1. Targeted g-codegen; g-parser & g-lexer are met; only src/parser/ast.py changed ->
    //    runs g-codegen (targeted) + g-parser (watchPaths match), carries forward g-lexer!
    const sel1 = selectGoalsForAttempt(
      manifest,
      ["g-parser", "g-lexer"],
      ["g-codegen"],
      ["src/parser/ast.py"],
      undefined,
      { carriedFromAttemptId: "att-prev" },
    );
    assert.equal(sel1.runBuild, true);
    assert.equal(sel1.runCheck, true);
    assert.deepEqual(sel1.targetedGoalIds, ["g-codegen"]);
    assert.deepEqual(sel1.regressionGoalIds, ["g-parser"]);
    assert.deepEqual(sel1.selectedGoalIds, ["g-parser", "g-codegen"]);
    assert.deepEqual(sel1.carriedForward, [
      {
        goalId: "g-lexer",
        status: "carried_forward",
        reason: "unaffected_by_diff",
        carriedFromAttemptId: "att-prev",
      },
    ]);
    assert.equal(sel1.globalTriggerMatched, false);
    assert.equal(sel1.fullRegressionFallback, false);

    // 2. Opaque met goal with no watchPaths, no command path hints, no footprint -> conservative fallback runs it!
    const selOpaque = selectGoalsForAttempt(
      manifest,
      ["g-lexer", "g-opaque"],
      ["g-codegen"],
      ["src/codegen/emit.py"],
    );
    assert.deepEqual(selOpaque.regressionGoalIds, ["g-opaque"]);
    assert.equal(selOpaque.reasons["g-opaque"], "conservative_fallback");
    assert.deepEqual(
      selOpaque.carriedForward.map((c) => c.goalId),
      ["g-lexer"],
    );

    // 3. Global trigger path (Makefile) forces full regression over ALL met goals!
    const selGlobal = selectGoalsForAttempt(
      manifest,
      ["g-parser", "g-lexer"],
      ["g-codegen"],
      ["Makefile"],
    );
    assert.equal(selGlobal.globalTriggerMatched, true);
    assert.equal(selGlobal.fullRegressionFallback, true);
    assert.deepEqual(selGlobal.regressionGoalIds, ["g-parser", "g-lexer"]);
    assert.deepEqual(selGlobal.carriedForward, []);

    // 4. Unknown changedFiles (undefined) forces full regression conservatively!
    const selUnknown = selectGoalsForAttempt(manifest, ["g-parser", "g-lexer"], ["g-codegen"]);
    assert.equal(selUnknown.fullRegressionFallback, true);
    assert.deepEqual(selUnknown.regressionGoalIds, ["g-parser", "g-lexer"]);

    // 5. includeHidden: true exposes hidden goals (judge/clean_room); default hides them!
    const selWithHidden = selectGoalsForAttempt(
      manifest,
      ["g-parser", "g-hidden"],
      ["g-codegen"],
      ["src/codegen/emit.py"],
      { "g-hidden": ["src/codegen/emit.py"] },
      { includeHidden: true },
    );
    assert.ok(selWithHidden.selectedGoalIds.includes("g-hidden"));
  });

  it("parses, renders, diffs (Tier 3 vs Tier 1), patches, and strips legacy planner/strategist from campaign YAML", () => {
    const yaml = [
      "name: compiler-goals",
      "mode: goal",
      "build: cargo build --release",
      "check: cargo test --lib",
      "goalValidation: affected",
      "globalTriggerPaths:",
      "  - Cargo.toml",
      "  - build.rs",
      "teacherIntervalMs: 1800000",
      "runtime:",
      "  image: rust:1.85",
      "  buildCache:",
      "    enabled: true",
      "    maxGb: 15",
      "    paths:",
      "      - /cache/cargo",
      "      - /cache/sccache",
      "    env:",
      "      CARGO_TARGET_DIR: /cache/cargo",
      "judge:",
      "  hidden:",
      "    hiddenFeedback: category",
      "    repo:",
      "      url: https://github.com/org/hidden-tests.git",
      "      ref: main",
      "      mountAt: /judge-hidden",
      "goals:",
      "  - id: g-parse",
      "    name: Parser suite",
      "    kind: deterministic",
      "    run: cargo test parser",
      "    watchPaths:",
      "      - src/parser/**",
      "  - id: g-holdout",
      "    name: Hidden holdout",
      "    kind: hybrid",
      "    rubric: Must pass hidden holdout suite cleanly",
      "    run: /judge-hidden/eval.sh",
      "    hidden: true",
      "    judgeId: judge-stat",
      "models:",
      "  default:",
      "    modelId: claude-sonnet-4-5",
      "  roles:",
      "    planner:",
      "      modelId: legacy-planner",
      "  advisors:",
      "    strategist:",
      "      modelId: legacy-strategist",
      "",
    ].join("\n");

    const parsed = parseCampaignYaml(yaml);
    assert.equal(parsed.valid, true, JSON.stringify(parsed.errors));
    assert.ok(parsed.manifest);
    assert.equal(parsed.manifest.goalValidation, "affected");
    assert.deepEqual(parsed.manifest.globalTriggerPaths, ["Cargo.toml", "build.rs"]);
    assert.equal(parsed.manifest.teacherIntervalMs, 1_800_000);
    assert.equal(parsed.manifest.runtime?.buildCache?.maxGb, 15);
    assert.equal(parsed.manifest.judge?.hidden?.hiddenFeedback, "category");
    assert.equal(parsed.manifest.goals?.[1]?.hidden, true);
    assert.equal(
      parsed.warnings.some((w) => w.includes("planner")),
      true,
    );
    assert.equal(
      parsed.warnings.some((w) => w.includes("strategist")),
      true,
    );
    assert.equal(manifestToRunConfig(parsed.manifest).teacherIntervalMs, 1_800_000);

    // Round-trip render & Tier 1 vs Tier 3 diff classification
    const rendered = renderCampaignYaml(parsed.manifest);
    const reparsed = parseCampaignYaml(rendered);
    assert.equal(reparsed.valid, true, JSON.stringify(reparsed.errors));
    assert.ok(reparsed.manifest);

    // Tier 1 edit: teacherIntervalMs does NOT bump judgeEpoch
    const tier1 = classifyCampaignDiff(parsed.manifest, {
      ...parsed.manifest,
      teacherIntervalMs: 900_000,
    });
    assert.equal(tier1.tier, "runtime");
    assert.equal(tier1.epochBumped, false);

    // Tier 3 edits: buildCache, goalValidation, judge.hidden bump judgeEpoch (when current epoch has attempts)
    const tier3Cache = classifyCampaignDiff(
      parsed.manifest,
      {
        ...parsed.manifest,
        runtime: {
          ...parsed.manifest.runtime,
          buildCache: { enabled: false },
        },
      },
      { hasCurrentEpochAttempts: true },
    );
    assert.equal(tier3Cache.tier, "judge");
    assert.equal(tier3Cache.epochBumped, true);

    const tier3Val = classifyCampaignDiff(
      parsed.manifest,
      {
        ...parsed.manifest,
        goalValidation: "all",
      },
      { hasCurrentEpochAttempts: true },
    );
    assert.equal(tier3Val.tier, "judge");
    assert.equal(tier3Val.epochBumped, true);

    // Patching teacherIntervalMs works cleanly
    const nextManifest = applyCampaignManifestPatch(parsed.manifest, {
      teacherIntervalMs: 600_000,
    });
    const patchedYaml = patchCampaignYamlTopLevel(rendered, ["teacherIntervalMs"], nextManifest);
    const patchedParsed = parseCampaignYaml(patchedYaml);
    assert.equal(patchedParsed.valid, true, JSON.stringify(patchedParsed.errors));
    assert.equal(patchedParsed.manifest?.teacherIntervalMs, 600_000);

    // Reject unsafe buildCache mount paths and unsafe judge.hidden mountAt
    assert.equal(isValidBuildCacheMountPath("/cache/cargo"), true);
    assert.equal(isValidBuildCacheMountPath("/workspace/target"), false);
    assert.equal(isValidBuildCacheMountPath("/judge-hidden/cache"), false);
    assert.equal(isValidBuildCacheMountPath("/etc/cache"), false);
    assert.equal(isValidBuildCacheMountPath("/cache/../escape"), false);
    assert.equal(isValidHiddenMountAt("/judge-hidden"), true);
    assert.equal(isValidHiddenMountAt("/workspace"), false);
    assert.equal(isValidHiddenMountAt("/etc"), false);

    const badCache = parseCampaignYaml(
      "name: bad\nmode: goal\ngoals:\n  - id: g1\n    run: true\nruntime:\n  buildCache:\n    paths:\n      - /workspace/cache\n",
    );
    assert.equal(badCache.valid, false);
  });
});

describe("P1.5 Multi-Scope Hierarchical KB, Path/Query/RRF, kb:read/write & 84 CORE_ACTIONS (REQ-096)", () => {
  it("validates pure POSIX KB paths without node:path", () => {
    assert.equal(ATTEMPT_LOG_PREFIX, "attempt-log");
    assert.equal(MAX_KB_PATH_LEN, 512);

    assert.deepEqual(validateKbPath("lessons/2026/kernels.md"), {
      ok: true,
      path: "lessons/2026/kernels.md",
    });
    assert.deepEqual(validateKbPath("", { allowEmpty: true }), { ok: true, path: "" });
    assert.equal(validateKbPath("").ok, false);
    assert.equal(validateKbPath("/leading/slash.md").ok, false);
    assert.equal(validateKbPath("trailing/slash/").ok, false);
    assert.equal(validateKbPath("a/../b.md").ok, false);
    assert.equal(validateKbPath("a/./b.md").ok, false);
    assert.equal(validateKbPath("a\\b.md").ok, false);
    assert.equal(validateKbPath("a/\0b.md").ok, false);
    assert.equal(validateKbPath("a".repeat(513)).ok, false);

    assert.equal(normalizeKbPath("  lessons//sub/note.md/ "), "lessons/sub/note.md");
    assert.throws(() => normalizeKbPath("/abs/path"));
    assert.throws(() => normalizeKbPath("a/../b"));

    assert.equal(parentKbPath("lessons/sub/note.md"), "lessons/sub");
    assert.equal(parentKbPath("note.md"), "");
    assert.deepEqual(listAncestorPaths("a/b/c/d.md"), ["a", "a/b", "a/b/c"]);
    assert.deepEqual(listAncestorPaths("root.md"), []);

    assert.equal(isAttemptLogPath("attempt-log"), true);
    assert.equal(isAttemptLogPath("attempt-log/att-1.md"), true);
    assert.equal(isAttemptLogPath("ATTEMPT-LOG/run-1"), true);
    assert.equal(isAttemptLogPath("attempt-logs/att-1.md"), false);
  });

  it("parses path:/scope:/collection: filters and fuses numeric + virtual string keys with lesson/plan authority", () => {
    assert.equal(DEFAULT_KIND_AUTHORITY.lesson, 90);
    assert.equal(DEFAULT_KIND_AUTHORITY.plan, 85);

    const q = parseKbQuery(
      'gemm path:lessons/cuda/ scope:general scope:"private" collection:col-1 collection:col-2',
    );
    assert.deepEqual(q.terms, ["gemm"]);
    assert.deepEqual(q.filters.pathPrefixes, ["lessons/cuda/"]);
    assert.deepEqual(q.filters.scopes, ["general", "private"]);
    assert.deepEqual(q.filters.collections, ["col-1", "col-2"]);

    const fused = fuseMixedRrf(
      [
        {
          name: "fts_en",
          candidates: [
            { key: 10, chunkId: 100, score: 0.9, snippet: "curated lesson" },
            { key: "attempt-log/run-1/att-5", score: 0.85, snippet: "attempt log summary" },
          ],
        },
        {
          name: "trgm",
          candidates: [{ key: "attempt-log/run-1/att-5", score: 0.95 }],
        },
      ],
      {
        authorityByKey: new Map<number | string, number>([
          [10, DEFAULT_KIND_AUTHORITY.lesson],
          ["attempt-log/run-1/att-5", 60],
        ]),
      },
    );
    assert.equal(fused.length, 2);
    assert.ok(fused.some((h) => h.key === 10));
    assert.ok(fused.some((h) => h.key === "attempt-log/run-1/att-5"));
    const virt = fused.find((h) => h.key === "attempt-log/run-1/att-5");
    assert.deepEqual(virt?.lanes, ["fts_en", "trgm"]);
    assert.equal(virt?.snippet, "attempt log summary");
  });

  it("enforces kb:read/kb:write, Door fail-closed collectionIds on deferred non-KB actions, and 84 CORE_ACTIONS contracts", async () => {
    assert.equal(CORE_ACTIONS.length, 89);
    assert.equal(THERMITE_HEADERS.idea, "Thermite-Idea");
    assert.ok(CORE_CAPABILITIES.includes("kb:read"));
    assert.ok(CORE_CAPABILITIES.includes("kb:write"));
    assert.ok(CORE_CAPABILITY_PREFIXES.has("kb"));

    // All 13 kb.* actions declare kb:read or kb:write and deferScopeToHandler: true
    const kbActions = CORE_ACTIONS.filter((a) => a.name.startsWith("kb."));
    assert.equal(kbActions.length, 13);
    for (const def of kbActions) {
      assert.ok(
        def.capability === "kb:read" || def.capability === "kb:write",
        `${def.name} must require kb:read or kb:write`,
      );
      assert.equal(def.deferScopeToHandler, true, `${def.name} must deferScopeToHandler`);
    }

    // kb.item_upload carries explicit 14 MiB maxBodyBytes ceiling and does not force kind="note" when omitted
    const uploadDef = getCoreAction("kb.item_upload");
    assert.equal(uploadDef.http.maxBodyBytes, MAX_KB_UPLOAD_BODY_BYTES);
    assert.equal(MAX_KB_UPLOAD_BODY_BYTES, 14 * 1024 * 1024);
    const parsedUpload = uploadDef.input.parse({
      collectionId: "col-1",
      filename: "paper.pdf",
      contentBase64: "JVBERi0=",
    });
    assert.equal(parsedUpload.kind, undefined);

    // kb.item_update leaves omitted kind as undefined (must NOT default to "note" on path-only moves!)
    const updateDef = getCoreAction("kb.item_update");
    const parsedMove = updateDef.input.parse({ itemId: "item-1", path: "lessons/moved.md" });
    assert.equal(parsedMove.kind, undefined);
    assert.equal(updateDef.input.parse({ itemId: "item-1", kind: "lesson" }).kind, "lesson");
    // kb.item_write retains default kind="note" when omitted
    assert.equal(
      getCoreAction("kb.item_write").input.parse({
        collectionId: "col-1",
        title: "Note",
        content: "Body",
      }).kind,
      "note",
    );

    // machines.prune_runtime_cache accepts scope="build_cache"
    const pruneDef = getCoreAction("machines.prune_runtime_cache");
    assert.equal(
      pruneDef.input.safeParse({ machineId: "m-1", scope: "build_cache" }).success,
      true,
    );

    // Every one of the 10 new P1 actions compiles valid JSON Schema
    const p1Names: readonly CoreActionName[] = [
      "runs.set_frontier",
      "ideas.list",
      "ideas.enqueue",
      "ideas.update",
      "ideas.dismiss",
      "kb.collection_update",
      "kb.tree",
      "kb.item_update",
      "kb.item_delete",
      "kb.item_upload",
    ];
    for (const name of p1Names) {
      const schema = actionToJsonSchema(getCoreAction(name));
      assert.equal(schema.type, "object", `${name} must produce an object JSON Schema`);
    }

    // Door fail-closed check: collectionIds-only token MUST be denied on deferred non-KB actions (events.list, logs.query)
    // AND allowed on scoped kb.tree for col-1 while denied for col-2!
    const colOnlyGrant = createGrantFromProfile({
      id: "g-col-only",
      label: "Private KB only",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { collectionIds: ["col-1"] },
    });
    const colAuth = { principalId: "agent-kb", grant: colOnlyGrant, nowMs: NOW };

    const doorHandlers: CoreActionHandlers = {
      "events.list": () => ({ events: [], nextSeq: 0 }),
      "logs.query": () => ({
        entries: [],
        nextCursor: null,
        totalMatched: 0,
        truncated: false,
        retentionDays: 14,
        maxJobLogBytes: 2_097_152,
        backend: "pg",
      }),
      "kb.tree": (i) => ({ collectionId: i.collectionId, prefix: "", entries: [] }),
      "kb.item_write": (i) => ({ itemId: "i-1", versionId: "v-1", collectionId: i.collectionId }),
    };
    const door = createDoorExecutor({
      handlers: doorHandlers as Partial<CoreActionHandlers> & Record<string, ActionHandler>,
    });

    await assert.rejects(
      () => door.execute("events.list", { runId: "run-1" }, colAuth),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => door.execute("logs.query", { runId: "run-1" }, colAuth),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Allowed on col-1
    const treeOk = await door.execute("kb.tree", { collectionId: "col-1" }, colAuth);
    assert.equal(treeOk.collectionId, "col-1");
    const writeOk = await door.execute(
      "kb.item_write",
      { collectionId: "col-1", title: "Note", content: "Body" },
      colAuth,
    );
    assert.equal(writeOk.collectionId, "col-1");

    // Denied on col-2 at Door policy boundary (autoScope extracts collectionId!)
    await assert.rejects(
      () => door.execute("kb.tree", { collectionId: "col-2" }, colAuth),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Mixed-scope grant (campaignIds + collectionIds) MUST defer collection-keyed KB actions AND
    // deferred non-KB actions (logs.query without campaignId) to handlers instead of false 403 at Door,
    // while still rejecting explicit mismatched campaignId at Door!
    const mixedGrant = createGrantFromProfile({
      id: "g-mixed",
      label: "Campaign 1 + Private Vault",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { campaignIds: ["camp-1"], collectionIds: ["thermy-memory"] },
    });
    const mixedAuth = { principalId: "agent-mixed", grant: mixedGrant, nowMs: NOW };
    const campColTree = await door.execute("kb.tree", { collectionId: "col-camp-1" }, mixedAuth);
    assert.equal(campColTree.collectionId, "col-camp-1");
    const privColTree = await door.execute("kb.tree", { collectionId: "thermy-memory" }, mixedAuth);
    assert.equal(privColTree.collectionId, "thermy-memory");
    const campColWrite = await door.execute(
      "kb.item_write",
      { collectionId: "col-camp-1", title: "Lesson", content: "Details" },
      mixedAuth,
    );
    assert.equal(campColWrite.collectionId, "col-camp-1");
    const mixedLogs = await door.execute("logs.query", { runId: "run-1" }, mixedAuth);
    assert.equal(mixedLogs.backend, "pg");
    await assert.rejects(
      () =>
        door.execute(
          "kb.item_write",
          { collectionId: "col-camp-2", campaignId: "camp-2", title: "Bad", content: "No" },
          mixedAuth,
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // GoalProgressSchema accepts optional kind ("deterministic" | "llm" | "hybrid") and hidden boolean
    const parsedHiddenGoal = GoalProgressSchema.parse({
      id: "g_hidden_stress",
      status: "met",
      command: "",
      kind: "hybrid",
      hidden: true,
    });
    assert.equal(parsedHiddenGoal.kind, "hybrid");
    assert.equal(parsedHiddenGoal.hidden, true);
    assert.equal(
      GoalProgressSchema.safeParse({
        id: "g_bad",
        status: "met",
        command: "pytest",
        kind: "invalid",
      }).success,
      false,
    );

    // Direct evaluatePolicy check confirms fail-closed when collectionId is omitted on collectionIds-scoped token
    assert.equal(
      evaluatePolicy(colOnlyGrant, { capability: "kb:read", principalId: "agent-kb" }, NOW).ok,
      false,
    );
  });
});
