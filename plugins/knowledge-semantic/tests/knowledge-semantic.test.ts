import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  createKnowledgeStore,
  createPgSql,
  createPluginSql,
  migrateControlDb,
} from "@thermite/control";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  buildHalfvecHnswIndexSql,
  buildHalfvecSearchSql,
  createEmbedder,
  createSemanticKnowledgePlugin,
  createSemanticStore,
  formatHalfvecLiteral,
  hnswIndexName,
  KNOWLEDGE_SEMANTIC_MANIFEST,
  normalizeEmbeddingsUrl,
  normalizeVector,
  type SemanticProvidedApi,
} from "../src/index.ts";

type Row = Record<string, unknown>;
type TestSql = PluginSql & { end(): Promise<void> };

const OWNER_GRANT = createGrantFromProfile({
  id: "grant-kb-sem-owner",
  label: "kb-sem-owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

const ip4 = (...octets: number[]) => octets.join(".");

function compileTemplate(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction, nextSp: () => string): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await tx.query<T>(text, params)).rows;
  };
  exec.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await tx.query<T>(q, p ? [...p] : undefined)).rows;
  exec.begin = async <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> => {
    const sp = nextSp();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(wrapTx(tx, nextSp));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw e;
    }
  };
  return exec;
}

async function createTestPgSql(): Promise<TestSql> {
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  let sp = 0;
  const nextSp = () => `sp_${++sp}`;
  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await db.query<T>(text, params)).rows;
  }) as TestSql;
  sql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await db.query<T>(q, p ? [...p] : undefined)).rows;
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx, nextSp)));
  sql.end = () => db.close();
  return sql;
}

function makeHost(door = createDoorExecutor({ handlers: {} })) {
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
    registerPluginActions: (p, bindings) => door.registerPluginActions(p, bindings),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  return { host, door };
}

async function readProvided(
  host: ReturnType<typeof createPluginHost>,
): Promise<SemanticProvidedApi> {
  let api: SemanticProvidedApi | null = null;
  await host.load({
    manifest: {
      name: "sem-test-reader",
      version: "1.0.0",
      description: "Reads provided API from knowledge-semantic",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      api = t.need<SemanticProvidedApi>("knowledge-semantic");
    },
  });
  await host.unload("sem-test-reader");
  assert.ok(api, "knowledge-semantic must provide its API");
  return api;
}

function unitAxis(dims: number, axes: Readonly<Record<number, number>>): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const [k, val] of Object.entries(axes)) v[Number(k)] = val;
  return normalizeVector(v, dims);
}

// Concept-space deterministic embedder (16 dims): maps zero-lexical-overlap conceptual pairs
// onto matching orthogonal axes, while exact identifiers and distractors occupy separate axes.
const CONCEPT_PATTERNS: readonly (readonly [RegExp, number])[] = [
  [/thermal throttling|power capping|fan curve|junction temperatures/i, 0],
  [/out of memory|large batch training|activation checkpointing|peak vram footprint/i, 1],
  [/cross-node synchronization|ring all-reduce|gradient bucketing|interconnect latency/i, 2],
  [/arithmetic intensity|operator fusion|resident in sram|hbm round trips/i, 3],
  [/numerical divergence|half precision|dynamic loss scaling|underflowing/i, 4],
  [/cold model loading|pinned host buffers|direct storage streaming|weight deserialization/i, 5],
  [/NVML_ERROR_GPU_IS_LOST/i, 6],
  [/CUDA_VISIBLE_DEVICES=0,1/i, 7],
  [/--max-reg-count=64/i, 8],
  [/flash_attn_bwd_fp16/i, 9],
  [/distractor alpha/i, 10],
  [/distractor beta/i, 11],
  [/distractor gamma/i, 12],
  [/distractor delta/i, 13],
];

function conceptEmbed(text: string, dims = 16): number[] {
  const vec = new Array<number>(dims).fill(0);
  let matched = false;
  for (const [re, axis] of CONCEPT_PATTERNS) {
    if (re.test(text)) {
      vec[axis] = (vec[axis] ?? 0) + 1;
      matched = true;
    }
  }
  if (!matched) vec[dims - 1] = 1;
  return normalizeVector(vec, dims);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500).end("handler error");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("mode=off: zero embedding calls, schema isolation in plugin_knowledge_semantic, and seamless Core FTS", async () => {
  const sql = await createTestPgSql();
  const { host, door } = makeHost();
  let embedCalls = 0;

  try {
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    const plugin = createSemanticKnowledgePlugin({
      embedTexts: async () => {
        embedCalls += 1;
        return [];
      },
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });

    // Table exists ONLY in plugin_knowledge_semantic schema, never in public.
    const semTables = await sql<{ schemaname: string; tablename: string }>`
      SELECT schemaname, tablename FROM pg_tables WHERE tablename = 'chunk_embeddings'`;
    assert.deepEqual(semTables, [
      { schemaname: "plugin_knowledge_semantic", tablename: "chunk_embeddings" },
    ]);

    const kb = createKnowledgeStore({ sql, pluginHost: host });
    const col = await kb.createCollection({ name: "off-mode", kind: "campaign", campaignId: "c0" });
    const item = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "finding",
      title: "Warp Divergence",
      content: "Reducing branch divergence in warp execution lifts occupancy by 14 percent.",
      syncIndex: true,
    });
    await kb.flushIndexQueue();

    const res = await kb.search({
      query: "warp execution occupancy",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(res.hits[0]?.itemId, item.itemId);
    assert.ok(!res.hits[0]?.lanes.includes("semantic"));
    assert.equal(embedCalls, 0);

    const status = await door.execute(
      "knowledge-semantic.status",
      {},
      { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() },
    );
    assert.deepEqual(status, {
      mode: "off",
      backend: "jsonb",
      model: "embeddinggemma-300m",
      dims: 768,
      embeddedChunks: 0,
      pendingItems: 0,
      healthy: true,
    });

    const reindexed = await door.execute(
      "knowledge-semantic.reindex",
      {},
      { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() },
    );
    assert.deepEqual(reindexed, { scannedChunks: 0, embeddedChunks: 0, skippedChunks: 0 });
    assert.equal(embedCalls, 0);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await sql.end();
  }
});

