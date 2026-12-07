import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type KbCandidate } from "@thermite/core/plugin";
import { createKnowledgeStore } from "../src/kb/index.ts";
import { migrateControlDb } from "../src/record/index.ts";
import { createControlServer } from "../src/server.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const MANIFEST_BASE = {
  version: "0.1.0",
  description: "KB test plugin",
  license: "Apache-2.0",
  extensions: { "com.usethermite": { minThermite: "1.0.0" } },
};

function makeHost() {
  return createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
}

test("kb storage: 8 tables, campaign/shared collections, content-addressed blobs, immutable versions, links, delete", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql, maxBlobInlineChars: 256 });

    const tables = await sql<{ tablename: string }>`
      SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'kb_%' ORDER BY tablename`;
    assert.deepEqual(
      tables.map((t) => t.tablename),
      [
        "kb_blobs",
        "kb_chunks",
        "kb_collections",
        "kb_grants",
        "kb_items",
        "kb_links",
        "kb_run_scopes",
        "kb_versions",
      ],
    );

    const camp = await kb.createCollection({
      name: "matmul-camp",
      kind: "campaign",
      campaignId: "cmp_1",
      description: "Campaign notes",
    });
    const shared = await kb.createCollection({ name: "shared/cuda", kind: "shared" });
    assert.equal(camp.kind, "campaign");
    assert.equal(camp.campaignId, "cmp_1");
    assert.equal(shared.kind, "shared");
    assert.equal((await kb.listCollections({ kind: "shared" })).length, 1);
    assert.equal((await kb.listCollections({ campaignId: "cmp_1" })).length, 1);
    assert.equal((await kb.getCollection(camp.collectionId))?.itemCount, 0);

    // Inline small text (no blob) + upsert with runId=null (UNIQUE NULLS NOT DISTINCT!)
    const v1 = await kb.writeItem({
      collectionId: camp.collectionId,
      ref: "note-1",
      kind: "finding",
      title: "Initial finding",
      content: "Short inline text",
      by: "planner",
      syncIndex: true,
    });
    assert.equal(v1.version, 1);
    assert.equal(v1.blobSha256, null);

    const v2 = await kb.writeItem({
      collectionId: camp.collectionId,
      ref: "note-1",
      kind: "finding",
      title: "Updated finding",
      content: "Updated inline text",
      by: "owner",
      syncIndex: true,
    });
    assert.equal(v2.itemId, v1.itemId);
    assert.equal(v2.version, 2);
    assert.equal((await kb.getCollection(camp.collectionId))?.itemCount, 1);

    const versions = await kb.listVersions(v1.itemId);
    assert.equal(versions.length, 2);
    assert.equal(versions[0]?.title, "Initial finding");
    assert.equal(versions[0]?.body, "Short inline text");
    assert.equal(versions[1]?.title, "Updated finding");
    assert.equal(versions[1]?.by, "owner");

    // Large content (>256 chars) stored ONCE in kb_blobs with zero duplication in kb_versions.body
    const bigText = `# Report\n${"Tensor core tile occupancy stays stable at 75 percent. ".repeat(12)}`;
    const b1 = await kb.writeItem({
      collectionId: shared.collectionId,
      ref: "doc-a",
      kind: "source",
      title: "Doc A",
      content: bigText,
      links: [{ rel: "cites", targetId: v1.itemId }],
      syncIndex: true,
    });
    const b2 = await kb.writeItem({
      collectionId: shared.collectionId,
      ref: "doc-b",
      kind: "source",
      title: "Doc B",
      content: bigText,
      syncIndex: true,
    });
    assert.ok(b1.blobSha256);
    assert.equal(b1.blobSha256, b2.blobSha256);
    const blobCount = await sql<{ c: string }>`SELECT COUNT(*) AS c FROM kb_blobs`;
    assert.equal(Number(blobCount[0]?.c), 1);

    const itemA = await kb.getItem(b1.itemId);
    assert.equal(itemA?.body, "");
    assert.equal(itemA?.content, bigText);
    assert.equal((await kb.getBlob(b1.blobSha256))?.content, bigText);

    const links = await kb.listLinks(b1.itemId);
    assert.deepEqual(links, [{ itemId: b1.itemId, version: 1, rel: "cites", targetId: v1.itemId }]);

    // Missing collection fails with NOT_FOUND
    await assert.rejects(
      () => kb.writeItem({ collectionId: "missing", title: "X", content: "Y" }),
      (e) => isThermiteError(e) && e.code === "NOT_FOUND",
    );

    // Delete item decrements item_count and cascades
    assert.equal(await kb.deleteItem(b2.itemId), true);
    assert.equal(await kb.deleteItem(b2.itemId), false);
    assert.equal((await kb.getCollection(shared.collectionId))?.itemCount, 1);
  } finally {
    await sql.end();
  }
});

