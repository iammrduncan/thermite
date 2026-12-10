import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actionToJsonSchema,
  CORE_ACTIONS,
  type CoreActionHandlers,
  compileMcpTools,
  createDoorExecutor,
  type DoorAuditEntry,
  EpochBaselineSummarySchema,
  getCoreAction,
} from "../src/api/index.ts";
import {
  applyCampaignManifestPatch,
  buildUnifiedDiff,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  getCampaignFieldTiers,
  isDefaultEditablePaths,
  manifestToRunConfig,
  needsTeacherBootstrap,
  normalizeEditablePath,
  normalizeEditablePaths,
  parseCampaignYaml,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
  renderCampaignYaml,
  validateEditablePaths,
} from "../src/campaign/index.ts";
import { isThermiteError } from "../src/errors.ts";
import {
  createInitialState,
  MAX_CAMPAIGN_REVISIONS,
  type RunConfig,
  reduce,
  replay,
} from "../src/machine/index.ts";
import {
  CORE_CAPABILITIES,
  capabilityMatches,
  checkPolicyAccess,
  createGrantFromProfile,
  evaluatePolicy,
  type PolicyGrant,
} from "../src/policy/index.ts";

const NOW = Date.parse("2026-12-04T07:00:00Z");
const OWNER = { principalId: "owner-1", principalKind: "owner_session" as const, grantId: "g-own" };

const BASE_YAML = `# Primary benchmark campaign
name: matmul-cpu
mode: hill_climb
repo: https://github.com/example/matmul.git
device: cpu
editable_paths: ["src/**"]
build: "make -j"
run: "./bench --n=512"
check: "./verify"
score: { metric: time_ms, direction: min, minEffect: 0.03 }
guards:
  - { metric: max_err, op: "<=", value: 0.001 }
# Hidden held-out test cases must survive edits verbatim
cases:
  small: { n: 64, tag: smoke }
  secret: { n: 2048, hidden: true, seed: 42 }
git: { onChampion: none }
live: false
`;

function mustParse(yaml: string) {
  const res = parseCampaignYaml(yaml);
  assert.equal(res.valid, true, `expected valid YAML, got: ${res.errors.join("; ")}`);
  assert.ok(res.manifest);
  return res.manifest;
}