test("B3 conceptual recall lift (>= +50 pp) with zero B1/B4 exact-identifier regression via PluginHost RRF", async () => {
  const sql = await createTestPgSql();
  const { host } = makeHost();

  try {
    await migrateControlDb(sql);
    const kbCoreOnly = createKnowledgeStore({ sql });
    const col = await kbCoreOnly.createCollection({
      name: "bench-b3",
      kind: "campaign",
      campaignId: "c_b3",
    });
    const scope = { collectionIds: [col.collectionId] };

    // 6 zero-lexical-overlap B3 conceptual pairs
    const b3Pairs = [
      {
        query: "preventing GPU thermal throttling",
        title: "Board Cooling Policy",
        content:
          "Power capping and aggressive fan curve control stabilize junction temperatures under sustained load.",
      },
      {
        query: "eliminating out of memory crashes during large batch training",
        title: "Allocator Budget Notes",
        content:
          "Activation checkpointing and gradient accumulation shrink peak VRAM footprint on long sequences.",
      },
      {
        query: "mitigating slow cross-node synchronization bottlenecks",
        title: "Collective Overlap Findings",
        content:
          "Ring all-reduce overlap with gradient bucketing hides interconnect latency across multi-host fabrics.",
      },
      {
        query: "improving low arithmetic intensity kernels",
        title: "Memory Traffic Verdict",
        content:
          "Operator fusion keeps intermediate tensors resident in SRAM to avoid repeated HBM round trips.",
      },
      {
        query: "handling silent numerical divergence in half precision",
        title: "Exponent Range Guard",
        content:
          "Dynamic loss scaling preserves tiny exponent updates before underflowing to zero in fp16.",
      },
      {
        query: "speeding up cold model loading from disk",
        title: "Checkpoint Reader Tuning",
        content:
          "Pinned host buffers and asynchronous direct storage streaming overlap weight deserialization.",
      },
    ];
    const b3Ids: number[] = [];
    for (const pair of b3Pairs) {
      const w = await kbCoreOnly.writeItem({
        collectionId: col.collectionId,
        kind: "finding",
        title: pair.title,
        content: pair.content,
        syncIndex: true,
      });
      b3Ids.push(w.itemId);
    }

    // 4 exact-identifier B1/B4 items
    const b14Specs = [
      {
        query: "NVML_ERROR_GPU_IS_LOST",
        title: "PCIe Reset Incident",
        content: "Driver reported NVML_ERROR_GPU_IS_LOST after bus timeout on slot 3.",
      },
      {
        query: "CUDA_VISIBLE_DEVICES=0,1",
        title: "Worker Pinning",
        content: "Launch harness with CUDA_VISIBLE_DEVICES=0,1 to isolate measurement ranks.",
      },
      {
        query: "--max-reg-count=64",
        title: "Register Spill Limit",
        content: "Compiling kernel with --max-reg-count=64 prevented local memory spilling.",
      },
      {
        query: "flash_attn_bwd_fp16",
        title: "Backward Kernel Profile",
        content: "Symbol flash_attn_bwd_fp16 reached 82 percent tensor core utilization.",
      },
    ];
    const b14Ids: number[] = [];
    for (const s of b14Specs) {
      const w = await kbCoreOnly.writeItem({
        collectionId: col.collectionId,
        kind: "experiment",
        title: s.title,
        content: s.content,
        syncIndex: true,
      });
      b14Ids.push(w.itemId);
    }

    // 4 distractors
    for (const tag of ["alpha", "beta", "gamma", "delta"]) {
      await kbCoreOnly.writeItem({
        collectionId: col.collectionId,
        kind: "note",
        title: `Distractor ${tag}`,
        content: `Unrelated distractor ${tag} telemetry log record with generic numbers.`,
        syncIndex: true,
      });
    }

    // Baseline: Core FTS alone
    let ftsB3Hits = 0;
    for (const [i, pair] of b3Pairs.entries()) {
      const r = await kbCoreOnly.search({ query: pair.query, scope, limit: 10 });
      if (r.hits.some((h) => h.itemId === b3Ids[i])) ftsB3Hits += 1;
    }
    let ftsB14Hits = 0;
    for (const [i, spec] of b14Specs.entries()) {
      const r = await kbCoreOnly.search({ query: spec.query, scope, limit: 10 });
      if (r.hits.some((h) => h.itemId === b14Ids[i])) ftsB14Hits += 1;
    }
    const baseB3Recall = ftsB3Hits / b3Pairs.length;
    const baseB14Recall = ftsB14Hits / b14Specs.length;
    assert.equal(baseB3Recall, 0, "Core FTS alone should get 0% on zero-overlap B3 queries");
    assert.equal(baseB14Recall, 1, "Core FTS alone should get 100% on B1/B4 exact identifiers");

    // Load knowledge-semantic plugin on PluginHost + createPluginSql
    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "concept-test-16d",
      dims: 16,
      minCosine: 0.5,
      batchSize: 4,
      embedTexts: async (texts) => texts.map((t) => conceptEmbed(t, 16)),
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
    const api = await readProvided(host);
    const backfill = await api.reindex();
    assert.equal(backfill.embeddedChunks, 14);
    assert.equal(backfill.skippedChunks, 0);

    const kbWithSem = createKnowledgeStore({ sql, pluginHost: host });
    let semB3Hits = 0;
    for (const [i, pair] of b3Pairs.entries()) {
      const r = await kbWithSem.search({ query: pair.query, scope, limit: 10 });
      const top = r.hits[0];
      assert.equal(top?.itemId, b3Ids[i], `expected B3 match for "${pair.query}"`);
      assert.ok(top?.lanes.includes("semantic"), "B3 hit must come from semantic lane");
      semB3Hits += 1;
    }
    let semB14Hits = 0;
    for (const [i, spec] of b14Specs.entries()) {
      const r = await kbWithSem.search({ query: spec.query, scope, limit: 10 });
      assert.equal(r.hits[0]?.itemId, b14Ids[i], `B1/B4 top-1 preserved for ${spec.query}`);
      semB14Hits += 1;
    }

    const b3LiftPp = (semB3Hits / b3Pairs.length - baseB3Recall) * 100;
    assert.ok(b3LiftPp >= 50, `expected B3 Recall@10 lift >= +50 pp, got +${b3LiftPp} pp`);
    assert.equal(semB14Hits / b14Specs.length, 1, "B1/B4 recall must remain 100%");

    // Live write triggers async onItemIndexed queue + flush
    const liveItem = await kbWithSem.writeItem({
      collectionId: col.collectionId,
      kind: "verdict",
      title: "Live Cooling Verdict",
      content: "Power capping prevented junction temperatures from spiking during soak.",
      syncIndex: true,
    });
    await api.flush();
    const liveRes = await kbWithSem.search({
      query: "preventing GPU thermal throttling",
      scope,
      limit: 5,
    });
    assert.ok(liveRes.hits.some((h) => h.itemId === liveItem.itemId));
    assert.equal((await api.status()).embeddedChunks, 15);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await sql.end();
  }
});

