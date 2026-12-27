import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type * as M from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createAdvisorRunner } from "../src/engine/advisors.ts";
import { createKbBridge, type KbBridgeRole } from "../src/engine/kb-bridge.ts";
import { type ArchivedSource, stripHtmlToText } from "../src/engine/research.ts";
import {
  buildTurnInstructions,
  composeBoundedInstructions,
  createCampaignEngine,
  type HarnessModelConfig,
  MAX_CONTROL_INSTRUCTIONS_BYTES,
} from "../src/engine/scheduler.ts";
import { createKnowledgeStore } from "../src/kb/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeModelConfig(modelId = "mock-research-model"): HarnessModelConfig {
  return {
    model: { id: modelId },
    provider: {
      id: "prov-test",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-research-bugfix",
    name: "scripted-research-bugfix",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: true,
      compactionControl: "native_only",
    },
    supportsAuth: () => true,
    async openSession(spec): Promise<HarnessSession> {
      return {
        sessionId: spec.sessionId,
        runTurn(input) {
          return handler(spec, input);
        },
        async steer() {
          return { id: "st-1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("Bugs 1, 2, and 3: research directives, instruction byte budget, and reviewer evidence visibility", () => {
  test("Bug 2: buildTurnInstructions enforces a strict UTF-8 ceiling while preserving base instructions and owner directives first", () => {
    const ownerDir: M.ScopedDirective = {
      id: "owner-1",
      kind: "constraint",
      instruction: "OWNER_CRITICAL_RULE: preserve byte equality.",
      sourceRole: "owner",
      createdAt: 1_000,
    };
    const floodDirs: M.ScopedDirective[] = Array.from({ length: 200 }, (_, i) => ({
      id: `rev-${i + 1}`,
      kind: "focus",
      instruction: `Stale reviewer directive #${i + 1}: ${"x".repeat(420)}`,
      sourceRole: "reviewer",
      createdAt: 2_000 + i,
    }));
    const run: M.RunState = {
      runId: "run-budget",
      campaignId: "camp-budget",
      mode: "research",
      status: "running",
      config: { mode: "research", live: true, gitPolicy: { onChampion: "none" } },
      advisorsPaused: false,
      advisorLastAt: {},
      activeDirectives: [ownerDir, ...floodDirs],
      pendingAudits: {},
      pendingRejudges: [],
      lanes: {},
      hypotheses: {},
      infraCrashStreak: 0,
    };

    const instr = buildTurnInstructions(
      "CORE_BASE_INSTRUCTIONS: Research compiler timings.",
      run,
      "zig_timings",
      50_000,
    );
    const bytes = Buffer.byteLength(instr, "utf8");
    assert.ok(bytes <= 60 * 1024, `expected buildTurnInstructions <= 61440 B, got ${bytes} B`);
    assert.ok(instr.includes("CORE_BASE_INSTRUCTIONS"));
    assert.ok(instr.includes("OWNER_CRITICAL_RULE"));
    // Newest directives must be kept over oldest stale directives.
    assert.ok(instr.includes("Stale reviewer directive #200:"));

    // Oversized KB brief + 128 KiB extension skill prompt must also stay <= 60 KiB while keeping core + steering.
    const composed = composeBoundedInstructions({
      core: "CORE_SYSTEM_PROMPT",
      steering: "Operator Steering (for this turn only):\n- STEER_SENTINEL",
      kbBrief: `## Knowledge Base\n${"漢kb-note ".repeat(3_000)}`,
      extensionPrompt: `## Extension Context\n${"🚀skill-doc ".repeat(14_000)}`,
    });
    const composedBytes = Buffer.byteLength(composed, "utf8");
    assert.ok(
      composedBytes <= MAX_CONTROL_INSTRUCTIONS_BYTES,
      `expected composed instructions <= ${MAX_CONTROL_INSTRUCTIONS_BYTES} B, got ${composedBytes} B`,
    );
    assert.ok(composed.includes("CORE_SYSTEM_PROMPT"));
    assert.ok(composed.includes("STEER_SENTINEL"));
  });

  test("Bug 3: stripHtmlToText decodes numeric decimal and hex HTML entities (e.g. &#x27;)", () => {
    const res = stripHtmlToText(
      "<title>Trying Zig&#x27;s backend &#8212; 2025</title><p>It&#x27;s fast &amp; clean &#39;ok&#39;.</p>",
      "fallback",
    );
    assert.equal(res.title, "Trying Zig's backend — 2025");
    assert.equal(res.text, "Trying Zig's backend — 2025 It's fast & clean 'ok'.");
  });

  test("Bugs 1 & 3 end-to-end: research reviewer sees verified citations + archived source tools, preserves >1000 char summaries, keeps worker KB blocked, and scopes/replaces directives per lane", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-res-bugfix-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      let nowMs = 1_760_000_000_000;
      const clockNow = () => nowMs;
      const record = await createControlRecord({ sql, now: clockNow });
      const kb = createKnowledgeStore({ sql });
      const kbBridge = createKbBridge(kb);
      const col = await kb.createCollection({
        name: "Research E2E",
        kind: "campaign",
        campaignId: "camp-res-e2e",
      });
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: () => Promise.reject(new Error("unused")),
      });
      const wall = createWallToolsPlugin();
      const worktrees = createWorktreeManager({
        mirrorsDir: join(tmp, "mirrors"),
        worktreesDir: join(tmp, "wt"),
      });

      const archived: ArchivedSource[] = [
        {
          sourceId: "src_devlog",
          url: "https://ziglang.org/devlog/2025/#2025-06-08",
          title: "Zig 2025 Devlog",
          text: "Benchmark 1 (6 runs): zig build-exe hello.zig -fllvm wall_time 918ms ± 32.8ms. Benchmark 2 (19 runs): zig build-exe hello.zig wall_time 275ms ± 4.94ms.",
          sha256: "a".repeat(64),
          fetchedAt: 1_760_000_000_000,
          bytes: 160,
        },
      ];

      await record.dispatch({
        type: "run.created",
        runId: "run-res-e2e",
        campaignId: "camp-res-e2e",
        mode: "research",
        config: {
          mode: "research",
          live: true,
          gitPolicy: { onChampion: "none" },
          kb: { collectionId: col.collectionId, readableCollections: [col.collectionId] },
        },
      });
      await record.dispatch({
        type: "run.status_changed",
        runId: "run-res-e2e",
        status: "running",
        reason: "test_start",
        actor: { principalId: "owner-test", principalKind: "owner_session" },
      });

      let badCiteResult: unknown = null;
      let goodCiteResult: unknown = null;
      let reviewerPromptSeen = "";
      let reviewerToolNames: string[] = [];
      let reviewerReadSourceText = "";
      let reviewerWorkerKbError = "";
      let reviewerCalls = 0;

      // Detailed > 1,000-char worker summary (previously silently sliced to 1,000 chars!)
      const longLedgerSummary = `LEDGER_START ${"Detailed primary-source comparison row. ".repeat(55)}LEDGER_END_SENTINEL`;
      assert.ok(longLedgerSummary.length > 2_000);

      let workerRoundCalls = 0;
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        if (spec.role === "research") {
          workerRoundCalls += 1;
          const citeTool = spec.tools.find((t) => t.name === "record_citation");
          const kbWrite = spec.tools.find((t) => t.name === "kb_write");
          const recRound = spec.tools.find((t) => t.name === "record_hypothesis_round");
          assert.ok(citeTool && kbWrite && recRound);

          const sig = new AbortController().signal;
          // 1) Ellipsis quote fails verification and must return an actionable reason
          badCiteResult = await citeTool.execute(
            {
              sourceId: "src_devlog",
              quote: "Benchmark 1 (6 runs): ... wall_time 918ms",
              claim: "Non-verbatim ellipsis quote",
            },
            { signal: sig, callId: `c-bad-${workerRoundCalls}` },
          );
          // 2) Exact verbatim quote verifies cleanly
          goodCiteResult = await citeTool.execute(
            {
              sourceId: "src_devlog",
              quote:
                "Benchmark 1 (6 runs): zig build-exe hello.zig -fllvm wall_time 918ms ± 32.8ms.",
              claim: "LLVM hello compile time",
            },
            { signal: sig, callId: `c-good-${workerRoundCalls}` },
          );
          // 3) Worker also writes a worker-slot KB note (must stay hidden from reviewer!)
          await kbWrite.execute(
            {
              title: "Worker draft note",
              path: "research/worker_secret_draft.md",
              kind: "finding",
              content: "WORKER_SLOT_SECRET_CONTENT",
            },
            { signal: sig, callId: `c-kb-${workerRoundCalls}` },
          );
          // 4) Record detailed >1000-char round summary
          await recRound.execute(
            {
              decision: "support",
              certainty: "high",
              summary: longLedgerSummary,
            },
            { signal: sig, callId: `c-rec-${workerRoundCalls}` },
          );
          yield { type: "text_delta", delta: "recorded round" };
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }

        if (spec.role === "reviewer") {
          reviewerCalls += 1;
          nowMs += 1_000;
          reviewerPromptSeen = prompt;
          reviewerToolNames = spec.tools.map((t) => t.name);
          const sig = new AbortController().signal;

          // Verify Reviewer can inspect archived primary sources via read-only list_sources / read_source
          const listSrc = spec.tools.find((t) => t.name === "list_sources");
          const readSrc = spec.tools.find((t) => t.name === "read_source");
          if (listSrc && readSrc) {
            await listSrc.execute({}, { signal: sig, callId: `rev-list-${reviewerCalls}` });
            const txt = await readSrc.execute(
              { sourceId: "src_devlog" },
              { signal: sig, callId: `rev-read-${reviewerCalls}` },
            );
            reviewerReadSourceText = String(txt ?? "");
          }

          // Verify anti-injection wall STILL blocks worker:* KB items from Reviewer!
          const kbRead = spec.tools.find((t) => t.name === "kb_read");
          const workerItems = await kb.search({
            query: "WORKER_SLOT_SECRET_CONTENT",
            scope: { collectionIds: [col.collectionId], ownRunOnly: false },
            limit: 5,
          });
          if (kbRead && workerItems.hits[0]) {
            const readRes = (await kbRead.execute(
              { itemId: workerItems.hits[0].itemId },
              { signal: sig, callId: `rev-kb-${reviewerCalls}` },
            )) as { error?: string };
            reviewerWorkerKbError = readRes.error ?? "";
          }

          const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(submit);
          // Emit unscoped reviewer directive on round 1, then a different one on round 2
          await submit.execute(
            {
              finding: {
                kind: reviewerCalls === 1 ? "defect" : "clean",
                summary: `review ${reviewerCalls}`,
              },
              answerGrade: reviewerCalls === 1 ? "minimal" : "thorough",
              directives:
                reviewerCalls === 1
                  ? [
                      {
                        kind: "focus",
                        instruction: "Round 1 reviewer focus directive",
                      },
                    ]
                  : [
                      {
                        kind: "focus",
                        instruction: "Round 2 reviewer focus directive",
                      },
                    ],
            },
            { signal: sig, callId: `rev-sub-${reviewerCalls}` },
          );
          yield { type: "text_delta", delta: "reviewed" };
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }

        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const toKbRole = (r: string): KbBridgeRole =>
        r === "worker" || r === "teacher" || r === "reviewer" || r === "auditor" || r === "research"
          ? r
          : "teacher";
      const liveCitationsByHyp = new Map<
        string,
        { sourceId: string; quote: string; claim?: string }[]
      >();
      const advisorRunner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig(),
          provenance: {
            providerId: "prov-test",
            modelId: "mock-research-model",
            harness: harness.id,
          },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: clockNow,
        kbToolsForRole: (ctx) =>
          kbBridge.buildKbTools({
            runId: ctx.run.runId,
            campaignId: ctx.run.campaignId,
            role: toKbRole(ctx.role),
            mode: ctx.run.mode,
            laneId: ctx.laneId,
            attemptId: ctx.attemptId,
            run: ctx.run,
          }),
        kbBriefForRole: (ctx) =>
          kbBridge.buildRoleBriefSection({
            runId: ctx.run.runId,
            campaignId: ctx.run.campaignId,
            role: toKbRole(ctx.role),
            mode: ctx.run.mode,
            laneId: ctx.laneId,
            attemptId: ctx.attemptId,
            run: ctx.run,
          }),
        getResearchEvidence: (_run, hypothesisId) => ({
          archived,
          citations: liveCitationsByHyp.get(hypothesisId) ?? [],
        }),
      });

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        runJob: async () => ({ outcome: "ok" }),
        modelConfig: makeModelConfig(),
        scratchRoot: tmp,
        now: clockNow,
        onAdvisor: advisorRunner.onAdvisor,
        kbToolsForRole: (ctx) =>
          kbBridge.buildKbTools({
            runId: ctx.run.runId,
            campaignId: ctx.run.campaignId,
            role: toKbRole(ctx.role),
            mode: ctx.run.mode,
            laneId: ctx.laneId,
            attemptId: ctx.attemptId,
            run: ctx.run,
          }),
        kbBriefForRole: (ctx) =>
          kbBridge.buildRoleBriefSection({
            runId: ctx.run.runId,
            campaignId: ctx.run.campaignId,
            role: toKbRole(ctx.role),
            mode: ctx.run.mode,
            laneId: ctx.laneId,
            attemptId: ctx.attemptId,
            run: ctx.run,
          }),
      });

      await engine.runResearchLane({
        runId: "run-res-e2e",
        topic: "Zig compile times",
        lane: {
          laneId: "zig_timings",
          hypothesisId: "zig_timings",
          questionId: "zig_timings",
          question: "What are published Zig compile times?",
        },
        archived,
        instructions: "Research Zig compile times.",
        maxRounds: 2,
        onCitation: (c, hid) => {
          const list = liveCitationsByHyp.get(hid) ?? [];
          list.push(c);
          liveCitationsByHyp.set(hid, list);
        },
      });

      assert.equal(reviewerCalls, 2, "expected Reviewer to evaluate both rounds");

      // 1) Actionable record_citation rejection hint + positive verification
      const badCite = badCiteResult as { verified?: boolean; reason?: string } | null;
      assert.equal(badCite?.verified, false);
      assert.ok(
        typeof badCite?.reason === "string" && badCite.reason.length > 0,
        "rejected record_citation must explain why verification failed",
      );
      assert.equal((goodCiteResult as { verified?: boolean })?.verified, true);

      // 2) Detailed >1000 char round summary preserved end-to-end into Reviewer prompt
      assert.ok(
        reviewerPromptSeen.includes("LEDGER_END_SENTINEL"),
        "Research Reviewer must see full >1000-char round summary",
      );

      // 3) Control-verified verbatim citations surfaced to Research Reviewer
      assert.ok(
        reviewerPromptSeen.includes("wall_time 918ms ± 32.8ms"),
        "Research Reviewer prompt must include Control-verified citations",
      );

      // 4) Read-only archived primary source tools available to Research Reviewer
      assert.ok(reviewerToolNames.includes("list_sources"), "Research Reviewer needs list_sources");
      assert.ok(reviewerToolNames.includes("read_source"), "Research Reviewer needs read_source");
      assert.ok(
        !reviewerToolNames.includes("record_citation"),
        "Reviewer must not mutate citations",
      );
      assert.ok(reviewerReadSourceText.includes("wall_time 275ms ± 4.94ms"));

      // 5) Anti-injection wall STILL blocks worker:* KB slots from Reviewer
      assert.match(reviewerWorkerKbError, /not accessible to reviewer/i);

      // 6) Reviewer directives scoped to zig_timings and superseded across rounds (only round 2 remains!)
      const finalRun = record.getState().runs["run-res-e2e"];
      assert.ok(finalRun);
      assert.equal(finalRun.activeDirectives.length, 1);
      assert.equal(finalRun.activeDirectives[0]?.laneId, "zig_timings");
      assert.equal(finalRun.activeDirectives[0]?.instruction, "Round 2 reviewer focus directive");
    } finally {
      await sql.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
