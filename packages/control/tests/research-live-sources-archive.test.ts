import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { DoorAuth } from "@thermite/core/api";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
  MAX_EXTENSION_TOOL_OUTPUT_BYTES,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { utf8ByteLength } from "@thermite/core/telemetry";
import { buildRunDetailProgress, summarizeRunForList } from "../src/campaigns/progress.ts";
import { createControlDoor } from "../src/door/handlers.ts";
import { createAdvisorRunner } from "../src/engine/advisors.ts";
import { createKbBridge, type KbBridgeRole } from "../src/engine/kb-bridge.ts";
import {
  type ArchivedSource,
  type BlockedSeed,
  createArchivedSourceFromContent,
  fetchAndArchiveSeeds,
  MAX_ARCHIVED_SOURCES_PER_RUN,
  parseArchivedSourceFromKb,
  serializeArchivedSourceForKb,
  wrapResearchWebTools,
} from "../src/engine/research.ts";
import { createCampaignEngine, type HarnessModelConfig } from "../src/engine/scheduler.ts";
import { createKnowledgeStore } from "../src/kb/index.ts";
import { createWebPlugin } from "../src/plugins/web/src/index.ts";
import { createControlRecord, createPluginSql, migrateControlDb } from "../src/record/index.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const OWNER_AUTH: DoorAuth = {
  principalId: "owner:test",
  grant: createGrantFromProfile({
    id: "g-owner-test",
    label: "owner:test",
    profile: "owner",
    principalKind: "owner_session",
    grantedBy: "owner",
  }),
  nowMs: 1_760_000_000_000,
};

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
    id: "scripted-research-live-sources",
    name: "scripted-research-live-sources",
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