test("cosine gate, transcript default exclusion, collection/run/facet/excluded isolation, and ON DELETE CASCADE", async () => {
  const sql = await createTestPgSql();
  const { host } = makeHost();

  try {
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "knowledge-semantic");

    // 4-dim controlled vectors to test exact cosine similarity threshold (minCosine = 0.6)
    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "gate-test-4d",
      dims: 4,
      minCosine: 0.6,
      embedTexts: async (texts) =>
        texts.map((text) => {
          if (/query-target/i.test(text)) return unitAxis(4, { 0: 1 });
          if (/high-match/i.test(text)) return unitAxis(4, { 0: 0.95, 1: 0.31 }); // cos ~ 0.95
          if (/low-match/i.test(text)) return unitAxis(4, { 0: 0.2, 1: 0.98 }); // cos ~ 0.20 < 0.6
          return unitAxis(4, { 2: 1 });
        }),
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
    const api = await readProvided(host);

    const kb = createKnowledgeStore({ sql, pluginHost: host });
    const colA = await kb.createCollection({ name: "col-a", kind: "campaign", campaignId: "ca" });
    const colB = await kb.createCollection({ name: "col-b", kind: "campaign", campaignId: "cb" });

    const goodA = await kb.writeItem({
      collectionId: colA.collectionId,
      runId: "run_a",
      slot: "worker-1",
      kind: "finding",
      outcome: "improved",
      title: "High Match Run A",
      content: "high-match signal for run A primary finding",
      syncIndex: true,
    });
    const lowA = await kb.writeItem({
      collectionId: colA.collectionId,
      runId: "run_a",
      slot: "worker-1",
      kind: "finding",
      outcome: "improved",
      title: "Low Cosine Item",
      content: "low-match weak unrelated fragment",
      syncIndex: true,
    });
    const txA = await kb.writeItem({
      collectionId: colA.collectionId,
      runId: "run_a",
      slot: "worker-1",
      kind: "transcript",
      title: "Session Transcript",
      content: "high-match raw transcript log line",
      syncIndex: true,
    });
    const runBItem = await kb.writeItem({
      collectionId: colA.collectionId,
      runId: "run_b",
      slot: "worker-2",
      kind: "experiment",
      outcome: "regressed",
      title: "Other Run Item",
      content: "high-match other run experimental legacy observation",
      syncIndex: true,
    });
    const colBItem = await kb.writeItem({
      collectionId: colB.collectionId,
      runId: "run_a",
      slot: "worker-1",
      kind: "finding",
      outcome: "improved",
      title: "Secret Col B",
      content: "high-match isolated collection B document",
      syncIndex: true,
    });
    await api.flush();
    assert.equal((await api.status()).embeddedChunks, 5);

    // 1. Cosine gate + default transcript exclusion + collection isolation + ownRunOnly default=true
    const rDefault = await kb.search({
      query: "query-target",
      scope: { collectionIds: [colA.collectionId], runId: "run_a" },
    });
    assert.deepEqual(
      rDefault.hits.map((h) => h.itemId),
      [goodA.itemId],
      "must exclude low-cosine, transcript, run_b, and colB",
    );
    assert.ok(!rDefault.hits.some((h) => h.itemId === lowA.itemId));
    assert.ok(!rDefault.hits.some((h) => h.itemId === txA.itemId));
    assert.ok(!rDefault.hits.some((h) => h.itemId === runBItem.itemId));
    assert.ok(!rDefault.hits.some((h) => h.itemId === colBItem.itemId));

    // 2. includeTranscripts=true brings in transcript
    const rWithTx = await kb.search({
      query: "query-target",
      scope: { collectionIds: [colA.collectionId], runId: "run_a", includeTranscripts: true },
    });
    assert.ok(rWithTx.hits.some((h) => h.itemId === txA.itemId));

    // 3. Explicit kind:transcript facet also enables transcript
    const rTxFacet = await kb.search({
      query: "kind:transcript query-target",
      scope: { collectionIds: [colA.collectionId], runId: "run_a" },
    });
    assert.deepEqual(
      rTxFacet.hits.map((h) => h.itemId),
      [txA.itemId],
    );

    // 4. ownRunOnly=false includes run_b in colA (still excluding colB and transcripts)
    const rAllRuns = await kb.search({
      query: "query-target",
      scope: { collectionIds: [colA.collectionId], runId: "run_a", ownRunOnly: false },
    });
    assert.deepEqual(
      new Set(rAllRuns.hits.map((h) => h.itemId)),
      new Set([goodA.itemId, runBItem.itemId]),
    );

    // 5. Facets (outcomes, slots, kinds) and -excluded strictly filter semantic lane
    const rOutcome = await kb.search({
      query: "query-target outcome:regressed slot:worker-2",
      scope: { collectionIds: [colA.collectionId], runId: "run_a", ownRunOnly: false },
    });
    assert.deepEqual(
      rOutcome.hits.map((h) => h.itemId),
      [runBItem.itemId],
    );
    const rExcluded = await kb.search({
      query: "query-target -legacy",
      scope: { collectionIds: [colA.collectionId], runId: "run_a", ownRunOnly: false },
    });
    assert.deepEqual(
      rExcluded.hits.map((h) => h.itemId),
      [goodA.itemId],
    );

    // 6. ON DELETE CASCADE removes plugin embeddings when core item is deleted
    assert.equal(await kb.deleteItem(colBItem.itemId), true);
    assert.equal((await api.status()).embeddedChunks, 4);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await sql.end();
  }
});

