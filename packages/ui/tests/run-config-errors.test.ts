import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PolicyGrant } from "@thermite/core/policy";
import type * as Api from "../src/app/api.ts";
import {
  applyPathChipToInput,
  buildCloneCampaignPayload,
  buildPathChipSuggestions,
  canGrantEditJudge,
  canGrantEditRun,
  detectConfigError,
  detectPendingCampaignRevision,
  extractDisallowedPaths,
  parseConfigQueryParam,
} from "../src/app/run-config-errors.ts";

function makeGrant(overrides: Partial<PolicyGrant>): PolicyGrant {
  return {
    id: "g-1",
    label: "test",
    principalKind: "operator_token",
    capabilities: ["runs:read"],
    grantedBy: "owner-1",
    ...overrides,
  };
}

describe("extractDisallowedPaths & path chip helpers", () => {
  it("parses single and multiple disallowed paths cleanly and strips quotes and trailing clauses", () => {
    assert.deepEqual(
      extractDisallowedPaths(
        "Trial loop paused after 3 errors: Disallowed editable path(s): build.zig, zig/src/kernels/gemm.zig (allowed: src/**)",
      ),
      ["build.zig", "zig/src/kernels/gemm.zig"],
    );
    assert.deepEqual(
      extractDisallowedPaths(
        'Disallowed editable paths: `./src/app.ts`, "tests/unit.test.ts", ./src/app.ts; fix editable_paths',
      ),
      ["src/app.ts", "tests/unit.test.ts"],
    );
    assert.deepEqual(extractDisallowedPaths("No path violation here"), []);
  });

  it("builds file, directory glob, and allow-all chips while skipping already-configured entries", () => {
    const chips = buildPathChipSuggestions(["build.zig", "zig/src/kernels/gemm.zig"], ["src/**"]);
    assert.deepEqual(
      chips.map((c) => c.pattern),
      ["build.zig", "zig/src/kernels/gemm.zig", "zig/src/kernels/**", "**"],
    );
    assert.equal(chips[0]?.label, "+ Add build.zig");
    assert.equal(chips[2]?.label, "+ Add zig/src/kernels/**");
    assert.equal(chips[3]?.label, "+ Allow all (**)");

    // Omits already-present paths and omits ** when editable_paths is already unrestricted
    const alreadyOpen = buildPathChipSuggestions(["build.zig"], ["**"]);
    assert.deepEqual(
      alreadyOpen.map((c) => c.pattern),
      ["build.zig"],
    );
  });

  it("applies path chips to comma-separated input without duplicates", () => {
    assert.equal(applyPathChipToInput("src/**", "build.zig"), "src/**, build.zig");
    assert.equal(applyPathChipToInput("src/**, build.zig", "build.zig"), "src/**, build.zig");
    assert.equal(applyPathChipToInput("**", "build.zig"), "build.zig");
    assert.equal(applyPathChipToInput("src/**, build.zig", "**"), "**");
  });
});

