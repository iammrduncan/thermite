import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionOutputJsonSchema, getCoreAction } from "../src/api/index.ts";
import {
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  explainTeacherBootstrap,
  isValidGitBaseRef,
  needsTeacherBootstrap,
  parseCampaignYaml,
} from "../src/campaign/index.ts";

const VALID_GOAL_YAML = `name: compiler-baseline
mode: goal
repo: https://github.com/example/compiler.git
base_ref: 89abcdef0123456789abcdef0123456789abcdef
device: cpu
objective: Establish a reproducible baseline at base_ref
goals:
  - id: smoke
    run: ./smoke.sh
`;

describe("explainTeacherBootstrap & needsTeacherBootstrap parity", () => {
  it("explains every bootstrap trigger and keeps needsTeacherBootstrap as a strict wrapper", () => {
    const cases = [
      {
        label: "goal with objective and 0 goals",
        manifest: { mode: "goal" as const, objective: "Build smoke suite" },
        wantWill: true,
        wantReasons: ['Goal campaign has an objective but no "goals" milestones defined'],
      },
      {
        label: "goal with objective, 0 goals, and runtime.bootstrap: true",
        manifest: {
          mode: "goal" as const,
          objective: "Build smoke suite",
          runtime: {
            bootstrap: true,
            tmpfsMb: 512,
            tmpfsExec: false,
            maxProcs: 256,
            prepareTimeoutMs: 300_000,
          },
        },
        wantWill: true,
        wantReasons: [
          "runtime.bootstrap: true is set",
          'Goal campaign has an objective but no "goals" milestones defined',
        ],
      },
      {
        label: "goal with concrete goals and runtime.bootstrap: true",
        manifest: {
          mode: "goal" as const,
          objective: "Build smoke suite",
          goals: [{ id: "smoke", run: "./smoke.sh" }],
          runtime: {
            bootstrap: true,
            tmpfsMb: 512,
            tmpfsExec: false,
            maxProcs: 256,
            prepareTimeoutMs: 300_000,
          },
        },
        wantWill: true,
        wantReasons: ["runtime.bootstrap: true is set"],
      },
      {
        label: "goal with concrete goals and no runtime.bootstrap",
        manifest: {
          mode: "goal" as const,
          objective: "Build smoke suite",
          goals: [{ id: "smoke", run: "./smoke.sh" }],
        },
        wantWill: false,
        wantReasons: [],
      },
      {
        label: "goal with no objective and 0 goals",
        manifest: { mode: "goal" as const },
        wantWill: false,
        wantReasons: [],
      },
      {
        label: "hill_climb with objective and no run command",
        manifest: { mode: "hill_climb" as const, objective: "Speed up matmul" },
        wantWill: true,
        wantReasons: ['Hill-Climb campaign has an objective but no "run" command defined'],
      },
      {
        label: "hill_climb with objective and concrete run command",
        manifest: { mode: "hill_climb" as const, objective: "Speed up matmul", run: "./bench" },
        wantWill: false,
        wantReasons: [],
      },
      {
        label: "research mode ignores runtime.bootstrap: true",
        manifest: {
          mode: "research" as const,
          objective: "Survey allocators",
          runtime: {
            bootstrap: true,
            tmpfsMb: 512,
            tmpfsExec: false,
            maxProcs: 256,
            prepareTimeoutMs: 300_000,
          },
        },
        wantWill: false,
        wantReasons: [],
      },
    ];

    for (const tc of cases) {
      const explained = explainTeacherBootstrap(tc.manifest);
      assert.equal(explained.willBootstrap, tc.wantWill, tc.label);
      assert.deepEqual(explained.reasons, tc.wantReasons, tc.label);
      assert.equal(needsTeacherBootstrap(tc.manifest), tc.wantWill, tc.label);
    }

    // Plugin overriding supportsBootstrapRuntime: false suppresses runtime.bootstrap trigger
    const noBootPlugin = {
      runtimeRequirements: {
        devicePolicy: "none" as const,
        wallPolicy: "none" as const,
        supportsRuntimeConfig: false,
        supportsBootstrapRuntime: false,
      },
    };
    const suppressed = explainTeacherBootstrap(
      {
        mode: "goal",
        goals: [{ id: "g1", run: "./g1.sh" }],
        runtime: {
          bootstrap: true,
          tmpfsMb: 512,
          tmpfsExec: false,
          maxProcs: 256,
          prepareTimeoutMs: 300_000,
        },
      },
      noBootPlugin,
    );
    assert.equal(suppressed.willBootstrap, false);
    assert.deepEqual(suppressed.reasons, []);
    assert.equal(
      needsTeacherBootstrap(
        {
          mode: "goal",
          goals: [{ id: "g1", run: "./g1.sh" }],
          runtime: {
            bootstrap: true,
            tmpfsMb: 512,
            tmpfsExec: false,
            maxProcs: 256,
            prepareTimeoutMs: 300_000,
          },
        },
        noBootPlugin,
      ),
      false,
    );
  });
});