test("kb indexing: async heading-aware chunking, flushIndexQueue, bus event, onItemIndexed, KbExtractor & >200-chunk batching", async () => {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const pluginHost = makeHost();
  const indexedEvents: Array<{ itemId: number; collectionId: string; version: number }> = [];
  const extractedPaths: string[] = [];

  await pluginHost.load({
    manifest: { name: "kb-hooks-ext", ...MANIFEST_BASE },
    setup(t) {
      t.kb.onItemIndexed(async (ev) => {
        indexedEvents.push(ev);
      });
      t.kb.registerExtractor({
        mimeTypes: ["application/pdf"],
        async extract(blobPath) {
          extractedPaths.push(blobPath);
          return { text: "# Extracted Paper\n## Results\nRoofline bandwidth reached 3.1 TB/s." };
        },
      });
    },
  });

  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql, pluginHost, bus });
    const col = await kb.createCollection({ name: "research", kind: "campaign", campaignId: "c1" });

    const md = [
      "# Architecture",
      "Overview of attention kernel.",
      "## KV Cache Layout",
      `${"Paged KV block strides align to 128-byte cache lines. ".repeat(24)}`,
      "```c",
      "__global__ void flash_kv_pack(float* out, const float* in) { out[0] = in[0]; }",
      "```",
    ].join("\n\n");

    const res = await kb.writeItem({
      collectionId: col.collectionId,
      runId: "run_idx",
      kind: "doc",
      title: "Kernel Guide",
      content: md,
    });
    assert.ok(
      bus.liveMessages.some(
        (m) =>
          m.subject === "t.run.run_idx.live.kb" &&
          (m.data as { type?: string; itemId?: number }).type === "kb.index_requested" &&
          (m.data as { itemId?: number }).itemId === res.itemId,
      ),
    );

    await kb.flushIndexQueue();
    assert.ok(indexedEvents.some((e) => e.itemId === res.itemId && e.version === 1));

    const chunks = await sql<{ heading_path: string; char_start: number; char_end: number }>`
      SELECT heading_path, char_start, char_end FROM kb_chunks WHERE item_id=${res.itemId} ORDER BY chunk_no`;
    assert.ok(chunks.length >= 2);
    assert.ok(
      chunks.some((c) => c.heading_path.includes("Kernel Guide > Architecture > KV Cache Layout")),
    );
    assert.ok((chunks[0]?.char_end ?? 0) > (chunks[0]?.char_start ?? 0));

    // KbExtractor hook on non-text MIME + blobPath
    const pdf = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "source",
      title: "Roofline PDF",
      content: "",
      mime: "application/pdf",
      blobPath: "/blobs/roofline.pdf",
      syncIndex: true,
    });
    assert.deepEqual(extractedPaths, ["/blobs/roofline.pdf"]);
    assert.ok(pdf.blobSha256);
    const pdfHits = await kb.search({
      query: "Roofline bandwidth",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(pdfHits.hits[0]?.itemId, pdf.itemId);

    // Cooperative >200-chunk batching (~210 KB doc)
    const huge = Array.from(
      { length: 240 },
      (_, idx) => `## Section ${idx}\n${`block_${idx} `.repeat(95)}`,
    ).join("\n\n");
    const big = await kb.writeItem({
      collectionId: col.collectionId,
      title: "Huge Corpus",
      content: huge,
      syncIndex: true,
    });
    const bigCount = await sql<{
      c: string;
    }>`SELECT COUNT(*) AS c FROM kb_chunks WHERE item_id=${big.itemId}`;
    assert.ok(Number(bigCount[0]?.c) > 200);
    assert.equal(kb.getLastIndexError(), null);
  } finally {
    await sql.end();
  }
});