describe("Research live sources progress & web_fetch auto-archiving", () => {
  test("Bug A: runs.get and runs.list show archived/blocked seeds and live round citations before synthesis (0 attempts)", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const nowMs = 1_760_000_000_000;
      const record = await createControlRecord({ sql, now: () => nowMs });
      const kb = createKnowledgeStore({ sql });
      const kbBridge = createKbBridge(kb);

      const seedA = "https://ziglang.example.test/devlog/2025";
      const seedB = "https://ftlc.example.test/docs/build.md";
      const seedBlocked = "http://127.0.0.1:8800/internal-secret";
      const yaml = [
        "name: research-live-progress",
        "mode: research",
        "objective: Measure Zig compile time bottlenecks using primary sources.",
        "questions:",
        '  - { id: zig_timings, text: "What Zig compile times are published?" }',
        "seeds:",
        `  - ${seedA}`,
        `  - ${seedB}`,
        `  - ${seedBlocked}`,
      ].join("\n");

      const col = await kb.createCollection({
        name: "Research Live Progress",
        kind: "campaign",
        campaignId: "cmp_live_prog",
      });
      await sql`
        INSERT INTO thermite_campaigns (campaign_id, name, mode, repo_url, yaml, created_at)
        VALUES ('cmp_live_prog', 'research-live-progress', 'research', '', ${yaml}, NOW())
      `;

      await record.dispatch({
        type: "run.created",
        runId: "run_live_prog",
        campaignId: "cmp_live_prog",
        mode: "research",
        campaignYaml: yaml,
        config: {
          mode: "research",
          live: true,
          gitPolicy: { onChampion: "none" },
          kb: { collectionId: col.collectionId, readableCollections: [col.collectionId] },
        },
      });
      await record.dispatch({
        type: "run.status_changed",
        runId: "run_live_prog",
        status: "running",
        reason: "start",
        actor: { principalId: "owner:test", principalKind: "owner_session" },
      });

      const seedFetch: typeof fetch = async (u) => {
        const url = String(u);
        if (url === seedA) {
          return new Response(
            "<html><head><title>Zig 2025 Devlog</title></head><body><p>Benchmark 1: zig build-exe hello.zig -fllvm wall_time 918ms.</p></body></html>",
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        if (url === seedB) {
          return new Response(
            "# FTLC Build\nbuild/stage2 src/unity.cpp -o build/stage3 && cmp build/stage2 build/stage3\n",
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      };
      const fetched = await fetchAndArchiveSeeds([seedA, seedB, seedBlocked], {
        fetch: seedFetch,
        resolveHost: async () => ["203.0.113.10"],
        now: () => nowMs,
      });
      assert.equal(fetched.archived.length, 2);
      assert.equal(fetched.blocked.length, 1);

      // Persist archived sources immediately to KB (like runtime startup does after the fix)
      for (const s of fetched.archived) {
        await kbBridge.recordResearchArtifact({
          collectionId: col.collectionId,
          campaignId: "cmp_live_prog",
          runId: "run_live_prog",
          kind: "source",
          ref: `source:${s.sourceId}`,
          title: s.title || s.url,
          content: `URL: ${s.url}\nSHA-256: ${s.sha256}\n\n${s.text}`,
          meta: {
            sourceId: s.sourceId,
            url: s.url,
            sha256: s.sha256,
            bytes: s.bytes,
            judgeEpoch: 1,
            origin: "seed",
          },
        });
      }

      // Also write a normal lesson note and confirm kind='source' does NOT drown out KB briefs
      await kb.writeItem({
        collectionId: col.collectionId,
        runId: "run_live_prog",
        slot: "records",
        kind: "lesson",
        path: "lessons/reviewer-zig_timings.md",
        ref: "advisor:reviewer:zig_timings",
        title: "reviewer lesson (zig_timings)",
        content: "Always separate whole-build times from incremental edit times.",
        by: "control-engine",
        syncIndex: true,
      });
      const brief = await kbBridge.buildRoleBriefSection({
        runId: "run_live_prog",
        campaignId: "cmp_live_prog",
        collectionId: col.collectionId,
        role: "research",
        mode: "research",
        run: record.getState().runs.run_live_prog,
      });
      assert.ok(brief.includes("reviewer lesson (zig_timings)"), "brief must keep lesson notes");
      assert.ok(
        !brief.includes("Zig 2025 Devlog"),
        "brief must not crowd out lessons with kind='source' archived pages",
      );

      // Record a live research round with verified citations (NO synthesis attempt exists yet!)
      const [srcA, srcB] = fetched.archived;
      assert.ok(srcA && srcB);
      await record.dispatch({
        type: "research.round_recorded",
        runId: "run_live_prog",
        hypothesisId: "zig_timings",
        decision: "support",
        certainty: "high",
        summary: "Recorded baseline timings and FTLC build comparison.",
        verifiedCitations: [
          {
            sourceId: srcA.sourceId,
            url: srcA.url,
            title: srcA.title,
            quote: "Benchmark 1: zig build-exe hello.zig -fllvm wall_time 918ms.",
            claim: "Zig LLVM hello build time",
          },
          {
            sourceId: srcB.sourceId,
            url: srcB.url,
            title: srcB.title,
            quote: "build/stage2 src/unity.cpp -o build/stage3 && cmp build/stage2 build/stage3",
            claim: "FTLC self-host byte comparison",
          },
        ],
        rejectedCitationsCount: 1,
      });

      // Confirm zero attempts exist (still running, pre-synthesis)
      assert.equal(Object.keys(record.getState().attempts).length, 0);

      // Case 1: Door runs.get / runs.list WITHOUT live in-memory cache (e.g. post-restart or paused)
      // Must STILL reconstruct archived sources + URLs + sha256Short + verified quotes from KB + round history!
      const doorPersistedOnly = createControlDoor({
        record,
        sql,
        kb,
        natsUrl: "nats://127.0.0.1:4222",
      });
      const detPersisted = await doorPersistedOnly.execute(
        "runs.get",
        { runId: "run_live_prog" },
        OWNER_AUTH,
      );
      assert.equal(detPersisted.research?.evidence.sourcesArchived, 2);
      assert.equal(detPersisted.research?.evidence.verifiedQuotes, 2);
      assert.equal(detPersisted.research?.evidence.rejectedQuotes, 1);
      assert.match(detPersisted.progressSummary ?? "", /2 verified quotes · 2 sources/);
      const persistedA = detPersisted.research?.sources?.find((s) => s.sourceId === srcA.sourceId);
      assert.ok(persistedA, "seedA must appear as archived from KB");
      assert.equal(persistedA.status, "archived");
      assert.equal(persistedA.url, seedA);
      assert.equal(persistedA.sha256Short, srcA.sha256.slice(0, 12));
      assert.equal(persistedA.verifiedQuotes, 1);
      assert.equal(typeof persistedA.kbItemId, "number");
      // Archived seed URLs must NOT also be duplicated as queued seed_* rows!
      const dupSeedA = detPersisted.research?.sources?.filter((s) => s.url === seedA) ?? [];
      assert.equal(dupSeedA.length, 1, "archived seed must not produce a duplicate queued row");

      // runs.list without live cache must also show persisted sources + live round quotes
      const listPersisted = await doorPersistedOnly.execute("runs.list", {}, OWNER_AUTH);
      const listRow = listPersisted.runs.find((r) => r.runId === "run_live_prog");
      assert.ok(listRow);
      assert.match(listRow.progressSummary ?? "", /2 verified quotes · 2 sources/);

      // Case 2: Door with live getResearchSources callback (includes blocked seeds immediately too!)
      const liveByRun = new Map<
        string,
        { archived: readonly ArchivedSource[]; blocked: readonly BlockedSeed[] }
      >([["run_live_prog", { archived: fetched.archived, blocked: fetched.blocked }]]);
      const doorWithLive = createControlDoor({
        record,
        sql,
        kb,
        natsUrl: "nats://127.0.0.1:4222",
        getResearchSources: (rid) => liveByRun.get(rid) ?? null,
      });
      const detLive = await doorWithLive.execute(
        "runs.get",
        { runId: "run_live_prog" },
        OWNER_AUTH,
      );
      assert.equal(detLive.research?.evidence.sourcesArchived, 2);
      assert.equal(detLive.research?.evidence.seedsBlocked, 1);
      assert.equal(detLive.research?.evidence.verifiedQuotes, 2);
      assert.equal(detLive.research?.evidence.rejectedQuotes, 1);
      const blockedDoorRow = detLive.research?.sources?.find((s) => s.url === seedBlocked);
      assert.equal(blockedDoorRow?.status, "blocked");
      assert.ok(blockedDoorRow?.reason && blockedDoorRow.reason.length > 0);
      assert.equal(
        detLive.research?.sources?.some((s) => s.status === "queued"),
        false,
        "all 3 seeds are either archived or blocked — zero should show queued",
      );

      const runState = record.getState().runs.run_live_prog;
      assert.ok(runState);
      const liveSummary = summarizeRunForList({
        run: runState,
        state: record.getState(),
        liveResearchSources: liveByRun.get("run_live_prog"),
      });
      assert.match(liveSummary.progressSummary, /2 verified quotes · 2 sources/);

      const detailWithLive = await buildRunDetailProgress({
        run: runState,
        state: record.getState(),
        liveResearchSources: liveByRun.get("run_live_prog"),
      });
      assert.equal(detailWithLive.research?.evidence.sourcesArchived, 2);
      assert.equal(detailWithLive.research?.evidence.seedsBlocked, 1);
      assert.equal(detailWithLive.research?.evidence.verifiedQuotes, 2);
      assert.equal(detailWithLive.research?.evidence.rejectedQuotes, 1);
      const blockedRow = detailWithLive.research?.sources?.find((s) => s.url === seedBlocked);
      assert.equal(blockedRow?.status, "blocked");
      assert.ok(blockedRow?.reason && blockedRow.reason.length > 0);
      assert.equal(
        detailWithLive.research?.sources?.some((s) => s.status === "queued"),
        false,
        "all 3 seeds are either archived or blocked — zero should show queued",
      );
    } finally {
      await sql.end();
    }
  });

  test("Bug B: web_fetch auto-archives fetched primary sources for worker_research and teacher so record_citation and air-gapped Reviewer can verify them", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-res-webfetch-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const nowMs = 1_760_000_000_000;
      const clockNow = () => nowMs;
      const record = await createControlRecord({ sql, now: clockNow });
      const kb = createKnowledgeStore({ sql });
      const kbBridge = createKbBridge(kb);
      const col = await kb.createCollection({
        name: "Research Web Archive",
        kind: "campaign",
        campaignId: "cmp_web_arch",
      });

      const seedUrl = "https://ftlc.example.test/docs/build.md";
      const workerFetchUrl = "https://raw.example.test/ftlc/src/unity.cpp";
      const teacherFetchUrl = "https://raw.example.test/ftlc/src/front/libimage.cpp";
      const hugeFetchUrl = "https://raw.example.test/ftlc/src/huge-quotes.cpp";

      const unityBody = [
        "// FTLC unity build",
        '#include "front/libimage.cpp"',
        '#include "backend/regalloc.cpp"',
        "int main_driver_entry(int argc, char **argv) { return run_pipeline(argc, argv); }",
      ].join("\n");

      // > 20,000 chars to prove KB persistence does NOT truncate archived sources at 16,000 chars
      const libImageTailMarker = "LIBIMAGE_TAIL_SENTINEL_VERIFY_SOURCE_HASH_REJECTION";
      const libImageBody = `// FTLC library image fingerprint\n${"uint64_t mix_word(uint64_t x) { return x * 0x9e3779b97f4a7c15ULL; }\n".repeat(320)}\nbool reject_stale_image() { return check_marker("${libImageTailMarker}"); }\n`;
      assert.ok(libImageBody.length > 20_000);

      // High-escape payload whose JSON serialization exceeds 60 KiB when maxChars=55000
      const hugeBody = `${'const char *q = "escaped \\"line\\"\\n";\n'.repeat(1_500)}HUGE_TAIL_END`;

      const webFetchMock: typeof fetch = async (u) => {
        const url = String(u);
        if (url === workerFetchUrl) {
          return new Response(unityBody, {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        if (url === teacherFetchUrl) {
          return new Response(libImageBody, {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        if (url === hugeFetchUrl) {
          return new Response(hugeBody, {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: () => Promise.reject(new Error("unused")),
        isOfflineMode: () => false,
      });
      const webPlugin = createWebPlugin({
        fetch: webFetchMock,
        resolveHost: async () => ["203.0.113.20"],
        now: clockNow,
      });
      const webSql = await createPluginSql(sql, "web");
      await pluginHost.load({
        manifest: webPlugin.manifest,
        setup: webPlugin.setup,
        sql: webSql,
        secrets: {
          get: async () => null,
          set: async () => undefined,
        },
      });

      const wall = createWallToolsPlugin();
      const worktrees = createWorktreeManager({
        mirrorsDir: join(tmp, "mirrors"),
        worktreesDir: join(tmp, "wt"),
      });

      const initialSeed: ArchivedSource = {
        sourceId: "src_seed_buildmd",
        url: seedUrl,
        title: "FTLC build.md",
        text: "build/stage2 src/unity.cpp -o build/stage3 && cmp build/stage2 build/stage3",
        sha256: "b".repeat(64),
        fetchedAt: nowMs,
        bytes: 74,
      };
      const sharedArchived: ArchivedSource[] = [initialSeed];

      await record.dispatch({
        type: "run.created",
        runId: "run_web_arch",
        campaignId: "cmp_web_arch",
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
        runId: "run_web_arch",
        status: "running",
        reason: "start",
        actor: { principalId: "owner:test", principalKind: "owner_session" },
      });

      let workerFetchedSourceId = "";
      let workerHugeJsonValid = false;
      let workerCiteResult: unknown = null;
      let workerListedAfterFetch: string[] = [];
      let reviewerToolsSeen: string[] = [];
      let reviewerReadDynamicText = "";
      let reviewerPromptSeen = "";
      let teacherFetchedSourceId = "";

      const harness = makeScriptedHarness(async function* (spec, prompt) {
        const sig = new AbortController().signal;
        if (spec.role === "research") {
          const webFetchTool = spec.tools.find((t) => t.name === "web_fetch");
          const listTool = spec.tools.find((t) => t.name === "list_sources");
          const readTool = spec.tools.find((t) => t.name === "read_source");
          const citeTool = spec.tools.find((t) => t.name === "record_citation");
          const recRound = spec.tools.find((t) => t.name === "record_hypothesis_round");
          assert.ok(webFetchTool && listTool && readTool && citeTool && recRound);

          // 1) Worker fetches unity.cpp via web_fetch — must auto-archive & return archivedSourceId
          const rawFetchOut = await webFetchTool.execute(
            { url: workerFetchUrl, format: "text" },
            { signal: sig, callId: "w-fetch-1" },
          );
          const parsedFetch = JSON.parse(String(rawFetchOut)) as {
            archivedSourceId?: string;
            archiveNotice?: string;
          };
          workerFetchedSourceId = parsedFetch.archivedSourceId ?? "";

          // 2) Huge escaped payload near 60 KiB cap must stay valid JSON <= MAX_EXTENSION_TOOL_OUTPUT_BYTES
          const rawHugeOut = String(
            await webFetchTool.execute(
              { url: hugeFetchUrl, format: "text", maxChars: 55000 },
              { signal: sig, callId: "w-fetch-huge" },
            ),
          );
          assert.ok(
            utf8ByteLength(rawHugeOut) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES,
            `huge web_fetch output exceeded 60 KiB: ${utf8ByteLength(rawHugeOut)}`,
          );
          const parsedHuge = JSON.parse(rawHugeOut) as { archivedSourceId?: string };
          workerHugeJsonValid = Boolean(parsedHuge.archivedSourceId);

          // 3) Immediately in the SAME turn, list_sources, read_source, and record_citation must see it!
          const listed = (await listTool.execute({}, { signal: sig, callId: "w-list" })) as {
            sourceId: string;
          }[];
          workerListedAfterFetch = listed.map((x) => x.sourceId);

          if (workerFetchedSourceId) {
            const readText = String(
              await readTool.execute(
                { sourceId: workerFetchedSourceId },
                { signal: sig, callId: "w-read" },
              ),
            );
            assert.ok(readText.includes("main_driver_entry"));
            workerCiteResult = await citeTool.execute(
              {
                sourceId: workerFetchedSourceId,
                quote:
                  "int main_driver_entry(int argc, char **argv) { return run_pipeline(argc, argv); }",
                claim: "FTLC unity driver calls run_pipeline",
              },
              { signal: sig, callId: "w-cite" },
            );
          }

          await recRound.execute(
            {
              decision: "support",
              certainty: "high",
              summary: "Verified FTLC unity.cpp driver entry calls run_pipeline.",
            },
            { signal: sig, callId: "w-round" },
          );
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }

        if (spec.role === "reviewer") {
          reviewerToolsSeen = spec.tools.map((t) => t.name);
          reviewerPromptSeen = prompt;
          const readTool = spec.tools.find((t) => t.name === "read_source");
          if (readTool && workerFetchedSourceId) {
            reviewerReadDynamicText = String(
              await readTool.execute(
                { sourceId: workerFetchedSourceId },
                { signal: sig, callId: "rev-read-dyn" },
              ),
            );
          }
          const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(submit);
          await submit.execute(
            {
              finding: { kind: "clean", summary: "Verified dynamic source citation." },
              answerGrade: "thorough",
              directives: [],
            },
            { signal: sig, callId: "rev-sub" },
          );
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }

        if (spec.role === "teacher") {
          const webFetchTool = spec.tools.find((t) => t.name === "web_fetch");
          const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(webFetchTool && submit);
          const rawTeacherOut = await webFetchTool.execute(
            { url: teacherFetchUrl, format: "text", maxChars: 35000 },
            { signal: sig, callId: "t-fetch-1" },
          );
          const parsedTeacher = JSON.parse(String(rawTeacherOut)) as {
            archivedSourceId?: string;
          };
          teacherFetchedSourceId = parsedTeacher.archivedSourceId ?? "";
          await submit.execute(
            {
              summary: "Archived libimage.cpp for worker trace.",
              directives: [],
            },
            { signal: sig, callId: "t-sub" },
          );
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
      const archiveResearchSource = async (
        source: ArchivedSource,
        origin: "web_fetch" | "web_research",
      ) => {
        if (!sharedArchived.some((s) => s.sourceId === source.sourceId)) {
          sharedArchived.push(source);
        }
        await kbBridge.recordResearchArtifact({
          collectionId: col.collectionId,
          campaignId: "cmp_web_arch",
          runId: "run_web_arch",
          kind: "source",
          ref: `source:${source.sourceId}`,
          title: source.title || source.url,
          content: `URL: ${source.url}\nSHA-256: ${source.sha256}\n\n${source.text}`,
          meta: {
            sourceId: source.sourceId,
            url: source.url,
            sha256: source.sha256,
            bytes: source.bytes,
            judgeEpoch: 1,
            origin,
          },
        });
        return { sourceId: source.sourceId, added: true as const };
      };

      const advisorRunner = createAdvisorRunner({
        harness,
        pluginHost,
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
          archived: sharedArchived,
          citations: liveCitationsByHyp.get(hypothesisId) ?? [],
        }),
        archiveResearchSource: async (_run, source, origin) =>
          archiveResearchSource(source, origin),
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
        runId: "run_web_arch",
        topic: "FTLC architecture trace",
        lane: {
          laneId: "ftlc_transfer",
          hypothesisId: "ftlc_transfer",
          questionId: "ftlc_transfer",
          question: "Trace FTLC driver entry and library-image rejection.",
        },
        archived: sharedArchived,
        archiveSource: async (source, origin) => archiveResearchSource(source, origin),
        instructions: "Trace FTLC source files.",
        maxRounds: 1,
        onCitation: (c, hid) => {
          const list = liveCitationsByHyp.get(hid) ?? [];
          list.push(c);
          liveCitationsByHyp.set(hid, list);
        },
      });

      assert.match(workerFetchedSourceId, /^src_[0-9a-f]{12}$/);
      assert.equal(workerHugeJsonValid, true);
      assert.ok(
        workerListedAfterFetch.includes(workerFetchedSourceId),
        "list_sources must include web_fetch-archived source in the same turn",
      );
      assert.equal((workerCiteResult as { verified?: boolean })?.verified, true);
      assert.ok(
        !reviewerToolsSeen.includes("web_fetch"),
        "Reviewer must remain strictly air-gapped (zero web tools)",
      );
      assert.ok(
        reviewerReadDynamicText.includes("run_pipeline"),
        "Air-gapped Reviewer must be able to read dynamically archived sources via read_source",
      );
      assert.ok(
        reviewerPromptSeen.includes("main_driver_entry"),
        "Reviewer prompt must include Control-verified citations from dynamically archived sources",
      );

      // Now run a Teacher round and verify Teacher's web_fetch ALSO archives into sharedArchived + KB without 16k truncation!
      await advisorRunner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId: "run_web_arch",
          role: "teacher",
          targetId: "ftlc_transfer",
          reason: "research_oscillation",
          deadlineAt: nowMs + 60_000,
        },
        record.getState(),
        new AbortController().signal,
      );
      assert.match(teacherFetchedSourceId, /^src_[0-9a-f]{12}$/);
      assert.ok(
        sharedArchived.some((s) => s.sourceId === teacherFetchedSourceId),
        "Teacher web_fetch must admit source into shared research archive",
      );

      // Verify full >20KB source text was persisted in KB without 16k truncation!
      const [kbRow] = await sql<{ id: number }>`
        SELECT id FROM kb_items
        WHERE run_id = 'run_web_arch' AND slot = 'records' AND kind = 'source' AND ref = ${`source:${teacherFetchedSourceId}`}
      `;
      assert.ok(kbRow, "Teacher-fetched source must be persisted in kb_items");
      const fullKbItem = await kb.getItem(Number(kbRow.id));
      assert.ok(
        fullKbItem?.content.includes(libImageTailMarker),
        "KB source persistence must preserve full source text past 16,000 chars for restart hydration",
      );
    } finally {
      await sql.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("KB hydration round-trip, web_research multi-source archiving, capacity bound, and web opt-out wall", async () => {
    // 1) KB restart hydration round-trip preserves >20KB full text and rejects tampered/truncated records
    const bigText = `${"fn compileUnit() void { return; }\n".repeat(700)}END_OF_LARGE_SOURCE`;
    const orig = createArchivedSourceFromContent({
      url: "https://ziglang.example.test/src/Sema.zig",
      title: "Sema.zig",
      rawText: bigText,
      contentType: "text/plain",
      fetchedAt: 1_760_000_000_000,
    });
    const kbBody = serializeArchivedSourceForKb(orig);
    const hydrated = parseArchivedSourceFromKb({
      ref: `source:${orig.sourceId}`,
      title: orig.title,
      content: kbBody,
      meta: {
        sourceId: orig.sourceId,
        url: orig.url,
        sha256: orig.sha256,
        bytes: orig.bytes,
        fetchedAt: orig.fetchedAt,
        ext: orig.ext,
      },
    });
    assert.ok(hydrated);
    assert.equal(hydrated.sourceId, orig.sourceId);
    assert.equal(hydrated.sha256, orig.sha256);
    assert.equal(hydrated.text, orig.text);

    const truncatedLegacy = parseArchivedSourceFromKb({
      ref: `source:${orig.sourceId}`,
      title: orig.title,
      content: `${kbBody.slice(0, 16_000)}\n...[truncated]`,
      meta: {
        sourceId: orig.sourceId,
        url: orig.url,
        sha256: orig.sha256,
      },
    });
    assert.equal(
      truncatedLegacy,
      null,
      "legacy/truncated KB row with mismatched sha256 must fail closed and fall back to re-fetch",
    );

    // 2) wrapResearchWebTools archives every source from web_research and enforces capacity notice cleanly
    const admitted: ArchivedSource[] = [];
    const wrapped = wrapResearchWebTools(
      [
        {
          name: "web_research",
          description: "mock web_research",
          idempotent: true,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return JSON.stringify({
              question: "Zig linker timings",
              sources: [
                {
                  url: "https://ziglang.example.test/0.16",
                  finalUrl: "https://ziglang.example.test/0.16",
                  title: "Zig 0.16 Notes",
                  excerpt: "New linker: 14s, 65ms, 64ms (66% faster)",
                },
                {
                  url: "https://ftlc.example.test/notes",
                  finalUrl: "https://ftlc.example.test/notes",
                  title: "FTLC Notes",
                  excerpt: "stage2 and stage3 match byte-for-byte via cmp",
                },
              ],
              dossier: "# Dossier",
            });
          },
        },
        {
          name: "web_fetch",
          description: "mock web_fetch",
          idempotent: true,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return JSON.stringify({
              url: "https://cap.example.test/over",
              finalUrl: "https://cap.example.test/over",
              title: "Over Capacity",
              contentType: "text/plain",
              markdown: "This should trigger capacityReached notice.",
            });
          },
        },
      ],
      {
        archiveSource: (src) => {
          if (admitted.length >= 2) return { capacityReached: true };
          admitted.push(src);
          return { sourceId: src.sourceId, added: true };
        },
        now: () => 1_760_000_000_000,
      },
    );

    const resTool = wrapped.find((t) => t.name === "web_research");
    assert.ok(resTool);
    const resOut = JSON.parse(
      String(await resTool.execute({}, { signal: new AbortController().signal, callId: "wr-1" })),
    ) as { sources: { archivedSourceId?: string }[] };
    assert.equal(admitted.length, 2);
    assert.equal(resOut.sources[0]?.archivedSourceId, admitted[0]?.sourceId);
    assert.equal(resOut.sources[1]?.archivedSourceId, admitted[1]?.sourceId);

    const capFetch = wrapped.find((t) => t.name === "web_fetch");
    assert.ok(capFetch);
    const capOut = JSON.parse(
      String(
        await capFetch.execute({}, { signal: new AbortController().signal, callId: "wf-cap" }),
      ),
    ) as { archivedSourceId?: string; archiveNotice?: string };
    assert.equal(capOut.archivedSourceId, undefined);
    assert.match(capOut.archiveNotice ?? "", new RegExp(`${MAX_ARCHIVED_SOURCES_PER_RUN}`));

    // 3) Policy wall: extensions.web.enabled=false strips web_fetch from worker_research so zero outbound archiving occurs
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: () => Promise.reject(new Error("unused")),
        isOfflineMode: () => false,
      });
      const wp = createWebPlugin({
        fetch: async () => {
          throw new Error("should never fetch when extensions.web.enabled=false");
        },
        resolveHost: async () => ["203.0.113.30"],
        now: () => 1_760_000_000_000,
      });
      await host.load({
        manifest: wp.manifest,
        setup: wp.setup,
        sql: await createPluginSql(sql, "web"),
        secrets: {
          get: async () => null,
          set: async () => undefined,
        },
      });
      const resolvedDisabled = await host.resolveAgentExtensions(
        {
          runId: "run_optout",
          campaignId: "cmp_optout",
          mode: "research",
          role: "worker_research",
          stage: "turn",
          nowMs: 1_760_000_000_000,
        },
        {
          sha256: () => "0".repeat(64),
          ownerApprovals: [],
          campaignExtensions: { web: { enabled: false } },
        },
      );
      assert.equal(resolvedDisabled.allSessionTools.length, 0);
    } finally {
      await sql.end();
    }
  });
});