function baseRunConfig(over: Partial<RunConfig> = {}): RunConfig {
  return { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" }, ...over };
}

describe("@thermite/core/campaign YAML parsing, normalization, patching & unified diff", () => {
  it("parses, normalizes editable_paths, validates unsafe paths, and round-trips rendered YAML", () => {
    const manifest = mustParse(BASE_YAML);
    assert.equal(manifest.name, "matmul-cpu");
    assert.equal(manifest.score.metric, "time_ms");
    assert.equal(manifest.cases?.secret?.hidden, true);
    assert.equal(needsTeacherBootstrap(manifest), false);
    assert.equal(needsTeacherBootstrap({ mode: "hill_climb", objective: "speed up" }), true);

    const cfg = manifestToRunConfig(manifest);
    assert.equal(cfg.mode, "hill_climb");
    assert.equal(cfg.live, false);

    assert.equal(normalizeEditablePath("./src/"), "src/**");
    assert.equal(normalizeEditablePath("."), "**");
    assert.deepEqual(normalizeEditablePaths(["./src/", "src/**", "build.zig"]), [
      "src/**",
      "build.zig",
    ]);
    assert.equal(isDefaultEditablePaths(["**"]), true);
    assert.equal(isDefaultEditablePaths(["src/**"]), false);

    const bad = validateEditablePaths([
      "src/**",
      "../escape",
      ".git/config",
      ".thermite/x",
      "/etc/passwd",
      "a\0b",
    ]);
    assert.equal(bad.valid, false);
    assert.deepEqual(bad.normalized, ["src/**"]);
    assert.equal(bad.invalid.length, 5);

    const rendered = renderCampaignYaml(manifest);
    const reparsed = mustParse(rendered);
    assert.equal(canonicalizeJudgeContract(manifest), canonicalizeJudgeContract(reparsed));
    assert.deepEqual(reparsed.cases, manifest.cases);
    assert.deepEqual(reparsed.guards, manifest.guards);
  });

  it("applies typed patches with null-clearing and rejects unsafe editable_paths", () => {
    const base = mustParse(BASE_YAML);
    const updated = applyCampaignManifestPatch(base, {
      editable_paths: ["./src/", "build.zig"],
      score: { minEffect: 0.05, equivalenceBand: 0.01 },
      limits: { timeoutMs: 120_000, maxAttempts: 25 },
      guards: null,
      live: true,
      git: { onChampion: "pr", branch: "thermite/champ", base: "main" },
    });
    assert.deepEqual(updated.editable_paths, ["src/**", "build.zig"]);
    assert.equal(updated.score.minEffect, 0.05);
    assert.equal(updated.score.equivalenceBand, 0.01);
    assert.equal(updated.score.metric, "time_ms");
    assert.equal(updated.limits?.timeoutMs, 120_000);
    assert.equal(updated.limits?.maxAttempts, 25);
    assert.equal(updated.guards, undefined);
    assert.equal(updated.live, true);
    assert.deepEqual(updated.git, { onChampion: "pr", branch: "thermite/champ", base: "main" });

    assert.throws(
      () => applyCampaignManifestPatch(base, { editable_paths: ["../secrets"] }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  });

  it("surgically patches top-level YAML keys while preserving comments and untouched hidden cases", () => {
    const base = mustParse(BASE_YAML);
    const next = applyCampaignManifestPatch(base, {
      editable_paths: ["src/**", "build.zig"],
      limits: { timeoutMs: 90_000 },
    });
    const patched = patchCampaignYamlTopLevel(
      BASE_YAML,
      ["editable_paths", "limits.timeoutMs"],
      next,
    );
    assert.match(patched, /# Primary benchmark campaign/);
    assert.match(patched, /# Hidden held-out test cases must survive edits verbatim/);
    assert.ok(patched.includes("  secret: { n: 2048, hidden: true, seed: 42 }"));
    assert.match(patched, /editable_paths: \["src\/\*\*", build\.zig\]/);
    assert.match(patched, /limits: \{ timeoutMs: 90000 \}/);

    const diff = buildUnifiedDiff(BASE_YAML, patched);
    assert.match(diff, /^--- a\/campaign\.yaml\n\+\+\+ b\/campaign\.yaml\n@@ -/);
    assert.match(diff, /-editable_paths: \["src\/\*\*"\]/);
    assert.match(diff, /\+editable_paths: \["src\/\*\*", build\.zig\]/);
    const changedDiffLines = diff
      .split("\n")
      .filter(
        (l) =>
          (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"),
      );
    assert.equal(
      changedDiffLines.some((l) => l.includes("secret:")),
      false,
      "untouched cases must not appear as changed",
    );
    assert.equal(buildUnifiedDiff(BASE_YAML, BASE_YAML), "");

    // Alias replacement (editablePaths -> editable_paths) leaves no duplicate keys
    const aliasYaml = 'name: x\nmode: hill_climb\neditablePaths: ["src/**"]\nrun: ./b\n';
    const aliasBase = mustParse(aliasYaml);
    const aliasNext = applyCampaignManifestPatch(aliasBase, { editable_paths: ["lib/**"] });
    const aliasPatched = patchCampaignYamlTopLevel(aliasYaml, ["editable_paths"], aliasNext);
    assert.equal(aliasPatched.includes("editablePaths"), false);
    assert.deepEqual(mustParse(aliasPatched).editable_paths, ["lib/**"]);
  });
});

describe("4-tier classifyCampaignDiff & canonicalizeJudgeContract", () => {
  it("classifies every tier accurately across hill_climb, goal, and research modes", () => {
    const base = mustParse(BASE_YAML);
    assert.equal(classifyCampaignDiff(base, base).tier, "none");
    assert.equal(classifyCampaignDiff(base, base).changed, false);

    // Tier 1: hot runtime knobs
    const t1 = applyCampaignManifestPatch(base, {
      live: true,
      git: { onChampion: "push", branch: "bench" },
      limits: { maxAttempts: 40, maxSpendUsd: 12.5, maxTurns: 10, maxDurationMs: 600_000 },
      resources: { cpuCores: 4, memoryMb: 8192 },
      models: { default: { providerKind: "anthropic", modelId: "claude-sonnet-4-5" } },
    });
    const d1 = classifyCampaignDiff(base, t1, { attemptsCount: 3 });
    assert.equal(d1.tier, "runtime");
    assert.equal(d1.epochBumped, false);
    assert.equal(d1.requiresRebaseline, false);
    assert.equal(canonicalizeJudgeContract(base), canonicalizeJudgeContract(t1));

    // Tier 2: safe execution scope (including locked score.minEffect & score.equivalenceBand)
    const t2 = applyCampaignManifestPatch(base, {
      name: "matmul-cpu-renamed",
      editable_paths: ["src/**", "build.zig"],
      objective: "Optimize inner kernel",
      limits: { timeoutMs: 120_000, memoryMb: 4096 },
      tertiaryMetrics: [{ metric: "binary_kb", direction: "min" }],
      score: { minEffect: 0.05, equivalenceBand: 0.01 },
      knowledge: { ownRunOnly: true, readableCollections: ["col-1"], briefingItemIds: [7] },
    });
    const d2 = classifyCampaignDiff(base, t2, { attemptsCount: 5 });
    assert.equal(d2.tier, "scope");
    assert.equal(d2.epochBumped, false);
    assert.equal(d2.requiresRebaseline, false);
    assert.equal(d2.judgeFields.length, 0);
    assert.ok(d2.scopeFields.includes("score.minEffect"));
    assert.ok(d2.scopeFields.includes("score.equivalenceBand"));
    assert.ok(d2.scopeFields.includes("editable_paths"));
    assert.equal(canonicalizeJudgeContract(base), canonicalizeJudgeContract(t2));

    // P2 REQ-099: secondaryMetrics in hill_climb tiebreak neutral primary verdicts -> Tier 3 judge
    const t3Sec = applyCampaignManifestPatch(base, {
      secondaryMetrics: [{ metric: "allocs", direction: "min" }],
    });
    const d3Sec = classifyCampaignDiff(base, t3Sec, { attemptsCount: 5 });
    assert.equal(d3Sec.tier, "judge");
    assert.ok(d3Sec.judgeFields.includes("secondaryMetrics"));
    assert.notEqual(canonicalizeJudgeContract(base), canonicalizeJudgeContract(t3Sec));

    // Tier 3: judge contract (with 0 attempts -> zero ghost epoch; with attempts -> epochBumped)
    const t3 = applyCampaignManifestPatch(base, {
      build: "make -j4",
      run: "./bench --n=1024",
      check: "./verify --strict",
      device: "cuda",
      score: { metric: "gflops", direction: "max" },
      guards: [{ metric: "max_err", op: "<=", value: 0.0001 }],
      cases: { small: { n: 128 }, secret: { n: 4096, hidden: true } },
    });
    const d3Zero = classifyCampaignDiff(base, t3, { attemptsCount: 0 });
    assert.equal(d3Zero.tier, "judge");
    assert.equal(d3Zero.requiresRebaseline, true);
    assert.equal(d3Zero.epochBumped, false);
    assert.equal(d3Zero.requiresJudgeConfirmation, false);
    const d3WithAtt = classifyCampaignDiff(base, t3, { hasCurrentEpochAttempts: true });
    assert.equal(d3WithAtt.tier, "judge");
    assert.equal(d3WithAtt.epochBumped, true);
    assert.equal(d3WithAtt.requiresJudgeConfirmation, true);
    assert.notEqual(canonicalizeJudgeContract(base), canonicalizeJudgeContract(t3));

    // Research mode: device is Tier 2 (scope); topic/questions/seeds are Tier 3 (judge)
    const resBase = mustParse(
      'name: lit\nmode: research\ndevice: cpu\ntopic: attention\nquestions: ["q1"]\nseeds: ["https://example.org/a"]\n',
    );
    const resDev = applyCampaignManifestPatch(resBase, { device: "cuda", maxRounds: 8 });
    const dResDev = classifyCampaignDiff(resBase, resDev, { attemptsCount: 2 });
    assert.equal(dResDev.tier, "scope");
    assert.ok(dResDev.scopeFields.includes("device"));
    assert.equal(canonicalizeJudgeContract(resBase), canonicalizeJudgeContract(resDev));

    const resTopic = applyCampaignManifestPatch(resBase, { topic: "sparse attention" });
    assert.equal(classifyCampaignDiff(resBase, resTopic, { attemptsCount: 1 }).tier, "judge");
    assert.notEqual(canonicalizeJudgeContract(resBase), canonicalizeJudgeContract(resTopic));

    // Reserved Tier 3 fields: judge_files and env via prevRaw/nextRaw
    const dReserved = classifyCampaignDiff(base, base, {
      attemptsCount: 1,
      prevRaw: parseSimpleYaml(BASE_YAML),
      nextRaw: {
        ...parseSimpleYaml(BASE_YAML),
        judge_files: { "eval.py": "v2" },
        env: { THREADS: "4" },
      },
    });
    assert.equal(dReserved.tier, "judge");
    assert.deepEqual(dReserved.judgeFields, ["judge_files", "env"]);

    // Tier 4: immutable identity (mode, repo, kit, knowledge.collectionId, base_ref after attempts)
    const modeChanged = { ...base, mode: "goal" as const };
    const d4 = classifyCampaignDiff(base, modeChanged, { attemptsCount: 1 });
    assert.equal(d4.tier, "immutable");
    assert.deepEqual(d4.immutableFields, ["mode"]);

    const baseRefBefore = classifyCampaignDiff(base, base, {
      attemptsCount: 0,
      prevRaw: { base_ref: "main" },
      nextRaw: { base_ref: "v2" },
    });
    assert.equal(baseRefBefore.tier, "judge");
    const baseRefAfter = classifyCampaignDiff(base, base, {
      attemptsCount: 1,
      prevRaw: { base_ref: "main" },
      nextRaw: { base_ref: "v2" },
    });
    assert.equal(baseRefAfter.tier, "immutable");
    assert.deepEqual(baseRefAfter.immutableFields, ["base_ref"]);

    const tiersHc = getCampaignFieldTiers("hill_climb", 1);
    assert.ok(tiersHc.judgeFields.includes("device"));
    assert.ok(tiersHc.immutableFields.includes("base_ref"));
    const tiersRes = getCampaignFieldTiers("research", 0);
    assert.ok(tiersRes.scopeFields.includes("device"));
    assert.ok(tiersRes.judgeFields.includes("base_ref"));
    assert.ok(tiersHc.scopeFields.includes("score.maxBlocks"));
  });

  it("MED-05: parses score.maxBlocks (4 | 6 | 8, alias max_blocks), rejects invalid values, and classifies as Tier 2 scope", () => {
    const p6 = parseCampaignYaml(
      "name: hc-blocks\nmode: hill_climb\nrun: ./bench\nscore: { metric: time_s, direction: min, min_effect: 0.03, max_blocks: 6 }\n",
    );
    assert.equal(p6.valid, true, p6.errors.join("; "));
    assert.equal(p6.manifest?.score.maxBlocks, 6);

    const p8 = parseCampaignYaml(
      "name: hc-blocks\nmode: hill_climb\nrun: ./bench\nscore: { metric: time_s, direction: min, maxBlocks: 8 }\n",
    );
    assert.equal(p8.valid, true, p8.errors.join("; "));
    assert.equal(p8.manifest?.score.maxBlocks, 8);

    for (const bad of [2, 3, 5, 7, 10]) {
      const pBad = parseCampaignYaml(
        `name: hc-bad\nmode: hill_climb\nrun: ./bench\nscore: { metric: time_s, direction: min, max_blocks: ${bad} }\n`,
      );
      assert.equal(pBad.valid, false, `expected max_blocks=${bad} to fail validation`);
    }

    const base = mustParse(BASE_YAML);
    assert.equal(base.score.maxBlocks, undefined);
    const patched6 = applyCampaignManifestPatch(base, { score: { maxBlocks: 6 } });
    assert.equal(patched6.score.maxBlocks, 6);
    const diff6 = classifyCampaignDiff(base, patched6, { attemptsCount: 3, hasChampion: true });
    assert.equal(diff6.tier, "scope");
    assert.equal(diff6.epochBumped, false);
    assert.deepEqual(diff6.scopeFields, ["score.maxBlocks"]);

    // Explicit 4 matches default undefined without epoch bump or diff noise
    const patched4 = applyCampaignManifestPatch(base, { score: { maxBlocks: 4 } });
    assert.equal(classifyCampaignDiff(base, patched4, { attemptsCount: 1 }).tier, "none");

    // Round-trip render preserves score.maxBlocks
    const rendered = renderCampaignYaml(patched6);
    assert.equal(mustParse(rendered).score.maxBlocks, 6);
  });
});

describe("Sans-I/O state machine: campaign revisions, judge epochs & hazard #1", () => {
  it("pins run.mode against run.config_updated and run.campaign_updated (Hazard #1)", () => {
    const s1 = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r1",
        campaignId: "c1",
        mode: "hill_climb",
        config: baseRunConfig(),
        campaignYaml: BASE_YAML,
        yamlSha256: "sha256:y0",
        judgeContractDigest: "sha256:j0",
        repoId: "matmul-cpu",
      },
      1000,
    ).state;
    assert.equal(s1.runs.r1?.campaignRevision, 0);
    assert.equal(s1.runs.r1?.judgeEpoch, 1);
    assert.equal(s1.runs.r1?.repoId, "matmul-cpu");
    assert.equal(s1.runs.r1?.campaignRevisions?.length, 1);

    const s2 = reduce(
      s1,
      {
        type: "run.config_updated",
        runId: "r1",
        patch: { mode: "research", live: true },
        actor: OWNER,
      },
      1010,
    ).state;
    assert.equal(s2.runs.r1?.mode, "hill_climb");
    assert.equal(s2.runs.r1?.config.mode, "hill_climb");
    assert.equal(s2.runs.r1?.config.live, true);

    const s3 = reduce(
      s2,
      {
        type: "run.campaign_updated",
        runId: "r1",
        yaml: BASE_YAML,
        yamlSha256: "sha256:y1",
        tier: "runtime",
        changedFields: ["live"],
        judgeContractDigest: "sha256:j0",
        configPatch: { mode: "goal", live: false },
        actor: OWNER,
      },
      1020,
    ).state;
    assert.equal(s3.runs.r1?.mode, "hill_climb");
    assert.equal(s3.runs.r1?.config.mode, "hill_climb");
  });

  it("enforces zero ghost epochs, champion carry-forward, baseline recording, and cross-epoch promotion guard", () => {
    let s = replay(createInitialState(), [
      {
        now: 1000,
        event: {
          type: "run.created",
          runId: "r1",
          campaignId: "c1",
          mode: "hill_climb",
          config: baseRunConfig(),
          campaignYaml: BASE_YAML,
          yamlSha256: "sha256:y0",
          judgeContractDigest: "sha256:j0",
        },
      },
      // Tier 3 edit with 0 attempts -> zero ghost epoch (judgeEpoch stays 1, baseline pending)
      {
        now: 1010,
        event: {
          type: "run.campaign_updated",
          runId: "r1",
          yaml: BASE_YAML.replace("./bench --n=512", "./bench --n=256"),
          yamlSha256: "sha256:y1",
          tier: "judge",
          changedFields: ["run"],
          epochBumped: true,
          judgeContractDigest: "sha256:j1",
          actor: OWNER,
        },
      },
    ]);
    assert.equal(s.runs.r1?.campaignRevision, 1);
    assert.equal(s.runs.r1?.judgeEpoch, 1, "must not create ghost epoch when 0 attempts exist");
    assert.equal(s.runs.r1?.epochBaseline?.status, "pending");
    assert.equal(s.runs.r1?.epochBaseline?.judgeEpoch, 1);

    // Record baseline, submit + judge + promote attempt a1 in Epoch 1
    s = replay(s, [
      {
        now: 1020,
        event: {
          type: "run.epoch_baseline_recorded",
          runId: "r1",
          judgeEpoch: 1,
          campaignRevision: 1,
          baseCommitRef: "HEAD",
          status: "measured",
          primary: 2.5,
          metrics: { verifiersPassed: 3 },
        },
      },
      {
        now: 1030,
        event: {
          type: "attempt.submitted",
          runId: "r1",
          attemptId: "a1",
          laneId: "lane-1",
          commitRef: "commit-a1",
          summary: "tile loop",
        },
      },
      {
        now: 1040,
        event: {
          type: "attempt.judged",
          runId: "r1",
          attemptId: "a1",
          verdict: { outcome: "improve", metricDelta: 0.2 },
          judgePlugin: "judge-stat",
          judgeVersion: "1.0.0",
          judgeDigest: "sha256:snap1",
        },
      },
      {
        now: 1045,
        event: {
          type: "advisor.completed",
          runId: "r1",
          role: "auditor",
          targetId: "a1",
          finding: { kind: "clean", summary: "ok" },
        },
      },
      {
        now: 1050,
        event: {
          type: "attempt.promoted",
          runId: "r1",
          attemptId: "a1",
          commitRef: "commit-a1",
          metricDelta: 0.2,
          actor: OWNER,
        },
      },
    ]);
    assert.equal(s.attempts.a1?.campaignRevision, 1);
    assert.equal(s.attempts.a1?.judgeEpoch, 1);
    assert.equal(s.attempts.a1?.verdicts[0]?.judgeDigest, "sha256:snap1");
    assert.equal(s.runs.r1?.championAttemptId, "a1");
    assert.equal(s.runs.r1?.epochBaseline?.measuredAt, 1020);
    assert.deepEqual(s.runs.r1?.epochBaseline?.metrics, { verifiersPassed: 3 });

    // Tier 3 edit now bumps Epoch 1 -> 2, carries forward a1 commit, clears championAttemptId
    s = reduce(
      s,
      {
        type: "run.campaign_updated",
        runId: "r1",
        yaml: BASE_YAML.replace("./bench --n=512", "./bench --n=1024"),
        yamlSha256: "sha256:y2",
        tier: "judge",
        changedFields: ["run"],
        epochBumped: true,
        judgeContractDigest: "sha256:j2",
        actor: OWNER,
      },
      1060,
    ).state;
    assert.equal(s.runs.r1?.campaignRevision, 2);
    assert.equal(s.runs.r1?.judgeEpoch, 2);
    assert.equal(s.runs.r1?.championAttemptId, undefined);
    assert.equal(s.runs.r1?.epochChampions?.["1"], "a1");
    assert.equal(s.runs.r1?.epochBaseAttemptId, "a1");
    assert.equal(s.runs.r1?.epochBaseCommitRef, "commit-a1");
    assert.equal(s.runs.r1?.epochBaseline?.status, "pending");
    assert.equal(s.runs.r1?.epochBaseline?.judgeEpoch, 2);
    assert.equal(s.runs.r1?.epochBaseline?.baseCommitRef, "commit-a1");

    // Stale Epoch 1 baseline event must be ignored in Epoch 2
    const staleRes = reduce(
      s,
      {
        type: "run.epoch_baseline_recorded",
        runId: "r1",
        judgeEpoch: 1,
        campaignRevision: 1,
        baseCommitRef: "HEAD",
        status: "failed",
        detail: "late",
      },
      1065,
    );
    assert.equal(staleRes.effects.length, 0);
    assert.equal(staleRes.state.runs.r1?.epochBaseline?.judgeEpoch, 2);

    // Cross-epoch promotion guard rejects promoting Epoch 1 attempt a1 in Epoch 2
    const blockedPromote = reduce(
      s,
      {
        type: "attempt.promoted",
        runId: "r1",
        attemptId: "a1",
        commitRef: "commit-a1",
        metricDelta: 0.2,
        actor: OWNER,
      },
      1070,
    );
    assert.equal(blockedPromote.effects.length, 0);
    assert.equal(blockedPromote.state.runs.r1?.championAttemptId, undefined);

    // Rejudging a1 under Epoch 2 (and clearing auditor) allows promoting a1 in Epoch 2
    let rejudged = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "r1",
        attemptId: "a1",
        rejudgeOf: "a1",
        verdict: { outcome: "improve", metricDelta: 0.15 },
        judgePlugin: "judge-stat",
        judgeVersion: "1.0.0",
        judgeEpoch: 2,
        judgeDigest: "sha256:snap2",
      },
      1080,
    ).state;
    rejudged = reduce(
      rejudged,
      {
        type: "advisor.completed",
        runId: "r1",
        role: "auditor",
        targetId: "a1",
        finding: { kind: "clean", summary: "ok" },
      },
      1085,
    ).state;
    const allowedPromote = reduce(
      rejudged,
      {
        type: "attempt.promoted",
        runId: "r1",
        attemptId: "a1",
        commitRef: "commit-a1",
        metricDelta: 0.15,
        actor: OWNER,
      },
      1090,
    );
    assert.ok(allowedPromote.effects.length > 0);
    assert.equal(allowedPromote.state.runs.r1?.championAttemptId, "a1");
  });

  it("caps campaignRevisions at 50, resets build_loop lane streaks on build edit, and rejects terminal runs", () => {
    let s = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r2",
        campaignId: "c2",
        mode: "hill_climb",
        config: baseRunConfig({ identicalBuildLimit: 2 }),
        campaignYaml: BASE_YAML,
        yamlSha256: "sha256:0",
        judgeContractDigest: "sha256:j0",
      },
      1000,
    ).state;
    // Trigger build_loop on lane-1
    s = replay(s, [
      {
        now: 1001,
        event: {
          type: "machine.enrolled",
          machineId: "m1",
          devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
        },
      },
      {
        now: 1002,
        event: { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "ok" },
      },
      {
        now: 1003,
        event: {
          type: "job.dispatched",
          jobId: "j1",
          runId: "r2",
          laneId: "lane-1",
          machineId: "m1",
          deviceIds: ["cpu0"],
          kind: "build",
          deadlineAt: 9999,
        },
      },
      {
        now: 1004,
        event: {
          type: "job.finished",
          jobId: "j1",
          machineId: "m1",
          outcome: "invalid",
          errorHash: "err1",
        },
      },
      {
        now: 1005,
        event: {
          type: "job.dispatched",
          jobId: "j2",
          runId: "r2",
          laneId: "lane-1",
          machineId: "m1",
          deviceIds: ["cpu0"],
          kind: "build",
          deadlineAt: 9999,
        },
      },
      {
        now: 1006,
        event: {
          type: "job.finished",
          jobId: "j2",
          machineId: "m1",
          outcome: "invalid",
          errorHash: "err1",
        },
      },
    ]);
    assert.equal(s.runs.r2?.lanes["lane-1"]?.pauseReason, "build_loop");
    assert.equal(s.runs.r2?.lanes["lane-1"]?.identicalInvalidStreak, 2);

    // Editing build resets identicalInvalidStreak and reactivates build_loop lane
    s = reduce(
      s,
      {
        type: "run.campaign_updated",
        runId: "r2",
        yaml: BASE_YAML.replace("make -j", "make -j2"),
        yamlSha256: "sha256:b1",
        tier: "judge",
        changedFields: ["build"],
        judgeContractDigest: "sha256:j1",
        actor: OWNER,
      },
      1010,
    ).state;
    assert.equal(s.runs.r2?.lanes["lane-1"]?.identicalInvalidStreak, 0);
    assert.equal(s.runs.r2?.lanes["lane-1"]?.status, "active");

    // 60 edits stay bounded to MAX_CAMPAIGN_REVISIONS (50)
    for (let i = 1; i <= 60; i += 1) {
      s = reduce(
        s,
        {
          type: "run.campaign_updated",
          runId: "r2",
          yaml: BASE_YAML,
          yamlSha256: `sha256:r${i}`,
          tier: "scope",
          changedFields: ["name"],
          judgeContractDigest: "sha256:j1",
          actor: OWNER,
        },
        2000 + i,
      ).state;
    }
    assert.equal(s.runs.r2?.campaignRevisions?.length, MAX_CAMPAIGN_REVISIONS);
    assert.equal(s.runs.r2?.campaignRevisions?.at(-1)?.revision, 61);

    // Terminal run rejects run.campaign_updated
    const closed = reduce(
      s,
      { type: "run.status_changed", runId: "r2", status: "closed", reason: "done", actor: OWNER },
      3000,
    ).state;
    const afterClosed = reduce(
      closed,
      {
        type: "run.campaign_updated",
        runId: "r2",
        yaml: BASE_YAML,
        yamlSha256: "sha256:nope",
        tier: "scope",
        changedFields: ["name"],
        judgeContractDigest: "sha256:j1",
        actor: OWNER,
      },
      3010,
    );
    assert.equal(afterClosed.effects.length, 0);
    assert.equal(afterClosed.state.runs.r2?.campaignRevision, 61);
  });
});