test("kb search: dual tsv_en/tsv_code/trgm, phrases, -exclude, --flag, facets, authority prior vs 50KB distractor, exact quote & 0-hit suggest", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql });
    const col = await kb.createCollection({ name: "bench", kind: "campaign", campaignId: "c_s" });
    const scope = { collectionIds: [col.collectionId] };

    const codeItem = await kb.writeItem({
      collectionId: col.collectionId,
      slot: "worker-1",
      kind: "experiment",
      outcome: "improved",
      title: "Warp Register Tuning",
      content:
        "Kernel flash_attn_bwd_fp16 compiled with --max-reg-count=64 fixed CUDA_ERROR_ILLEGAL_ADDRESS at 0x7f4a9c00 using tiled warp reduction.",
      syncIndex: true,
    });
    await kb.writeItem({
      collectionId: col.collectionId,
      slot: "worker-2",
      kind: "experiment",
      outcome: "regressed",
      title: "Legacy Warp Reduction",
      content:
        "Kernel flash_attn_bwd_fp16 legacy fallback with --max-reg-count=64 caused slow reduction across tiled blocks.",
      syncIndex: true,
    });

    // High-authority short finding vs 50 KB low-authority distractor repeating every query word
    const finding = await kb.writeItem({
      collectionId: col.collectionId,
      slot: "planner",
      kind: "finding",
      outcome: "confirmed",
      title: "Shared Memory Bank Conflict Verdict",
      content:
        "Padding shared memory tiles by 8 floats eliminates bank conflict stalls completely.",
      syncIndex: true,
    });
    const distractorBody = Array.from(
      { length: 65 },
      (_, i) =>
        `## Dump ${i}\nShared memory bank conflict padding tiles eliminates stalls completely in reference archive section ${i}. ${"extra filler words ".repeat(40)}`,
    ).join("\n\n");
    assert.ok(distractorBody.length > 50_000);
    const distractor = await kb.writeItem({
      collectionId: col.collectionId,
      slot: "records",
      kind: "source",
      title: "50KB Web Dump on Shared Memory Bank Conflict",
      content: distractorBody,
      syncIndex: true,
    });

    // 1. Code symbols + --flag (NOT excluded!)
    for (const q of [
      "flash_attn_bwd_fp16",
      "0x7f4a9c00",
      "CUDA_ERROR_ILLEGAL_ADDRESS",
      "--max-reg-count=64",
    ]) {
      const r = await kb.search({ query: q, scope });
      assert.ok(
        r.hits.some((h) => h.itemId === codeItem.itemId),
        `expected hit for "${q}"`,
      );
    }

    // 2. Exact phrase + exclusion (-legacy) across FTS & trgm
    const phr = await kb.search({ query: '"tiled warp reduction"', scope });
    assert.deepEqual(
      phr.hits.map((h) => h.itemId),
      [codeItem.itemId],
    );
    const excl = await kb.search({ query: "--max-reg-count=64 -legacy", scope });
    assert.deepEqual(
      excl.hits.map((h) => h.itemId),
      [codeItem.itemId],
    );

    // 3. Facets: kind:, outcome:, slot: + empty/filter-only recency fast path
    const faceted = await kb.search({
      query: "flash_attn_bwd_fp16 outcome:improved slot:worker-1",
      scope,
    });
    assert.deepEqual(
      faceted.hits.map((h) => h.itemId),
      [codeItem.itemId],
    );
    const recentFindings = await kb.search({ query: "kind:finding", scope });
    assert.deepEqual(
      recentFindings.hits.map((h) => h.itemId),
      [finding.itemId],
    );
    const emptyQ = await kb.search({ query: "", scope, limit: 2 });
    assert.equal(emptyQ.hits.length, 2);
    assert.deepEqual(emptyQ.hits[0]?.lanes, ["recent"]);

    // 4. Authority prior: short authority=100 finding beats 50 KB authority=40 distractor at #1!
    const authRes = await kb.search({
      query: "shared memory bank conflict padding",
      scope,
    });
    assert.ok(authRes.hits.length >= 2);
    assert.equal(authRes.hits[0]?.itemId, finding.itemId);
    assert.equal(authRes.hits[1]?.itemId, distractor.itemId);

    // 5. Exact quote lookup
    const quotes = await kb.findExactQuote("CUDA_ERROR_ILLEGAL_ADDRESS at 0x7f4a9c00", scope);
    assert.equal(quotes.length, 1);
    assert.equal(quotes[0]?.itemId, codeItem.itemId);
    assert.ok(quotes[0]?.snippet.includes("0x7f4a9c00"));

    // 6. Bounded 0-hit suggestion when suggest: true (and [] when false)
    const noSug = await kb.search({ query: "Warp Regster Tunng", scope });
    assert.equal(noSug.hits.length, 0);
    assert.deepEqual(noSug.suggestions, []);

    const withSug = await kb.search({ query: "Warp Regster Tunng", scope, suggest: true });
    assert.equal(withSug.hits.length, 0);
    assert.ok(withSug.suggestions.includes("Warp Register Tuning"));
    assert.ok(withSug.suggestions.length <= 5);

    // 7. 3+ term quorum fallback + adversarial SQL/tsquery injection safety
    const quorum = await kb.search({
      query: "shared memory bank nonexistentterm",
      scope,
    });
    assert.ok(quorum.hits.some((h) => h.itemId === finding.itemId));
    const safe = await kb.search({
      query: "'; DROP TABLE kb_items; -- () & | ! : * <>",
      scope,
    });
    assert.equal(safe.emptyScope, false);
  } finally {
    await sql.end();
  }
});