test("seamless fallback to Core FTS when embedder HTTP server returns 503 or hangs past timeoutMs", async () => {
  const sql = await createTestPgSql();
  const { host } = makeHost();
  let behavior: "503" | "hang" = "503";
  const srv = await startHttpServer(async (_req, res) => {
    if (behavior === "503") {
      res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"overloaded"}');
      return;
    }
    await new Promise((r) => setTimeout(r, 600).unref());
    if (!res.writableEnded) res.writeHead(200).end("{}");
  });

  try {
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "local-test-4d",
      dims: 4,
      baseUrl: srv.baseUrl,
      timeoutMs: 120,
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
    const api = await readProvided(host);

    const kb = createKnowledgeStore({ sql, pluginHost: host });
    const col = await kb.createCollection({
      name: "fallback",
      kind: "campaign",
      campaignId: "cfb",
    });
    const item = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "finding",
      title: "Shared Memory Padding",
      content: "Padding shared memory strides eliminates warp bank conflict stalls.",
      syncIndex: true,
    });
    await api.flush();
    assert.equal((await api.status()).healthy, false);

    // Phase A: 503 -> Core FTS still returns exact hit with zero thrown errors
    const r503 = await kb.search({
      query: "bank conflict stalls",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(r503.hits[0]?.itemId, item.itemId);
    assert.ok(!r503.hits[0]?.lanes.includes("semantic"));

    // Phase B: slow/hung embedder -> times out cleanly at ~120ms and falls back to Core FTS
    behavior = "hang";
    const t0 = performance.now();
    const rHang = await kb.search({
      query: "shared memory strides",
      scope: { collectionIds: [col.collectionId] },
    });
    const elapsed = performance.now() - t0;
    assert.equal(rHang.hits[0]?.itemId, item.itemId);
    assert.ok(elapsed < 500, `expected fast timeout fallback (<500ms), got ${elapsed}ms`);
    assert.equal((await api.status()).healthy, false);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await srv.close();
    await sql.end();
  }
});

test("real local /v1/embeddings server, remote security/SSRF/redirect/scrubbing, content-hash skip, reindex & unload", async () => {
  const sql = await createTestPgSql();
  const { host, door } = makeHost();
  const receivedPaths: string[] = [];
  const receivedAuth: (string | undefined)[] = [];
  let embedReqCount = 0;

  const srv = await startHttpServer(async (req, res) => {
    receivedPaths.push(req.url ?? "");
    receivedAuth.push(req.headers.authorization);
    const body = await readJsonBody(req);
    const inputs = Array.isArray(body.input) ? (body.input as string[]) : [];
    embedReqCount += 1;
    // Return data in reverse index order with unnormalized vectors to verify index sorting + L2 norm!
    const data = inputs
      .map((text, index) => ({ index, embedding: conceptEmbed(text, 16).map((v) => v * 3) }))
      .reverse();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));
  });

  try {
    await migrateControlDb(sql);
    const kbPre = createKnowledgeStore({ sql });
    const col = await kbPre.createCollection({
      name: "http-e2e",
      kind: "campaign",
      campaignId: "ch",
    });
    const preItem = await kbPre.writeItem({
      collectionId: col.collectionId,
      ref: "cool-1",
      kind: "finding",
      title: "Cooling Policy",
      content: "Power capping and fan curve control stabilize junction temperatures.",
      syncIndex: true,
    });

    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "embeddinggemma-300m",
      dims: 16,
      baseUrl: `${srv.baseUrl}/v1`, // exercises /v1 -> /v1/embeddings normalization
      minCosine: 0.5,
      batchSize: 8,
    });
    const secrets = new Map<string, string>([["embedder_api_key", "local-opt-token-123"]]);
    await host.load({
      manifest: plugin.manifest,
      setup: plugin.setup,
      sql: pluginSql,
      secrets: {
        get: async (k) => secrets.get(k) ?? null,
        set: async (k, v) => {
          if (v === null) secrets.delete(k);
          else secrets.set(k, v);
        },
      },
    });
    const api = await readProvided(host);

    // 1. Backfill via Door action knowledge-semantic.reindex
    const r1 = await door.execute(
      "knowledge-semantic.reindex",
      { collectionId: col.collectionId },
      { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() },
    );
    assert.deepEqual(r1, { scannedChunks: 1, embeddedChunks: 1, skippedChunks: 0 });
    assert.equal(embedReqCount, 1);
    assert.equal(receivedPaths[0], "/v1/embeddings");
    assert.equal(receivedAuth[0], "Bearer local-opt-token-123");

    // 2. Content-hash skip on unchanged reindex (0 new HTTP embedder calls)
    const r2 = await api.reindex({ collectionId: col.collectionId });
    assert.deepEqual(r2, { scannedChunks: 1, embeddedChunks: 0, skippedChunks: 1 });
    assert.equal(embedReqCount, 1);

    // 3. Re-writing item with identical content reuses cached vector (0 new HTTP embedder calls)
    const kb = createKnowledgeStore({ sql, pluginHost: host });
    await kb.writeItem({
      collectionId: col.collectionId,
      ref: "cool-1",
      kind: "finding",
      title: "Cooling Policy",
      content: "Power capping and fan curve control stabilize junction temperatures.",
      syncIndex: true,
    });
    await api.flush();
    assert.equal(embedReqCount, 1);

    // 4. Semantic query over real local HTTP /v1/embeddings server
    const searchRes = await kb.search({
      query: "preventing GPU thermal throttling",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(searchRes.hits[0]?.itemId, preItem.itemId);
    assert.ok(searchRes.hits[0]?.lanes.includes("semantic"));

    // 5. Clean unload removes lane and actions without dangling timers/errors
    await host.unload("knowledge-semantic");
    assert.equal(host.kb.lanes.has("semantic"), false);
    assert.equal(door.getAction("knowledge-semantic.status"), undefined);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await srv.close();
    await sql.end();
  }

  // 6. URL normalization, remote HTTPS enforcement, SSRF metadata blocking, redirect rejection & secret scrubbing
  assert.equal(
    normalizeEmbeddingsUrl("http://127.0.0.1:8080", "local"),
    "http://127.0.0.1:8080/v1/embeddings",
  );
  assert.equal(
    normalizeEmbeddingsUrl("http://127.0.0.1:8080/v1/", "local"),
    "http://127.0.0.1:8080/v1/embeddings",
  );
  assert.equal(
    normalizeEmbeddingsUrl("https://api.example/v1", "remote"),
    "https://api.example/v1/embeddings",
  );
  assert.equal(
    normalizeEmbeddingsUrl("https://api.example", "remote"),
    "https://api.example/embeddings",
  );

  // Remote mode rejects cleartext http://
  assert.throws(
    () => normalizeEmbeddingsUrl("http://api.example/v1", "remote"),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Cloud metadata & reserved hosts blocked in BOTH local and remote modes
  const blockedUrls = [
    `http://${ip4(169, 254, 169, 254)}/latest/meta-data`,
    `https://${ip4(169, 254, 169, 254)}/v1`,
    `http://${ip4(100, 100, 100, 200)}/latest`,
    "http://0.0.0.0:8080",
    "http://[::]:8080",
    "http://[fe80::1]:8080",
    "https://[fd00:ec2::254]/v1",
    "https://metadata.google.internal/computeMetadata/v1",
    `http://[::ffff:${ip4(169, 254, 169, 254)}]:8080`,
  ];
  for (const bad of blockedUrls) {
    assert.throws(
      () => normalizeEmbeddingsUrl(bad, bad.startsWith("https:") ? "remote" : "local"),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      `expected blocked URL: ${bad}`,
    );
  }

  // DNS rebinding to metadata IP blocked
  const dnsRebindEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://rebind.example/v1",
    timeoutMs: 2000,
    apiKey: "tok-rebind-test-999",
    resolveHost: async () => [ip4(169, 254, 169, 254)],
    fetch: async () => new Response("should not reach", { status: 200 }),
  });
  await assert.rejects(
    () => dnsRebindEmbedder.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Remote mode requires embedder_api_key
  const noKeyRemote = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    fetch: async () => new Response("{}", { status: 200 }),
  });
  await assert.rejects(
    () => noKeyRemote.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "UNAUTHORIZED",
  );

  // Redirect rejected with redirect: "manual" and body canceled
  let redirectCanceled = false;
  const redirectEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: "tok-redir-secret-111",
    fetch: async (_url, init) => {
      assert.equal(init?.redirect, "manual");
      const stream = new ReadableStream({
        cancel() {
          redirectCanceled = true;
        },
      });
      return new Response(stream, { status: 302, headers: { location: "https://evil.example" } });
    },
  });
  await assert.rejects(
    () => redirectEmbedder.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "INTERNAL" && /redirect/i.test(e.message),
  );
  assert.equal(redirectCanceled, true);

  // Secret scrubbing MUST happen BEFORE 240-char slicing (even when secret straddles offset 240!)
  const secretToken = "tok-embedder-topsecret-value-9876543210";
  const straddlingBody = `${"A".repeat(228)}${secretToken} trailing-error-info`;
  const scrubEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: secretToken,
    fetch: async () => new Response(straddlingBody, { status: 500 }),
  });
  await assert.rejects(
    () => scrubEmbedder.embed(["hello"]),
    (e) => {
      assert.ok(isThermiteError(e));
      assert.ok(!e.message.includes("topsecret"), "secret prefix leaked past slice boundary!");
      assert.ok(!e.message.includes("tok-embedder"), "secret prefix leaked!");
      assert.ok(e.message.includes("[redacted]"));
      return true;
    },
  );

  // Vector validation rejects NaN, zero-norm, and dimension mismatch
  assert.throws(() => normalizeVector([1, Number.NaN, 0, 0], 4));
  assert.throws(() => normalizeVector([0, 0, 0, 0], 4));
  assert.throws(() => normalizeVector([1, 0, 0], 4));
});