describe("isValidGitBaseRef & base_ref/baseRef YAML parsing + diff classification", () => {
  it("accepts valid Git branches, tags, and commit SHAs up to 256 chars and rejects unsafe syntax", () => {
    for (const good of [
      "main",
      "HEAD",
      "v1.0.0",
      "v1.0.0-alpha.4",
      "release/2026_01.1",
      "refs/heads/main",
      "refs/tags/v1.2.3",
      "89abcdef",
      "89abcdef0123456789abcdef0123456789abcdef",
      "a".repeat(256),
    ]) {
      assert.equal(isValidGitBaseRef(good), true, `expected ${good} to be valid`);
    }

    for (const bad of [
      "",
      " ",
      "a".repeat(257),
      "-b",
      "--upload-pack=evil",
      " main",
      "main ",
      "main branch",
      "main\t",
      "main\n",
      "main\0x",
      "main\x1f",
      "main\x7f",
      "main..other",
      "main@{0}",
      "a\\b",
      "a*b",
      "a?b",
      "a[0]",
      "a//b",
      "a/.hidden",
      "branch.lock",
      "foo/",
      "foo.",
      ".hidden",
      "/leading",
    ]) {
      assert.equal(isValidGitBaseRef(bad), false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it("parses and normalizes base_ref and baseRef into CampaignManifest.baseRef and rejects invalid syntax", () => {
    const parsedSnake = parseCampaignYaml(VALID_GOAL_YAML, { strict: true });
    assert.equal(parsedSnake.valid, true, parsedSnake.errors.join("; "));
    assert.equal(parsedSnake.manifest?.baseRef, "89abcdef0123456789abcdef0123456789abcdef");
    assert.equal(
      Object.hasOwn(parsedSnake.manifest as unknown as Record<string, unknown>, "base_ref"),
      false,
    );

    const parsedCamel = parseCampaignYaml(VALID_GOAL_YAML.replace("base_ref:", "baseRef:"), {
      strict: true,
    });
    assert.equal(parsedCamel.valid, true, parsedCamel.errors.join("; "));
    assert.equal(parsedCamel.manifest?.baseRef, "89abcdef0123456789abcdef0123456789abcdef");

    for (const badRef of [
      '"--upload-pack=evil"',
      '"main..other"',
      '"main@{0}"',
      '"branch with space"',
      '"a\\\\b"',
      '"a*b"',
      '"a?b"',
      '"a[0]"',
      '""',
    ]) {
      const res = parseCampaignYaml(
        `name: bad-ref\nmode: goal\nbase_ref: ${badRef}\ngoals:\n  - { id: g1, run: ./g1.sh }\n`,
      );
      assert.equal(res.valid, false, `expected base_ref ${badRef} to fail parseCampaignYaml`);
      assert.ok(
        res.errors.some((e) => e.includes("baseRef")),
        `expected baseRef error for ${badRef}, got: ${res.errors.join("; ")}`,
      );
    }
  });

  it("classifies parsed manifest.baseRef as Tier 3 at 0 attempts and Tier 4 once attempts exist", () => {
    const m1 = parseCampaignYaml(VALID_GOAL_YAML, { strict: true }).manifest;
    const m2 = parseCampaignYaml(
      VALID_GOAL_YAML.replace("89abcdef0123456789abcdef0123456789abcdef", "v1.2.3"),
      { strict: true },
    ).manifest;
    assert.ok(m1 && m2);

    // Without prevRaw/nextRaw, diff reads manifest.baseRef directly
    const atZero = classifyCampaignDiff(m1, m2, { attemptsCount: 0 });
    assert.equal(atZero.tier, "judge");
    assert.deepEqual(atZero.judgeFields, ["base_ref"]);
    assert.equal(atZero.requiresRebaseline, true);

    const afterAttempts = classifyCampaignDiff(m1, m2, { attemptsCount: 1 });
    assert.equal(afterAttempts.tier, "immutable");
    assert.deepEqual(afterAttempts.immutableFields, ["base_ref"]);

    assert.notEqual(canonicalizeJudgeContract(m1), canonicalizeJudgeContract(m2));
  });

  it("declares additive willBootstrap and bootstrapReasons on campaigns.dry_run output with descriptions", () => {
    const dryRun = getCoreAction("campaigns.dry_run");
    const parsed = dryRun.output.parse({
      valid: true,
      mode: "goal",
      planSummary: "goal on cpu",
      matchedMachines: [],
      warnings: [],
      willBootstrap: true,
      bootstrapReasons: ['Goal campaign has an objective but no "goals" milestones defined'],
    });
    assert.equal(parsed.willBootstrap, true);
    assert.deepEqual(parsed.bootstrapReasons, [
      'Goal campaign has an objective but no "goals" milestones defined',
    ]);

    const outSchema = actionOutputJsonSchema(dryRun, { stripDollarSchema: true });
    const props = outSchema.properties as Record<string, Record<string, unknown>>;
    const willDesc = props.willBootstrap?.description;
    const reasonsDesc = props.bootstrapReasons?.description;
    assert.equal(typeof willDesc, "string");
    assert.ok(typeof willDesc === "string" && willDesc.length > 10);
    assert.equal(typeof reasonsDesc, "string");
    assert.ok(typeof reasonsDesc === "string" && reasonsDesc.length > 10);
  });
});