test("kb Decision #13: transcripts excluded by default and included only on explicit opt-in", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql });
    const col = await kb.createCollection({ name: "tx-col", kind: "shared" });

    const note = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "note",
      title: "CuBLAS Note",
      content: "Observed cublas_workspace_guard spike.",
      syncIndex: true,
    });
    const tx = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "transcript",
      title: "Compaction Transcript",
      content: "Verbose transcript mentioning cublas_workspace_guard and secret_transcript_token.",
      syncIndex: true,
    });

    const def = await kb.search({
      query: "cublas_workspace_guard",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.deepEqual(
      def.hits.map((h) => h.itemId),
      [note.itemId],
    );

    const txOnlyDef = await kb.search({
      query: "secret_transcript_token",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(txOnlyDef.hits.length, 0);

    const optFlag = await kb.search({
      query: "secret_transcript_token",
      scope: { collectionIds: [col.collectionId], includeTranscripts: true },
    });
    assert.deepEqual(
      optFlag.hits.map((h) => h.itemId),
      [tx.itemId],
    );

    const optFilter = await kb.search({
      query: "kind:transcript secret_transcript_token",
      scope: { collectionIds: [col.collectionId], includeTranscripts: false },
    });
    assert.deepEqual(
      optFilter.hits.map((h) => h.itemId),
      [tx.itemId],
    );

    assert.equal(
      (await kb.findExactQuote("secret_transcript_token", { collectionIds: [col.collectionId] }))
        .length,
      0,
    );
    assert.equal(
      (
        await kb.findExactQuote("secret_transcript_token", {
          collectionIds: [col.collectionId],
          includeTranscripts: true,
        })
      ).length,
      1,
    );
  } finally {
    await sql.end();
  }
});

test("kb empty-scope O(1) short-circuit: 0 plugin lane calls, single-flight coalescing & write/delete invalidation", async () => {
  const sql = await createTestPgSql();
  const pluginHost = makeHost();
  let laneCalls = 0;

  await pluginHost.load({
    manifest: { name: "spy-lane", ...MANIFEST_BASE },
    setup(t) {
      t.kb.registerSearchLane({
        name: "spy",
        async search() {
          laneCalls += 1;
          return [];
        },
      });
    },
  });

  try {
    await migrateControlDb(sql);
    let emptyProbeSqlCount = 0;
    const origUnsafe = sql.unsafe;
    sql.unsafe = async <T extends Record<string, unknown> = Record<string, unknown>>(
      q: string,
      params?: readonly unknown[],
    ): Promise<T[]> => {
      if (q.includes("SELECT 1 FROM kb_")) emptyProbeSqlCount += 1;
      if (!origUnsafe) throw new Error("missing unsafe");
      return origUnsafe<T>(q, params);
    };

    const kb = createKnowledgeStore({ sql, pluginHost });
    const emptyCol = await kb.createCollection({ name: "empty", kind: "shared" });
    const activeCol = await kb.createCollection({
      name: "active",
      kind: "campaign",
      campaignId: "c2",
    });
    await kb.writeItem({
      collectionId: activeCol.collectionId,
      runId: "run_old",
      title: "Old run",
      content: "alpha signal",
      syncIndex: true,
    });

    // 20 concurrent searches against empty collection coalesce to 1 DB probe & 0 plugin lane calls
    const batch1 = await Promise.all(
      Array.from({ length: 20 }, () =>
        kb.search({ query: "alpha", scope: { collectionIds: [emptyCol.collectionId] } }),
      ),
    );
    assert.ok(batch1.every((r) => r.emptyScope && r.hits.length === 0));
    assert.equal(emptyProbeSqlCount, 1);
    assert.equal(laneCalls, 0);

    // 20 concurrent searches against fresh empty run inside non-empty collection also coalesce to 1 DB probe & 0 lane calls
    const batch2 = await Promise.all(
      Array.from({ length: 20 }, () =>
        kb.search({
          query: "alpha",
          scope: { collectionIds: [activeCol.collectionId], runId: "run_fresh" },
        }),
      ),
    );
    assert.ok(batch2.every((r) => r.emptyScope && r.hits.length === 0));
    assert.equal(emptyProbeSqlCount, 2);
    assert.equal(laneCalls, 0);

    // Writing to run_fresh invalidates empty cache immediately -> plugin lane now fires!
    const written = await kb.writeItem({
      collectionId: activeCol.collectionId,
      runId: "run_fresh",
      title: "Fresh discovery",
      content: "alpha signal discovered",
      syncIndex: true,
    });
    const afterWrite = await kb.search({
      query: "alpha",
      scope: { collectionIds: [activeCol.collectionId], runId: "run_fresh" },
    });
    assert.equal(afterWrite.emptyScope, false);
    assert.equal(afterWrite.hits[0]?.itemId, written.itemId);
    assert.equal(laneCalls, 1);

    // Deleting the sole item re-invalidates back to emptyScope=true with 0 new lane calls
    await kb.deleteItem(written.itemId);
    const afterDelete = await kb.search({
      query: "alpha",
      scope: { collectionIds: [activeCol.collectionId], runId: "run_fresh" },
    });
    assert.equal(afterDelete.emptyScope, true);
    assert.equal(laneCalls, 1);
  } finally {
    await sql.end();
  }
});

test("kb plugin lanes: RRF fusion, scope/transcript guard, and graceful error/timeout degradation", async () => {
  const sql = await createTestPgSql();
  const pluginHost = makeHost();
  let semanticCandidates: KbCandidate[] = [];

  await pluginHost.load({
    manifest: { name: "multi-lane", ...MANIFEST_BASE },
    setup(t) {
      t.kb.registerSearchLane({
        name: "semantic-mock",
        weight: 1.5,
        async search() {
          return semanticCandidates;
        },
      });
      t.kb.registerSearchLane({
        name: "throwing-lane",
        async search() {
          throw new Error("remote embedder 503");
        },
      });
      t.kb.registerSearchLane({
        name: "hanging-lane",
        search() {
          // Intentionally ignores AbortSignal to verify Promise.race timeout guard!
          return new Promise<KbCandidate[]>(() => {});
        },
      });
    },
  });

  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql, pluginHost, queryTimeoutMs: 80 });
    const colA = await kb.createCollection({ name: "col-a", kind: "shared" });
    const colB = await kb.createCollection({ name: "col-b", kind: "shared" });

    const lexItem = await kb.writeItem({
      collectionId: colA.collectionId,
      kind: "note",
      title: "Memory Pressure Notes",
      content: "KV cache memory pressure rises with batch size.",
      syncIndex: true,
    });
    const conceptItem = await kb.writeItem({
      collectionId: colA.collectionId,
      kind: "finding",
      title: "Eviction Threshold",
      content: "Attention state eviction threshold stabilizes resident footprint.",
      syncIndex: true,
    });
    const txLeak = await kb.writeItem({
      collectionId: colA.collectionId,
      kind: "transcript",
      title: "Transcript Leak Attempt",
      content: "Compaction log",
      syncIndex: true,
    });
    const outOfScope = await kb.writeItem({
      collectionId: colB.collectionId,
      kind: "finding",
      title: "Private Col B",
      content: "Secret in col B",
      syncIndex: true,
    });

    semanticCandidates = [
      { itemId: conceptItem.itemId, score: 0.95, snippet: "Attention state eviction threshold" },
      { itemId: txLeak.itemId, score: 0.99 },
      { itemId: outOfScope.itemId, score: 0.99 },
    ];

    const t0 = Date.now();
    const res = await kb.search({
      query: "KV cache memory pressure",
      scope: { collectionIds: [colA.collectionId] },
    });
    assert.ok(Date.now() - t0 < 1000, "hanging lane must not stall search past timeout");

    const ids = res.hits.map((h) => h.itemId);
    assert.ok(ids.includes(lexItem.itemId), "Core FTS hit must survive broken/slow lanes");
    assert.ok(ids.includes(conceptItem.itemId), "Semantic-only hit must hydrate & fuse via RRF");
    assert.ok(!ids.includes(txLeak.itemId), "Plugin lane must not bypass transcript exclusion");
    assert.ok(!ids.includes(outOfScope.itemId), "Plugin lane must not bypass collection scope");
    const cHit = res.hits.find((h) => h.itemId === conceptItem.itemId);
    assert.deepEqual(cHit?.lanes, ["semantic-mock"]);
  } finally {
    await sql.end();
  }
});

