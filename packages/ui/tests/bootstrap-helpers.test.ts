import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Api from "../src/app/api.ts";
import {
  mergeBootstrapLogEntries,
  runtimePrepareFailureKey,
  shouldShowRuntimePrepareScreen,
} from "../src/app/bootstrap-helpers.ts";

describe("shouldShowRuntimePrepareScreen — Issue #124 Preparing Machine & unified startup lifecycle", () => {
  const failedPrep: Api.RunRuntimePrepareState = {
    status: "failed",
    stage: "prepare_artifacts",
    machineId: "gpu-node-01",
    image: "ghcr.io/thermite-demo/cuda-12.4:latest",
    detail: "HTTP 502 while staging artifact",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_074_000,
  };
  const startupEpoch1: NonNullable<Api.RunDetail["startup"]> = {
    stage: "preparing_runtime",
    epoch: 1,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_074_000,
  };
  const startupEpoch2: NonNullable<Api.RunDetail["startup"]> = {
    stage: "preparing_runtime",
    epoch: 2,
    startedAt: 1_700_000_100_000,
    updatedAt: 1_700_000_110_000,
  };

  it("stays true for status='paused' or 'running' with runtimePrepare.status='failed' while startup.stage !== 'ready'", () => {
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "paused",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: failedPrep,
        },
        0,
      ),
      true,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "running",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: failedPrep,
        },
        0,
      ),
      true,
    );
    // Closed or completed runs never remain on Preparing Machine
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "closed",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: failedPrep,
        },
        0,
      ),
      false,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "completed",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: failedPrep,
        },
        0,
      ),
      false,
    );
  });

  it("stays true for Epoch E+1 startup failures while startup.stage !== 'ready', and hides once startup reaches 'ready' or for legacy runs", () => {
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "paused",
          judgeEpoch: 2,
          startup: startupEpoch2,
          runtimePrepare: failedPrep,
        },
        4,
        { latestAttemptEpoch: 1 },
      ),
      true,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "paused",
          judgeEpoch: 2,
          startup: { ...startupEpoch2, stage: "ready" },
          runtimePrepare: failedPrep,
        },
        5,
        { latestAttemptEpoch: 2 },
      ),
      false,
    );
    // Legacy runs without startup treat startup.stage as "ready" and never flip mid-run
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 2, runtimePrepare: failedPrep },
        4,
        { latestAttemptEpoch: 1 },
      ),
      false,
    );
  });

  it("respects dismissedFailedPrepKey and automatically re-opens when a fresh updatedAt failure lands or retry starts", () => {
    const key1 = runtimePrepareFailureKey("r1", failedPrep);
    assert.equal(key1, "r1:1700000074000");

    // Dismissing current failure via Open workspace reveals Run Workspace
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "paused",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: failedPrep,
        },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      false,
    );

    // Fresh failure with a new updatedAt automatically re-opens initialization screen
    const newerFailure: Api.RunRuntimePrepareState = {
      ...failedPrep,
      updatedAt: 1_700_000_120_000,
    };
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "paused",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: newerFailure,
        },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      true,
    );

    // Retrying prepare (active status) always shows initialization screen even with old dismissed key
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "running",
          judgeEpoch: 1,
          startup: startupEpoch1,
          runtimePrepare: { ...failedPrep, status: "preparing" },
        },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      true,
    );
  });
});

describe("BootstrapView namespaced log ID dedup & reconnect hydration (MED-03)", () => {
  it("namespaces server IDs separately from client liveSeq and deduplicates cleanly on reconnect", () => {
    // Client receives live SSE frame #1 (liveSeq=1) before initial getBootstrapLog resolves
    const live1: Api.LiveMessage = {
      id: 1,
      subject: "t.live.r1.bootstrap",
      data: { type: "bootstrap.stage", stage: "proposing", message: "Drafting YAML" },
      at: "2026-12-06T05:00:05.000Z",
    };
    const afterLive = mergeBootstrapLogEntries([], [live1], "live");
    assert.equal(afterLive.length, 1);

    // Server BootstrapLogBuffer returns numeric id: 1 (different event!) and id: 2
    const srv1: Api.LiveMessage = {
      id: 1,
      subject: "t.live.r1.bootstrap",
      data: { type: "bootstrap.stage", stage: "mirroring", message: "Mirroring repo" },
      at: "2026-12-06T05:00:01.000Z",
    };
    const srv2: Api.LiveMessage = {
      id: 2,
      subject: "t.live.r1.bootstrap",
      data: { type: "bootstrap.stage", stage: "inspecting", message: "Inspecting repo" },
      at: "2026-12-06T05:00:02.000Z",
    };
    const afterHydrate = mergeBootstrapLogEntries(afterLive, [srv1, srv2], "server");
    assert.equal(
      afterHydrate.length,
      3,
      "server id=1 must NOT collide with or drop client live id=1",
    );

    // Reconnect re-hydrates server log with srv1, srv2, plus missed srv3 (namespaced boot:r1:3)
    const srv3: Api.LiveMessage = {
      id: 3,
      entryId: "boot:r1:3",
      seq: 3,
      subject: "t.live.r1.bootstrap",
      data: { type: "text_delta", delta: "Done inspecting" },
      at: "2026-12-06T05:00:06.000Z",
    };
    const afterReconnect = mergeBootstrapLogEntries(afterHydrate, [srv1, srv2, srv3], "server");
    assert.equal(afterReconnect.length, 4, "reconnect must deduplicate srv1/srv2 and append srv3");

    // Duplicate live delivery carrying same server seq/entryId is also deduplicated
    const dupLive3: Api.LiveMessage = {
      id: 99,
      entryId: "boot:r1:3",
      seq: 3,
      subject: "t.live.r1.bootstrap",
      data: { type: "text_delta", delta: "Done inspecting" },
      at: "2026-12-06T05:00:06.000Z",
    };
    const afterDupLive = mergeBootstrapLogEntries(afterReconnect, [dupLive3], "live");
    assert.equal(afterDupLive.length, 4, "live frame matching server boot:r1:3 must deduplicate");
  });
});