describe("detectConfigError", () => {
  const pausedRun = { status: "paused" as const };

  it("promotes Disallowed editable path(s) trial_err needs with parsed chips and paths focus", () => {
    const need: Api.NeedSummary = {
      needId: "need_trial_err_1",
      runId: "run-1",
      kind: "custom",
      summary:
        "Trial loop paused after 3 errors: Disallowed editable path(s): build.zig, zig/src/kernels/gemm.zig",
      status: "open",
    };
    const err = detectConfigError(pausedRun, [need], [], [], ["src/**"]);
    assert.ok(err);
    assert.equal(err.kind, "editable_paths");
    assert.equal(err.code, "trial_err");
    assert.equal(err.ctaLabel, "Edit editable paths");
    assert.equal(err.focusSection, "paths");
    assert.equal(err.needId, "need_trial_err_1");
    assert.deepEqual(err.disallowedPaths, ["build.zig", "zig/src/kernels/gemm.zig"]);
    assert.equal(err.pathChips.length, 4);
  });

  it("detects build_loop and epoch_baseline pauses with commands focus", () => {
    const buildNeed: Api.NeedSummary = {
      needId: "need_build_1",
      runId: "run-1",
      kind: "build_loop",
      summary: "5 identical build failures on lane-1",
      status: "open",
    };
    const buildErr = detectConfigError(pausedRun, [buildNeed], [], []);
    assert.ok(buildErr);
    assert.equal(buildErr.kind, "build_loop");
    assert.equal(buildErr.focusSection, "commands");
    assert.equal(buildErr.ctaLabel, "Edit build & eval");
    assert.equal(buildErr.needId, "need_build_1");

    const baselineEvents: Api.EventListItem[] = [
      {
        seq: 10,
        at: 1000,
        type: "run.status_changed",
        runId: "run-1",
        machineId: null,
        payload: { status: "paused", reason: "epoch_baseline_failed" },
      },
    ];
    const baseErr = detectConfigError(pausedRun, [], baselineEvents, []);
    assert.ok(baseErr);
    assert.equal(baseErr.kind, "epoch_baseline");
    assert.equal(baseErr.focusSection, "commands");
  });

  it("detects invalid_yaml and missing_campaign pauses with yaml focus", () => {
    const events: Api.EventListItem[] = [
      {
        seq: 4,
        at: 1000,
        type: "run.status_changed",
        runId: "run-1",
        machineId: null,
        payload: { status: "paused", reason: "invalid_yaml" },
      },
    ];
    const err = detectConfigError(pausedRun, [], events, []);
    assert.ok(err);
    assert.equal(err.kind, "invalid_yaml");
    assert.equal(err.code, "invalid_yaml");
    assert.equal(err.focusSection, "yaml");
    assert.equal(err.ctaLabel, "Fix campaign YAML");
  });

  it("never hijacks model_error needs or fires on terminal / bootstrap runs", () => {
    const modelNeed: Api.NeedSummary = {
      needId: "need_model_1",
      runId: "run-1",
      kind: "model_error",
      summary: "provider_auth failed for anthropic",
      status: "open",
    };
    assert.equal(detectConfigError(pausedRun, [modelNeed], [], []), null);
    assert.equal(detectConfigError({ status: "closed" }, [], [], []), null);
    assert.equal(detectConfigError({ status: "completed" }, [], [], []), null);
    assert.equal(detectConfigError({ status: "bootstrapping" }, [], [], []), null);
    assert.equal(detectConfigError({ status: "awaiting_confirmation" }, [], [], []), null);
  });
});