test("kb policy scopes: kb_grants, kb_run_scopes ownRunOnly, escalation block & immediate revocation", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql });

    const camp = await kb.createCollection({
      name: "camp-1",
      kind: "campaign",
      campaignId: "cmp1",
    });
    const shared = await kb.createCollection({ name: "shared-hw", kind: "shared" });
    const other = await kb.createCollection({
      name: "camp-2",
      kind: "campaign",
      campaignId: "cmp2",
    });

    const r1 = await kb.writeItem({
      collectionId: camp.collectionId,
      runId: "run_1",
      title: "Run 1 Telemetry",
      content: "tensor_core_probe measured 92%",
      syncIndex: true,
    });
    const r2 = await kb.writeItem({
      collectionId: camp.collectionId,
      runId: "run_2",
      title: "Run 2 Telemetry",
      content: "tensor_core_probe measured 88%",
      syncIndex: true,
    });
    const sh = await kb.writeItem({
      collectionId: shared.collectionId,
      title: "Shared Hardware Manual",
      content: "tensor_core_probe datasheet specs",
      syncIndex: true,
    });
    await kb.writeItem({
      collectionId: other.collectionId,
      title: "Other Campaign Secret",
      content: "tensor_core_probe confidential",
      syncIndex: true,
    });

    // 1. Strict ownRunOnly scope on run_1
    await kb.setRunScope("run_1", { ownRunOnly: true, collections: [camp.collectionId] });
    assert.equal((await kb.getRunScope("run_1"))?.ownRunOnly, true);
    const s1 = await kb.resolveReadableCollections({ runId: "run_1" });
    assert.deepEqual(s1.collectionIds, [camp.collectionId]);
    assert.equal(s1.ownRunOnly, true);
    const h1 = await kb.search({ query: "tensor_core_probe", scope: s1 });
    assert.deepEqual(
      h1.hits.map((h) => h.itemId),
      [r1.itemId],
    );

    // Escalation attempt to ungranted collection intersects to []
    const esc = await kb.resolveReadableCollections({
      runId: "run_1",
      collectionIds: [other.collectionId],
    });
    assert.deepEqual(esc.collectionIds, []);

    // 2. Grant camp -> shared and allow cross-run reading
    const g = await kb.grantCollection(camp.collectionId, shared.collectionId, "delegate:ops");
    assert.equal(g.grantedBy, "delegate:ops");
    assert.equal((await kb.listGrants(camp.collectionId)).length, 1);
    await kb.setRunScope("run_1", { ownRunOnly: false, collections: [camp.collectionId] });

    const s2 = await kb.resolveReadableCollections({ runId: "run_1" });
    assert.deepEqual([...s2.collectionIds].sort(), [camp.collectionId, shared.collectionId].sort());
    const h2 = await kb.search({ query: "tensor_core_probe", scope: s2 });
    assert.deepEqual(
      h2.hits.map((h) => Number(h.itemId)).sort((a, b) => a - b),
      [r1.itemId, r2.itemId, sh.itemId].sort((a, b) => a - b),
    );

    // 3. Immediate revocation removes shared collection access
    assert.equal(await kb.revokeGrant(camp.collectionId, shared.collectionId), true);
    const s3 = await kb.resolveReadableCollections({ runId: "run_1" });
    assert.deepEqual(s3.collectionIds, [camp.collectionId]);
    const h3 = await kb.search({ query: "tensor_core_probe", scope: s3 });
    assert.ok(!h3.hits.some((h) => h.itemId === sh.itemId));
  } finally {
    await sql.end();
  }
});

