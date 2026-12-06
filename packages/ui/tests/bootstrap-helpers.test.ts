import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Api from "../src/app/api.ts";
import {
  runtimePrepareFailureKey,
  shouldShowRuntimePrepareScreen,
} from "../src/app/bootstrap-helpers.ts";

describe("shouldShowRuntimePrepareScreen — Issue #124 Preparing Machine failure lifecycle", () => {
  const failedPrep: Api.RunRuntimePrepareState = {
    status: "failed",
    stage: "prepare_artifacts",
    machineId: "gpu-node-01",
    image: "ghcr.io/thermite-demo/cuda-12.4:latest",
    detail: "HTTP 502 while staging artifact",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_074_000,
  };

  it("stays true for status='paused' or 'running' with runtimePrepare.status='failed' on initial prepare", () => {
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 1, runtimePrepare: failedPrep },
        0,
      ),
      true,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "running", judgeEpoch: 1, runtimePrepare: failedPrep },
        0,
      ),
      true,
    );
    // Closed or completed runs never remain on Preparing Machine
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "closed", judgeEpoch: 1, runtimePrepare: failedPrep },
        0,
      ),
      false,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "completed", judgeEpoch: 1, runtimePrepare: failedPrep },
        0,
      ),
      false,
    );
  });

  it("stays true for Epoch E+1 failures when latestAttemptEpoch < judgeEpoch, and hides once Epoch E+1 has attempts", () => {
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 2, runtimePrepare: failedPrep },
        4,
        { latestAttemptEpoch: 1 },
      ),
      true,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 2, runtimePrepare: failedPrep },
        5,
        { latestAttemptEpoch: 2 },
      ),
      false,
    );
  });

  it("respects dismissedFailedPrepKey and automatically re-opens when a fresh updatedAt failure lands or retry starts", () => {
    const key1 = runtimePrepareFailureKey("r1", failedPrep);
    assert.equal(key1, "r1:1700000074000");

    // Dismissing current failure via Open run reveals Run Workspace
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 1, runtimePrepare: failedPrep },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      false,
    );

    // Fresh failure with a new updatedAt automatically re-opens Preparing Machine
    const newerFailure: Api.RunRuntimePrepareState = {
      ...failedPrep,
      updatedAt: 1_700_000_120_000,
    };
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { runId: "r1", status: "paused", judgeEpoch: 1, runtimePrepare: newerFailure },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      true,
    );

    // Retrying prepare (active status) always shows Preparing Machine even with old dismissed key
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          runId: "r1",
          status: "running",
          judgeEpoch: 1,
          runtimePrepare: { ...failedPrep, status: "preparing" },
        },
        0,
        { dismissedFailedPrepKey: key1 },
      ),
      true,
    );
  });
});