test("PG 18 pgvector halfvec HNSW DDL, literal formatting, SQL injection safety, and iterative_scan query path", async () => {
  assert.equal(KNOWLEDGE_SEMANTIC_MANIFEST.name, "knowledge-semantic");
  assert.equal(KNOWLEDGE_SEMANTIC_MANIFEST.version, "1.0.0");

  // Deterministic index naming + exact partial halfvec HNSW DDL
  const idxName = hnswIndexName("embeddinggemma-300m", 768);
  assert.match(idxName, /^idx_kb_sem_hnsw_[0-9a-f]{16}$/);
  assert.equal(idxName, hnswIndexName("embeddinggemma-300m", 768));

  const ddl = buildHalfvecHnswIndexSql("embeddinggemma-300m", 768);
  assert.ok(ddl.includes(`CREATE INDEX IF NOT EXISTS ${idxName}`));
  assert.ok(ddl.includes("ON chunk_embeddings"));
  assert.ok(
    ddl.includes("USING hnsw ((embedding::public.halfvec(768)) public.halfvec_cosine_ops)"),
  );
  assert.ok(ddl.includes("WITH (m = 16, ef_construction = 64)"));
  assert.ok(ddl.includes("WHERE model = 'embeddinggemma-300m' AND dims = 768"));

  const searchSql = buildHalfvecSearchSql({ model: "embeddinggemma-300m", dims: 768 });
  assert.ok(
    searchSql.includes(
      "(e.embedding::public.halfvec(768)) OPERATOR(public.<=>) $7::public.halfvec(768)",
    ),
  );
  assert.ok(searchSql.includes("JOIN public.kb_chunks c ON c.id=e.chunk_id"));
  assert.ok(searchSql.includes("JOIN public.kb_items i ON i.id=e.item_id"));
  assert.ok(searchSql.includes("WHERE dist <> 'NaN'::float8 AND dist <= (1.0 - $9)"));

  assert.equal(formatHalfvecLiteral([0.6, -0, 0.8]), "[0.6,0,0.8]");
  assert.throws(() => formatHalfvecLiteral([]));
  assert.throws(() => formatHalfvecLiteral([Number.POSITIVE_INFINITY]));

  // Strict SQL injection validation on model & dims
  for (const badModel of ["", "a'; DROP TABLE kb_items;--", "bad model", "x".repeat(129)]) {
    assert.throws(
      () => buildHalfvecHnswIndexSql(badModel, 768),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  }
  for (const badDims of [0, -4, 4097, 1.5, Number.NaN]) {
    assert.throws(
      () => buildHalfvecHnswIndexSql("embeddinggemma-300m", badDims),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  }

  // Exercise the pgvector code path via a minimal recording PluginSql stub
  const recorded: string[] = [];
  const stubSql = (() => Promise.resolve([])) as unknown as PluginSql;
  stubSql.unsafe = async <T extends Row = Row>(q: string): Promise<T[]> => {
    recorded.push(q);
    if (q.includes("pg_extension")) return [{ ok: 1 } as unknown as T];
    if (q.includes("WITH ranked AS")) {
      return [
        {
          chunk_id: 42,
          item_id: 7,
          heading_path: "Cooling",
          content: "Power capping controls thermals.",
          cosine: 0.91,
        } as unknown as T,
      ];
    }
    return [];
  };
  stubSql.begin = async <T>(fn: (tx: PluginSql) => Promise<T>) => fn(stubSql);

  const vecStore = await createSemanticStore(stubSql, {
    model: "embeddinggemma-300m",
    dims: 4,
    efSearch: 96,
    minCosine: 0.4,
  });
  assert.equal(vecStore.backend, "pgvector");
  const hits = await vecStore.search(
    unitAxis(4, { 0: 1 }),
    { raw: "thermals", terms: ["thermals"], phrases: [], excluded: [], filters: {} },
    { collectionIds: ["col_1"] },
    5,
  );
  assert.equal(hits[0]?.itemId, 7);
  assert.equal(hits[0]?.chunkId, 42);
  assert.ok(recorded.some((q) => q.includes("embedding public.halfvec NOT NULL")));
  assert.ok(
    recorded.some((q) =>
      q.includes("USING hnsw ((embedding::public.halfvec(4)) public.halfvec_cosine_ops)"),
    ),
  );
  assert.ok(recorded.includes("SET LOCAL hnsw.iterative_scan = 'relaxed_order'"));
  assert.ok(recorded.includes("SET LOCAL hnsw.ef_search = 96"));

  // Optional live PG 18 pgvector integration test when THERMITE_PGVECTOR_URL is configured
  const liveUrl = process.env.THERMITE_PGVECTOR_URL?.trim();
  if (liveUrl) {
    const pg = createPgSql(liveUrl);
    const { host } = makeHost();
    try {
      await migrateControlDb(pg);
      const pluginSql = await createPluginSql(pg, "knowledge-semantic");
      const plugin = createSemanticKnowledgePlugin({
        mode: "local",
        model: "live-pgvec-16d",
        dims: 16,
        minCosine: 0.5,
        embedTexts: async (texts) => texts.map((t) => conceptEmbed(t, 16)),
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
      const api = await readProvided(host);
      assert.equal((await api.status()).backend, "pgvector");
      const kb = createKnowledgeStore({ sql: pg, pluginHost: host });
      const col = await kb.createCollection({ name: `pgvec-live-${Date.now()}`, kind: "shared" });
      const item = await kb.writeItem({
        collectionId: col.collectionId,
        kind: "finding",
        title: "Live PGVector Cooling",
        content: "Power capping and fan curve control stabilize junction temperatures.",
        syncIndex: true,
      });
      await api.flush();
      const res = await kb.search({
        query: "preventing GPU thermal throttling",
        scope: { collectionIds: [col.collectionId] },
      });
      assert.equal(res.hits[0]?.itemId, item.itemId);
      assert.ok(res.hits[0]?.lanes.includes("semantic"));
      await kb.deleteItem(item.itemId);
    } finally {
      await host.unload("knowledge-semantic").catch(() => {});
      await pg.end();
    }
  }
});

test("audit regressions: bounded HTTP streams, mid-body timeout, timed DNS, NAT64, statusText scrub, reindex batchSize, jsonb->pgvector upgrade, PG NaN & partial-abort count", async () => {
  // 1. [HIGH #1] Oversized HTTP 500 error stream capped at 64 KiB and canceled immediately
  let errPulled = 0;
  let errCanceled = false;
  const bigErrEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: "tok-err-cap-secret-1234",
    fetch: async () => {
      const chunk = new Uint8Array(16 * 1024).fill(65); // 16 KiB 'A'
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          errPulled += chunk.byteLength;
          ctrl.enqueue(chunk);
          if (errPulled >= 10 * 1024 * 1024) ctrl.close();
        },
        cancel() {
          errCanceled = true;
        },
      });
      return new Response(stream, { status: 500 });
    },
  });
  await assert.rejects(
    () => bigErrEmbedder.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "INTERNAL" && /Embedder failed \(500\)/.test(e.message),
  );
  assert.equal(errCanceled, true, "oversized error stream must be canceled");
  assert.ok(errPulled <= 128 * 1024, `expected <=128 KiB pulled, got ${errPulled}`);

  // 2. [HIGH #1] Oversized 200 OK stream (chunked AND Content-Length) rejected & canceled
  let okCanceled = false;
  const bigOkChunked = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: "tok-ok-cap-secret-5678",
    maxResponseBytes: 4096,
    fetch: async () => {
      const chunk = new Uint8Array(2048).fill(97);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          sent += chunk.byteLength;
          ctrl.enqueue(chunk);
          if (sent >= 65536) ctrl.close();
        },
        cancel() {
          okCanceled = true;
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  await assert.rejects(
    () => bigOkChunked.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "INTERNAL" && /exceeded 4096 bytes/i.test(e.message),
  );
  assert.equal(okCanceled, true);

  let clCanceled = false;
  const bigOkCl = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: "tok-cl-cap-secret-5678",
    maxResponseBytes: 4096,
    fetch: async () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          clCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": "999999" } });
    },
  });
  await assert.rejects(
    () => bigOkCl.embed(["hello"]),
    (e) => isThermiteError(e) && e.code === "INTERNAL" && /exceeded 4096 bytes/i.test(e.message),
  );
  assert.equal(clCanceled, true);

  // 3. [LOW #18] Mid-body timeout preserves timeout/abort error (never masked as "invalid payload")
  const midHangSrv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"data":');
  });
  try {
    const midHangEmbedder = createEmbedder({
      mode: "local",
      model: "local-mid-hang",
      dims: 4,
      baseUrl: midHangSrv.baseUrl,
      timeoutMs: 80,
    });
    await assert.rejects(
      () => midHangEmbedder.embed(["hello"]),
      (e) =>
        isThermiteError(e) &&
        e.code === "INTERNAL" &&
        /timed out|aborted/i.test(e.message) &&
        !/invalid payload|malformed JSON/i.test(e.message),
    );
  } finally {
    await midHangSrv.close();
  }

  // 4. [LOW #14] res.statusText scrubbed when error body is empty
  const statusSecret = "tok-status-secret-value-887766";
  const statusScrubEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://api.example/v1",
    timeoutMs: 2000,
    apiKey: statusSecret,
    fetch: async () => new Response("", { status: 502, statusText: `Bad Gateway ${statusSecret}` }),
  });
  await assert.rejects(
    () => statusScrubEmbedder.embed(["hello"]),
    (e) => {
      assert.ok(isThermiteError(e));
      assert.ok(!e.message.includes(statusSecret), "secret leaked via statusText!");
      assert.ok(e.message.includes("[redacted]"));
      return true;
    },
  );

  // 5. [MEDIUM #12 & LOW #15] Timed DNS honors timeoutMs & AbortSignal; RFC 8215 NAT64 blocked
  let fetchCalledAfterDnsTimeout = false;
  let dnsTimer: ReturnType<typeof setTimeout> | null = null;
  const slowDnsEmbedder = createEmbedder({
    mode: "remote",
    model: "text-embedding-3-small",
    dims: 4,
    baseUrl: "https://slow-dns.example/v1",
    timeoutMs: 80,
    apiKey: "tok-slow-dns-123",
    resolveHost: async () => {
      await new Promise<void>((r) => {
        dnsTimer = setTimeout(r, 600);
      });
      return ["198.51.100.10"];
    },
    fetch: async () => {
      fetchCalledAfterDnsTimeout = true;
      return new Response("{}", { status: 200 });
    },
  });
  const tDns = performance.now();
  try {
    await assert.rejects(
      () => slowDnsEmbedder.embed(["hello"]),
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /DNS lookup timed out/i.test(e.message),
    );
    assert.ok(performance.now() - tDns < 350, "slow DNS must abort promptly at timeoutMs");
    assert.equal(fetchCalledAfterDnsTimeout, false);
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }

  for (const nat64Url of [
    `http://[64:ff9b:1::${ip4(169, 254, 169, 254)}]:8080`,
    "https://[64:ff9b:1::1]/v1",
    `http://[64:ff9b::${ip4(169, 254, 169, 254)}]:8080`,
  ]) {
    assert.throws(
      () => normalizeEmbeddingsUrl(nat64Url, nat64Url.startsWith("https:") ? "remote" : "local"),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      `expected blocked NAT64 URL: ${nat64Url}`,
    );
  }

  // 6. [LOW #16 & LOW #17] jsonb -> pgvector schema upgrade ALTER TABLE & PG float8 NaN guard
  const upgradeSqls: string[] = [];
  const upgStub = (() => Promise.resolve([])) as unknown as PluginSql;
  upgStub.unsafe = async <T extends Row = Row>(q: string): Promise<T[]> => {
    upgradeSqls.push(q);
    if (q.includes("pg_extension")) return [{ ok: 1 } as unknown as T];
    if (q.includes("information_schema.columns")) return [{ "?column?": 1 } as unknown as T];
    if (q.includes("WITH ranked AS")) {
      return [
        {
          chunk_id: 1,
          item_id: 1,
          heading_path: "",
          content: "bad",
          cosine: Number.NaN,
        } as unknown as T,
        {
          chunk_id: 2,
          item_id: 2,
          heading_path: "",
          content: "good",
          cosine: 0.85,
        } as unknown as T,
      ];
    }
    return [];
  };
  upgStub.begin = async <T>(fn: (tx: PluginSql) => Promise<T>) => fn(upgStub);
  const upgStore = await createSemanticStore(upgStub, {
    model: "embeddinggemma-300m",
    dims: 4,
    efSearch: 64,
    minCosine: 0.35,
  });
  assert.ok(
    upgradeSqls.includes(
      "ALTER TABLE chunk_embeddings ADD COLUMN IF NOT EXISTS embedding public.halfvec",
    ),
  );
  assert.ok(
    upgradeSqls.includes("ALTER TABLE chunk_embeddings ALTER COLUMN embedding_json DROP NOT NULL"),
  );
  const upgHits = await upgStore.search(
    unitAxis(4, { 0: 1 }),
    { raw: "q", terms: ["q"], phrases: [], excluded: [], filters: {} },
    { collectionIds: ["c1"] },
    5,
  );
  assert.deepEqual(
    upgHits.map((h) => h.itemId),
    [2],
    "NaN cosine row must be dropped",
  );

  // 7. [MEDIUM #6, LOW #17 on PGlite, LOW #18 partial-abort embedded count]
  const sql = await createTestPgSql();
  const { host } = makeHost();
  try {
    await migrateControlDb(sql);
    // Verify PG float8 NaN comparison predicate directly on PGlite
    const [nanCheck] = await sql<{ nan_passes: boolean; good_passes: boolean }>`
      SELECT
        ('NaN'::float8 <> 'NaN'::float8 AND 'NaN'::float8 <= (1.0 - 0.35)) AS nan_passes,
        (0.2::float8 <> 'NaN'::float8 AND 0.2::float8 <= (1.0 - 0.35)) AS good_passes`;
    assert.equal(nanCheck?.nan_passes, false);
    assert.equal(nanCheck?.good_passes, true);

    const kbPre = createKnowledgeStore({ sql });
    const col = await kbPre.createCollection({
      name: "reg-reindex",
      kind: "campaign",
      campaignId: "cr",
    });
    for (let i = 0; i < 4; i += 1) {
      await kbPre.writeItem({
        collectionId: col.collectionId,
        ref: `r-${i}`,
        title: `Item ${i}`,
        content: `Distinct content chunk number ${i} for batch validation`,
        syncIndex: true,
      });
    }

    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    let upsertsSeen = 0;
    const wrappedSql: PluginSql = Object.assign(
      (<T extends Row = Row>(strings: TemplateStringsArray, ...values: readonly unknown[]) =>
        pluginSql<T>(strings, ...values)) as PluginSql,
      {
        begin: pluginSql.begin,
        unsafe: async <T extends Row = Row>(q: string, p?: readonly unknown[]) => {
          const out = await pluginSql.unsafe?.<T>(q, p);
          if (q.startsWith("INSERT INTO chunk_embeddings")) {
            upsertsSeen += 1;
            if (upsertsSeen === 1) {
              // Trigger plugin abort right after first 1-chunk upsert batch completes!
              void host.unload("knowledge-semantic").catch(() => {});
            }
          }
          return out ?? [];
        },
      },
    );

    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "reg-4d",
      dims: 4,
      batchSize: 1,
      embedTexts: async (texts) => texts.map(() => unitAxis(4, { 0: 1 })),
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: wrappedSql });
    const api = await readProvided(host);

    // [MEDIUM #6] Invalid batchSize rejected immediately (no infinite loop!)
    for (const bad of [0, -1, 257, 1.5, Number.NaN]) {
      await assert.rejects(
        () => api.reindex({ batchSize: bad }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // [LOW #18] Mid-upsert abort reports actual upserted count (1), NOT ready.length (4)
    const partial = await api.reindex({ batchSize: 1 });
    assert.equal(partial.embeddedChunks, 1);
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await sql.end();
  }
});

