import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInitialState,
  MAX_NON_OWNER_DIRECTIVES,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  selectActiveDirectives,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner-1", principalKind: "owner_session" } as const;

function baseResearchConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "research",
    live: true,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

describe("Bug 1: non-teacher advisor directive scoping & superseding", () => {
  it("scopes research reviewer directives to targetId and supersedes prior rounds without leaking across hypotheses or dropping owner/teacher directives", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "run-res-1",
        campaignId: "camp-res-1",
        mode: "research",
        config: baseResearchConfig(),
      },
      1_000,
    ).state;

    // Owner adds a sticky run-wide directive
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-res-1",
        directive: {
          id: "owner-sticky-1",
          kind: "constraint",
          instruction: "Owner rule: never fabricate numbers.",
          sourceRole: "owner",
        },
        actor: OWNER,
      },
      1_050,
    ).state;

    // Teacher emits 1 run-wide directive
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-res-1",
        role: "teacher",
        directives: [
          {
            id: "t-1",
            kind: "focus",
            instruction: "Teacher guidance: verify primary sources.",
            sourceRole: "teacher",
          },
        ],
      },
      1_100,
    ).state;

    // Simulate 30 research rounds across 2 parallel hypotheses where Reviewer emits
    // unscoped directives (with fresh timestamped IDs, matching historical persisted events)
    const hyps = ["zig_timings", "ftlc_transfer"] as const;
    for (let round = 1; round <= 30; round += 1) {
      for (const hyp of hyps) {
        const ts = 2_000 + round * 1_000 + (hyp === "ftlc_transfer" ? 500 : 0);
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-res-1",
            role: "reviewer",
            targetId: hyp,
            finding: { kind: "defect", summary: `${hyp} round ${round} incomplete` },
            directives: [
              {
                id: `rev_${ts}-1-${hyp}`,
                kind: "focus",
                instruction: `${hyp} round ${round} focus directive: quote exact block.`,
                sourceRole: "reviewer",
              },
              {
                id: `rev_${ts}-2-${hyp}`,
                kind: "constraint",
                instruction: `${hyp} round ${round} constraint directive: separate upstream vs local.`,
                sourceRole: "reviewer",
              },
            ],
          },
          ts,
        ).state;
      }
    }

    const run = s.runs["run-res-1"];
    assert.ok(run);

    // Must NOT accumulate 120 reviewer directives — only 2 per hypothesis + 1 owner + 1 teacher = 6!
    assert.equal(
      run.activeDirectives.length,
      6,
      `expected 6 active directives (1 owner + 1 teacher + 2 per hyp), got ${run.activeDirectives.length}`,
    );

    // Each hypothesis lane only sees owner + teacher + its OWN latest round 30 reviewer directives!
    const zigDirs = selectActiveDirectives(run, "zig_timings", 99_000);
    assert.deepEqual(
      zigDirs.map((d) => d.instruction),
      [
        "Owner rule: never fabricate numbers.",
        "Teacher guidance: verify primary sources.",
        "zig_timings round 30 focus directive: quote exact block.",
        "zig_timings round 30 constraint directive: separate upstream vs local.",
      ],
    );

    const ftlcDirs = selectActiveDirectives(run, "ftlc_transfer", 99_000);
    assert.deepEqual(
      ftlcDirs.map((d) => d.instruction),
      [
        "Owner rule: never fabricate numbers.",
        "Teacher guidance: verify primary sources.",
        "ftlc_transfer round 30 focus directive: quote exact block.",
        "ftlc_transfer round 30 constraint directive: separate upstream vs local.",
      ],
    );

    // When Reviewer later grades zig_timings cleanly with directives: [], only zig_timings's
    // reviewer directives are cleared; ftlc_transfer, teacher, and owner directives stay intact.
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-res-1",
        role: "reviewer",
        targetId: "zig_timings",
        finding: { kind: "clean", summary: "thorough evidence" },
        directives: [],
      },
      100_000,
    ).state;

    const afterClean = s.runs["run-res-1"];
    assert.ok(afterClean);
    assert.equal(afterClean.activeDirectives.length, 4);
    assert.deepEqual(
      selectActiveDirectives(afterClean, "zig_timings", 100_100).map((d) => d.id),
      ["owner-sticky-1", "t-1"],
    );
    assert.equal(selectActiveDirectives(afterClean, "ftlc_transfer", 100_100).length, 4);
  });

  it("supersedes prior reviewer and auditor directives in goal mode and preserves sticky owner directives", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "run-g-rev",
        campaignId: "camp-g-rev",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    ).state;
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-g-rev",
        directive: {
          id: "own-1",
          kind: "constraint",
          instruction: "Owner sticky rule",
          sourceRole: "owner",
        },
        actor: OWNER,
      },
      1_050,
    ).state;

    for (let i = 1; i <= 15; i += 1) {
      s = reduce(
        s,
        {
          type: "advisor.completed",
          runId: "run-g-rev",
          role: "reviewer",
          targetId: `att-${i}`,
          finding: { kind: "defect", summary: `defect ${i}` },
          directives: [
            {
              id: `rev-${i}`,
              kind: "avoid",
              instruction: `Reviewer pass ${i} guidance`,
              sourceRole: "reviewer",
            },
          ],
        },
        2_000 + i * 100,
      ).state;
    }

    for (let i = 1; i <= 10; i += 1) {
      s = reduce(
        s,
        {
          type: "advisor.completed",
          runId: "run-g-rev",
          role: "auditor",
          targetId: `att-${i}`,
          finding: { kind: "note", summary: `audit ${i}` },
          directives: [
            {
              id: `aud-${i}`,
              kind: "constraint",
              instruction: `Auditor pass ${i} guidance`,
              sourceRole: "auditor",
            },
          ],
        },
        5_000 + i * 100,
      ).state;
    }

    const run = s.runs["run-g-rev"];
    assert.ok(run);
    assert.deepEqual(
      run.activeDirectives.map((d) => d.id),
      ["own-1", "rev-15", "aud-10"],
    );
  });

  it("replays historical unscoped research reviewer events deterministically into bounded lane-scoped directives", () => {
    const stream: ReplayEntry[] = [
      {
        now: 1_000,
        event: {
          type: "run.created",
          runId: "run-replay",
          campaignId: "camp-replay",
          mode: "research",
          config: baseResearchConfig(),
        },
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        now: 2_000 + i * 100,
        event: {
          type: "advisor.completed" as const,
          runId: "run-replay",
          role: "reviewer" as const,
          targetId: i % 2 === 0 ? "q_a" : "q_b",
          directives: [
            {
              id: `rev_${2_000 + i * 100}-1`,
              kind: "focus" as const,
              instruction: `Round ${i} directive`,
              sourceRole: "reviewer" as const,
            },
          ],
        },
      })),
    ];

    const r1 = replay(createInitialState(), stream);
    const r2 = replay(createInitialState(), stream);
    assert.equal(JSON.stringify(r1), JSON.stringify(r2));

    const dirs = r1.runs["run-replay"]?.activeDirectives ?? [];
    assert.equal(dirs.length, 2);
    assert.deepEqual(
      dirs.map((d) => ({ laneId: d.laneId, instruction: d.instruction })),
      [
        { laneId: "q_a", instruction: "Round 38 directive" },
        { laneId: "q_b", instruction: "Round 39 directive" },
      ],
    );
  });

  it("enforces MAX_NON_OWNER_DIRECTIVES mechanical cap across many distinct lanes without dropping owner directives", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "run.created",
        runId: "run-cap",
        campaignId: "camp-cap",
        mode: "research",
        config: baseResearchConfig(),
      },
      1_000,
    ).state;
    for (let i = 1; i <= 3; i += 1) {
      s = reduce(
        s,
        {
          type: "run.directive_added",
          runId: "run-cap",
          directive: {
            id: `owner-${i}`,
            kind: "constraint",
            instruction: `Owner sticky #${i}`,
            sourceRole: "owner",
          },
          actor: OWNER,
        },
        1_000 + i,
      ).state;
    }
    for (let i = 1; i <= MAX_NON_OWNER_DIRECTIVES + 20; i += 1) {
      s = reduce(
        s,
        {
          type: "advisor.completed",
          runId: "run-cap",
          role: "reviewer",
          targetId: `hyp-${i}`,
          directives: [
            {
              id: `rev-hyp-${i}`,
              kind: "focus",
              instruction: `Directive for hyp-${i}`,
              sourceRole: "reviewer",
            },
          ],
        },
        2_000 + i,
      ).state;
    }
    const dirs = s.runs["run-cap"]?.activeDirectives ?? [];
    const ownerDirs = dirs.filter((d) => d.sourceRole === "owner");
    const nonOwnerDirs = dirs.filter((d) => d.sourceRole !== "owner");
    assert.equal(ownerDirs.length, 3, "owner directives must never be evicted");
    assert.equal(nonOwnerDirs.length, MAX_NON_OWNER_DIRECTIVES);
    assert.equal(nonOwnerDirs.at(-1)?.id, `rev-hyp-${MAX_NON_OWNER_DIRECTIVES + 20}`);
    assert.equal(nonOwnerDirs[0]?.id, "rev-hyp-21");
  });
});