describe("query params, grant capability helpers, clone payload & pending revision detection", () => {
  it("parses valid config query params and rejects invalid values", () => {
    assert.equal(parseConfigQueryParam("paths"), "paths");
    assert.equal(parseConfigQueryParam("COMMANDS"), "commands");
    assert.equal(parseConfigQueryParam("runtime"), "runtime");
    assert.equal(parseConfigQueryParam("RUNTIME"), "runtime");
    assert.equal(parseConfigQueryParam("limits"), "limits");
    assert.equal(parseConfigQueryParam("yaml"), "yaml");
    assert.equal(parseConfigQueryParam("history"), "history");
    assert.equal(parseConfigQueryParam("unknown"), null);
    assert.equal(parseConfigQueryParam(undefined), null);
  });

  it("evaluates PolicyGrant edit & edit_judge capabilities and scopes accurately", () => {
    const viewer = makeGrant({ capabilities: ["runs:read"] });
    const operator = makeGrant({ capabilities: ["runs:read", "runs:write"] });
    const delegate = makeGrant({ capabilities: ["runs:*"] });
    const owner = makeGrant({ capabilities: ["*"] });
    const scoped = makeGrant({
      capabilities: ["runs:write", "runs:edit_judge"],
      scope: { runIds: ["run-1"] },
    });

    assert.equal(canGrantEditRun(viewer, "run-1", "cmp-1"), false);
    assert.equal(canGrantEditJudge(viewer, "run-1", "cmp-1"), false);

    assert.equal(canGrantEditRun(operator, "run-1", "cmp-1"), true);
    assert.equal(canGrantEditJudge(operator, "run-1", "cmp-1"), false);

    assert.equal(canGrantEditRun(delegate, "run-1", "cmp-1"), true);
    assert.equal(canGrantEditJudge(delegate, "run-1", "cmp-1"), true);

    assert.equal(canGrantEditRun(owner, "run-1", "cmp-1"), true);
    assert.equal(canGrantEditJudge(owner, "run-1", "cmp-1"), true);

    assert.equal(canGrantEditJudge(scoped, "run-1", "cmp-1"), true);
    assert.equal(canGrantEditJudge(scoped, "run-2", "cmp-1"), false);
    assert.equal(
      canGrantEditRun(makeGrant({ capabilities: ["*"], revoked: true }), "run-1"),
      false,
    );
  });

  it("builds clone payload with -copy suffix cleanly", () => {
    const p1 = buildCloneCampaignPayload("name: matmul\n", {
      sourceName: "matmul",
      repoUrl: "https://example.org/repo",
      sourceRunId: "run-9",
    });
    assert.equal(p1.name, "matmul-copy");
    assert.equal(p1.sourceRunId, "run-9");
    assert.equal(p1.repoUrl, "https://example.org/repo");

    const p2 = buildCloneCampaignPayload("name: matmul-copy\n", { sourceName: "matmul-copy" });
    assert.equal(p2.name, "matmul-copy");
  });

  it("detects queued next_attempt campaign revisions until an attempt runs on the new revision", () => {
    const events: Api.EventListItem[] = [
      {
        seq: 12,
        at: 2000,
        type: "run.campaign_updated",
        runId: "run-1",
        machineId: null,
        payload: {
          revision: 2,
          applyMode: "next_attempt",
          changedFields: ["editable_paths"],
        },
      },
    ];
    const pending = detectPendingCampaignRevision(
      { status: "running", campaignRevision: 2, judgeEpoch: 1 },
      [{ campaignRevision: 1 }],
      events,
    );
    assert.ok(pending);
    assert.equal(pending.revision, 2);
    assert.equal(pending.activeRevision, 1);
    assert.deepEqual(pending.changedFields, ["editable_paths"]);

    // Clears once an attempt is recorded on revision 2
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }, { campaignRevision: 2 }],
        events,
      ),
      null,
    );

    // Does not show for apply_now or paused runs
    assert.equal(
      detectPendingCampaignRevision(
        { status: "paused", campaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }],
        events,
      ),
      null,
    );

    // False positive #1: edited while paused with applyMode='next_attempt', then resumed
    const pausedThenResumed: Api.EventListItem[] = [
      ...events,
      {
        seq: 13,
        at: 2100,
        type: "run.status_changed",
        runId: "run-1",
        machineId: null,
        payload: { status: "running", reason: "resume" },
      },
    ];
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }],
        pausedThenResumed,
      ),
      null,
    );

    // False positive #2: Tier 3 edit bumped judgeEpoch (restarts coordinator immediately)
    const tier3Bumped: Api.EventListItem[] = [
      {
        seq: 14,
        at: 2200,
        type: "run.campaign_updated",
        runId: "run-1",
        machineId: null,
        payload: {
          revision: 3,
          applyMode: "next_attempt",
          epochBumped: true,
          changedFields: ["run"],
        },
      },
    ];
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 3, judgeEpoch: 2 },
        [{ campaignRevision: 1 }],
        tier3Bumped,
      ),
      null,
    );

    // False positive #3: missing/empty applyMode never treated as queued
    const missingApplyMode: Api.EventListItem[] = [
      {
        seq: 15,
        at: 2300,
        type: "run.campaign_updated",
        runId: "run-1",
        machineId: null,
        payload: {
          revision: 2,
          changedFields: ["editable_paths"],
        },
      },
    ];
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }],
        missingApplyMode,
      ),
      null,
    );

    // False positive #4: epoch baseline already recorded at campaignRevision >= rev, or no prior attempts (latestAttemptRev === 0)
    const baselineRecorded: Api.EventListItem[] = [
      ...events,
      {
        seq: 16,
        at: 2400,
        type: "run.epoch_baseline_recorded",
        runId: "run-1",
        machineId: null,
        payload: { judgeEpoch: 1, campaignRevision: 2, status: "measured" },
      },
    ];
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }],
        baselineRecorded,
      ),
      null,
    );
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, judgeEpoch: 1 },
        [],
        events,
      ),
      null,
    );

    // Server ground-truth activeCampaignRevision: clears immediately once active turn is on rev N
    assert.equal(
      detectPendingCampaignRevision(
        { status: "running", campaignRevision: 2, activeCampaignRevision: 2, judgeEpoch: 1 },
        [{ campaignRevision: 1 }],
        events,
      ),
      null,
    );
    // Server ground-truth activeCampaignRevision < rev reports exact activeRevision even before Attempt 1 submits
    const activeOlder = detectPendingCampaignRevision(
      { status: "running", campaignRevision: 2, activeCampaignRevision: 0, judgeEpoch: 1 },
      [],
      events,
    );
    assert.ok(activeOlder);
    assert.equal(activeOlder.revision, 2);
    assert.equal(activeOlder.activeRevision, 0);
  });
});