test("P1 SCOPE_FILT: pathPrefix + all-run excludeWorkerSlots BEFORE LIMIT (pgvector HNSW SQL + jsonb) and knowledge.toolbar UI slot", async () => {
  // 1. Verify buildHalfvecSearchSql enforces BOTH i.path and worker* exclusion strictly BEFORE LIMIT $8!
  const hnswSql = buildHalfvecSearchSql({
    model: "embeddinggemma-300m",
    dims: 768,
    hasExcluded: true,
  });
  const limitIdx = hnswSql.indexOf("LIMIT $8");
  const pathIdx = hnswSql.indexOf("i.path=$10");
  const workerIdx = hnswSql.indexOf("i.slot NOT LIKE 'worker:%'");
  assert.ok(limitIdx > 0, "expected LIMIT $8 in CTE");
  assert.ok(pathIdx > 0 && pathIdx < limitIdx, "pathPrefix filter must run BEFORE HNSW LIMIT");
  assert.ok(
    workerIdx > 0 && workerIdx < limitIdx,
    "excludeWorkerSlots filter must run BEFORE HNSW LIMIT",
  );

  // 2. Verify pgvector recording stub forwards pathPrefix & excludeWorkerSlots params cleanly.
  let capturedParams: readonly unknown[] | undefined;
  const stubSql = (() => Promise.resolve([])) as unknown as PluginSql;
  stubSql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> => {
    if (q.includes("pg_extension")) return [{ ok: 1 } as unknown as T];
    if (q.includes("WITH ranked AS")) {
      capturedParams = p;
      return [];
    }
    return [];
  };
  stubSql.begin = async <T>(fn: (tx: PluginSql) => Promise<T>) => fn(stubSql);
  const vecStore = await createSemanticStore(stubSql, {
    model: "embeddinggemma-300m",
    dims: 4,
    efSearch: 64,
    minCosine: 0.4,
  });
  await vecStore.search(
    unitAxis(4, { 0: 1 }),
    { raw: "q", terms: ["q"], phrases: [], excluded: [], filters: {} },
    { collectionIds: ["col_1"], pathPrefix: "lessons/gpu/", excludeWorkerSlots: true },
    5,
  );
  assert.equal(capturedParams?.[9], "lessons/gpu");
  assert.equal(capturedParams?.[10], "lessons/gpu/%");
  assert.equal(capturedParams?.[13], true);

  // 3. End-to-end PGlite: pathPrefix (no sibling collision) + all-run excludeWorkerSlots (zero recall starvation).
  const sql = await createTestPgSql();
  const { host } = makeHost();
  try {
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "knowledge-semantic");
    const plugin = createSemanticKnowledgePlugin({
      mode: "local",
      model: "hier-test-4d",
      dims: 4,
      minCosine: 0.5,
      embedTexts: async (texts) =>
        texts.map((text) =>
          /worker-high/i.test(text)
            ? unitAxis(4, { 0: 1 })
            : /reviewer-lesson/i.test(text)
              ? unitAxis(4, { 0: 0.9, 1: 0.43 })
              : unitAxis(4, { 0: 1 }),
        ),
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
    const api = await readProvided(host);

    const kb = createKnowledgeStore({ sql, pluginHost: host });
    const col = await kb.createCollection({
      name: "sem-hier",
      kind: "campaign",
      campaignId: "ch1",
    });

    // 8 worker* items across run_old & run_curr with higher cosine than reviewer lesson!
    for (let i = 0; i < 8; i += 1) {
      await kb.writeItem({
        collectionId: col.collectionId,
        runId: i % 2 === 0 ? "run_old" : "run_curr",
        slot: i === 0 ? "worker" : `worker:lane-${i}`,
        kind: "lesson",
        path: `lessons/w-${i}.md`,
        title: `Worker Note ${i}`,
        content: `worker-high semantic injection payload ${i}`,
        syncIndex: true,
      });
    }
    const revLesson = await kb.writeItem({
      collectionId: col.collectionId,
      runId: "run_old",
      slot: "advisor:reviewer",
      kind: "lesson",
      path: "lessons/verified.md",
      title: "Verified Reviewer Lesson",
      content: "reviewer-lesson authoritative guidance",
      syncIndex: true,
    });
    const siblingItem = await kb.writeItem({
      collectionId: col.collectionId,
      runId: "run_old",
      slot: "advisor:teacher",
      kind: "lesson",
      path: "lessons-other/distractor.md",
      title: "Sibling Folder",
      content: "reviewer-lesson sibling folder trap",
      syncIndex: true,
    });
    await api.flush();

    // With limit=2, excludeWorkerSlots=true, pathPrefix="lessons/": ONLY revLesson returned (zero starvation, zero sibling leak)!
    const res = await kb.search({
      query: "conceptual probe query",
      scope: {
        collectionIds: [col.collectionId],
        ownRunOnly: false,
        pathPrefix: "lessons/",
        excludeWorkerSlots: true,
      },
      limit: 2,
    });
    assert.deepEqual(
      res.hits.map((h) => h.itemId),
      [revLesson.itemId],
    );
    assert.ok(res.hits[0]?.lanes.includes("semantic"));
    assert.ok(!res.hits.some((h) => h.itemId === siblingItem.itemId));

    // 4. Verify manifest uiSlots/uiEntry, secret embedder_api_key declaration, public /ui.js route, and UI slot registration.
    const ext = KNOWLEDGE_SEMANTIC_MANIFEST.extensions["com.usethermite"];
    assert.deepEqual(ext.uiSlots, ["knowledge.toolbar"]);
    assert.equal(ext.uiEntry, "/v1/plugins/knowledge-semantic/ui.js");
    const apiKeySetting = ext.settings?.find((s) => s.name === "embedder_api_key");
    assert.equal(apiKeySetting?.secret, true);
    const route = host.routes.get("GET /v1/plugins/knowledge-semantic/ui.js");
    assert.equal(route?.auth, "public");
    const uiMod = (await import("../ui/client.mjs")) as {
      registerKnowledgeSemanticUi: (rt: unknown) => () => void;
    };
    const registered: Array<{ id: string; slot: string }> = [];
    const unreg = uiMod.registerKnowledgeSemanticUi({
      React: {
        createElement: () => null,
        useState: () => [null, () => {}],
        useEffect: () => {},
        useCallback: (fn: unknown) => fn,
      },
      magnesium: { parts: { Dot: "span", Act: "button" } },
      registerSlot: (spec: { id: string; slot: string }) => {
        registered.push({ id: spec.id, slot: spec.slot });
        return () => {};
      },
    });
    assert.deepEqual(registered, [{ id: "knowledge-semantic-toolbar", slot: "knowledge.toolbar" }]);
    unreg();
  } finally {
    await host.unload("knowledge-semantic").catch(() => {});
    await sql.end();
  }
});