describe("Bug 3: research.round_recorded verified citation persistence", () => {
  it("preserves optional verifiedCitations and rejectedCitationsCount deterministically on hypothesis history", () => {
    const stream: ReplayEntry[] = [
      {
        now: 1_000,
        event: {
          type: "run.created",
          runId: "run-cit",
          campaignId: "camp-cit",
          mode: "research",
          config: baseResearchConfig(),
        },
      },
      {
        now: 2_000,
        event: {
          type: "research.round_recorded",
          runId: "run-cit",
          hypothesisId: "zig_timings",
          decision: "support",
          certainty: "high",
          summary: "Detailed ledger with verbatim benchmark blocks.",
          verifiedCitations: [
            {
              sourceId: "src_devlog",
              url: "https://ziglang.org/devlog/2025/#2025-06-08",
              title: "Zig 2025 Devlog",
              quote: "wall_time 918ms ± 32.8ms",
              claim: "LLVM backend hello compile time",
            },
          ],
          rejectedCitationsCount: 1,
        },
      },
    ];

    const st = replay(createInitialState(), stream);
    const entry = st.runs["run-cit"]?.hypotheses.zig_timings?.history[0];
    assert.ok(entry);
    assert.equal(entry.verifiedCitations?.length, 1);
    assert.equal(entry.verifiedCitations?.[0]?.sourceId, "src_devlog");
    assert.equal(entry.verifiedCitations?.[0]?.quote, "wall_time 918ms ± 32.8ms");
    assert.equal(entry.rejectedCitationsCount, 1);
  });
});