describe("PolicyGrant runs:edit_judge matrix & CORE_ACTIONS contract", () => {
  it("enforces viewer/operator/autonomous_delegate/owner/internal principal rules", () => {
    assert.ok(CORE_CAPABILITIES.includes("runs:edit_judge"));
    assert.equal(capabilityMatches("runs:*", "runs:edit_judge"), true);
    assert.equal(capabilityMatches("*", "runs:edit_judge"), true);
    assert.equal(capabilityMatches("runs:write", "runs:edit_judge"), false);

    const viewer = createGrantFromProfile({
      id: "g-v",
      label: "V",
      profile: "viewer",
      grantedBy: "o",
    });
    const operator = createGrantFromProfile({
      id: "g-op",
      label: "Op",
      profile: "operator",
      grantedBy: "o",
    });
    const opWithJudge = createGrantFromProfile({
      id: "g-opj",
      label: "OpJ",
      profile: "operator",
      extraCapabilities: ["runs:edit_judge"],
      grantedBy: "o",
    });
    const delegate = createGrantFromProfile({
      id: "g-del",
      label: "Del",
      profile: "autonomous_delegate",
      scope: { runIds: ["r-allowed"] },
      grantedBy: "o",
    });
    const owner = createGrantFromProfile({
      id: "g-own",
      label: "Own",
      profile: "owner",
      grantedBy: "o",
    });

    assert.equal(checkPolicyAccess(viewer, "runs:read", NOW).ok, true);
    assert.equal(checkPolicyAccess(viewer, "runs:write", NOW).ok, false);
    assert.equal(checkPolicyAccess(viewer, "runs:edit_judge", NOW).ok, false);

    assert.equal(checkPolicyAccess(operator, "runs:write", NOW).ok, true);
    assert.equal(checkPolicyAccess(operator, "runs:edit_judge", NOW).ok, false);
    assert.equal(checkPolicyAccess(opWithJudge, "runs:edit_judge", NOW).ok, true);

    assert.equal(
      evaluatePolicy(
        delegate,
        { capability: "runs:edit_judge", runId: "r-allowed", principalId: "a1" },
        NOW,
      ).ok,
      true,
    );
    assert.equal(
      evaluatePolicy(
        delegate,
        { capability: "runs:edit_judge", runId: "r-other", principalId: "a1" },
        NOW,
      ).ok,
      false,
    );
    assert.equal(checkPolicyAccess(owner, "runs:edit_judge", NOW).ok, true);

    for (const internalKind of ["run_worker", "run_advisor"] as const) {
      const dec = evaluatePolicy(
        owner,
        { capability: "runs:edit_judge", runId: "r1", principalId: "w1", callerKind: internalKind },
        NOW,
      );
      assert.equal(dec.ok, false);
      if (!dec.ok) assert.equal(dec.code, "FORBIDDEN");
      assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: internalKind }), []);
      const forged = { ...owner, principalKind: internalKind } as unknown as PolicyGrant;
      assert.equal(checkPolicyAccess(forged, "runs:read", NOW).ok, false);
    }
  });

  it("validates runs.update_campaign yaml-xor-patch superRefine, EpochBaselineSummarySchema.metrics, and DoorAuditEntry.scope", async () => {
    const upd = getCoreAction("runs.update_campaign");
    assert.equal(upd.input.safeParse({ runId: "r1" }).success, false);
    assert.equal(
      upd.input.safeParse({ runId: "r1", yaml: BASE_YAML, patch: { live: true } }).success,
      false,
    );
    assert.equal(upd.input.safeParse({ runId: "r1", yaml: BASE_YAML }).success, true);
    assert.equal(
      upd.input.safeParse({ runId: "r1", patch: { editable_paths: ["src/**"] } }).success,
      true,
    );
    assert.equal(actionToJsonSchema(upd).type, "object");

    const baseParsed = EpochBaselineSummarySchema.safeParse({
      judgeEpoch: 2,
      campaignRevision: 3,
      baseCommitRef: "abc123",
      status: "measured",
      metrics: { verifiersPassed: 2, thresholdsPassed: 1 },
    });
    assert.equal(baseParsed.success, true);

    const audits: DoorAuditEntry[] = [];
    const owner = createGrantFromProfile({
      id: "g-own",
      label: "Own",
      profile: "owner",
      grantedBy: "o",
    });
    const handlers: CoreActionHandlers = {
      "runs.get_campaign": (i) => ({
        runId: i.runId,
        campaignId: "c1",
        campaignName: "m",
        mode: "hill_climb",
        status: "running",
        repoUrl: null,
        revision: 0,
        judgeEpoch: 1,
        judgeContractDigest: "sha256:0",
        source: "run_snapshot",
        yaml: BASE_YAML,
        yamlSha256: "sha256:y0",
        manifest: {},
        mutability: {
          canEdit: true,
          canEditScope: true,
          canEditJudge: true,
          hasCurrentEpochAttempts: false,
          requiresJudgeConfirmation: false,
          runtimeFields: [],
          scopeFields: [],
          judgeFields: [],
          immutableFields: [],
        },
      }),
    };
    const door = createDoorExecutor({
      actions: [getCoreAction("runs.get_campaign")],
      handlers,
      onAudit: (entry) => {
        audits.push(entry);
      },
    });
    await door.execute(
      "runs.get_campaign",
      { runId: "r-scope-1" },
      { principalId: "o1", grant: owner, nowMs: NOW },
    );
    assert.deepEqual(audits[0]?.scope, { runId: "r-scope-1" });
  });

  it("parses score.scale and score.deterministic with defaults, aliases, validation, and Tier 3 judge diff classification", () => {
    const defParsed = mustParse(BASE_YAML);
    assert.equal(defParsed.score.scale, "ratio");
    assert.equal(defParsed.score.deterministic, false);

    const diffDetYaml = `${BASE_YAML.replace(
      "score: { metric: time_ms, direction: min, minEffect: 0.03 }",
      "score: { metric: quality, direction: max, score_scale: diff, is_deterministic: true, min_effect: 0.25, equivalence_band: 0.05 }",
    )}`;
    const parsed = mustParse(diffDetYaml);
    assert.equal(parsed.score.scale, "diff");
    assert.equal(parsed.score.deterministic, true);
    assert.equal(parsed.score.minEffect, 0.25);
    assert.equal(parsed.score.equivalenceBand, 0.05);

    // Direct camel/snake YAML keys also parse cleanly and round-trip through renderCampaignYaml
    const directYaml = `${BASE_YAML.replace(
      "score: { metric: time_ms, direction: min, minEffect: 0.03 }",
      "score: { metric: quality, direction: max, scale: diff, deterministic: true, minEffect: 0.25 }",
    )}`;
    const direct = mustParse(directYaml);
    const rendered = renderCampaignYaml(direct);
    const reparsed = mustParse(rendered);
    assert.equal(reparsed.score.scale, "diff");
    assert.equal(reparsed.score.deterministic, true);
    assert.equal(canonicalizeJudgeContract(direct), canonicalizeJudgeContract(reparsed));

    // Invalid score.scale or non-boolean score.deterministic is rejected
    assert.equal(
      parseCampaignYaml(`${BASE_YAML.replace("minEffect: 0.03", "scale: linear, minEffect: 0.03")}`)
        .valid,
      false,
    );
    assert.equal(
      parseCampaignYaml(
        `${BASE_YAML.replace("minEffect: 0.03", 'deterministic: "yes", minEffect: 0.03')}`,
      ).valid,
      false,
    );

    // Tier 3 judge classification & contract digest change on score.scale / score.deterministic edits
    const diffScale = classifyCampaignDiff(defParsed, direct, { hasCurrentEpochAttempts: true });
    assert.equal(diffScale.tier, "judge");
    assert.ok(diffScale.changedFields.includes("score.scale"));
    assert.ok(diffScale.changedFields.includes("score.deterministic"));
    assert.notEqual(canonicalizeJudgeContract(defParsed), canonicalizeJudgeContract(direct));
    assert.ok(getCampaignFieldTiers("hill_climb").judgeFields.includes("score.scale"));
    assert.ok(getCampaignFieldTiers("hill_climb").judgeFields.includes("score.deterministic"));
  });
});
