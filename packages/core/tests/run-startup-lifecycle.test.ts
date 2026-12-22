import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CORE_ACTIONS,
  RunDetailSchema,
  RunStartupStageSchema,
  RunStartupStateSchema,
  RunSummarySchema,
} from "../src/api/actions.ts";
import {
  createInitialState,
  type DomainEvent,
  effectiveRunStartupStage,
  type RunStartupStage,
  type RunState,
  reduce,
  replay,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner:test", principalKind: "owner_session" as const };
const BASE_CFG = {
  mode: "hill_climb" as const,
  live: false,
  gitPolicy: { onChampion: "none" as const },
};

describe("Run startup lifecycle (Sans-I/O reducer & API schemas)", () => {
  it("initializes startup.stage='queued' on non-bootstrap run.created and on run.bootstrap_confirmed", () => {
    const t0 = 1_750_000_000_000;
    const s0 = createInitialState();

    // Non-bootstrap run starts in startup.stage = "queued"
    const s1 = reduce(
      s0,
      {
        type: "run.created",
        runId: "r-direct",
        campaignId: "cmp-1",
        mode: "hill_climb",
        config: BASE_CFG,
        actor: OWNER,
      },
      t0,
    ).state;
    assert.deepEqual(s1.runs["r-direct"]?.startup, {
      stage: "queued",
      epoch: 1,
      startedAt: t0,
      updatedAt: t0,
    });
    assert.equal(effectiveRunStartupStage(s1.runs["r-direct"]), "queued");

    // Bootstrap run omits startup until confirmed
    const s2 = reduce(
      s1,
      {
        type: "run.created",
        runId: "r-boot",
        campaignId: "cmp-2",
        mode: "hill_climb",
        config: BASE_CFG,
        initialStatus: "bootstrapping",
        actor: OWNER,
      },
      t0 + 100,
    ).state;
    assert.equal(s2.runs["r-boot"]?.startup, undefined);

    const s3 = reduce(
      s2,
      {
        type: "run.bootstrap_proposed",
        runId: "r-boot",
        proposal: { yaml: "name: demo\nmode: hill_climb\nrun: echo 1\n", summary: "ok" },
      },
      t0 + 200,
    ).state;
    assert.equal(s3.runs["r-boot"]?.startup, undefined);

    const s4 = reduce(
      s3,
      {
        type: "run.bootstrap_confirmed",
        runId: "r-boot",
        yaml: "name: demo\nmode: hill_climb\nrun: echo 1\n",
        yamlSha256: "a".repeat(64),
        judgeContractDigest: "sha256:demo",
        actor: OWNER,
      },
      t0 + 300,
    ).state;
    assert.deepEqual(s4.runs["r-boot"]?.startup, {
      stage: "queued",
      epoch: 1,
      startedAt: t0 + 300,
      updatedAt: t0 + 300,
    });
  });

  it("progresses through startup stages and NEVER reverts once ready unless judgeEpoch advances", () => {
    const t0 = 1_750_000_000_000;
    let state = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-life",
        campaignId: "cmp-life",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        campaignYaml: "name: demo\nmode: goal\ngoals:\n  - id: g1\n    run: true\n",
        yamlSha256: "1".repeat(64),
        judgeContractDigest: "sha256:ep1",
        actor: OWNER,
      },
      t0,
    ).state;

    const stages: readonly RunStartupStage[] = [
      "waiting_machine",
      "mirroring_repo",
      "preparing_runtime",
      "running_baseline",
      "ready",
    ];
    let now = t0;
    for (const stage of stages) {
      now += 100;
      state = reduce(
        state,
        {
          type: "run.startup_updated",
          runId: "r-life",
          stage,
          epoch: 1,
          detail: `stage:${stage}`,
        },
        now,
      ).state;
      assert.equal(state.runs["r-life"]?.startup?.stage, stage);
      assert.equal(state.runs["r-life"]?.startup?.epoch, 1);
      assert.equal(state.runs["r-life"]?.startup?.startedAt, t0);
      assert.equal(state.runs["r-life"]?.startup?.updatedAt, now);
    }

    const readySeq = state.seq;
    // Once ready for epoch 1, non-ready updates for epoch 1 must be ignored (no revert!)
    const afterRevertTry = reduce(
      state,
      {
        type: "run.startup_updated",
        runId: "r-life",
        stage: "preparing_runtime",
        epoch: 1,
        detail: "late preview hijack",
      },
      now + 50,
    );
    assert.equal(afterRevertTry.state.seq, readySeq);
    assert.equal(afterRevertTry.effects.length, 0);
    assert.equal(afterRevertTry.state.runs["r-life"]?.startup?.stage, "ready");

    // Mid-run pause/resume and runtimePrepare updates must NEVER revert startup.stage
    state = reduce(
      state,
      {
        type: "run.runtime_prepare_updated",
        runId: "r-life",
        status: "preparing",
        stage: "prepare_artifacts",
        judgeEpoch: 1,
      },
      now + 100,
    ).state;
    state = reduce(
      state,
      {
        type: "run.status_changed",
        runId: "r-life",
        status: "paused",
        reason: "check",
        actor: OWNER,
      },
      now + 150,
    ).state;
    state = reduce(
      state,
      {
        type: "run.status_changed",
        runId: "r-life",
        status: "running",
        reason: "go",
        actor: OWNER,
      },
      now + 200,
    ).state;
    assert.equal(state.runs["r-life"]?.startup?.stage, "ready");

    // Non-epoch-bumping campaign update keeps startup.stage === "ready"
    state = reduce(
      state,
      {
        type: "run.campaign_updated",
        runId: "r-life",
        yaml: "name: demo\nmode: goal\nobjective: updated\ngoals:\n  - id: g1\n    run: true\n",
        yamlSha256: "2".repeat(64),
        tier: "scope",
        changedFields: ["objective"],
        judgeContractDigest: "sha256:ep1",
        actor: OWNER,
      },
      now + 250,
    ).state;
    assert.equal(state.runs["r-life"]?.startup?.stage, "ready");

    // Seed an attempt in epoch 1 so a Judge-tier edit advances judgeEpoch 1 -> 2
    state = reduce(
      state,
      {
        type: "attempt.submitted",
        runId: "r-life",
        attemptId: "att-1",
        laneId: "lane-1",
        commitRef: "HEAD",
        summary: "ep1 try",
        judgeEpoch: 1,
      },
      now + 300,
    ).state;
    state = reduce(
      state,
      {
        type: "run.campaign_updated",
        runId: "r-life",
        yaml: "name: demo\nmode: goal\ngoals:\n  - id: g1\n    run: true\n  - id: g2\n    run: true\n",
        yamlSha256: "3".repeat(64),
        tier: "judge",
        changedFields: ["goals"],
        judgeContractDigest: "sha256:ep2",
        actor: OWNER,
      },
      now + 400,
    ).state;
    assert.equal(state.runs["r-life"]?.judgeEpoch, 2);
    assert.deepEqual(state.runs["r-life"]?.startup, {
      stage: "queued",
      epoch: 2,
      startedAt: now + 400,
      updatedAt: now + 400,
    });

    // Stale epoch 1 startup update is ignored while on epoch 2
    const staleRes = reduce(
      state,
      { type: "run.startup_updated", runId: "r-life", stage: "ready", epoch: 1 },
      now + 450,
    );
    assert.equal(staleRes.effects.length, 0);
    assert.equal(staleRes.state.runs["r-life"]?.startup?.stage, "queued");

    // Epoch 2 progresses cleanly to ready and locks again
    state = reduce(
      state,
      { type: "run.startup_updated", runId: "r-life", stage: "preparing_runtime", epoch: 2 },
      now + 500,
    ).state;
    assert.equal(state.runs["r-life"]?.startup?.stage, "preparing_runtime");
    state = reduce(
      state,
      { type: "run.startup_updated", runId: "r-life", stage: "ready", epoch: 2 },
      now + 600,
    ).state;
    assert.equal(state.runs["r-life"]?.startup?.stage, "ready");
    assert.equal(state.runs["r-life"]?.startup?.epoch, 2);

    const ep2Revert = reduce(
      state,
      { type: "run.startup_updated", runId: "r-life", stage: "running_baseline", epoch: 2 },
      now + 700,
    );
    assert.equal(ep2Revert.effects.length, 0);
    assert.equal(ep2Revert.state.runs["r-life"]?.startup?.stage, "ready");
  });

  it("treats legacy runs (startup === undefined) as ready and promotes replayed runs with attempts", () => {
    const t0 = 1_750_000_000_000;
    const base = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-legacy",
        campaignId: "cmp-legacy",
        mode: "hill_climb",
        config: BASE_CFG,
      },
      t0,
    ).state;
    const orig = base.runs["r-legacy"];
    assert.ok(orig);
    const { startup: _omit, ...legacyRest } = orig;
    const legacyRun: RunState = legacyRest;
    const legacyState = {
      ...base,
      runs: { "r-legacy": legacyRun },
    };
    assert.equal(effectiveRunStartupStage(legacyState.runs["r-legacy"]), "ready");

    // Legacy run must NOT revert to non-ready for current epoch
    const afterNonReady = reduce(
      legacyState,
      { type: "run.startup_updated", runId: "r-legacy", stage: "preparing_runtime", epoch: 1 },
      t0 + 100,
    );
    assert.equal(afterNonReady.effects.length, 0);
    assert.equal(effectiveRunStartupStage(afterNonReady.state.runs["r-legacy"]), "ready");

    // Replaying historical events (run.created + attempt.submitted, no run.startup_updated) lands in "ready"
    const replayed = replay(createInitialState(), [
      {
        seq: 1,
        now: t0,
        event: {
          type: "run.created",
          runId: "r-hist",
          campaignId: "cmp-hist",
          mode: "hill_climb",
          config: BASE_CFG,
        } satisfies DomainEvent,
      },
      {
        seq: 2,
        now: t0 + 500,
        event: {
          type: "attempt.submitted",
          runId: "r-hist",
          attemptId: "att-hist-1",
          laneId: "lane-1",
          commitRef: "abc1234",
          summary: "historical attempt",
        } satisfies DomainEvent,
      },
    ]);
    assert.equal(replayed.runs["r-hist"]?.startup?.stage, "ready");
    assert.equal(effectiveRunStartupStage(replayed.runs["r-hist"]), "ready");
  });

  it("exposes optional additive startup on RunSummarySchema & RunDetailSchema with 0 new CORE_ACTIONS", () => {
    assert.equal(CORE_ACTIONS.length, 89);
    assert.equal(RunStartupStageSchema.parse("preparing_runtime"), "preparing_runtime");
    const parsedStartup = RunStartupStateSchema.parse({
      stage: "mirroring_repo",
      epoch: 1,
      detail: "Cloning mirror",
      startedAt: 1_750_000_000_000,
      updatedAt: 1_750_000_001_000,
    });
    assert.equal(parsedStartup.stage, "mirroring_repo");

    const summary = RunSummarySchema.parse({
      runId: "r-1",
      campaignId: "c-1",
      mode: "hill_climb",
      status: "running",
      live: false,
      createdAt: "2026-12-21T00:00:00.000Z",
      startup: parsedStartup,
    });
    assert.deepEqual(summary.startup, parsedStartup);

    const detail = RunDetailSchema.parse({
      runId: "r-1",
      campaignId: "c-1",
      mode: "hill_climb",
      status: "running",
      live: false,
      createdAt: "2026-12-21T00:00:00.000Z",
      config: {},
      startup: parsedStartup,
    });
    assert.deepEqual(detail.startup, parsedStartup);
  });
});