test("kb Door integration: REST + MCP across profiles, Decision #13, run_worker block & source hygiene", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });

  try {
    const boot = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "very-strong-password" }),
    });
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const bootClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const viewerTok = await bootClient.call("tokens.create", {
      label: "v",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const opTok = await bootClient.call("tokens.create", {
      label: "o",
      principalKind: "operator_token",
      profile: "operator",
    });
    const ownerTok = await bootClient.call("tokens.create", {
      label: "own",
      principalKind: "owner_session",
      profile: "owner",
    });

    const viewer = createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token });
    const operator = createThermiteClient({ baseUrl: ctl.url, token: opTok.token });

    // Viewer blocked from write, operator allowed
    await assert.rejects(
      () => viewer.call("kb.collection_create", { name: "nope", kind: "shared" }),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    const col = await operator.call("kb.collection_create", {
      name: "shared-notes",
      kind: "shared",
      description: "Team notes",
    });
    const wNote = await operator.call("kb.item_write", {
      collectionId: col.collectionId,
      title: "GEMM Tiling",
      content: "Tile 128x128 with wm_mma_fp16 beats baseline.",
      kind: "finding",
      tags: ["cuda", "gemm"],
    });
    assert.ok(wNote.versionId.startsWith(`kbv_${wNote.itemId}_`));

    await operator.call("kb.item_write", {
      collectionId: col.collectionId,
      title: "Session Log",
      content: "Transcript log mentioning wm_mma_fp16.",
      kind: "transcript",
    });

    const list = await viewer.call("kb.collections_list", { kind: "shared" });
    assert.equal(list.collections.length, 1);

    const defSearch = await viewer.call("kb.search", {
      query: "wm_mma_fp16",
      collectionIds: [col.collectionId],
      include_transcripts: false,
      limit: 10,
    });
    assert.deepEqual(
      defSearch.hits.map((h) => h.itemId),
      [wNote.itemId],
    );

    const incSearch = await viewer.call("kb.search", {
      query: "wm_mma_fp16",
      collectionIds: [col.collectionId],
      include_transcripts: true,
      limit: 10,
    });
    assert.equal(incSearch.hits.length, 2);

    // run_worker / run_advisor structurally blocked on Door KB endpoints even with owner token!
    for (const role of ["run_worker", "run_advisor"]) {
      const restRes = await fetch(`${ctl.url}/v1/kb/search`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerTok.token}`,
          "x-thermite-internal-role": role,
        },
        body: JSON.stringify({ query: "wm_mma_fp16", include_transcripts: false, limit: 10 }),
      });
      assert.equal(restRes.status, 403);
      const mcpRes = await fetch(`${ctl.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerTok.token}`,
          "x-thermite-internal-role": role,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kb_search", arguments: { query: "wm_mma_fp16" } },
        }),
      });
      assert.equal(mcpRes.status, 403);
    }

    // Hygiene audit on packages/control/src/kb/*.ts
    const kbDir = join(import.meta.dirname, "../src/kb");
    for (const f of ["store.ts", "search.ts", "virtual-attempt-log.ts", "index.ts"]) {
      const src = await readFile(join(kbDir, f), "utf8");
      assert.equal(/\bclass\s+/.test(src), false, `${f} must not use class`);
      assert.equal(/\bas\s+any\b|:\s*any\b/.test(src), false, `${f} must not use any`);
      assert.equal(/\brigs?\b/i.test(src), false, `${f} must not contain legacy term`);
      assert.equal(
        /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src),
        false,
        `${f} must not have empty catch`,
      );
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("kb audit regressions: Door cross-campaign write/read confinement & resolveReadableCollections intersection/empty semantics", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });

  try {
    const boot = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "very-strong-password" }),
    });
    assert.equal(boot.status, 201);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const owner = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const c1 = await owner.call("kb.collection_create", {
      name: "cmp1-kb",
      kind: "campaign",
      campaignId: "cmp1",
    });
    const c2 = await owner.call("kb.collection_create", {
      name: "cmp2-kb",
      kind: "campaign",
      campaignId: "cmp2",
    });
    const sh = await owner.call("kb.collection_create", { name: "shared-kb", kind: "shared" });

    await owner.call("kb.item_write", {
      collectionId: c1.collectionId,
      title: "Cmp1 Finding",
      content: "unique_cross_campaign_needle in cmp1",
      kind: "finding",
    });
    await owner.call("kb.item_write", {
      collectionId: c2.collectionId,
      title: "Cmp2 Secret",
      content: "unique_cross_campaign_needle in cmp2",
      kind: "finding",
    });
    await owner.call("kb.item_write", {
      collectionId: sh.collectionId,
      title: "Shared Ref",
      content: "unique_cross_campaign_needle in shared",
      kind: "note",
    });

    const kb = createKnowledgeStore({ sql });
    await kb.setRunScope("run_cmp2", { ownRunOnly: false, collections: [c2.collectionId] });
    await kb.setRunScope("run_empty", { ownRunOnly: true, collections: [] });

    // Direct store semantics: explicit [] & intersection across all axes
    assert.deepEqual(
      (await kb.resolveReadableCollections({ collectionIds: [] })).collectionIds,
      [],
    );
    assert.deepEqual(
      (await kb.resolveReadableCollections({ runId: "run_empty" })).collectionIds,
      [],
    );
    assert.deepEqual(
      (
        await kb.resolveReadableCollections({
          campaignId: "cmp1",
          runId: "run_cmp2",
        })
      ).collectionIds,
      [],
    );
    assert.deepEqual(
      (
        await kb.resolveReadableCollections({
          runId: "run_unconfigured",
          campaignId: "cmp1",
          collectionIds: [c2.collectionId],
        })
      ).collectionIds,
      [],
    );

    // Scoped tokens for cmp1 ONLY
    const cmp1OpTok = await owner.call("tokens.create", {
      label: "cmp1-op",
      principalKind: "operator_token",
      profile: "operator",
      scope: { campaignIds: ["cmp1"] },
    });
    const cmp1ViewTok = await owner.call("tokens.create", {
      label: "cmp1-view",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { campaignIds: ["cmp1"] },
    });
    const cmp1Op = createThermiteClient({ baseUrl: ctl.url, token: cmp1OpTok.token });
    const cmp1View = createThermiteClient({ baseUrl: ctl.url, token: cmp1ViewTok.token });

    // Finding #1: cross-campaign & shared write bypasses are FORBIDDEN
    await assert.rejects(
      () =>
        cmp1Op.call("kb.item_write", {
          collectionId: c2.collectionId,
          campaignId: "cmp1",
          title: "Smuggled",
          content: "should fail",
          kind: "note",
        }),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        cmp1Op.call("kb.item_write", {
          collectionId: sh.collectionId,
          campaignId: "cmp1",
          title: "Smuggled Shared",
          content: "should fail",
          kind: "note",
        }),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    // Writing to own campaign collection succeeds
    const okW = await cmp1Op.call("kb.item_write", {
      collectionId: c1.collectionId,
      campaignId: "cmp1",
      title: "Legit Cmp1",
      content: "allowed write",
      kind: "note",
    });
    assert.equal(okW.collectionId, c1.collectionId);

    // Finding #2: cross-campaign read via run_cmp2 or collectionIds=[c2] returns 0 hits
    const crossRun = await cmp1View.call("kb.search", {
      query: "unique_cross_campaign_needle",
      campaignId: "cmp1",
      runId: "run_cmp2",
      include_transcripts: false,
      limit: 10,
    });
    assert.deepEqual(crossRun.hits, []);

    const crossCol = await cmp1View.call("kb.search", {
      query: "unique_cross_campaign_needle",
      campaignId: "cmp1",
      collectionIds: [c2.collectionId],
      include_transcripts: false,
      limit: 10,
    });
    assert.deepEqual(crossCol.hits, []);

    const listed = await cmp1View.call("kb.collections_list", { campaignId: "cmp1" });
    assert.deepEqual(
      listed.collections.map((c) => c.collectionId),
      [c1.collectionId],
    );

    // Explicit read grant c1 -> sh allows reading sh under cmp1 scope, still blocks c2
    await kb.grantCollection(c1.collectionId, sh.collectionId, "owner");
    const withGrant = await cmp1View.call("kb.search", {
      query: "unique_cross_campaign_needle",
      campaignId: "cmp1",
      include_transcripts: false,
      limit: 10,
    });
    assert.deepEqual(
      withGrant.hits.map((h) => h.collectionId).sort(),
      [c1.collectionId, sh.collectionId].sort(),
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("kb audit regressions: faulty plugins (NaN itemIds & throwing onItemIndexed), runId='' cache, NUL bytes & authority validation", async () => {
  const sql = await createTestPgSql();
  const pluginHost = makeHost();
  let validTargetId = 0;

  await pluginHost.load({
    manifest: { name: "faulty-kb-ext", ...MANIFEST_BASE },
    setup(t) {
      t.kb.onItemIndexed(async () => {
        throw new Error("onItemIndexed hook exploded");
      });
      t.kb.registerSearchLane({
        name: "bad-ids-lane",
        async search() {
          return [
            { itemId: Number.NaN, score: 1 },
            { itemId: -7, score: 1 },
            { itemId: 1.5, score: 1 },
            { itemId: Number.POSITIVE_INFINITY, score: 1 },
            ...(validTargetId > 0 ? [{ itemId: validTargetId, score: 0.9 }] : []),
          ];
        },
      });
    },
  });

  try {
    await migrateControlDb(sql);
    const kb = createKnowledgeStore({ sql, pluginHost });
    const col = await kb.createCollection({ name: "edge-col", kind: "shared" });

    // Finding #5a: isScopeEmpty({ collectionIds, runId: "" }) invalidates cleanly on writeItem
    assert.equal(await kb.isScopeEmpty({ collectionIds: [col.collectionId], runId: "" }), true);

    // Finding #4b: throwing onItemIndexed hook MUST NOT fail writeItem({ syncIndex: true })!
    const w = await kb.writeItem({
      collectionId: col.collectionId,
      title: "Kernel Warp Barrier",
      content: "sync_barrier_token keeps warps aligned",
      authority: 75.6,
      syncIndex: true,
    });
    validTargetId = w.itemId;
    assert.ok(kb.getLastIndexError() instanceof Error);
    assert.equal((await kb.getItem(w.itemId))?.authority, 76);
    assert.equal(await kb.isScopeEmpty({ collectionIds: [col.collectionId], runId: "" }), false);

    // Finding #4a: non-integer/NaN itemIds from plugin lane do NOT crash PG bigint[] hydration
    const res = await kb.search({
      query: "sync_barrier_token",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.deepEqual(
      res.hits.map((h) => h.itemId),
      [w.itemId],
    );

    // Finding #5b: NUL bytes (\0) in query, suggest, and findExactQuote never crash PG UTF-8
    const nulSearch = await kb.search({
      query: "sync_barrier_token\0",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(nulSearch.hits.length, 1);
    const nulSug = await kb.search({
      query: "Kernl Warp Bar\0rier",
      scope: { collectionIds: [col.collectionId] },
      suggest: true,
    });
    assert.equal(nulSug.emptyScope, false);
    const nulQuote = await kb.findExactQuote("sync_barrier\0_token", {
      collectionIds: [col.collectionId],
    });
    assert.equal(nulQuote.length, 1);

    // Finding #5c: non-finite / out-of-range authority rejected with VALIDATION_ERROR
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 101]) {
      await assert.rejects(
        () =>
          kb.writeItem({
            collectionId: col.collectionId,
            title: "Bad Auth",
            content: "x",
            authority: bad,
          }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }
  } finally {
    await sql.end();
  }
});
