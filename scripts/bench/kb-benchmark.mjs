#!/usr/bin/env node
// @ts-check
/**
 * Thermite v1 — Goal 6 Pre-Build Knowledge Benchmark
 *
 * Reproducible 60-needle benchmark validating PostgreSQL 18 native FTS (`english` + `simple`),
 * `pg_trgm`, authority prior + pure RRF (`k = 60`), O(1) empty-scope short-circuiting,
 * concurrent read/write throughput with async 5 MB chunking, and optional `pgvector` HNSW
 * (`halfvec` + `hnsw.iterative_scan = 'relaxed_order'`).
 *
 * Usage:
 *   node scripts/bench/kb-benchmark.mjs --pg-url postgres://postgres:postgres@127.0.0.1:5432/postgres
 *   node scripts/bench/kb-benchmark.mjs --pg-url postgres://... --scales 30000,150000 --pgvector --json-out .dev/kb-bench.json
 *   node scripts/bench/kb-benchmark.mjs --pglite --scales 600
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import postgres from "postgres";

/** @typedef {Record<string, unknown>} Row */
/**
 * @typedef {{
 *   check: (scope: SearchScope, queryFn: () => Promise<boolean>) => Promise<{ empty: boolean; hitDb: boolean }>;
 *   onInsert: (collectionId: string, runId?: string | null) => void;
 *   invalidate: (collectionId: string, runId?: string | null) => void;
 *   clear: () => void;
 * }} ScopeEmptyCache
 */
/**
 * @typedef {{
 *   mode: "pg" | "pglite";
 *   scopeCache: ScopeEmptyCache;
 *   query: <T extends Row = Row>(sqlText: string, params?: readonly unknown[], opts?: { prepare?: boolean }) => Promise<T[]>;
 *   execMany: (statements: readonly string[]) => Promise<void>;
 *   transaction: <T>(fn: (tx: DbTx) => Promise<T>) => Promise<T>;
 *   close: () => Promise<void>;
 * }} DbClient
 */
/**
 * @typedef {{
 *   query: <T extends Row = Row>(sqlText: string, params?: readonly unknown[], opts?: { prepare?: boolean }) => Promise<T[]>;
 * }} DbTx
 */
/**
 * @typedef {{
 *   pgUrl: string | null;
 *   pglite: boolean;
 *   scales: number[];
 *   pgvector: boolean;
 *   vecDims: number;
 *   jsonOut: string | null;
 *   seed: number;
 *   schema: string;
 *   poolMax: number;
 *   keepSchema: boolean;
 *   maxConcurrentP95Ms: number;
 * }} CliConfig
 */
/**
 * @typedef {"B1" | "B2" | "B3" | "B4"} BucketId
 */
/**
 * @typedef {{
 *   id: string;
 *   bucket: BucketId;
 *   collectionId: string;
 *   runId: string | null;
 *   narrow: boolean;
 *   query: string;
 *   conceptId: number | null;
 *   targetItemId: number;
 * }} PlantedNeedle
 */
/**
 * @typedef {{
 *   collectionId: string;
 *   runId: string | null;
 *   slot: string;
 *   kind: string;
 *   ref: string;
 *   title: string;
 *   outcome: string | null;
 *   authority: number;
 *   blobBytes: number | null;
 *   blobMime: string | null;
 *   chunks: Array<{ headingPath: string; content: string; topicIds: number[]; conceptId: number | null; conceptStrength: number }>;
 *   needleMeta?: { id: string; bucket: BucketId; query: string; conceptId: number | null; narrow: boolean };
 * }} ItemSpec
 */
/**
 * @typedef {{
 *   collections: string[];
 *   runId?: string | null;
 *   includeTranscripts?: boolean;
 * }} SearchScope
 */
/**
 * @typedef {{
 *   raw: string;
 *   enQuery: string;
 *   relaxedOrTerms: string[];
 *   codeTsQuery: string | null;
 *   codeTokens: string[];
 *   phrases: string[];
 *   plainTerms: string[];
 * }} CompiledQuery
 */
/**
 * @typedef {{
 *   chunkId: number;
 *   itemId: number;
 *   authority: number;
 *   kind: string;
 *   score: number;
 * }} LaneHit
 */
/**
 * @typedef {{
 *   itemId: number;
 *   chunkId: number;
 *   authority: number;
 *   kind: string;
 *   score: number;
 * }} SearchResult
 */

const RRF_K = 60;
const ELD_RESOLUTION_MS = 10;
const NARROW_COLLECTION = "col-00";
const FRESH_RUN_COLLECTION = "col-01";
const FRESH_EMPTY_RUN_ID = "run-fresh-empty-001";
const EMPTY_COLLECTION = "col-empty";
const VEC_MODEL = "synth-concept-v1";

// ============================================================================
// 1. CLI Parsing & Math Utilities
// ============================================================================

function printUsage() {
  console.log(`Usage: node scripts/bench/kb-benchmark.mjs [options]

Options:
  --pg-url <url>     PostgreSQL 18 connection string (pooled max=20)
  --pglite           Run in-process PGlite + pg_trgm smoke mode
  --scales <csv>     Comma-separated chunk counts (default: 30000,150000 for PG; 600 for PGlite)
  --pgvector         Also benchmark Lane B-vec (halfvec HNSW + iterative_scan + RRF) if available
  --vec-dims <n>     Synthetic embedding dimensionality for --pgvector (default: 64)
  --json-out <path>  Write full structured benchmark metrics to JSON
  --seed <int>       Deterministic PRNG seed (default: 20261129)
  --schema <name>    Isolated schema name on PG (default: kb_bench)
  --pool-max <n>     PG connection pool size (default: 20)
  --max-concurrent-p95-ms <ms>  Concurrent 16w search p95 gate threshold in ms (default: 50)
  --keep-schema      Keep benchmark schema after completion (default: drop)
  --help             Show this help
`);
}

/**
 * @param {string[]} argv
 * @returns {CliConfig}
 */
function parseArgs(argv) {
  /** @type {string | null} */
  let pgUrl = null;
  let pglite = false;
  /** @type {number[] | null} */
  let scales = null;
  let pgvector = false;
  let vecDims = 64;
  /** @type {string | null} */
  let jsonOut = null;
  let seed = 20261129;
  let schema = "kb_bench";
  let poolMax = 20;
  let keepSchema = false;
  let maxConcurrentP95Ms = 50;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg === "--pg-url") {
      pgUrl = argv[++i] ?? null;
    } else if (arg === "--pglite") {
      pglite = true;
    } else if (arg === "--scales") {
      const raw = argv[++i] ?? "";
      scales = raw
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (arg === "--pgvector") {
      pgvector = true;
    } else if (arg === "--vec-dims") {
      vecDims = Number.parseInt(argv[++i] ?? "64", 10);
    } else if (arg === "--json-out") {
      jsonOut = argv[++i] ?? null;
    } else if (arg === "--seed") {
      seed = Number.parseInt(argv[++i] ?? "20261129", 10);
    } else if (arg === "--schema") {
      schema = argv[++i] ?? "kb_bench";
    } else if (arg === "--pool-max") {
      poolMax = Number.parseInt(argv[++i] ?? "20", 10);
    } else if (arg === "--max-concurrent-p95-ms") {
      maxConcurrentP95Ms = Number.parseFloat(argv[++i] ?? "50");
    } else if (arg === "--keep-schema") {
      keepSchema = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!pglite && !pgUrl) {
    throw new Error("Provide either --pg-url <postgres://...> or --pglite (see --help).");
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid schema identifier: ${schema}`);
  }
  if (!Number.isInteger(vecDims) || vecDims < 16 || vecDims > 1536) {
    throw new Error(`Invalid --vec-dims value: ${vecDims}`);
  }
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 64) {
    throw new Error(`Invalid --pool-max value: ${poolMax}`);
  }
  if (!Number.isFinite(maxConcurrentP95Ms) || maxConcurrentP95Ms <= 0) {
    throw new Error(`Invalid --max-concurrent-p95-ms value: ${maxConcurrentP95Ms}`);
  }

  const resolvedScales = scales && scales.length > 0 ? scales : pglite ? [600] : [30000, 150000];
  return {
    pgUrl,
    pglite,
    scales: resolvedScales,
    pgvector,
    vecDims,
    jsonOut,
    seed,
    schema,
    poolMax,
    keepSchema,
    maxConcurrentP95Ms,
  };
}

/**
 * Deterministic Mulberry32 PRNG.
 * @param {number} seed
 */
function createRng(seed) {
  let state = seed >>> 0;
  return {
    /** @returns {number} uniform in [0, 1) */
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    /** @param {number} min @param {number} max */
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    /** @template T @param {readonly T[]} items @returns {T} */
    pick(items) {
      const idx = Math.floor(this.next() * items.length);
      return /** @type {T} */ (items[idx]);
    },
    /** Box-Muller normal(0, 1) */
    gaussian() {
      const u1 = Math.max(1e-12, this.next());
      const u2 = this.next();
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    },
  };
}

/**
 * @param {readonly number[]} values
 * @param {number} p in [0, 100]
 */
function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

/** @param {number} n */
function round2(n) {
  return Math.round(n * 100) / 100;
}

/** @param {number} n */
function fmtMs(n) {
  return `${n.toFixed(2)} ms`;
}

/** @param {number} ratio */
function fmtPct(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}

/** @returns {Promise<void>} */
function yieldEventLoop() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ============================================================================
// 2. Database Adapter (Real PG 18 via postgres.js OR In-Process PGlite)
// ============================================================================

/**
 * Single-flight coalescing + write-invalidated memo for O(1) empty-scope checks.
 * Coalesces concurrent identical scope checks onto one DB query and invalidates safely on any write.
 * @returns {ScopeEmptyCache}
 */
function createScopeEmptyCache() {
  /** @type {Map<string, boolean>} */
  const memo = new Map();
  /** @type {Map<string, Promise<boolean>>} */
  const inFlight = new Map();
  /** @type {Map<string, number>} */
  const generation = new Map();
  /** @type {Map<string, Set<string>>} */
  const keysByCollection = new Map();

  /** @param {SearchScope} scope */
  const keyOf = (scope) => {
    const cols = [...scope.collections].sort().join(",");
    return scope.runId ? `r:${cols}|${scope.runId}` : `c:${cols}`;
  };

  /** @param {string} key @param {readonly string[]} collections */
  const trackKey = (key, collections) => {
    for (const col of collections) {
      let set = keysByCollection.get(col);
      if (!set) {
        set = new Set();
        keysByCollection.set(col, set);
      }
      set.add(key);
    }
  };

  return {
    async check(scope, queryFn) {
      const key = keyOf(scope);
      const cached = memo.get(key);
      if (cached !== undefined) {
        return { empty: cached, hitDb: false };
      }

      const existing = inFlight.get(key);
      if (existing) {
        return { empty: await existing, hitDb: false };
      }

      const genAtStart = generation.get(key) ?? 0;
      trackKey(key, scope.collections);
      const promise = queryFn()
        .then((isEmpty) => {
          if ((generation.get(key) ?? 0) === genAtStart) {
            memo.set(key, isEmpty);
          }
          return isEmpty;
        })
        .finally(() => {
          if (inFlight.get(key) === promise) {
            inFlight.delete(key);
          }
        });
      inFlight.set(key, promise);
      return { empty: await promise, hitDb: true };
    },
    onInsert(collectionId, runId) {
      const keys = keysByCollection.get(collectionId);
      if (!keys) return;
      for (const key of keys) {
        if (runId && key.startsWith("r:") && !key.endsWith(`|${runId}`)) continue;
        // Adding an item can turn an empty scope non-empty, never a non-empty scope empty.
        if (memo.get(key) === true || inFlight.has(key)) {
          memo.delete(key);
          generation.set(key, (generation.get(key) ?? 0) + 1);
        }
      }
    },
    invalidate(collectionId, runId) {
      const keys = keysByCollection.get(collectionId);
      if (!keys) return;
      for (const key of keys) {
        if (runId && key.startsWith("r:") && !key.endsWith(`|${runId}`)) continue;
        memo.delete(key);
        generation.set(key, (generation.get(key) ?? 0) + 1);
      }
    },
    clear() {
      memo.clear();
      inFlight.clear();
      generation.clear();
      keysByCollection.clear();
    },
  };
}

/**
 * @param {CliConfig} cfg
 * @returns {Promise<DbClient>}
 */
async function openDatabase(cfg) {
  const scopeCache = createScopeEmptyCache();

  if (cfg.pglite) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const db = new PGlite({ extensions: { pg_trgm } });
    await db.waitReady;

    return {
      mode: "pglite",
      scopeCache,
      async query(sqlText, params) {
        const res = await db.query(sqlText, params ? [...params] : undefined);
        return /** @type {any[]} */ (res.rows);
      },
      async execMany(statements) {
        for (const stmt of statements) {
          await db.exec(stmt);
        }
      },
      async transaction(fn) {
        return db.transaction(async (tx) => {
          return fn({
            async query(sqlText, params) {
              const res = await tx.query(sqlText, params ? [...params] : undefined);
              return /** @type {any[]} */ (res.rows);
            },
          });
        });
      },
      async close() {
        await db.close();
      },
    };
  }

  const pgUrl = /** @type {string} */ (cfg.pgUrl);
  // Ensure schema and pg_trgm exist using a short-lived bootstrap connection before opening pool.
  const admin = postgres(pgUrl, { max: 1, onnotice: () => {} });
  try {
    const ext = await admin.unsafe("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'");
    if (ext.length === 0) {
      await admin.unsafe("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    }
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`);
    await admin.unsafe(`CREATE SCHEMA "${cfg.schema}"`);
  } finally {
    await admin.end({ timeout: 5 });
  }

  const raw = postgres(pgUrl, {
    max: cfg.poolMax,
    onnotice: () => {},
    connection: {
      search_path: `${cfg.schema}, public`,
    },
  });

  // Warm up all pool connections so steady-state probes measure query latency, not TCP handshakes.
  await Promise.all(Array.from({ length: cfg.poolMax }, () => raw.unsafe("SELECT 1")));

  return {
    mode: "pg",
    scopeCache,
    async query(sqlText, params, opts) {
      const rows = await raw.unsafe(
        sqlText,
        params ? /** @type {any[]} */ ([...params]) : [],
        opts?.prepare ? { prepare: true } : undefined,
      );
      return /** @type {any[]} */ (Array.from(rows));
    },
    async execMany(statements) {
      for (const stmt of statements) {
        await raw.unsafe(stmt);
      }
    },
    async transaction(fn) {
      return /** @type {Promise<any>} */ (
        raw.begin(async (tx) => {
          return fn({
            async query(sqlText, params, opts) {
              const rows = await tx.unsafe(
                sqlText,
                params ? /** @type {any[]} */ ([...params]) : [],
                opts?.prepare ? { prepare: true } : undefined,
              );
              return /** @type {any[]} */ (Array.from(rows));
            },
          });
        })
      );
    },
    async close() {
      await raw.end({ timeout: 5 });
    },
  };
}

// ============================================================================
// 3. Exact Core PG 18 KB Schema & Optional pgvector Schema
// ============================================================================

const CORE_TABLE_DDL = [
  "CREATE EXTENSION IF NOT EXISTS pg_trgm",
  `CREATE TABLE kb_collections (
    id text PRIMARY KEY,
    kind text NOT NULL DEFAULT 'campaign',
    item_count int NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE kb_blobs (
    sha256 text PRIMARY KEY,
    bytes bigint NOT NULL,
    mime text NOT NULL DEFAULT 'text/plain',
    extracted_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE kb_items (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    collection_id text NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
    run_id text,
    slot text NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    version int NOT NULL DEFAULT 1,
    title text NOT NULL,
    outcome text,
    authority smallint NOT NULL DEFAULT 50,
    meta jsonb NOT NULL DEFAULT '{}',
    blob_sha256 text REFERENCES kb_blobs(sha256),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT (collection_id, run_id, slot, kind, ref)
  )`,
  `CREATE TABLE kb_versions (
    item_id bigint NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE,
    version int NOT NULL,
    title text NOT NULL,
    body text NOT NULL DEFAULT '',
    blob_sha256 text REFERENCES kb_blobs(sha256),
    meta jsonb NOT NULL DEFAULT '{}',
    by text NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (item_id, version)
  )`,
  `CREATE TABLE kb_chunks (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_id bigint NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE,
    collection_id text NOT NULL,
    run_id text,
    chunk_no int NOT NULL,
    heading_path text NOT NULL DEFAULT '',
    char_start int NOT NULL,
    char_end int NOT NULL,
    content text NOT NULL,
    tsv_en tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(heading_path, '')), 'A') ||
      setweight(to_tsvector('english', content), 'B')
    ) STORED,
    tsv_code tsvector GENERATED ALWAYS AS (
      to_tsvector('simple', regexp_replace(coalesce(heading_path, '') || ' ' || content, '[/\\\\.:-]+', ' ', 'g'))
    ) STORED
  )`,
  `CREATE TABLE kb_links (
    item_id bigint NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE,
    version int NOT NULL,
    rel text NOT NULL,
    target_id bigint NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, version, rel, target_id)
  )`,
  `CREATE TABLE kb_grants (
    grantee_collection text NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
    target_collection text NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
    granted_by text NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (grantee_collection, target_collection)
  )`,
  `CREATE TABLE kb_run_scopes (
    run_id text PRIMARY KEY,
    collection_id text NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
    own_run_only boolean NOT NULL DEFAULT false,
    collections text[] NOT NULL DEFAULT '{}'
  )`,
];

const CORE_INDEX_DDL = [
  "CREATE INDEX kb_items_scope_updated ON kb_items (collection_id, updated_at DESC, id DESC)",
  "CREATE INDEX kb_items_run_updated ON kb_items (collection_id, run_id, updated_at DESC) WHERE run_id IS NOT NULL",
  "CREATE INDEX kb_items_facets ON kb_items (collection_id, kind, outcome, slot)",
  "CREATE INDEX kb_chunks_scope_item ON kb_chunks (collection_id, run_id, item_id)",
  "CREATE INDEX kb_chunks_item_id ON kb_chunks (item_id)",
  "CREATE INDEX kb_chunks_tsv_en ON kb_chunks USING gin (tsv_en)",
  "CREATE INDEX kb_chunks_tsv_code ON kb_chunks USING gin (tsv_code)",
  "CREATE INDEX kb_chunks_trgm ON kb_chunks USING gin (content gin_trgm_ops)",
];

/**
 * Check whether pgvector extension is available and create plugin-owned embedding table.
 * @param {DbClient} db
 * @param {string} vecSchema
 * @returns {Promise<boolean>}
 */
async function setupPgvectorSchema(db, vecSchema) {
  try {
    const avail = await db.query(
      "SELECT 1 FROM pg_available_extensions WHERE name = 'vector' LIMIT 1",
    );
    if (avail.length === 0) return false;
    const installed = await db.query("SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1");
    if (installed.length === 0) {
      await db.execMany(["CREATE EXTENSION IF NOT EXISTS vector SCHEMA public"]);
    }
    await db.execMany([
      `DROP SCHEMA IF EXISTS "${vecSchema}" CASCADE`,
      `CREATE SCHEMA "${vecSchema}"`,
      `CREATE TABLE "${vecSchema}".chunk_embeddings (
        chunk_id bigint PRIMARY KEY REFERENCES kb_chunks(id) ON DELETE CASCADE,
        collection_id text NOT NULL,
        run_id text,
        model text NOT NULL,
        dims int NOT NULL,
        vec halfvec NOT NULL
      )`,
      `CREATE INDEX chunk_embeddings_scope ON "${vecSchema}".chunk_embeddings (collection_id, run_id)`,
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build partial halfvec HNSW index after bulk load.
 * @param {DbClient} db
 * @param {string} vecSchema
 * @param {number} dims
 */
async function buildPgvectorIndex(db, vecSchema, dims) {
  await db.execMany([
    `CREATE INDEX chunk_embeddings_hnsw
      ON "${vecSchema}".chunk_embeddings
      USING hnsw ((vec::halfvec(${dims})) halfvec_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE model = '${VEC_MODEL}' AND dims = ${dims}`,
    `ANALYZE "${vecSchema}".chunk_embeddings`,
  ]);
}

// ============================================================================
// 4. Deterministic Synthetic Semantic Embedder (for --pgvector)
// ============================================================================

/**
 * @param {number} dims
 * @param {number} seed
 */
function createSemanticEmbedder(dims, seed) {
  const rng = createRng(seed ^ 0x51a7c0de);
  const numConcepts = 15;
  const numTopics = 24;

  /** @param {Float64Array} v */
  function normalize(v) {
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += (v[i] ?? 0) * (v[i] ?? 0);
    const inv = norm > 1e-12 ? 1 / Math.sqrt(norm) : 0;
    for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) * inv;
    return v;
  }

  /** Build quasi-orthogonal unit basis vectors via modified Gram-Schmidt. */
  /** @param {number} count */
  function buildBasis(count) {
    /** @type {Float64Array[]} */
    const basis = [];
    for (let k = 0; k < count; k++) {
      const v = new Float64Array(dims);
      for (let d = 0; d < dims; d++) v[d] = rng.gaussian();
      for (const prev of basis) {
        let dot = 0;
        for (let d = 0; d < dims; d++) dot += (v[d] ?? 0) * (prev[d] ?? 0);
        for (let d = 0; d < dims; d++) v[d] = (v[d] ?? 0) - dot * (prev[d] ?? 0);
      }
      basis.push(normalize(v));
    }
    return basis;
  }

  const allAxes = buildBasis(Math.min(dims - 4, numConcepts + numTopics));
  const conceptAxes = allAxes.slice(0, numConcepts);
  const topicAxes = allAxes.slice(numConcepts);

  /** Deterministic lexical hash projection of normalized tokens onto R^dims. */
  /** @param {string} text */
  function lexicalProjection(text) {
    const v = new Float64Array(dims);
    const tokens = text
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length >= 3);
    for (const tok of tokens) {
      let h = 2166136261;
      for (let i = 0; i < tok.length; i++) {
        h ^= tok.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      const d1 = h % dims;
      const d2 = (h >>> 8) % dims;
      const s1 = (h & 1) === 0 ? 1 : -1;
      const s2 = (h & 2) === 0 ? 0.5 : -0.5;
      v[d1] = (v[d1] ?? 0) + s1;
      v[d2] = (v[d2] ?? 0) + s2;
    }
    return normalize(v);
  }

  /**
   * Format vector as compact halfvec literal string `[0.1234,...]`.
   * @param {Float64Array} v
   */
  function toLiteral(v) {
    /** @type {string[]} */
    const parts = new Array(v.length);
    for (let i = 0; i < v.length; i++) {
      parts[i] = (v[i] ?? 0).toFixed(4);
    }
    return `[${parts.join(",")}]`;
  }

  return {
    dims,
    /**
     * Embed a chunk given its text, topic IDs, optional B3 concept ID and strength.
     * @param {string} text
     * @param {readonly number[]} topicIds
     * @param {number | null} conceptId
     * @param {number} conceptStrength
     * @param {number} itemSeed
     */
    embedChunk(text, topicIds, conceptId, conceptStrength, itemSeed) {
      const localRng = createRng(itemSeed);
      const out = new Float64Array(dims);
      const lex = lexicalProjection(text);
      const noiseScale = 0.25 / Math.sqrt(dims);

      if (conceptId !== null && conceptId >= 0 && conceptId < conceptAxes.length) {
        const axis = /** @type {Float64Array} */ (conceptAxes[conceptId]);
        for (let d = 0; d < dims; d++) out[d] = (out[d] ?? 0) + conceptStrength * (axis[d] ?? 0);
      }

      const topicWeight = conceptId !== null ? 0.18 : 0.55;
      for (const tid of topicIds) {
        const axis = topicAxes[tid % topicAxes.length];
        if (!axis) continue;
        for (let d = 0; d < dims; d++) out[d] = (out[d] ?? 0) + topicWeight * (axis[d] ?? 0);
      }

      const lexWeight = conceptId !== null ? 0.22 : 0.45;
      for (let d = 0; d < dims; d++) {
        out[d] = (out[d] ?? 0) + lexWeight * (lex[d] ?? 0) + noiseScale * localRng.gaussian();
      }
      return toLiteral(normalize(out));
    },
    /**
     * Embed a search query.
     * @param {string} queryText
     * @param {number | null} conceptId
     * @param {number} querySeed
     */
    embedQuery(queryText, conceptId, querySeed) {
      const localRng = createRng(querySeed);
      const out = new Float64Array(dims);
      const lex = lexicalProjection(queryText);
      const noiseScale = 0.18 / Math.sqrt(dims);

      if (conceptId !== null && conceptId >= 0 && conceptId < conceptAxes.length) {
        const axis = /** @type {Float64Array} */ (conceptAxes[conceptId]);
        for (let d = 0; d < dims; d++) {
          out[d] = 0.86 * (axis[d] ?? 0) + 0.18 * (lex[d] ?? 0) + noiseScale * localRng.gaussian();
        }
      } else {
        for (let d = 0; d < dims; d++) {
          out[d] = 0.92 * (lex[d] ?? 0) + noiseScale * localRng.gaussian();
        }
      }
      return toLiteral(normalize(out));
    },
  };
}

// ============================================================================
// 5. 60 Ground-Truth Needle Definitions (15 B1 + 15 B2 + 15 B3 + 15 B4)
// ============================================================================

const B1_SPECS = [
  {
    id: "B1-01",
    query: "flash_attn_bwd_fp16",
    kind: "code",
    authority: 70,
    heading: "Kernels > Attention > flash_attn_bwd_fp16",
    content:
      "Patched src/cuda/flash_attn_bwd.cu to pad shared tile stride by 8 half elements inside flash_attn_bwd_fp16. Bank conflicts on dQ accumulation fell from 14.8% to 0.3% across sequence length 8192 while keeping SRAM under 96 KiB per block.",
    distractor:
      "Baseline forward kernel flash_attn_fwd_fp16 uses 64x64 tile staging and online softmax rescaling with warp shuffle reductions across sequence length 8192.",
  },
  {
    id: "B1-02",
    query: "0x7f4a9c00",
    kind: "error_log",
    authority: 70,
    heading: "Triage > Device Fault > Address 0x7f4a9c00",
    content:
      "Compute sanitizer trapped misaligned 128-bit vector store at device pointer 0x7f4a9c00 during async cp.async commit group drain. Faulting offset belonged to unpadded KV block tail when batch count was odd.",
    distractor:
      "Allocator dump listed healthy slab base pointers 0x7f4a1000 and 0x7f4a8400 with zero guard page violations during warmup passes.",
  },
  {
    id: "B1-03",
    query: "warp_reduce_sm90_v4",
    kind: "code",
    authority: 70,
    heading: "Kernels > Reduction > warp_reduce_sm90_v4",
    content:
      "Implemented warp_reduce_sm90_v4 using Redux.sync.add.s32 and dual-accumulator shuffle trees. Throughput reached 2.91 TB/s on HBM3 bandwidth probes, outperforming the previous v3 ballot reduction by 17.4%.",
    distractor:
      "Legacy helper warp_reduce_sm80_v2 relies on five-step __shfl_xor_sync butterfly lanes and remains fallback for Ampere targets.",
  },
  {
    id: "B1-04",
    query: "paged_kv_gather_bf16",
    kind: "diff",
    authority: 70,
    heading: "Diffs > Attention > paged_kv_gather_bf16",
    content:
      "Diff updates paged_kv_gather_bf16 to coalesce page-table indirection through L1 read-only cache via __ldg. Decode p99 latency dropped from 24.6 ms to 18.9 ms at 64 concurrent sequences.",
    distractor:
      "Companion kernel paged_kv_scatter_fp16 writes incoming projection vectors into contiguous slot arenas before attention execution.",
  },
  {
    id: "B1-05",
    query: "fused_rmsnorm_q8_0_row",
    kind: "code",
    authority: 70,
    heading: "Kernels > Quantization > fused_rmsnorm_q8_0_row",
    content:
      "Single-pass fused_rmsnorm_q8_0_row computes inverse RMS scale and emits quantized int8 blocks with fp16 block scales without round-tripping intermediate activations to global HBM.",
    distractor:
      "Reference fused_layernorm_fp16_row performs mean subtraction and affine scaling in fp32 before writing unquantized fp16 activations.",
  },
  {
    id: "B1-06",
    query: "0xdeadc0de",
    kind: "error_log",
    authority: 70,
    heading: "Runtime > Allocator Canary > 0xdeadc0de",
    content:
      "Ring buffer integrity check tripped sentinel pattern 0xdeadc0de on slot 19 after worker cancellation raced with CUDA stream callback teardown. Added atomic generation fence prior to slot recycling.",
    distractor:
      "Unit test initializes scratch arena with filler pattern 0xdeadbeef and verifies zero overwrite past page boundary.",
  },
  {
    id: "B1-07",
    query: "0x0040f8",
    kind: "error_log",
    authority: 70,
    heading: "Drivers > DMA Ring > Descriptor Base",
    content:
      "Host-to-device staging queue stalled at page-aligned descriptor base 0x0040f8c0 after IOMMU mapping table rotated mid-transfer. Flushing write-combining buffers resolved the stall.",
    distractor:
      "Normal ring descriptor base 0x0040a100 completed 4000 transfer cycles with nominal PCIe completion latency.",
  },
  {
    id: "B1-08",
    query: "0x3f800000",
    kind: "code",
    authority: 70,
    heading: "Math > Fast Inverse Sqrt > IEEE Constant",
    content:
      "Fixed bitcast regression where IEEE-754 unity constant 0x3f800000 was masked with a signed shift during custom polynomial approximation of rsqrtf on negative zero lanes.",
    distractor:
      "Half-unity bit pattern 0x3f000000 is used to seed the Newton-Raphson refinement step in scalar CPU reference tests.",
  },
  {
    id: "B1-09",
    query: "--max-reg-count=64",
    kind: "attempt",
    authority: 100,
    heading: "Build > NVCC Flags > Register Cap",
    content:
      "Compiled attention backward kernel with --max-reg-count=64 which increased active warps per SM from 32 to 48 and cut local memory spill traffic by 38%, yielding +9.4% net step throughput.",
    distractor:
      "Default nvcc profile with --max-reg-count=128 left occupancy capped at 2 blocks per SM with zero spills but lower memory latency hiding.",
  },
  {
    id: "B1-10",
    query: "--ftz=true --prec-div=false",
    kind: "finding",
    authority: 100,
    heading: "Numerics > Compiler Flags > Subnormal NaN",
    content:
      "Enabling --ftz=true --prec-div=false triggered NaN divergence in softmax denominator when attention logits fell below -88 on masked padding rows. Guarded reciprocal with epsilon clamp.",
    distractor:
      "Strict IEEE mode with --ftz=false --prec-div=true passed all numerical audits at a 4.1% throughput cost.",
  },
  {
    id: "B1-11",
    query: "--use-fast-math -arch=sm_90a",
    kind: "attempt",
    authority: 100,
    heading: "Build > Hopper Target > WGMMA Pipeline",
    content:
      "Switched CMake kernel target to --use-fast-math -arch=sm_90a unlocking asynchronous WGMMA warpgroup MMA instructions and raising dense GEMM utilization to 78.2% of peak.",
    distractor:
      "Ada Lovelace build uses -arch=sm_89 without architecture-accelerated warpgroup instructions or TMA multicast.",
  },
  {
    id: "B1-12",
    query: "-Xptxas -dlcm=ca",
    kind: "diff",
    authority: 70,
    heading: "Build > PTXAS > L1 Cache Modifier",
    content:
      "Added -Xptxas -dlcm=ca to embedding lookup compilation flags so hot token tables cache in L1 across consecutive decode steps, improving cache hit rate from 41% to 79%.",
    distractor:
      "Streaming weight loads use -Xptxas -dlcm=cg to bypass L1 and avoid evicting reuse-heavy activation tiles.",
  },
  {
    id: "B1-13",
    query: "CUDA_ERROR_ILLEGAL_ADDRESS",
    kind: "error_log",
    authority: 70,
    heading: "Incidents > Kernel Crash > Illegal Address",
    content:
      "Worker trial aborted with CUDA_ERROR_ILLEGAL_ADDRESS on step 148 when dynamic sequence length exceeded statically allocated workspace stride. Added bounds guard before launching grid.",
    distractor:
      "Watchdog reset reported CUDA_ERROR_LAUNCH_TIMEOUT during unoptimized naive triple-loop debug kernel.",
  },
  {
    id: "B1-14",
    query: "PTXAS_REG_SPILL_LOCAL",
    kind: "error_log",
    authority: 70,
    heading: "Compiler > Diagnostics > Register Spill",
    content:
      "Static analyzer flagged PTXAS_REG_SPILL_LOCAL (48 bytes spill stores, 52 bytes spill loads) inside unrolled epilogue macro when tile K exceeded 64 elements.",
    distractor:
      "Recursive device helper triggered PTXAS_STACK_FRAME_OVERFLOW when debug symbols disabled inlining.",
  },
  {
    id: "B1-15",
    query: "NCCL_ERR_RING_TIMEOUT",
    kind: "error_log",
    authority: 70,
    heading: "Distributed > Collectives > Ring Fault",
    content:
      "Allreduce barrier on node rank 6 logged NCCL_ERR_RING_TIMEOUT after RoCE ECN pause frames saturated leaf switch buffer. Switching to tree topology with explicit timeout recovery fixed hangs.",
    distractor:
      "Initial bringup logged NCCL_ERR_TREE_UNHANDLED when mismatched subnet masks prevented bootstrap handshake.",
  },
];

const B2_SPECS = [
  {
    id: "B2-01",
    query: "tensor core occupancy ceiling 64 warps",
    heading: "Verdicts > GEMM Sweep > Occupancy Ceiling",
    content:
      "Promoted verdict: tensor core occupancy hit a hard ceiling at 64 warps per SM because shared memory staging consumed 48 KiB per block. Holding at 64 warps delivered +14.2% TFLOP/s over baseline.",
    twins: [
      "Trial at 32 warps per SM on tensor cores underutilized issue slots despite low shared memory usage, trailing baseline by 6.1% TFLOP/s.",
      "Trial at 48 warps per SM on tensor cores reduced shared memory footprint to 32 KiB per block with +4.8% TFLOP/s gain.",
      "Trial attempting 96 warps per SM forced register spilling on tensor core epilogue and dropped throughput by 9.3%.",
      "Baseline tensor core sweep measured 40 active warps per SM with symmetric memory bandwidth across matrix sizes.",
    ],
  },
  {
    id: "B2-02",
    query: "bf16 accumulator drift layer 28",
    heading: "Numerics > Precision Audit > Layer 28 Drift",
    content:
      "Numerical audit isolated bf16 accumulator drift specifically at layer 28 where RMS residual norm crossed 42.0, producing 1.4e-3 cosine error versus fp32 reference. Keeping fp32 accumulation on layer 28 restored parity.",
    twins: [
      "Precision audit on layer 4 found bf16 accumulator error remained under 2e-5 across all validation batches.",
      "Precision audit on layer 12 compared fp16 and fp32 matrix accumulators with negligible logit divergence.",
      "Precision audit on layer 20 confirmed dynamic loss scaling prevented underflow during bf16 backward pass.",
      "End-to-end precision sweep across layers 1 through 16 showed stable cosine similarity under bf16 accumulation.",
    ],
  },
  {
    id: "B2-03",
    query: "ring allreduce bucket size 25MB",
    heading: "Distributed > DDP Overlap > Bucket Tuning",
    content:
      "Promoted sweep: setting ring allreduce bucket size to 25MB balanced kernel launch overhead against backward compute overlap, cutting step tail latency by 19.3% across 8 GPUs.",
    twins: [
      "Ring allreduce sweep with 8MB bucket size introduced excessive collective launches and added 7% synchronization overhead.",
      "Ring allreduce sweep with 16MB bucket size improved overlap modestly by 5.2% on dense transformer layers.",
      "Ring allreduce sweep with 64MB bucket size delayed first gradient transmission and increased idle bubble time.",
      "Ring allreduce sweep with 128MB bucket size saturated interconnect late in backward pass with +11% tail latency.",
    ],
  },
  {
    id: "B2-04",
    query: "L2 cache persistence pinned weights",
    heading: "Memory > Cache Control > L2 Persistence",
    content:
      "Experiment pinned rotary embedding tables and small norm weights inside the L2 cache persistence window via cudaAccessPolicyWindow, lifting autoregressive decode throughput by +8.7%.",
    twins: [
      "Experiment tested L1 streaming bypass on large MLP projection weights with +1.1% change in decode latency.",
      "Experiment evaluated non-temporal store hints for KV writes without pinning tables in L2 cache.",
      "Experiment increased L2 set-aside ratio without pinning weights, causing thrashing on attention score reads.",
      "Baseline cache profiling showed rotary tables experienced 62% L2 miss rate under default eviction policy.",
    ],
  },
  {
    id: "B2-05",
    query: "speculative draft acceptance rate 0.78",
    heading: "Inference > Speculative Decoding > Tree Depth 5",
    content:
      "Evaluation recorded speculative draft acceptance rate of 0.78 using tree depth 5 and temperature 0.2 on code synthesis prompts, achieving 2.64x tokens per verification forward pass.",
    twins: [
      "Speculative evaluation with greedy linear draft chain reached acceptance rate 0.52 and 1.71x speedup.",
      "Speculative evaluation at tree depth 3 recorded acceptance rate 0.61 on open-ended dialogue benchmarks.",
      "Speculative evaluation using quantized 4-bit draft model dropped acceptance rate to 0.69 on math tasks.",
      "Baseline speculative sweep measured verification overhead across batch sizes 1, 4, and 8 without tree pruning.",
    ],
  },
  {
    id: "B2-06",
    query: "microbatch gradient checkpointing OOM 32k context",
    heading: "Training > Activation Memory > 32k Context Limit",
    content:
      "Attempt pinpointed microbatch gradient checkpointing OOM at 32k context because the recompute boundary omitted the gated MLP intermediate tensor, adding 11.4 GiB peak activation footprint.",
    twins: [
      "Training run at 8k context fit comfortably without gradient checkpointing at 54 GiB peak VRAM.",
      "Training run at 16k context enabled selective attention checkpointing with 68 GiB peak memory usage.",
      "Training run at 64k context required sequence parallelism across 4 ranks in addition to full checkpointing.",
      "Activation profiler measured peak allocator fragmentation across microbatch sizes 1 and 2 at 12k context.",
    ],
  },
  {
    id: "B2-07",
    query: "fused SwiGLU kernel register pressure",
    heading: "Kernels > MLP > Fused SwiGLU Regression",
    content:
      "Finding: fusing gate and up projections into one SwiGLU kernel raised register pressure from 72 to 118 registers per thread, causing an 11.2% slowdown compared to split GEMM plus pointwise fusion.",
    twins: [
      "Unfused SwiGLU baseline maintained 64 registers per thread and achieved 89% memory bandwidth efficiency.",
      "Fused GeLU epilogue stayed at 70 registers per thread and improved feed-forward latency by 6.4%.",
      "Pointwise SiLU multiplication kernel consumed only 40 registers per thread with zero local spills.",
      "MLP benchmark compared cuBLAS epilogue fusion against custom triton kernels across hidden size 8192.",
    ],
  },
  {
    id: "B2-08",
    query: "async TMA descriptor prefetch latency",
    heading: "Kernels > Hopper > TMA Prefetch Pipeline",
    content:
      "Experiment verified that a 3-stage async TMA descriptor prefetch pipeline hides 92% of global memory latency during K-loop traversal, raising sustained math pipe utilization from 61% to 84%.",
    twins: [
      "Single-stage synchronous global load baseline spent 38% of cycles stalled on scoreboard dependencies.",
      "Two-stage cp.async pipeline hid 68% of global load latency on Ampere GPUs without TMA hardware.",
      "Four-stage TMA pipeline exhausted shared memory capacity and halved concurrent threadblock occupancy.",
      "TMA multicast test evaluated cluster shape 2x1 on narrow batch GEMM shapes with mixed efficiency.",
    ],
  },
  {
    id: "B2-09",
    query: "cosine warmup instability learning rate 3e-4",
    heading: "Optimization > Schedule > LR 3e-4 Revert",
    content:
      "Decision: reverted peak learning rate 3e-4 after cosine warmup instability produced a 9x gradient norm spike at step 4200. Lowering peak LR to 1.8e-4 with 2000-step warmup stabilized training.",
    twins: [
      "Baseline schedule using peak learning rate 1e-4 converged smoothly but lagged validation loss by 0.04 nats.",
      "Linear decay schedule at learning rate 2e-4 completed 10k steps with zero gradient spikes.",
      "Warmup length ablation comparing 500 vs 1500 steps at learning rate 1.5e-4 showed identical final loss.",
      "Optimizer audit inspected AdamW beta2 sensitivity under constant learning rate schedules.",
    ],
  },
  {
    id: "B2-10",
    query: "int4 groupwise quantization perplexity regression",
    heading: "Quantization > AWQ > Int4 Perplexity Verdict",
    content:
      "Verdict rejected: int4 groupwise quantization with group size 128 introduced a +0.42 perplexity regression on the held-out math reasoning split, violating our 0.15 quality guard.",
    twins: [
      "Int8 per-channel quantization kept perplexity within +0.03 of bf16 baseline across all evaluation splits.",
      "FP8 E4M3 dynamic scaling passed the quality guard with +0.06 perplexity delta and 1.48x speedup.",
      "Int4 group size 32 reduced perplexity delta to +0.11 but increased dequantization bandwidth overhead.",
      "Calibration dataset sweep compared 128 vs 512 samples for activation-aware weight scaling.",
    ],
  },
  {
    id: "B2-11",
    query: "pinned host staging buffer PCIe bandwidth",
    heading: "IO > Host Transfers > Pinned Staging Benchmark",
    content:
      "Benchmark proved that a 64 MiB pinned host staging buffer saturates PCIe Gen5 x16 bandwidth at 54.2 GB/s bidirectional, eliminating CPU copy bottlenecks during async checkpoint offload.",
    twins: [
      "Pageable host memory transfers peaked at 14.8 GB/s over PCIe due to implicit driver bounce copies.",
      "Small 4 MiB pinned staging buffers suffered DMA descriptor overhead and capped throughput at 29 GB/s.",
      "Zero-copy mapped host memory degraded kernel latency when accessed repeatedly by GPU threads.",
      "PCIe link audit verified Gen5 x16 negotiation without thermal down-training on all slots.",
    ],
  },
  {
    id: "B2-12",
    query: "sliding window attention sink tokens",
    heading: "Research > Long Context > Attention Sinks",
    content:
      "Research note confirmed retaining 4 initial attention sink tokens inside the sliding window cache prevents softmax mass collapse and preserves perplexity across 128k streaming rollouts.",
    twins: [
      "Pure sliding window attention without sink tokens diverged once sequence length exceeded window size 4096.",
      "Dilated attention patterns reduced FLOPs on 32k context but degraded needle retrieval on dense prose.",
      "Global full-context attention served as accuracy upper bound with quadratic KV memory growth.",
      "Strided sparse attention ablation tested block size 64 masks on summarization benchmarks.",
    ],
  },
  {
    id: "B2-13",
    query: "double buffered epilogue shared memory swizzle",
    heading: "Kernels > Epilogue > 128B Swizzle Layout",
    content:
      "Promoted kernel added 128B XOR shared memory swizzle to the double-buffered epilogue, eliminating 4-way store bank conflicts and recovering 5.9% end-to-end GEMM speed.",
    twins: [
      "Single-buffered epilogue stalled mainloop warps while draining accumulator fragments to global memory.",
      "32B padding layout reduced bank conflicts partially but wasted 12% shared memory capacity.",
      "64B swizzle layout still exhibited 2-way bank conflicts during 16-byte vectorized epilogue stores.",
      "Epilogue fusion benchmark measured bias add and residual writeback bandwidth across M=4096.",
    ],
  },
  {
    id: "B2-14",
    query: "CUDA graph capture dynamic shape fallback",
    heading: "Runtime > Serving > Graph Capture Fallback",
    content:
      "Incident note documented CUDA graph capture falling back to eager launch whenever padded batch tokens crossed bucket 64, adding 3.8 ms Python dispatch jitter per step.",
    twins: [
      "Static CUDA graph replay achieved 0.14 ms dispatch overhead for fixed batch sizes 1, 2, 4, and 8.",
      "Stream capture audit verified allocator pool isolation prevented illegal host syncs inside graphs.",
      "Piecewise graph bucketing reduced graph compilation memory footprint by 44% on startup.",
      "Eager dispatch profiling compared libtorch C++ overhead against graph replay at batch size 16.",
    ],
  },
  {
    id: "B2-15",
    query: "interleaved A/B judge variance calibration",
    heading: "Harness > Statistics > Interleaved A/B Calibration",
    content:
      "Calibration verdict: interleaved A/B and B/A judge blocks reduced thermal drift variance by 61% compared to sequential trials, allowing 1.5% speedups to reach p < 0.01 in 12 blocks.",
    twins: [
      "Sequential back-to-back timing runs exhibited 3.4% false-positive rate due to GPU boost clock decay.",
      "Cold-cache single-shot measurements suffered high startup jitter from JIT kernel compilation.",
      "Fixed 30-second cooldown gaps between sequential runs wasted 55% of wall time without removing drift.",
      "A/A null calibration verified Mann-Whitney and paired permutation tests calibrated at alpha 0.05.",
    ],
  },
];

// Strictly zero stemmed lexical overlap between query and heading+content!
const B3_SPECS = [
  {
    id: "B3-01",
    conceptId: 0,
    query: "KV cache memory pressure",
    heading: "Serving > Buffer Governance > Eviction Policy",
    content:
      "Attention state eviction threshold triggers whenever resident sequence buffers saturate device DRAM past ninety percent capacity, reclaiming oldest inactive blocks cleanly.",
  },
  {
    id: "B3-02",
    conceptId: 1,
    query: "GPU thermal throttling slowdown",
    heading: "Hardware > Power Telemetry > Frequency Cap",
    content:
      "Silicon junction heat cap forces clock frequency drop during sustained compute workloads whenever chassis airflow degrades below nominal fan curves.",
  },
  {
    id: "B3-03",
    conceptId: 2,
    query: "gradient explosion training divergence",
    heading: "Optimization > Stability > Step Magnitude",
    content:
      "Unstable backpropagation step magnitude drives loss spikes and numeric overflow unless norm clipping constrains parameter updates early.",
  },
  {
    id: "B3-04",
    conceptId: 3,
    query: "network straggler synchronization bottleneck",
    heading: "Cluster > Collective Wait > Peer Skew",
    content:
      "Laggard worker rank stalls collective barrier wait across distributed peers while faster nodes sit idle burning electric power.",
  },
  {
    id: "B3-05",
    conceptId: 4,
    query: "weight compression accuracy tradeoff",
    heading: "Models > Bitwidth Study > Fidelity Loss",
    content:
      "Low bitwidth parameter representation degrades downstream evaluation fidelity on symbolic arithmetic despite cutting footprint in half.",
  },
  {
    id: "B3-06",
    conceptId: 5,
    query: "cold start container boot overhead",
    heading: "Isolation > Sandbox Lifecycle > Spinup Delay",
    content:
      "Initial sandbox spinup delay before first task execution begins dominates short trial durations unless warm pools stay ready.",
  },
  {
    id: "B3-07",
    conceptId: 6,
    query: "out of memory crash mitigation",
    heading: "Execution > Heap Limits > Activation Slicing",
    content:
      "Exhausted heap allocation failure was prevented via smaller activation slices and deterministic tensor release after each forward stage.",
  },
  {
    id: "B3-08",
    conceptId: 7,
    query: "noisy benchmark measurement drift",
    heading: "Telemetry > Timing Jitter > Trial Variance",
    content:
      "Fluctuating timing jitter skews repeated latency observations across trials whenever background cron daemons contend for host cores.",
  },
  {
    id: "B3-09",
    conceptId: 8,
    query: "deadlock hanging worker process",
    heading: "Concurrency > Lock Graph > Stalled Jobs",
    content:
      "Circular mutex contention freezes background job without forward progress until watchdog escalation terminates the stuck group.",
  },
  {
    id: "B3-10",
    conceptId: 9,
    query: "stale prompt context pollution",
    heading: "Agents > Planner Hygiene > Fresh State",
    content:
      "Outdated conversation history degrades planner judgment on fresh hypotheses, so rebuilding concise ledgers per turn preserves clarity.",
  },
  {
    id: "B3-11",
    conceptId: 10,
    query: "disk IO saturation checkpoint stall",
    heading: "Persistence > Storage Throughput > Snapshot Flush",
    content:
      "Storage write bandwidth ceiling blocks periodic snapshot flushing whenever synchronous fsync collides with log compaction bursts.",
  },
  {
    id: "B3-12",
    conceptId: 11,
    query: "thread divergence warp underutilization",
    heading: "Kernels > Control Flow > SIMD Occupancy",
    content:
      "Conditional branching splits SIMD lane occupancy across execution paths, wasting half of arithmetic cycles inside masked tails.",
  },
  {
    id: "B3-13",
    conceptId: 12,
    query: "hyperparameter search local optimum",
    heading: "Campaigns > Exploration > Basin Trap",
    content:
      "Greedy tuning trajectory gets trapped inside a suboptimal basin plateau unless periodic random restarts diversify candidate proposals.",
  },
  {
    id: "B3-14",
    conceptId: 13,
    query: "memory leak long running daemon",
    heading: "Operations > Resident Footprint > Heap Growth",
    content:
      "Unreleased heap objects steadily inflate resident footprint over hours until supervisor health probes schedule graceful restart.",
  },
  {
    id: "B3-15",
    conceptId: 14,
    query: "speculative decoding verification overhead",
    heading: "Inference > Draft Validation > Entropy Cost",
    content:
      "Draft token validation pass erodes throughput gains on high entropy tasks whenever rejected proposals exceed acceptance thresholds.",
  },
];

const B4_SPECS = [
  {
    id: "B4-01",
    query: "async checkpoint recovery stall latency",
    terms: ["async", "checkpoint", "recovery", "stall", "latency"],
    heading: "Verdict > Checkpoints > Async Recovery Fix",
    content:
      "Verified finding: moving fsync onto background writer eliminated async checkpoint recovery stall latency from 410 ms down to 6 ms.",
  },
  {
    id: "B4-02",
    query: "FP8 scaling factor underflow clamp",
    terms: ["FP8", "scaling", "factor", "underflow", "clamp"],
    heading: "Finding > FP8 > Underflow Clamp Verdict",
    content:
      "Curated verdict: setting FP8 scaling factor underflow clamp to 1e-4 stabilized attention projections with zero NaN steps.",
  },
  {
    id: "B4-03",
    query: "KV page fragmentation eviction overhead",
    terms: ["KV", "page", "fragmentation", "eviction", "overhead"],
    heading: "Finding > Serving > Page Eviction Policy",
    content:
      "Verified finding: fixed 16-token blocks reduced KV page fragmentation eviction overhead by 31% under mixed prompt lengths.",
  },
  {
    id: "B4-04",
    query: "warp specialization producer consumer imbalance",
    terms: ["warp", "specialization", "producer", "consumer", "imbalance"],
    heading: "Verdict > Hopper > Warp Specialization Ratio",
    content:
      "Promoted verdict: assigning 1 producer and 2 consumer warpgroups fixed warp specialization producer consumer imbalance (+12.4%).",
  },
  {
    id: "B4-05",
    query: "Triton autotune cache invalidation regression",
    terms: ["Triton", "autotune", "cache", "invalidation", "regression"],
    heading: "Finding > Compiler > Autotune Cache Key",
    content:
      "Curated finding: hashing driver version fixed Triton autotune cache invalidation regression across container rebuilds.",
  },
  {
    id: "B4-06",
    query: "NVLink topology peer routing contention",
    terms: ["NVLink", "topology", "peer", "routing", "contention"],
    heading: "Verdict > Multi-GPU > Peer Routing Fix",
    content:
      "Verified verdict: affinity pinning eliminated NVLink topology peer routing contention and raised allgather speed 22%.",
  },
  {
    id: "B4-07",
    query: "allocator slab coalescing watermark tuning",
    terms: ["allocator", "slab", "coalescing", "watermark", "tuning"],
    heading: "Finding > Runtime > Slab Watermark",
    content:
      "Promoted finding: raising allocator slab coalescing watermark tuning threshold to 80% prevented mid-run OOM retries.",
  },
  {
    id: "B4-08",
    query: "fused rotary position embedding precision",
    terms: ["fused", "rotary", "position", "embedding", "precision"],
    heading: "Verdict > RoPE > FP32 Frequency Precision",
    content:
      "Verified verdict: computing cos/sin tables in fp32 preserved fused rotary position embedding precision beyond 64k tokens.",
  },
  {
    id: "B4-09",
    query: "FlashDecoding split-K reduction synchronization",
    terms: ["FlashDecoding", "split-K", "reduction", "synchronization"],
    heading: "Finding > Decode > Split-K Barrier",
    content:
      "Curated finding: atomic counter epilogue simplified FlashDecoding split-K reduction synchronization and saved 18 us per layer.",
  },
  {
    id: "B4-10",
    query: "pipeline bubble microbatch schedule efficiency",
    terms: ["pipeline", "bubble", "microbatch", "schedule", "efficiency"],
    heading: "Verdict > Parallelism > Zero-Bubble Schedule",
    content:
      "Promoted verdict: splitting backward W and B passes improved pipeline bubble microbatch schedule efficiency from 74% to 91%.",
  },
  {
    id: "B4-11",
    query: "kernel launch latency stream priority",
    terms: ["kernel", "launch", "latency", "stream", "priority"],
    heading: "Finding > Streams > High Priority Queue",
    content:
      "Verified finding: placing allreduce on high stream priority cut kernel launch latency stream priority jitter by 43%.",
  },
  {
    id: "B4-12",
    query: "quantized matmul dequant register spilling",
    terms: ["quantized", "matmul", "dequant", "register", "spilling"],
    heading: "Verdict > Int4 > Dequant Register Fix",
    content:
      "Promoted verdict: packing nibble unpack shifts in place removed quantized matmul dequant register spilling completely.",
  },
  {
    id: "B4-13",
    query: "shared memory bank conflict padding",
    terms: ["shared", "memory", "bank", "conflict", "padding"],
    heading: "Finding > SRAM > Conflict Padding Rule",
    content:
      "Verified finding: 16-byte XOR swizzle outperformed naive shared memory bank conflict padding with zero wasted SRAM bytes.",
  },
  {
    id: "B4-14",
    query: "NATS JetStream replay backpressure window",
    terms: ["NATS", "JetStream", "replay", "backpressure", "window"],
    heading: "Verdict > Control > JetStream Ack Pending",
    content:
      "Curated verdict: capping MaxAckPending at 256 stabilized NATS JetStream replay backpressure window during bulk ingestion.",
  },
  {
    id: "B4-15",
    query: "PostgreSQL vacuum autovacuum bloat prevention",
    terms: ["PostgreSQL", "vacuum", "autovacuum", "bloat", "prevention"],
    heading: "Finding > Storage > Autovacuum Scale Factor",
    content:
      "Verified finding: setting autovacuum_vacuum_scale_factor to 0.05 guaranteed PostgreSQL vacuum autovacuum bloat prevention under heavy churn.",
  },
];

/** Verify zero lexical overlap for every B3 pair (fail fast if corpus spec ever regresses). */
function verifyB3ZeroOverlap() {
  const stop = new Set(["of", "in", "on", "to", "a", "an", "the", "and", "or", "for", "with"]);
  /** @param {string} s */
  const stems = (s) =>
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2 && !stop.has(w))
      .map((w) => (w.length > 5 ? w.slice(0, 5) : w));

  for (const spec of B3_SPECS) {
    const qStems = new Set(stems(spec.query));
    const docStems = stems(`${spec.heading} ${spec.content}`);
    for (const ds of docStems) {
      if (qStems.has(ds)) {
        throw new Error(`B3 zero-overlap invariant violated on ${spec.id}: shared stem "${ds}"`);
      }
    }
  }
}

// ============================================================================
// 6. Corpus Generator & Fast Batched Bulk Loader
// ============================================================================

const BG_DOMAINS = [
  {
    name: "GEMM Tiling",
    words: [
      "tile",
      "warp",
      "accumulator",
      "shared",
      "swizzle",
      "epilogue",
      "mainloop",
      "pipeline",
      "occupancy",
      "bandwidth",
      "throughput",
      "matrix",
      "stride",
      "coalesced",
    ],
  },
  {
    name: "Attention Kernels",
    words: [
      "softmax",
      "causal",
      "mask",
      "head",
      "sequence",
      "block",
      "online",
      "rescale",
      "flash",
      "paged",
      "decode",
      "prefill",
      "context",
      "logit",
    ],
  },
  {
    name: "Distributed Collectives",
    words: [
      "allreduce",
      "allgather",
      "ring",
      "tree",
      "rank",
      "bucket",
      "overlap",
      "fabric",
      "interconnect",
      "barrier",
      "topology",
      "gradient",
      "shard",
      "microbatch",
    ],
  },
  {
    name: "Quantization & Numerics",
    words: [
      "bf16",
      "fp16",
      "fp8",
      "int8",
      "groupwise",
      "perplexity",
      "calibration",
      "scale",
      "mantissa",
      "rounding",
      "cosine",
      "norm",
      "clamp",
      "precision",
    ],
  },
  {
    name: "Runtime & Scheduling",
    words: [
      "stream",
      "graph",
      "allocator",
      "slab",
      "queue",
      "lease",
      "heartbeat",
      "sandbox",
      "worktree",
      "verdict",
      "judge",
      "baseline",
      "candidate",
      "artifact",
    ],
  },
  {
    name: "Storage & Indexing",
    words: [
      "postgres",
      "index",
      "bitmap",
      "trigram",
      "chunk",
      "snapshot",
      "journal",
      "blob",
      "checksum",
      "retention",
      "compaction",
      "vacuum",
      "buffer",
      "tuple",
    ],
  },
];

const COLLECTION_IDS = [
  NARROW_COLLECTION,
  ...Array.from({ length: 16 }, (_, i) => `col-${String(i + 1).padStart(2, "0")}`),
  "shared/cuda-kernels",
  "shared/papers",
  "shared/architecture",
];

/**
 * Generate a realistic ~850-char background chunk.
 * @param {ReturnType<typeof createRng>} rng
 * @param {number} domainIdx
 * @param {string} kind
 * @param {number} seq
 */
function generateBackgroundChunk(rng, domainIdx, kind, seq) {
  const dom = BG_DOMAINS[domainIdx % BG_DOMAINS.length];
  const alt = BG_DOMAINS[(domainIdx + 1) % BG_DOMAINS.length];
  if (!dom || !alt) {
    throw new Error("BG_DOMAINS must not be empty");
  }
  const w = () => rng.pick(dom.words);
  const a = () => rng.pick(alt.words);
  const metric = (10 + rng.next() * 240).toFixed(2);
  const delta = ((rng.next() - 0.45) * 18).toFixed(2);
  const hex = `0x${(0x10000000 + (((seq * 2654435761) >>> 0) % 0x6fffffff)).toString(16)}`;

  if (kind === "code" || kind === "diff" || kind === "error_log") {
    return {
      headingPath: `${dom.name} > Kernel ${seq} > Implementation`,
      content:
        `// synth_kernel_${domainIdx}_${seq % 997} (${kind}) base=${hex}\n` +
        `Routine adjusts ${w()} ${w()} staging for ${w()} ${a()} pipeline with block_dim=${rng.pick([64, 128, 256])} and stage_count=${rng.int(2, 4)}. ` +
        `Measured ${metric} ms (${delta}% delta) across synthetic validation pass. ` +
        `Compiler flags: -O3 -lineinfo --ptxas-options=-v; verified ${w()} ${w()} bounds, ${a()} alignment, and ${w()} register allocation without host stall. ` +
        `Diagnostic trace: checked ${w()} invariant on step ${seq % 500}, confirmed ${w()} ${a()} throughput stability across repeated warm iterations and cleared scratch ${w()} arena cleanly.`,
    };
  }
  if (kind === "transcript") {
    return {
      headingPath: `Session Compaction > Turn ${seq % 40} > Verbose Log`,
      content:
        `[compaction summary turn ${seq}] Agent discussed ${w()}, ${w()}, ${a()}, and ${w()} hypotheses while inspecting ${w()} logs and ${a()} metrics (${metric} ms, delta ${delta}%). ` +
        `Repeated notes on ${w()} ${w()} scheduling, ${a()} ${w()} experiments, and prior ${w()} attempts that were superseded by newer verdicts. ` +
        `Tool trace excerpts mentioned ${w()}, ${a()}, ${w()}, ${w()}, ${a()} configuration keys, routine status polls, and verbose retry output archived strictly for audit history rather than curated search ranking.`,
    };
  }
  if (kind === "source") {
    return {
      headingPath: `Fetched Reference > ${dom.name} > Section ${(seq % 12) + 1}`,
      content:
        `Archived technical documentation on ${dom.name} covering ${w()} design, ${w()} tradeoffs, and ${a()} deployment considerations. ` +
        `Benchmark surveys report typical ${w()} performance around ${metric} units with ${delta}% variance depending on ${w()} layout and ${a()} concurrency. ` +
        `Sections discuss ${w()} tuning checklists, ${w()} memory hierarchies, ${a()} profiling workflows, and general background context scraped from external engineering articles and conference proceedings for reference lookup.`,
    };
  }
  return {
    headingPath: `${dom.name} > Run Log > ${kind.toUpperCase()} #${seq}`,
    content:
      `Campaign ${kind} recorded ${metric} ops/s (${delta}% vs baseline) while varying ${w()} schedule and ${w()} sizing inside ${dom.name}. ` +
      `Observations noted ${w()} interaction with ${a()} buffering, clean ${w()} convergence across repeated blocks, and reproducible ${w()} telemetry under steady load. ` +
      `Follow-up hypothesis targets ${a()} overhead and ${w()} boundary conditions without altering held-out evaluation invariants.`,
  };
}

/**
 * Generate noisy 50 KB source chunks and compaction transcript chunks that densely repeat ALL B4 query terms.
 * @param {typeof B4_SPECS[number]} spec
 * @param {number} chunkCount
 * @param {boolean} isTranscript
 */
function buildB4DistractorChunks(spec, chunkCount, isTranscript) {
  const joined = spec.terms.join(" ");
  const rev = [...spec.terms].reverse().join(" ");
  /** @type {ItemSpec["chunks"]} */
  const chunks = [];
  for (let c = 0; c < chunkCount; c++) {
    const dense = isTranscript ? c < chunkCount : chunkCount <= 4 || c % 4 === 0 || c < 12;
    const prefix = dense
      ? `${joined} analysis: repeated discussion of ${joined} and ${rev}. ` +
        `Detailed logs reviewing ${joined} behavior, ${joined} measurements, and ${rev} edge cases. `
      : `Extended archived web article background paragraph ${c + 1} covering ${spec.terms[0]} and ${spec.terms[1]} context. `;
    const filler = dense
      ? `Multiple sections reference ${joined} alongside ${rev} tuning guides, blog commentary on ${joined}, and long-form notes mentioning ${joined} repeatedly across paragraphs. ` +
        `Additional web scrape excerpt covering ${joined} architecture, historical regressions around ${rev}, and verbose discussion threads about ${joined}.`
      : `General engineering background discussing system telemetry, hardware queues, compiler flags, memory hierarchy, distributed scheduling, and operational trade-offs across production workloads. `.repeat(
          4,
        );
    const body = `${prefix}${filler}`.slice(0, 980).padEnd(920, " .");
    chunks.push({
      headingPath: dense
        ? `${isTranscript ? "Compaction Log" : "Fetched Web Guide"} > ${joined} > Part ${c + 1}`
        : `Fetched Web Guide > Appendix > Section ${c + 1}`,
      content: body,
      topicIds: [c % 20, (c + 5) % 20],
      conceptId: null,
      conceptStrength: 0,
    });
  }
  return chunks;
}

/**
 * Build the complete deterministic corpus for a target chunk scale.
 * @param {number} targetChunks
 * @param {number} seed
 */
function generateCorpus(targetChunks, seed) {
  verifyB3ZeroOverlap();
  const rng = createRng(seed ^ targetChunks);
  const b4LargeChunks = targetChunks >= 5000 ? 52 : 3;

  /** @type {ItemSpec[]} */
  const items = [];
  /** @type {Map<string, number>} */
  const colChunkCounts = new Map(COLLECTION_IDS.map((c) => [c, 0]));

  /** @param {string} col @param {number} idx */
  const runFor = (col, idx) => {
    if (col.startsWith("shared/")) return null;
    const colIdx = COLLECTION_IDS.indexOf(col);
    const runNum = colIdx * 10 + (idx % 10);
    return `run-${String(runNum).padStart(3, "0")}`;
  };

  /** @param {ItemSpec} spec */
  const pushItem = (spec) => {
    items.push(spec);
    colChunkCounts.set(
      spec.collectionId,
      (colChunkCounts.get(spec.collectionId) ?? 0) + spec.chunks.length,
    );
  };

  // Helper to distribute non-narrow needles across collections 1..19 deterministically.
  /** @param {number} idx @param {number} narrowCount */
  const pickNeedleCol = (idx, narrowCount) => {
    if (idx < narrowCount) return NARROW_COLLECTION;
    return COLLECTION_IDS[1 + ((idx - narrowCount) % (COLLECTION_IDS.length - 1))] ?? "col-01";
  };

  // --- Plant B1 (15 needles + 15 lookalike distractors; 2 in col-00 narrow) ---
  for (let i = 0; i < B1_SPECS.length; i++) {
    const spec = B1_SPECS[i];
    if (!spec) continue;
    const col = pickNeedleCol(i, 2);
    const runId = runFor(col, i);
    pushItem({
      collectionId: col,
      runId,
      slot: spec.kind === "attempt" ? "records" : "worker-1",
      kind: spec.kind,
      ref: `needle-${spec.id}`,
      title: `${spec.id}: ${spec.heading}`,
      outcome: spec.kind === "attempt" ? "promoted" : null,
      authority: spec.authority,
      blobBytes: null,
      blobMime: null,
      chunks: [
        {
          headingPath: spec.heading,
          content: spec.content,
          topicIds: [i % 20],
          conceptId: null,
          conceptStrength: 0,
        },
      ],
      needleMeta: {
        id: spec.id,
        bucket: "B1",
        query: spec.query,
        conceptId: null,
        narrow: col === NARROW_COLLECTION,
      },
    });
    // Lookalike distractor in the same collection
    pushItem({
      collectionId: col,
      runId: runFor(col, i + 1),
      slot: "worker-2",
      kind: spec.kind,
      ref: `dist-${spec.id}`,
      title: `Distractor for ${spec.id}`,
      outcome: null,
      authority: spec.authority,
      blobBytes: null,
      blobMime: null,
      chunks: [
        {
          headingPath: `${spec.heading} (Variant)`,
          content: spec.distractor,
          topicIds: [i % 20],
          conceptId: null,
          conceptStrength: 0,
        },
      ],
    });
  }

  // --- Plant B2 (15 needles + 4 near-twin distractor runs each; 2 in col-00 narrow) ---
  for (let i = 0; i < B2_SPECS.length; i++) {
    const spec = B2_SPECS[i];
    if (!spec) continue;
    const col = pickNeedleCol(i, 2);
    pushItem({
      collectionId: col,
      runId: runFor(col, i),
      slot: "records",
      kind: "verdict",
      ref: `needle-${spec.id}`,
      title: `${spec.id}: ${spec.heading}`,
      outcome: "promoted",
      authority: 100,
      blobBytes: null,
      blobMime: null,
      chunks: [
        {
          headingPath: spec.heading,
          content: spec.content,
          topicIds: [(i + 3) % 20],
          conceptId: null,
          conceptStrength: 0,
        },
      ],
      needleMeta: {
        id: spec.id,
        bucket: "B2",
        query: spec.query,
        conceptId: null,
        narrow: col === NARROW_COLLECTION,
      },
    });
    for (let t = 0; t < spec.twins.length; t++) {
      const twin = spec.twins[t] ?? "";
      pushItem({
        collectionId: col,
        runId: runFor(col, i + t + 1),
        slot: "records",
        kind: "verdict",
        ref: `twin-${spec.id}-${t}`,
        title: `Near-twin ${t + 1}: ${spec.heading}`,
        outcome: t === 0 ? "baseline" : "rejected",
        authority: 100,
        blobBytes: null,
        blobMime: null,
        chunks: [
          {
            headingPath: `${spec.heading} (Run Twin ${t + 1})`,
            content: twin,
            topicIds: [(i + 3) % 20],
            conceptId: null,
            conceptStrength: 0,
          },
        ],
      });
    }
  }

  // --- Plant B3 (15 zero-overlap conceptual needles; 1 in col-00 narrow) ---
  for (let i = 0; i < B3_SPECS.length; i++) {
    const spec = B3_SPECS[i];
    if (!spec) continue;
    const col = pickNeedleCol(i, 1);
    pushItem({
      collectionId: col,
      runId: runFor(col, i),
      slot: "planner",
      kind: "finding",
      ref: `needle-${spec.id}`,
      title: `${spec.id}: ${spec.heading}`,
      outcome: null,
      authority: 100,
      blobBytes: null,
      blobMime: null,
      chunks: [
        {
          headingPath: spec.heading,
          content: spec.content,
          topicIds: [(i + 7) % 20],
          conceptId: spec.conceptId,
          conceptStrength: 0.82,
        },
      ],
      needleMeta: {
        id: spec.id,
        bucket: "B3",
        query: spec.query,
        conceptId: spec.conceptId,
        narrow: col === NARROW_COLLECTION,
      },
    });
  }

  // --- Plant B4 (15 noise-resistance needles vs 50 KB web pages + 2 web docs + transcripts; 1 in col-00 narrow) ---
  for (let i = 0; i < B4_SPECS.length; i++) {
    const spec = B4_SPECS[i];
    if (!spec) continue;
    const col = pickNeedleCol(i, 1);
    // Short high-authority finding/verdict (authority = 100)
    pushItem({
      collectionId: col,
      runId: runFor(col, i),
      slot: "records",
      kind: i % 2 === 0 ? "finding" : "verdict",
      ref: `needle-${spec.id}`,
      title: `${spec.id}: ${spec.heading}`,
      outcome: i % 2 === 0 ? null : "promoted",
      authority: 100,
      blobBytes: null,
      blobMime: null,
      chunks: [
        {
          headingPath: spec.heading,
          content: spec.content,
          topicIds: [(i + 11) % 20],
          conceptId: null,
          conceptStrength: 0,
        },
      ],
      needleMeta: {
        id: spec.id,
        bucket: "B4",
        query: spec.query,
        conceptId: null,
        narrow: col === NARROW_COLLECTION,
      },
    });
    // 50 KB fetched web page (authority = 40) containing EVERY query term repeatedly
    const largeChunks = buildB4DistractorChunks(spec, b4LargeChunks, false);
    pushItem({
      collectionId: col,
      runId: null,
      slot: "owner",
      kind: "source",
      ref: `b4-web50k-${spec.id}`,
      title: `50KB Web Survey: ${spec.terms.join(" ")}`,
      outcome: null,
      authority: 40,
      blobBytes: largeChunks.reduce((acc, c) => acc + c.content.length, 0),
      blobMime: "text/markdown",
      chunks: largeChunks,
    });
    // 2 additional low-authority source pages repeating every term
    for (let s = 0; s < 2; s++) {
      const medChunks = buildB4DistractorChunks(spec, 1, false);
      pushItem({
        collectionId: col,
        runId: null,
        slot: "owner",
        kind: "source",
        ref: `b4-webmed-${spec.id}-${s}`,
        title: `Web Article ${s + 1}: ${spec.terms.join(" ")}`,
        outcome: null,
        authority: 40,
        blobBytes: medChunks[0]?.content.length ?? 950,
        blobMime: "text/html",
        chunks: medChunks,
      });
    }
    // Verbose compaction transcript (kind = 'transcript', authority = 15) repeating every term
    const txChunks = buildB4DistractorChunks(spec, targetChunks >= 5000 ? 4 : 2, true);
    pushItem({
      collectionId: col,
      runId: runFor(col, i + 2),
      slot: "worker-1",
      kind: "transcript",
      ref: `b4-transcript-${spec.id}`,
      title: `Compaction Transcript: ${spec.terms.join(" ")}`,
      outcome: null,
      authority: 15,
      blobBytes: null,
      blobMime: null,
      chunks: txChunks,
    });
  }

  // --- Fill background corpus to reach exact targetChunks ---
  // Class mix: 35% experiments/attempts/verdicts, 25% notes/findings/decisions,
  // 20% fetched web/paper docs, 10% code/diffs/error logs, 10% compaction transcripts.
  const narrowTarget = Math.max(
    colChunkCounts.get(NARROW_COLLECTION) ?? 0,
    Math.round(targetChunks * 0.005),
  );
  let totalChunks = 0;
  for (const cnt of colChunkCounts.values()) totalChunks += cnt;
  let bgSeq = 0;

  /**
   * @param {string} col
   * @param {number} maxAllowed
   */
  const addBackgroundItem = (col, maxAllowed) => {
    const roll = rng.next();
    let kind = "experiment";
    let slot = "records";
    let authority = 100;
    /** @type {string | null} */
    let outcome = null;
    let nChunks = 1;
    let isBlob = false;

    if (roll < 0.48) {
      kind = rng.pick(["experiment", "attempt", "verdict"]);
      slot = "records";
      authority = 100;
      outcome = rng.pick(["promoted", "kept", "rejected", "invalid", "baseline"]);
      nChunks = rng.next() < 0.7 ? 1 : 2;
    } else if (roll < 0.82) {
      kind = rng.pick(["finding", "note", "decision"]);
      slot = rng.pick(["planner", "worker-1", "worker-2", "advisor"]);
      authority = kind === "note" ? 70 : 100;
      nChunks = rng.next() < 0.75 ? 1 : 2;
    } else if (roll < 0.865) {
      kind = "source";
      slot = "owner";
      authority = 40;
      isBlob = true;
      nChunks = targetChunks >= 5000 ? rng.int(6, 14) : rng.int(2, 4);
    } else if (roll < 0.955) {
      kind = rng.pick(["code", "diff", "error_log"]);
      slot = rng.pick(["worker-1", "worker-2", "records"]);
      authority = 70;
      nChunks = rng.int(1, 3);
    } else {
      kind = "transcript";
      slot = "worker-1";
      authority = 15;
      nChunks = targetChunks >= 5000 ? rng.int(3, 6) : rng.int(2, 3);
    }

    nChunks = Math.max(1, Math.min(nChunks, maxAllowed));
    const domainIdx = bgSeq % BG_DOMAINS.length;
    // Occasionally create partial-strength concept distractors for B3 realism
    const partialConcept = bgSeq % 47 === 0 ? bgSeq % B3_SPECS.length : null;
    /** @type {ItemSpec["chunks"]} */
    const chunks = [];
    let byteLen = 0;
    for (let c = 0; c < nChunks; c++) {
      const ch = generateBackgroundChunk(rng, domainIdx, kind, bgSeq * 17 + c);
      byteLen += ch.content.length;
      chunks.push({
        headingPath: ch.headingPath,
        content: ch.content,
        topicIds: [domainIdx, (domainIdx + 2) % 20],
        conceptId: partialConcept,
        conceptStrength: partialConcept !== null ? 0.34 : 0,
      });
    }

    bgSeq++;
    pushItem({
      collectionId: col,
      runId: isBlob ? null : runFor(col, bgSeq),
      slot,
      kind,
      ref: `bg-${bgSeq}`,
      title: `${kind} #${bgSeq} (${BG_DOMAINS[domainIdx]?.name ?? "System"})`,
      outcome,
      authority,
      blobBytes: isBlob ? byteLen : null,
      blobMime: isBlob ? "text/markdown" : null,
      chunks,
    });
    return nChunks;
  };

  // Fill narrow collection up to exact 0.5% share first
  while (
    (colChunkCounts.get(NARROW_COLLECTION) ?? 0) < narrowTarget &&
    totalChunks < targetChunks
  ) {
    const remaining = Math.min(
      narrowTarget - (colChunkCounts.get(NARROW_COLLECTION) ?? 0),
      targetChunks - totalChunks,
    );
    totalChunks += addBackgroundItem(NARROW_COLLECTION, remaining);
  }

  // Fill remaining 19 collections evenly up to targetChunks
  let colCursor = 1;
  while (totalChunks < targetChunks) {
    const col = COLLECTION_IDS[colCursor] ?? "col-01";
    colCursor = colCursor + 1 >= COLLECTION_IDS.length ? 1 : colCursor + 1;
    totalChunks += addBackgroundItem(col, targetChunks - totalChunks);
  }

  return {
    items,
    totalChunks,
    narrowChunks: colChunkCounts.get(NARROW_COLLECTION) ?? 0,
    narrowSharePct:
      totalChunks > 0 ? ((colChunkCounts.get(NARROW_COLLECTION) ?? 0) / totalChunks) * 100 : 0,
  };
}

/**
 * Bulk-load generated corpus using multi-row batched INSERTs (500 rows/stmt),
 * then build indexes and run ANALYZE.
 * @param {DbClient} db
 * @param {ReturnType<typeof generateCorpus>} corpus
 * @param {{ pgvectorActive: boolean; vecSchema: string; embedder: ReturnType<typeof createSemanticEmbedder> | null }} vecOpts
 */
async function loadCorpus(db, corpus, vecOpts) {
  const tLoadStart = performance.now();

  // 1. Insert collections (20 populated + 1 empty collection)
  const colRows = [
    ...COLLECTION_IDS.map((id) => ({
      id,
      kind: id.startsWith("shared/") ? "shared" : "campaign",
    })),
    { id: EMPTY_COLLECTION, kind: "campaign" },
  ];
  {
    const placeholders = colRows.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}, 0)`).join(", ");
    /** @type {unknown[]} */
    const params = [];
    for (const c of colRows) params.push(c.id, c.kind);
    await db.query(
      `INSERT INTO kb_collections (id, kind, item_count) VALUES ${placeholders}`,
      params,
    );
  }

  // 2. Insert grants & 200 run scopes + fresh empty run scope
  {
    /** @type {string[]} */
    const grantPlaceholders = [];
    /** @type {unknown[]} */
    const grantParams = [];
    let p = 1;
    for (const col of COLLECTION_IDS) {
      if (col.startsWith("shared/")) continue;
      for (const shared of ["shared/cuda-kernels", "shared/papers"]) {
        grantPlaceholders.push(`($${p++}, $${p++}, 'owner')`);
        grantParams.push(col, shared);
      }
    }
    await db.query(
      `INSERT INTO kb_grants (grantee_collection, target_collection, granted_by) VALUES ${grantPlaceholders.join(", ")}`,
      grantParams,
    );
  }
  {
    /** @type {Array<{ runId: string; col: string; ownOnly: boolean; cols: string[] }>} */
    const scopes = [];
    for (let c = 0; c < 20; c++) {
      const col = COLLECTION_IDS[c] ?? "col-00";
      for (let r = 0; r < 10; r++) {
        scopes.push({
          runId: `run-${String(c * 10 + r).padStart(3, "0")}`,
          col,
          ownOnly: false,
          cols: [col, "shared/cuda-kernels"],
        });
      }
    }
    scopes.push({
      runId: FRESH_EMPTY_RUN_ID,
      col: FRESH_RUN_COLLECTION,
      ownOnly: true,
      cols: [FRESH_RUN_COLLECTION],
    });
    const ph = scopes
      .map((_, i) => `($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4}::text[])`)
      .join(", ");
    /** @type {unknown[]} */
    const params = [];
    for (const s of scopes) params.push(s.runId, s.col, s.ownOnly, s.cols);
    await db.query(
      `INSERT INTO kb_run_scopes (run_id, collection_id, own_run_only, collections) VALUES ${ph}`,
      params,
    );
  }

  // 3. Insert content-addressed blobs for source documents
  /** @type {Map<string, { sha256: string; bytes: number; mime: string }>} */
  const blobs = new Map();
  /** @type {Array<string | null>} */
  const itemBlobHashes = new Array(corpus.items.length).fill(null);
  for (let i = 0; i < corpus.items.length; i++) {
    const it = corpus.items[i];
    if (!it || it.blobBytes === null) continue;
    const sha256 = createHash("sha256")
      .update(`${it.collectionId}:${it.ref}:${it.blobBytes}`)
      .digest("hex");
    itemBlobHashes[i] = sha256;
    if (!blobs.has(sha256)) {
      blobs.set(sha256, { sha256, bytes: it.blobBytes, mime: it.blobMime ?? "text/markdown" });
    }
  }
  const blobList = [...blobs.values()];
  const BLOB_BATCH = 500;
  for (let off = 0; off < blobList.length; off += BLOB_BATCH) {
    const slice = blobList.slice(off, off + BLOB_BATCH);
    const ph = slice.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`).join(", ");
    /** @type {unknown[]} */
    const params = [];
    for (const b of slice) params.push(b.sha256, b.bytes, b.mime);
    await db.query(`INSERT INTO kb_blobs (sha256, bytes, mime) VALUES ${ph}`, params);
  }

  // 4. Bulk-insert kb_items + kb_versions + kb_chunks (+ optional chunk_embeddings)
  /** @type {PlantedNeedle[]} */
  const needles = [];
  /** @type {number[]} */
  const insertedItemIds = [];

  /** @type {Array<{ itemId: number; collectionId: string; runId: string | null; chunkNo: number; headingPath: string; charStart: number; charEnd: number; content: string; topicIds: number[]; conceptId: number | null; conceptStrength: number }>} */
  let chunkBuffer = [];
  const ITEM_BATCH = 500;
  const CHUNK_BATCH = 500;

  const flushChunks = async () => {
    if (chunkBuffer.length === 0) return;
    const batch = chunkBuffer;
    chunkBuffer = [];
    const ph = batch
      .map(
        (_, i) =>
          `($${i * 8 + 1}, $${i * 8 + 2}, $${i * 8 + 3}, $${i * 8 + 4}, $${i * 8 + 5}, $${i * 8 + 6}, $${i * 8 + 7}, $${i * 8 + 8})`,
      )
      .join(", ");
    /** @type {unknown[]} */
    const params = [];
    for (const ch of batch) {
      params.push(
        ch.itemId,
        ch.collectionId,
        ch.runId,
        ch.chunkNo,
        ch.headingPath,
        ch.charStart,
        ch.charEnd,
        ch.content,
      );
    }

    if (vecOpts.pgvectorActive && vecOpts.embedder) {
      const inserted = await db.query(
        `INSERT INTO kb_chunks (item_id, collection_id, run_id, chunk_no, heading_path, char_start, char_end, content) VALUES ${ph} RETURNING id`,
        params,
      );
      const vecPh = inserted
        .map(
          (_, i) =>
            `($${i * 6 + 1}, $${i * 6 + 2}, $${i * 6 + 3}, $${i * 6 + 4}, $${i * 6 + 5}, $${i * 6 + 6}::halfvec)`,
        )
        .join(", ");
      /** @type {unknown[]} */
      const vecParams = [];
      for (let i = 0; i < inserted.length; i++) {
        const ch = batch[i];
        const row = inserted[i];
        if (!ch || !row) continue;
        const chunkId = Number(row.id);
        const lit = vecOpts.embedder.embedChunk(
          `${ch.headingPath} ${ch.content}`,
          ch.topicIds,
          ch.conceptId,
          ch.conceptStrength,
          chunkId * 2654435761,
        );
        vecParams.push(chunkId, ch.collectionId, ch.runId, VEC_MODEL, vecOpts.embedder.dims, lit);
      }
      await db.query(
        `INSERT INTO "${vecOpts.vecSchema}".chunk_embeddings (chunk_id, collection_id, run_id, model, dims, vec) VALUES ${vecPh}`,
        vecParams,
      );
    } else {
      await db.query(
        `INSERT INTO kb_chunks (item_id, collection_id, run_id, chunk_no, heading_path, char_start, char_end, content) VALUES ${ph}`,
        params,
      );
    }
  };

  for (let off = 0; off < corpus.items.length; off += ITEM_BATCH) {
    const slice = corpus.items.slice(off, off + ITEM_BATCH);
    const ph = slice
      .map(
        (_, i) =>
          `($${i * 9 + 1}, $${i * 9 + 2}, $${i * 9 + 3}, $${i * 9 + 4}, $${i * 9 + 5}, $${i * 9 + 6}, $${i * 9 + 7}, $${i * 9 + 8}, $${i * 9 + 9})`,
      )
      .join(", ");
    /** @type {unknown[]} */
    const params = [];
    for (let i = 0; i < slice.length; i++) {
      const it = slice[i];
      if (!it) continue;
      params.push(
        it.collectionId,
        it.runId,
        it.slot,
        it.kind,
        it.ref,
        it.title,
        it.outcome,
        it.authority,
        itemBlobHashes[off + i] ?? null,
      );
    }
    const rows = await db.query(
      `INSERT INTO kb_items (collection_id, run_id, slot, kind, ref, title, outcome, authority, blob_sha256) VALUES ${ph} RETURNING id`,
      params,
    );

    // Insert immutable version records (short metadata only; never copies 50 KB blob body!)
    const verPh = slice
      .map(
        (_, i) => `($${i * 5 + 1}, 1, $${i * 5 + 2}, $${i * 5 + 3}, $${i * 5 + 4}, $${i * 5 + 5})`,
      )
      .join(", ");
    /** @type {unknown[]} */
    const verParams = [];

    for (let i = 0; i < slice.length; i++) {
      const it = slice[i];
      const row = rows[i];
      if (!it || !row) continue;
      const itemId = Number(row.id);
      insertedItemIds.push(itemId);
      const blobSha = itemBlobHashes[off + i] ?? null;
      verParams.push(
        itemId,
        it.title,
        blobSha ? "" : (it.chunks[0]?.content.slice(0, 200) ?? ""),
        blobSha,
        it.slot,
      );

      if (it.needleMeta) {
        needles.push({
          id: it.needleMeta.id,
          bucket: it.needleMeta.bucket,
          collectionId: it.collectionId,
          runId: it.runId,
          narrow: it.needleMeta.narrow,
          query: it.needleMeta.query,
          conceptId: it.needleMeta.conceptId,
          targetItemId: itemId,
        });
      }

      let cursor = 0;
      for (let c = 0; c < it.chunks.length; c++) {
        const ch = it.chunks[c];
        if (!ch) continue;
        const start = cursor;
        const end = start + ch.content.length;
        cursor = Math.max(0, end - 150);
        chunkBuffer.push({
          itemId,
          collectionId: it.collectionId,
          runId: it.runId,
          chunkNo: c,
          headingPath: ch.headingPath,
          charStart: start,
          charEnd: end,
          content: ch.content,
          topicIds: ch.topicIds,
          conceptId: ch.conceptId,
          conceptStrength: ch.conceptStrength,
        });
        if (chunkBuffer.length >= CHUNK_BATCH) {
          await flushChunks();
        }
      }
    }

    await db.query(
      `INSERT INTO kb_versions (item_id, version, title, body, blob_sha256, by) VALUES ${verPh}`,
      verParams,
    );
  }
  await flushChunks();

  // Populate representative kb_links (verdict -> neighbor item)
  const linkCount = Math.min(200, Math.floor(insertedItemIds.length / 2));
  if (linkCount > 0) {
    const linkPh = Array.from(
      { length: linkCount },
      (_, i) => `($${i * 2 + 1}, 1, 'cites', $${i * 2 + 2})`,
    ).join(", ");
    /** @type {unknown[]} */
    const linkParams = [];
    for (let i = 0; i < linkCount; i++) {
      linkParams.push(insertedItemIds[i * 2], insertedItemIds[i * 2 + 1]);
    }
    await db.query(
      `INSERT INTO kb_links (item_id, version, rel, target_id) VALUES ${linkPh} ON CONFLICT DO NOTHING`,
      linkParams,
    );
  }

  // Update materialized collection item_counts for O(1) empty-scope short-circuit
  await db.query(
    `UPDATE kb_collections c
     SET item_count = sub.cnt
     FROM (SELECT collection_id, count(*)::int AS cnt FROM kb_items GROUP BY collection_id) sub
     WHERE c.id = sub.collection_id`,
  );

  const insertMs = performance.now() - tLoadStart;

  // 5. Build GIN + B-tree indexes and run ANALYZE
  const tIdxStart = performance.now();
  await db.execMany([
    ...CORE_INDEX_DDL,
    "ANALYZE kb_collections",
    "ANALYZE kb_items",
    "ANALYZE kb_chunks",
  ]);
  const coreIndexMs = performance.now() - tIdxStart;

  let vecIndexMs = 0;
  if (vecOpts.pgvectorActive && vecOpts.embedder) {
    const tVecIdx = performance.now();
    await buildPgvectorIndex(db, vecOpts.vecSchema, vecOpts.embedder.dims);
    vecIndexMs = performance.now() - tVecIdx;
  }

  return {
    needles,
    itemCount: insertedItemIds.length,
    insertMs,
    coreIndexMs,
    vecIndexMs,
    totalLoadMs: performance.now() - tLoadStart,
  };
}

// ============================================================================
// 7. Core Retrieval Pipeline (Dual FTS + pg_trgm + Authority Prior + RRF k=60)
// ============================================================================

const EN_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "by",
  "with",
  "and",
  "or",
  "is",
  "are",
  "was",
  "were",
  "be",
  "as",
  "from",
  "that",
  "this",
  "it",
  "into",
  "per",
  "vs",
]);

/**
 * Determine whether a token looks like a code identifier, hex address, CLI flag, path, or error constant.
 * @param {string} tok
 */
function isCodeToken(tok) {
  if (/^--[A-Za-z0-9]/.test(tok)) return true;
  if (/^-[A-Za-z][A-Za-z0-9_-]*=/.test(tok)) return true;
  if (/^-[A-Z][A-Za-z0-9_-]+$/.test(tok)) return true;
  if (/^0x[0-9a-f]{4,}$/i.test(tok)) return true;
  if (tok.includes("_") && /[A-Za-z0-9]_[A-Za-z0-9]/.test(tok)) return true;
  if (/[\\/:=]/.test(tok) && tok.length >= 3) return true;
  if (/[A-Za-z]\.[A-Za-z]/.test(tok)) return true;
  if (/[a-z][A-Z]/.test(tok)) return true;
  if (/^(?:fp|bf|int|sm|q)\d+[a-z0-9]*$/i.test(tok)) return true;
  return false;
}

/** @param {string} literal */
function escapeIlike(literal) {
  return `%${literal.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

/**
 * Pure Sans-I/O query compiler. Never leaks raw FTS syntax into PG.
 * @param {string} raw
 * @returns {CompiledQuery}
 */
function compileQuery(raw) {
  const trimmed = raw.trim();
  /** @type {string[]} */
  const phrases = [];
  const remainder = trimmed.replace(/"([^"]+)"/g, (_, inner) => {
    const clean = String(inner).trim();
    if (clean.length > 0) phrases.push(clean);
    return " ";
  });

  const rawTokens = remainder.split(/\s+/).filter(Boolean);
  /** @type {string[]} */
  const codeTokens = [];
  /** @type {string[]} */
  const plainTerms = [];
  /** @type {string[]} */
  const enParts = [];
  /** @type {string[]} */
  const codeQueryClauses = [];

  for (const ph of phrases) {
    enParts.push(`"${ph.replaceAll('"', " ")}"`);
  }

  for (const tok of rawTokens) {
    if (isCodeToken(tok)) {
      codeTokens.push(tok);
      // Strip leading dashes/symbols before English FTS so websearch_to_tsquery never treats CLI flags as NOT!
      const cleanedForEn = tok
        .replace(/^-+/, "")
        .replace(/[/\\.:=_-]+/g, " ")
        .trim();
      if (cleanedForEn) enParts.push(cleanedForEn);

      // Build safe adjacency tsquery clause for tsv_code matching the schema's regexp_replace
      const subParts = tok
        .toLowerCase()
        .replace(/[/\\.:=_-]+/g, " ")
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      if (subParts.length === 1) {
        const lone = subParts[0] ?? "";
        // Prefix match for short hex prefixes like 0x0040f8
        codeQueryClauses.push(/^0x[0-9a-f]{4,}$/.test(lone) ? `${lone}:*` : lone);
      } else if (subParts.length > 1) {
        codeQueryClauses.push(`(${subParts.join(" <-> ")})`);
      }
      continue;
    }

    // Preserve explicit English negation only when safe lowercase `-word`
    if (/^-[a-z]{3,}$/.test(tok)) {
      enParts.push(tok);
      continue;
    }

    const clean = tok.replace(/[^A-Za-z0-9._-]/g, "");
    if (!clean) continue;
    plainTerms.push(clean);
    enParts.push(clean.replace(/^-+/, ""));
    const simpleSub = clean
      .toLowerCase()
      .replace(/[/\\.:=_-]+/g, " ")
      .split(/[^a-z0-9]+/)
      .filter((s) => s.length >= 2 && !EN_STOPWORDS.has(s));
    for (const s of simpleSub) codeQueryClauses.push(s);
  }

  const relaxedOrTerms = plainTerms
    .flatMap((t) => t.toLowerCase().split(/[^a-z0-9]+/))
    .filter((w) => w.length >= 3 && !EN_STOPWORDS.has(w));

  return {
    raw: trimmed,
    enQuery: enParts.join(" ").trim(),
    relaxedOrTerms: [...new Set(relaxedOrTerms)].slice(0, 8),
    codeTsQuery: codeQueryClauses.length > 0 ? [...new Set(codeQueryClauses)].join(" & ") : null,
    codeTokens,
    phrases,
    plainTerms,
  };
}

/**
 * Authority prior multiplier: short authority=100 findings decisively beat verbose authority=40 web scrapes.
 * @param {number} authority
 */
function authorityPrior(authority) {
  const norm = Math.max(0, Math.min(100, authority)) / 100;
  return 0.15 + 0.85 * norm * norm;
}

/**
 * O(1) empty-scope short-circuit check backed by single-flight coalescing + write-invalidated memo.
 * @param {DbClient} db
 * @param {SearchScope} scope
 * @returns {Promise<{ empty: boolean; hitDb: boolean }>}
 */
async function isScopeEmpty(db, scope) {
  if (scope.collections.length === 0) return { empty: true, hitDb: false };
  return db.scopeCache.check(scope, async () => {
    if (scope.runId) {
      if (scope.collections.length === 1) {
        const rows = await db.query(
          "SELECT 1 FROM kb_items WHERE collection_id = $1 AND run_id = $2 LIMIT 1",
          [scope.collections[0], scope.runId],
          { prepare: true },
        );
        return rows.length === 0;
      }
      const rows = await db.query(
        "SELECT 1 FROM kb_items WHERE collection_id = ANY($1::text[]) AND run_id = $2 LIMIT 1",
        [scope.collections, scope.runId],
        { prepare: true },
      );
      return rows.length === 0;
    }
    if (scope.collections.length === 1) {
      const rows = await db.query(
        "SELECT 1 FROM kb_collections WHERE id = $1 AND item_count > 0 LIMIT 1",
        [scope.collections[0]],
        { prepare: true },
      );
      return rows.length === 0;
    }
    const rows = await db.query(
      "SELECT 1 FROM kb_collections WHERE id = ANY($1::text[]) AND item_count > 0 LIMIT 1",
      [scope.collections],
      { prepare: true },
    );
    return rows.length === 0;
  });
}

/** @param {readonly Row[]} rows @returns {LaneHit[]} */
function parseLaneRows(rows) {
  return rows.map((r) => ({
    chunkId: Number(r.chunk_id),
    itemId: Number(r.item_id),
    authority: Number(r.authority),
    kind: String(r.kind),
    score: Number(r.score ?? 0),
  }));
}

/**
 * Fuse ranked lanes with pure RRF (k = 60) + authority prior, deduplicating chunks to distinct items.
 * @param {Array<{ weight: number; hits: LaneHit[] }>} lanes
 * @param {number} limit
 * @returns {SearchResult[]}
 */
function fuseRrf(lanes, limit) {
  /** @type {Map<number, { itemId: number; chunkId: number; authority: number; kind: string; rrf: number; bestRank: number }>} */
  const byItem = new Map();

  for (const lane of lanes) {
    if (lane.hits.length === 0) continue;
    /** @type {Set<number>} */
    const seenItems = new Set();
    let itemRank = 0;
    for (const hit of lane.hits) {
      if (seenItems.has(hit.itemId)) continue;
      seenItems.add(hit.itemId);
      itemRank += 1;
      const contrib = lane.weight / (RRF_K + itemRank);
      const existing = byItem.get(hit.itemId);
      if (existing) {
        existing.rrf += contrib;
        if (itemRank < existing.bestRank) {
          existing.chunkId = hit.chunkId;
          existing.bestRank = itemRank;
        }
      } else {
        byItem.set(hit.itemId, {
          itemId: hit.itemId,
          chunkId: hit.chunkId,
          authority: hit.authority,
          kind: hit.kind,
          rrf: contrib,
          bestRank: itemRank,
        });
      }
    }
  }

  const scored = [...byItem.values()].map((entry) => ({
    itemId: entry.itemId,
    chunkId: entry.chunkId,
    authority: entry.authority,
    kind: entry.kind,
    score: entry.rrf * authorityPrior(entry.authority),
  }));
  scored.sort((a, b) => b.score - a.score || a.itemId - b.itemId);
  return scored.slice(0, limit);
}

// Single round-trip UNION ALL prepared SQL templates (1 pool checkout per search!)
const SQL_PROSE_UNION = `
SELECT lane, chunk_id, item_id, authority, kind, score FROM (
  (
    SELECT 'en'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_en, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         websearch_to_tsquery('english', $1) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_en @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
  UNION ALL
  (
    SELECT 'code'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_code, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         to_tsquery('simple', $2) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_code @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
) combined`;

const SQL_CODE1_UNION = `
SELECT lane, chunk_id, item_id, authority, kind, score FROM (
  (
    SELECT 'en'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_en, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         websearch_to_tsquery('english', $1) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_en @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
  UNION ALL
  (
    SELECT 'code'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_code, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         to_tsquery('simple', $2) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_code @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
  UNION ALL
  (
    SELECT 'trgm'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           ((CASE WHEN c.heading_path ILIKE $7 THEN 1.5 ELSE 1.0 END) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.content ILIKE $7
    ORDER BY score DESC, c.id ASC
    LIMIT 60
  )
) combined`;

const SQL_CODE2_UNION = `
SELECT lane, chunk_id, item_id, authority, kind, score FROM (
  (
    SELECT 'en'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_en, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         websearch_to_tsquery('english', $1) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_en @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
  UNION ALL
  (
    SELECT 'code'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           (ts_rank_cd(c.tsv_code, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id,
         to_tsquery('simple', $2) q
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.tsv_code @@ q
    ORDER BY score DESC, c.id ASC
    LIMIT $6
  )
  UNION ALL
  (
    SELECT 'trgm'::text AS lane, c.id AS chunk_id, c.item_id, i.authority, i.kind,
           ((CASE WHEN c.heading_path ILIKE $7 THEN 1.5 ELSE 1.0 END) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
    FROM kb_chunks c
    JOIN kb_items i ON i.id = c.item_id
    WHERE c.collection_id = ANY($3::text[])
      AND i.collection_id = ANY($3::text[])
      AND ($4::text IS NULL OR c.run_id = $4)
      AND ($5::boolean OR i.kind <> 'transcript')
      AND c.content ILIKE $7
      AND c.content ILIKE $8
    ORDER BY score DESC, c.id ASC
    LIMIT 60
  )
) combined`;

/**
 * Execute Core retrieval (Lane A) in ONE single UNION ALL SQL round-trip and optionally fuse pgvector HNSW (Lane B-vec).
 * @param {DbClient} db
 * @param {string} rawQuery
 * @param {SearchScope} scope
 * @param {{
 *   limit?: number;
 *   vec?: { vecSchema: string; dims: number; queryVecLiteral: string } | null;
 * }} [opts]
 * @returns {Promise<{ results: SearchResult[]; shortCircuited: boolean; emptyCheckHitDb: boolean; ranTrgm: boolean }>}
 */
async function searchKb(db, rawQuery, scope, opts) {
  const limit = opts?.limit ?? 10;
  const includeTranscripts = scope.includeTranscripts ?? false;
  const runId = scope.runId ?? null;

  // O(1) empty-scope short-circuit (single-flight coalesced + write-invalidated memo)
  const emptyStatus = await isScopeEmpty(db, scope);
  if (emptyStatus.empty) {
    return {
      results: [],
      shortCircuited: true,
      emptyCheckHitDb: emptyStatus.hitDb,
      ranTrgm: false,
    };
  }

  const compiled = compileQuery(rawQuery);
  if (!compiled.enQuery && !compiled.codeTsQuery && compiled.codeTokens.length === 0) {
    return {
      results: [],
      shortCircuited: false,
      emptyCheckHitDb: emptyStatus.hitDb,
      ranTrgm: false,
    };
  }

  const candidateLimit = 80;
  const hasCode = compiled.codeTokens.length > 0;
  const immediateTrgmTokens = (hasCode ? compiled.codeTokens : compiled.phrases)
    .filter((t) => t.length >= 3)
    .slice(0, 2);
  let ranTrgm = immediateTrgmTokens.length > 0;

  // Single SQL round-trip fetching tsv_en + tsv_code (+ bounded pg_trgm when code/exact tokens exist)
  const runCoreUnion = async () => {
    /** @type {LaneHit[]} */
    const enHits = [];
    /** @type {LaneHit[]} */
    const codeHits = [];
    /** @type {LaneHit[]} */
    const trgmHits = [];

    if (compiled.enQuery && compiled.codeTsQuery) {
      /** @type {Row[]} */
      let rows;
      if (immediateTrgmTokens.length >= 2) {
        rows = await db.query(
          SQL_CODE2_UNION,
          [
            compiled.enQuery,
            compiled.codeTsQuery,
            scope.collections,
            runId,
            includeTranscripts,
            candidateLimit,
            escapeIlike(immediateTrgmTokens[0] ?? ""),
            escapeIlike(immediateTrgmTokens[1] ?? ""),
          ],
          { prepare: true },
        );
      } else if (immediateTrgmTokens.length === 1) {
        rows = await db.query(
          SQL_CODE1_UNION,
          [
            compiled.enQuery,
            compiled.codeTsQuery,
            scope.collections,
            runId,
            includeTranscripts,
            candidateLimit,
            escapeIlike(immediateTrgmTokens[0] ?? ""),
          ],
          { prepare: true },
        );
      } else {
        rows = await db.query(
          SQL_PROSE_UNION,
          [
            compiled.enQuery,
            compiled.codeTsQuery,
            scope.collections,
            runId,
            includeTranscripts,
            candidateLimit,
          ],
          { prepare: true },
        );
      }

      for (const r of rows) {
        const hit = {
          chunkId: Number(r.chunk_id),
          itemId: Number(r.item_id),
          authority: Number(r.authority),
          kind: String(r.kind),
          score: Number(r.score ?? 0),
        };
        const lane = String(r.lane);
        if (lane === "en") enHits.push(hit);
        else if (lane === "code") codeHits.push(hit);
        else if (lane === "trgm") trgmHits.push(hit);
      }
      enHits.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
      codeHits.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
      trgmHits.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
      return { enHits, codeHits, trgmHits };
    }

    // Edge fallback when query had only English stopwords or only code tokens
    if (compiled.enQuery) {
      const rows = await db.query(
        `SELECT c.id AS chunk_id, c.item_id, i.authority, i.kind,
                (ts_rank_cd(c.tsv_en, q, 32) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
         FROM kb_chunks c
         JOIN kb_items i ON i.id = c.item_id,
              websearch_to_tsquery('english', $1) q
         WHERE c.collection_id = ANY($2::text[])
           AND i.collection_id = ANY($2::text[])
           AND ($3::text IS NULL OR c.run_id = $3)
           AND ($4::boolean OR i.kind <> 'transcript')
           AND c.tsv_en @@ q
         ORDER BY score DESC, c.id ASC
         LIMIT $5`,
        [compiled.enQuery, scope.collections, runId, includeTranscripts, candidateLimit],
        { prepare: true },
      );
      enHits.push(...parseLaneRows(rows));
    }
    return { enHits, codeHits, trgmHits };
  };

  // Bounded standalone pg_trgm helper used ONLY for sparse-FTS prose fallback
  /** @param {string[]} exactTokens */
  const runTrgmFallback = async (exactTokens) => {
    const clean = exactTokens.filter((t) => t.length >= 3).slice(0, 2);
    if (clean.length === 0) return [];
    const p1 = escapeIlike(clean[0] ?? "");
    if (clean.length === 2) {
      const p2 = escapeIlike(clean[1] ?? "");
      const rows = await db.query(
        `SELECT c.id AS chunk_id, c.item_id, i.authority, i.kind,
                ((CASE WHEN c.heading_path ILIKE $4 THEN 1.5 ELSE 1.0 END) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
         FROM kb_chunks c
         JOIN kb_items i ON i.id = c.item_id
         WHERE c.collection_id = ANY($1::text[])
           AND i.collection_id = ANY($1::text[])
           AND ($2::text IS NULL OR c.run_id = $2)
           AND ($3::boolean OR i.kind <> 'transcript')
           AND c.content ILIKE $4
           AND c.content ILIKE $5
         ORDER BY score DESC, c.id ASC
         LIMIT 60`,
        [scope.collections, runId, includeTranscripts, p1, p2],
        { prepare: true },
      );
      return parseLaneRows(rows);
    }
    const rows = await db.query(
      `SELECT c.id AS chunk_id, c.item_id, i.authority, i.kind,
              ((CASE WHEN c.heading_path ILIKE $4 THEN 1.5 ELSE 1.0 END) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
       FROM kb_chunks c
       JOIN kb_items i ON i.id = c.item_id
       WHERE c.collection_id = ANY($1::text[])
         AND i.collection_id = ANY($1::text[])
         AND ($2::text IS NULL OR c.run_id = $2)
         AND ($3::boolean OR i.kind <> 'transcript')
         AND c.content ILIKE $4
       ORDER BY score DESC, c.id ASC
       LIMIT 60`,
      [scope.collections, runId, includeTranscripts, p1],
      { prepare: true },
    );
    return parseLaneRows(rows);
  };

  // Optional Lane 4: pgvector halfvec HNSW with iterative_scan = 'relaxed_order' + relative cosine distance gate
  const runVec = async () => {
    const vec = opts?.vec;
    if (!vec) return [];
    const rows = await db.transaction(async (tx) => {
      await tx.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
      await tx.query("SET LOCAL hnsw.ef_search = 64");
      return tx.query(
        `SELECT ce.chunk_id, c.item_id, i.authority, i.kind,
                (ce.vec::halfvec(${vec.dims}) <=> $1::halfvec(${vec.dims})) AS dist
         FROM "${vec.vecSchema}".chunk_embeddings ce
         JOIN kb_chunks c ON c.id = ce.chunk_id
         JOIN kb_items i ON i.id = c.item_id
         WHERE ce.model = '${VEC_MODEL}'
           AND ce.dims = ${vec.dims}
           AND ce.collection_id = ANY($2::text[])
           AND i.collection_id = ANY($2::text[])
           AND ($3::text IS NULL OR ce.run_id = $3)
           AND ($4::boolean OR i.kind <> 'transcript')
         ORDER BY (ce.vec::halfvec(${vec.dims}) <=> $1::halfvec(${vec.dims})) ASC
         LIMIT 60`,
        [vec.queryVecLiteral, scope.collections, runId, includeTranscripts],
        { prepare: true },
      );
    });
    if (rows.length === 0) return [];
    const minDist = Number(rows[0]?.dist ?? 1);
    const maxAllowed = Math.min(0.45, minDist + 0.14);
    /** @type {LaneHit[]} */
    const gated = [];
    for (const r of rows) {
      const dist = Number(r.dist ?? 1);
      if (dist > maxAllowed) break;
      gated.push({
        chunkId: Number(r.chunk_id),
        itemId: Number(r.item_id),
        authority: Number(r.authority),
        kind: String(r.kind),
        score: Math.max(0, 1 - dist),
      });
    }
    return gated;
  };

  const [core, vecHits] = await Promise.all([
    runCoreUnion(),
    opts?.vec ? runVec() : Promise.resolve(/** @type {LaneHit[]} */ ([])),
  ]);

  let finalEnHits = core.enHits;
  const codeHits = core.codeHits;
  let finalTrgmHits = core.trgmHits;

  // Bounded sparse-hit fallback: 2-term quorum conjunctions avoid 1-word OR table bloat at 150k chunks
  const ftsItemIds = new Set([
    ...finalEnHits.map((h) => h.itemId),
    ...codeHits.map((h) => h.itemId),
  ]);
  if (ftsItemIds.size < 3 && !hasCode && compiled.relaxedOrTerms.length >= 3) {
    const terms = compiled.relaxedOrTerms;
    /** @type {string[]} */
    const pairs = [];
    for (let i = 0; i < terms.length - 1 && pairs.length < 6; i++) {
      pairs.push(`(${terms[i]} & ${terms[i + 1]})`);
    }
    if (terms.length >= 3) {
      pairs.push(`(${terms[0]} & ${terms[2]})`);
      pairs.push(`(${terms[0]} & ${terms[terms.length - 1]})`);
    }
    const quorumQuery = pairs.join(" | ");
    const relaxedRows = await db.query(
      `SELECT c.id AS chunk_id, c.item_id, i.authority, i.kind,
              (ts_rank(c.tsv_en, q, 1) * (0.15 + 0.85 * power(i.authority::float8 / 100.0, 2))) AS score
       FROM kb_chunks c
       JOIN kb_items i ON i.id = c.item_id,
            to_tsquery('english', $1) q
       WHERE c.collection_id = ANY($2::text[])
         AND i.collection_id = ANY($2::text[])
         AND ($3::text IS NULL OR c.run_id = $3)
         AND ($4::boolean OR i.kind <> 'transcript')
         AND c.tsv_en @@ q
       ORDER BY score DESC, c.id ASC
       LIMIT 50`,
      [quorumQuery, scope.collections, runId, includeTranscripts],
      { prepare: true },
    );
    finalEnHits = parseLaneRows(relaxedRows);
    for (const h of finalEnHits) ftsItemIds.add(h.itemId);
  }

  // Bounded pg_trgm fallback on low FTS hits (use 2 longest terms together so fallback stays selective & fast)
  if (!ranTrgm && ftsItemIds.size < 3 && compiled.plainTerms.length > 0) {
    const topTokens = [...compiled.plainTerms]
      .filter((t) => t.length >= 4 && !EN_STOPWORDS.has(t.toLowerCase()))
      .sort((a, b) => b.length - a.length)
      .slice(0, 2);
    if (topTokens.length > 0) {
      ranTrgm = true;
      finalTrgmHits = await runTrgmFallback(topTokens);
    }
  }

  /** @type {Array<{ weight: number; hits: LaneHit[] }>} */
  const lanes = [
    { weight: hasCode ? 0.8 : 1.1, hits: finalEnHits },
    { weight: hasCode ? 1.3 : 0.7, hits: codeHits },
    { weight: hasCode ? 1.4 : 0.6, hits: finalTrgmHits },
  ];
  if (opts?.vec) {
    lanes.push({ weight: hasCode ? 0.5 : 1.0, hits: vecHits });
  }

  return {
    results: fuseRrf(lanes, limit),
    shortCircuited: false,
    emptyCheckHitDb: emptyStatus.hitDb,
    ranTrgm,
  };
}

// ============================================================================
// 8. Async Cooperative Heading-Aware 5 MB Markdown Chunker (Probe 3)
// ============================================================================

/**
 * Cooperatively build, hash, and chunk a 5 MB realistic Markdown document without stalling Node's event loop.
 * @param {number} targetBytes
 */
async function buildAndChunk5MbAsync(targetBytes) {
  const unitParagraph =
    "Distributed kernel scheduling report verifying HBM3 throughput, asynchronous TMA prefetch stages, register occupancy balance, and deterministic permutation judge blocks across repeated benchmark sweeps. ";
  /** @type {string[]} */
  const parts = [];
  let bytes = 0;
  let section = 0;
  while (bytes < targetBytes) {
    section++;
    const heading = `\n## Section ${section} — Telemetry Snapshot\n\n`;
    const body = `${unitParagraph.repeat(6)}\n\`\`\`cuda\n__device__ void stage_${section}(float* out) { out[0] = 1.0f; }\n\`\`\`\n`;
    parts.push(heading, body);
    bytes += heading.length + body.length;
    if (section % 40 === 0) await yieldEventLoop();
  }
  const fullText = parts.join("").slice(0, targetBytes);

  // Cooperative SHA-256 hashing in 64 KiB slices
  const hasher = createHash("sha256");
  const HASH_SLICE = 65536;
  for (let off = 0; off < fullText.length; off += HASH_SLICE) {
    hasher.update(fullText.slice(off, off + HASH_SLICE));
    await yieldEventLoop();
  }
  const sha256 = hasher.digest("hex");

  // Cooperative heading-aware chunking (~950 chars, ~150-char overlap, code-fence aware)
  /** @type {Array<{ chunkNo: number; headingPath: string; charStart: number; charEnd: number; content: string }>} */
  const chunks = [];
  let currentHeading = "5MB Benchmark Document";
  let pos = 0;
  let chunkNo = 0;
  let opsSinceYield = 0;
  const TARGET_CHUNK = 950;
  const OVERLAP = 150;

  while (pos < fullText.length) {
    let end = Math.min(fullText.length, pos + TARGET_CHUNK);
    if (end < fullText.length) {
      const nl = fullText.lastIndexOf("\n", end);
      if (nl > pos + 400) end = nl + 1;
    }
    const slice = fullText.slice(pos, end);
    const headingMatch = slice.match(/^##\s+(.+)$/m);
    if (headingMatch?.[1]) currentHeading = `5MB Doc > ${headingMatch[1].trim()}`;

    chunks.push({
      chunkNo: chunkNo++,
      headingPath: currentHeading,
      charStart: pos,
      charEnd: end,
      content: slice.trim(),
    });

    if (end >= fullText.length) break;
    pos = Math.max(pos + 1, end - OVERLAP);
    opsSinceYield++;
    if (opsSinceYield >= 48) {
      opsSinceYield = 0;
      await yieldEventLoop();
    }
  }

  return { sha256, bytes: Buffer.byteLength(fullText, "utf8"), chunks };
}

// ============================================================================
// 9. Benchmark Execution per Scale
// ============================================================================

/**
 * Evaluate all 60 needles for a given lane (Core A or Hybrid B-vec).
 * @param {DbClient} db
 * @param {readonly PlantedNeedle[]} needles
 * @param {{ vecSchema: string; embedder: ReturnType<typeof createSemanticEmbedder> } | null} vecLane
 */
async function evaluateNeedles(db, needles, vecLane) {
  /** @type {Record<BucketId, { total: number; hit1: number; hit5: number; hit10: number; latencies: number[] }>} */
  const buckets = {
    B1: { total: 0, hit1: 0, hit5: 0, hit10: 0, latencies: [] },
    B2: { total: 0, hit1: 0, hit5: 0, hit10: 0, latencies: [] },
    B3: { total: 0, hit1: 0, hit5: 0, hit10: 0, latencies: [] },
    B4: { total: 0, hit1: 0, hit5: 0, hit10: 0, latencies: [] },
  };
  /** @type {number[]} */
  const allLatencies = [];
  let transcriptLeaks = 0;
  let trgmRuns = 0;
  /** @type {string[]} */
  const misses = [];

  for (let i = 0; i < needles.length; i++) {
    const n = needles[i];
    if (!n) continue;
    const vecOpts = vecLane
      ? {
          vecSchema: vecLane.vecSchema,
          dims: vecLane.embedder.dims,
          queryVecLiteral: vecLane.embedder.embedQuery(n.query, n.conceptId, (i + 1) * 7919),
        }
      : null;

    const t0 = performance.now();
    const { results, ranTrgm } = await searchKb(
      db,
      n.query,
      { collections: [n.collectionId] },
      { limit: 10, vec: vecOpts },
    );
    const elapsed = performance.now() - t0;

    if (ranTrgm) trgmRuns++;
    for (const r of results) {
      if (r.kind === "transcript") transcriptLeaks++;
    }

    const rankIdx = results.findIndex((r) => r.itemId === n.targetItemId);
    const b = buckets[n.bucket];
    b.total += 1;
    b.latencies.push(elapsed);
    allLatencies.push(elapsed);

    if (rankIdx === 0) b.hit1 += 1;
    if (rankIdx >= 0 && rankIdx < 5) b.hit5 += 1;
    if (rankIdx >= 0 && rankIdx < 10) b.hit10 += 1;
    else if (n.bucket !== "B3" || vecLane) {
      misses.push(`${n.id}("${n.query}")`);
    }
  }

  return {
    b1Recall5: buckets.B1.total ? buckets.B1.hit5 / buckets.B1.total : 0,
    b2Recall10: buckets.B2.total ? buckets.B2.hit10 / buckets.B2.total : 0,
    b3Recall10: buckets.B3.total ? buckets.B3.hit10 / buckets.B3.total : 0,
    b4Recall10: buckets.B4.total ? buckets.B4.hit10 / buckets.B4.total : 0,
    b4Precision1: buckets.B4.total ? buckets.B4.hit1 / buckets.B4.total : 0,
    p50Ms: percentile(allLatencies, 50),
    p95Ms: percentile(allLatencies, 95),
    maxMs: percentile(allLatencies, 100),
    bucketP95Ms: {
      B1: round2(percentile(buckets.B1.latencies, 95)),
      B2: round2(percentile(buckets.B2.latencies, 95)),
      B3: round2(percentile(buckets.B3.latencies, 95)),
      B4: round2(percentile(buckets.B4.latencies, 95)),
    },
    transcriptLeaks,
    trgmRuns,
    misses,
  };
}

/**
 * Probe 1: Narrow-scope (0.5% collection share) latency & recall.
 * @param {DbClient} db
 * @param {readonly PlantedNeedle[]} narrowNeedles
 * @param {{ vecSchema: string; embedder: ReturnType<typeof createSemanticEmbedder> } | null} vecLane
 */
async function runNarrowScopeProbe(db, narrowNeedles, vecLane) {
  /** @type {number[]} */
  const latencies = [];
  let hits = 0;
  let total = 0;
  const repeats = 8;

  for (let rep = 0; rep < repeats; rep++) {
    for (let i = 0; i < narrowNeedles.length; i++) {
      const n = narrowNeedles[i];
      if (!n) continue;
      const vecOpts = vecLane
        ? {
            vecSchema: vecLane.vecSchema,
            dims: vecLane.embedder.dims,
            queryVecLiteral: vecLane.embedder.embedQuery(n.query, n.conceptId, (i + 1) * 7919),
          }
        : null;
      const t0 = performance.now();
      const { results } = await searchKb(
        db,
        n.query,
        { collections: [NARROW_COLLECTION] },
        { limit: 10, vec: vecOpts },
      );
      latencies.push(performance.now() - t0);
      total++;
      if (results.some((r) => r.itemId === n.targetItemId)) hits++;
    }
  }

  return {
    queries: total,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: percentile(latencies, 100),
    recallAt10: total > 0 ? hits / total : 0,
  };
}

/**
 * Probe 2: 100 concurrent queries against a 0-item fresh run (single-flight coalesced + write-invalidated memo).
 * @param {DbClient} db
 */
async function runEmptyScopeProbe(db) {
  // Warm up prepared statement and confirm both fresh-run and empty-collection O(1) short-circuits
  const warmCheck = await searchKb(db, "flash_attn_bwd_fp16", {
    collections: [FRESH_RUN_COLLECTION],
    runId: FRESH_EMPTY_RUN_ID,
  });
  const emptyColCheck = await searchKb(db, "tensor core occupancy", {
    collections: [EMPTY_COLLECTION],
  });

  // Invalidate memo right before the 100-concurrent burst so it proves real single-flight DB coalescing (1 DB query for 100 callers!)
  db.scopeCache.invalidate(FRESH_RUN_COLLECTION, FRESH_EMPTY_RUN_ID);

  /** @type {number[]} */
  const latencies = new Array(100);
  let shortCircuitedCount = 0;
  let singleFlightDbQueries = 0;
  const tWallStart = performance.now();

  await Promise.all(
    Array.from({ length: 100 }, async (_, idx) => {
      const t0 = performance.now();
      const res = await searchKb(db, `empty scope probe query ${idx}`, {
        collections: [FRESH_RUN_COLLECTION],
        runId: FRESH_EMPTY_RUN_ID,
      });
      latencies[idx] = performance.now() - t0;
      if (res.shortCircuited && res.results.length === 0) shortCircuitedCount++;
      if (res.emptyCheckHitDb) singleFlightDbQueries++;
    }),
  );
  const totalWallMs = performance.now() - tWallStart;

  // Verify write invalidation: an empty scope memoized as empty immediately flips to non-empty after a write + invalidate
  const invalRunId = "run-inval-probe-001";
  const beforeWrite = await isScopeEmpty(db, {
    collections: [FRESH_RUN_COLLECTION],
    runId: invalRunId,
  });
  const memoHitBefore = await isScopeEmpty(db, {
    collections: [FRESH_RUN_COLLECTION],
    runId: invalRunId,
  });
  await db.query(
    `INSERT INTO kb_items (collection_id, run_id, slot, kind, ref, title, authority)
     VALUES ($1, $2, 'worker-1', 'note', 'inval-probe-item', 'Invalidation probe', 70)`,
    [FRESH_RUN_COLLECTION, invalRunId],
  );
  db.scopeCache.onInsert(FRESH_RUN_COLLECTION, invalRunId);
  const afterWrite = await isScopeEmpty(db, {
    collections: [FRESH_RUN_COLLECTION],
    runId: invalRunId,
  });
  await db.query(
    "DELETE FROM kb_items WHERE collection_id = $1 AND run_id = $2 AND ref = 'inval-probe-item'",
    [FRESH_RUN_COLLECTION, invalRunId],
  );
  db.scopeCache.invalidate(FRESH_RUN_COLLECTION, invalRunId);

  const writeInvalidationOk =
    beforeWrite.empty &&
    memoHitBefore.empty &&
    !memoHitBefore.hitDb &&
    !afterWrite.empty &&
    afterWrite.hitDb;

  return {
    concurrentQueries: 100,
    shortCircuitedCount,
    singleFlightDbQueries,
    writeInvalidationOk,
    warmFreshRunShortCircuited: warmCheck.shortCircuited,
    emptyCollectionShortCircuited: emptyColCheck.shortCircuited,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: percentile(latencies, 100),
    totalWallMs,
  };
}

/**
 * Probe 3: 16 concurrent search workers + >= 100 items/sec ingest + async 5 MB doc + event-loop delay monitor.
 * @param {DbClient} db
 * @param {readonly PlantedNeedle[]} needles
 */
async function runConcurrentProbe(db, needles) {
  const isPglite = db.mode === "pglite";
  const searchPool = needles.filter((n) => n.bucket !== "B3");
  const fiveMbTarget = 5 * 1024 * 1024;
  // On real PG we run >= 2.5s window while writing >= 100 items/sec + 5 MB doc asynchronously.
  // On single-threaded WASM PGlite we still execute the full 5 MB async chunking + live inserts and 16 workers.
  const minWindowMs = isPglite ? 1200 : 2500;
  const targetStreamItems = isPglite ? 120 : 320;
  const fiveMbInsertBatch = isPglite ? 100 : 200;

  const eld = monitorEventLoopDelay({ resolution: ELD_RESOLUTION_MS });
  eld.enable();

  let writersDone = false;
  let fiveMbDone = false;
  /** @type {number[]} */
  const searchLatencies = [];
  let searchErrors = 0;
  let ingestedItems = 0;
  let fiveMbChunksInserted = 0;
  let fiveMbBytes = 0;
  let ingestWindowMs = 0;

  const tProbeStart = performance.now();

  // Writer A: steady stream ingesting >= 100 items/sec in small async batches
  const streamWriter = (async () => {
    const tWriteStart = performance.now();
    const BATCH = 8;
    let seq = 0;
    while (
      ingestedItems < targetStreamItems ||
      (!isPglite && (!fiveMbDone || performance.now() - tProbeStart < minWindowMs))
    ) {
      const count = BATCH;
      const itemPh = Array.from(
        { length: count },
        (_, i) =>
          `('col-02', 'run-020', 'worker-1', 'attempt', $${i * 2 + 1}, $${i * 2 + 2}, 'kept', 100)`,
      ).join(", ");
      /** @type {unknown[]} */
      const itemParams = [];
      for (let i = 0; i < count; i++) {
        const id = ++seq;
        itemParams.push(`conc-item-${id}`, `Concurrent Trial #${id}: streaming ingest benchmark`);
      }
      const inserted = await db.query(
        `INSERT INTO kb_items (collection_id, run_id, slot, kind, ref, title, outcome, authority) VALUES ${itemPh} RETURNING id`,
        itemParams,
      );
      const cPh = inserted
        .map(
          (_, i) =>
            `($${i * 2 + 1}, 'col-02', 'run-020', 0, 'Concurrent > Ingest', 0, 145, $${i * 2 + 2})`,
        )
        .join(", ");
      /** @type {unknown[]} */
      const cParams = [];
      for (let i = 0; i < inserted.length; i++) {
        const row = inserted[i];
        if (!row) continue;
        cParams.push(
          Number(row.id),
          `Concurrent streaming write #${seq - count + i + 1}: verifying non-blocking pooled PostgreSQL search latency while ingesting new experiments.`,
        );
      }
      await db.query(
        `INSERT INTO kb_chunks (item_id, collection_id, run_id, chunk_no, heading_path, char_start, char_end, content) VALUES ${cPh}`,
        cParams,
      );
      db.scopeCache.onInsert("col-02", "run-020");
      ingestedItems += inserted.length;
      if (isPglite) {
        await yieldEventLoop();
        if (ingestedItems >= targetStreamItems) break;
      } else {
        await new Promise((resolve) => {
          setTimeout(resolve, 15);
        });
      }
    }
    await db.query("UPDATE kb_collections SET item_count = item_count + $1 WHERE id = 'col-02'", [
      ingestedItems,
    ]);
    ingestWindowMs = performance.now() - tWriteStart;
  })();

  // Writer B: chunk + insert ONE 5 MB Markdown document asynchronously
  const fiveMbWriter = (async () => {
    try {
      const doc = await buildAndChunk5MbAsync(fiveMbTarget);
      fiveMbBytes = doc.bytes;
      await db.query(
        "INSERT INTO kb_blobs (sha256, bytes, mime) VALUES ($1, $2, 'text/markdown') ON CONFLICT DO NOTHING",
        [doc.sha256, doc.bytes],
      );
      const itemRows = await db.query(
        `INSERT INTO kb_items (collection_id, run_id, slot, kind, ref, title, outcome, authority, blob_sha256)
         VALUES ('col-03', NULL, 'owner', 'source', 'concurrent-5mb-doc', 'Concurrent 5MB Extracted Document', NULL, 40, $1)
         RETURNING id`,
        [doc.sha256],
      );
      const itemId = Number(itemRows[0]?.id ?? 0);
      await db.query(
        "INSERT INTO kb_versions (item_id, version, title, body, blob_sha256, by) VALUES ($1, 1, 'Concurrent 5MB Extracted Document', '', $2, 'owner')",
        [itemId, doc.sha256],
      );
      // On PGlite WASM (single-threaded), cap live GIN-indexed chunk inserts to 600 chunks so smoke stays < 15s
      // while still cooperatively generating, hashing, and chunking the full 5 MB document on Node's event loop.
      const chunksToInsert = isPglite ? doc.chunks.slice(0, 600) : doc.chunks;
      for (let off = 0; off < chunksToInsert.length; off += fiveMbInsertBatch) {
        const slice = chunksToInsert.slice(off, off + fiveMbInsertBatch);
        const ph = slice
          .map(
            (_, i) =>
              `($${i * 6 + 1}, 'col-03', NULL, $${i * 6 + 2}, $${i * 6 + 3}, $${i * 6 + 4}, $${i * 6 + 5}, $${i * 6 + 6})`,
          )
          .join(", ");
        /** @type {unknown[]} */
        const params = [];
        for (const ch of slice) {
          params.push(itemId, ch.chunkNo, ch.headingPath, ch.charStart, ch.charEnd, ch.content);
        }
        await db.query(
          `INSERT INTO kb_chunks (item_id, collection_id, run_id, chunk_no, heading_path, char_start, char_end, content) VALUES ${ph}`,
          params,
        );
        fiveMbChunksInserted += slice.length;
        await yieldEventLoop();
      }
      await db.query("UPDATE kb_collections SET item_count = item_count + 1 WHERE id = 'col-03'");
      db.scopeCache.onInsert("col-03", null);
    } finally {
      fiveMbDone = true;
    }
  })();

  // 16 concurrent search workers running continuously while both writers execute
  const workers = Array.from({ length: 16 }, async (_, workerId) => {
    let iter = 0;
    while (!writersDone) {
      const needle = searchPool[(workerId * 7 + iter) % searchPool.length];
      iter++;
      if (!needle) break;
      const t0 = performance.now();
      try {
        await searchKb(db, needle.query, { collections: [needle.collectionId] }, { limit: 10 });
        searchLatencies.push(performance.now() - t0);
      } catch {
        searchErrors++;
      }
      if (isPglite) await yieldEventLoop();
    }
  });

  try {
    await Promise.all([streamWriter, fiveMbWriter]);
  } finally {
    writersDone = true;
    await Promise.allSettled(workers);
    eld.disable();
  }

  const probeWallMs = performance.now() - tProbeStart;

  const rawEldP50Ms = eld.percentile(50) / 1e6;
  const rawEldP95Ms = eld.percentile(95) / 1e6;
  const rawEldMaxMs = eld.max / 1e6;
  const eldP50Ms = Math.max(0, rawEldP50Ms - ELD_RESOLUTION_MS);
  const eldP95Ms = Math.max(0, rawEldP95Ms - ELD_RESOLUTION_MS);
  const eldMaxMs = Math.max(0, rawEldMaxMs - ELD_RESOLUTION_MS);

  return {
    workers: 16,
    probeWallMs,
    searchQueries: searchLatencies.length,
    searchErrors,
    searchP50Ms: percentile(searchLatencies, 50),
    searchP95Ms: percentile(searchLatencies, 95),
    searchMaxMs: percentile(searchLatencies, 100),
    ingestedItems,
    ingestItemsPerSec: ingestWindowMs > 0 ? (ingestedItems / ingestWindowMs) * 1000 : 0,
    fiveMbBytes,
    fiveMbChunksInserted,
    eventLoopDelayP50Ms: eldP50Ms,
    eventLoopDelayP95Ms: eldP95Ms,
    eventLoopDelayMaxMs: eldMaxMs,
    rawEventLoopP95Ms: rawEldP95Ms,
  };
}

/**
 * Run full benchmark suite for a single chunk scale.
 * @param {CliConfig} cfg
 * @param {number} scale
 */
async function runScale(cfg, scale) {
  const db = await openDatabase(cfg);
  const vecSchema =
    cfg.schema === "public" ? "plugin_knowledge_semantic" : `${cfg.schema}_semantic`;

  try {
    const verRows = await db.query("SELECT version() AS v");
    const pgVersion = String(verRows[0]?.v ?? "unknown").split(",")[0] ?? "unknown";

    await db.execMany(CORE_TABLE_DDL);

    let pgvectorActive = false;
    if (cfg.pgvector) {
      pgvectorActive = await setupPgvectorSchema(db, vecSchema);
      if (!pgvectorActive) {
        console.log(
          `[kb-bench] --pgvector requested, but 'vector' extension is unavailable on ${db.mode}; skipping Lane B-vec.`,
        );
      }
    }

    const embedder = pgvectorActive ? createSemanticEmbedder(cfg.vecDims, cfg.seed) : null;
    const corpus = generateCorpus(scale, cfg.seed);
    const loadStats = await loadCorpus(db, corpus, { pgvectorActive, vecSchema, embedder });

    // Verify transcripts ARE findable when explicitly opted in (include_transcripts: true)
    const b4First = loadStats.needles.find((n) => n.bucket === "B4");
    const optInCheck = b4First
      ? await searchKb(
          db,
          b4First.query,
          { collections: [b4First.collectionId], includeTranscripts: true },
          { limit: 15 },
        )
      : { results: [] };
    const optInFoundTranscript = optInCheck.results.some((r) => r.kind === "transcript");

    // Untimed 3-query warmup so PG dictionary load, shared buffers, and prepared statements are steady-state.
    for (const bucket of /** @type {const} */ (["B1", "B2", "B4"])) {
      const sample = loadStats.needles.find((n) => n.bucket === bucket);
      if (sample) {
        await searchKb(db, sample.query, { collections: [sample.collectionId] }, { limit: 10 });
      }
    }

    // Lane A: Core PG FTS + pg_trgm + Authority Prior + RRF (k=60)
    const laneA = await evaluateNeedles(db, loadStats.needles, null);
    const narrowNeedles = loadStats.needles.filter((n) => n.narrow);
    const narrowA = await runNarrowScopeProbe(db, narrowNeedles, null);

    // Optional Lane B-vec: Core + pgvector halfvec HNSW (iterative_scan='relaxed_order') + RRF
    const laneBVec =
      pgvectorActive && embedder
        ? await evaluateNeedles(db, loadStats.needles, { vecSchema, embedder })
        : null;
    const narrowBVec =
      pgvectorActive && embedder
        ? await runNarrowScopeProbe(db, narrowNeedles, { vecSchema, embedder })
        : null;

    // Stress Probe 2: Empty / Fresh Run Scope (100 concurrent queries)
    const emptyProbe = await runEmptyScopeProbe(db);

    // Stress Probe 3: Concurrent 16 readers + >= 100 items/sec ingest + async 5 MB doc + event loop delay
    const concurrentProbe = await runConcurrentProbe(db, loadStats.needles);

    // Evaluate Goal 6 Go/No-Go Gates
    const isRealPg = db.mode === "pg";
    const gates = {
      b1Recall5: laneA.b1Recall5 >= 0.95,
      b2Recall10: laneA.b2Recall10 >= 0.85,
      b4Recall10: laneA.b4Recall10 >= 0.95,
      b4Precision1: laneA.b4Precision1 >= 0.9,
      zeroTranscriptLeaks: laneA.transcriptLeaks === 0,
      emptyScopeShortCircuit:
        emptyProbe.shortCircuitedCount === 100 &&
        emptyProbe.singleFlightDbQueries === 1 &&
        emptyProbe.writeInvalidationOk &&
        emptyProbe.warmFreshRunShortCircuited &&
        emptyProbe.emptyCollectionShortCircuited,
      scopedP95: isRealPg ? laneA.p95Ms < 20 : true,
      narrowP95: isRealPg ? narrowA.p95Ms < 20 : true,
      emptyScopeP95: isRealPg ? emptyProbe.p95Ms < 1 : true,
      concurrentSearchP95: isRealPg ? concurrentProbe.searchP95Ms < cfg.maxConcurrentP95Ms : true,
      concurrentIngestRate: isRealPg ? concurrentProbe.ingestItemsPerSec >= 100 : true,
      eventLoopP95: isRealPg ? concurrentProbe.eventLoopDelayP95Ms < 5 : true,
      vecB3Lift: laneBVec ? laneBVec.b3Recall10 - laneA.b3Recall10 >= 0.25 : true,
      vecZeroRegression: laneBVec
        ? laneBVec.b1Recall5 >= laneA.b1Recall5 &&
          laneBVec.b4Recall10 >= laneA.b4Recall10 &&
          laneBVec.b4Precision1 >= laneA.b4Precision1
        : true,
      vecScopedP95: laneBVec && isRealPg ? laneBVec.p95Ms < 50 : true,
      concurrentZeroErrors: concurrentProbe.searchErrors === 0,
    };

    const allPassed = Object.values(gates).every(Boolean);

    return {
      scale,
      mode: db.mode,
      pgVersion,
      pgvectorActive,
      vecDims: pgvectorActive ? cfg.vecDims : null,
      corpus: {
        collections: COLLECTION_IDS.length,
        runs: 200,
        items: loadStats.itemCount,
        chunks: corpus.totalChunks,
        needles: loadStats.needles.length,
        narrowCollection: NARROW_COLLECTION,
        narrowChunks: corpus.narrowChunks,
        narrowSharePct: round2(corpus.narrowSharePct),
        narrowNeedles: narrowNeedles.length,
      },
      load: {
        insertMs: round2(loadStats.insertMs),
        coreIndexMs: round2(loadStats.coreIndexMs),
        vecIndexMs: round2(loadStats.vecIndexMs),
        totalLoadMs: round2(loadStats.totalLoadMs),
      },
      optInFoundTranscript,
      laneA,
      narrowA,
      laneBVec,
      narrowBVec,
      emptyProbe,
      concurrentProbe,
      maxConcurrentP95Ms: cfg.maxConcurrentP95Ms,
      gates,
      allPassed,
    };
  } finally {
    if (db.mode === "pg" && !cfg.keepSchema) {
      try {
        await db.execMany([
          `DROP SCHEMA IF EXISTS "${vecSchema}" CASCADE`,
          `DROP SCHEMA IF EXISTS "${cfg.schema}" CASCADE`,
        ]);
      } catch {
        // Ignore cleanup failure when closing after an error
      }
    }
    await db.close();
  }
}

// ============================================================================
// 10. Clean Report Rendering
// ============================================================================

/** @param {Awaited<ReturnType<typeof runScale>>} r */
function printScaleReport(r) {
  const isPg = r.mode === "pg";
  const badge = (/** @type {boolean} */ ok, /** @type {boolean} */ advisory = false) =>
    advisory ? (ok ? "PASS*" : "INFO*") : ok ? "PASS" : "FAIL";

  console.log(`\n### KB Benchmark Report — ${r.corpus.chunks.toLocaleString()} chunks (${r.mode})`);
  console.log(`Server: ${r.pgVersion}`);
  console.log(
    `Corpus: ${r.corpus.items.toLocaleString()} items, ${r.corpus.chunks.toLocaleString()} chunks, ` +
      `${r.corpus.collections} collections, ${r.corpus.runs} runs, ${r.corpus.needles} needles ` +
      `(narrow ${r.corpus.narrowCollection}: ${r.corpus.narrowChunks} chunks = ${r.corpus.narrowSharePct}%, ${r.corpus.narrowNeedles} needles)`,
  );
  console.log(
    `Load:   insert=${(r.load.insertMs / 1000).toFixed(2)}s, coreIdx=${(r.load.coreIndexMs / 1000).toFixed(2)}s` +
      (r.pgvectorActive ? `, vecIdx=${(r.load.vecIndexMs / 1000).toFixed(2)}s` : "") +
      `, total=${(r.load.totalLoadMs / 1000).toFixed(2)}s`,
  );
  console.log("");

  /** @type {Array<[string, string, string, string]>} */
  const rows = [
    ["B1 Recall@5 (Code/Exact)", fmtPct(r.laneA.b1Recall5), ">= 95.0%", badge(r.gates.b1Recall5)],
    [
      "B2 Recall@10 (Factual/Twins)",
      fmtPct(r.laneA.b2Recall10),
      ">= 85.0%",
      badge(r.gates.b2Recall10),
    ],
    ["B3 Recall@10 (Vocab-Gap, Lane A)", fmtPct(r.laneA.b3Recall10), "lexical baseline", "INFO"],
    [
      "B4 Recall@10 (Noise Resist)",
      fmtPct(r.laneA.b4Recall10),
      ">= 95.0%",
      badge(r.gates.b4Recall10),
    ],
    [
      "B4 P@1 (Auth=100 vs 50KB)",
      fmtPct(r.laneA.b4Precision1),
      ">= 90.0%",
      badge(r.gates.b4Precision1),
    ],
    [
      "Transcript Leaks (Default)",
      `${r.laneA.transcriptLeaks} (opt-in=${r.optInFoundTranscript ? "yes" : "no"})`,
      "0 leaks",
      badge(r.gates.zeroTranscriptLeaks),
    ],
    [
      "Scoped Query p50 / p95 (Lane A)",
      `${fmtMs(r.laneA.p50Ms)} / ${fmtMs(r.laneA.p95Ms)}`,
      "< 20.0 ms p95",
      badge(r.laneA.p95Ms < 20, !isPg),
    ],
    [
      `Narrow ${r.corpus.narrowSharePct}% Filter p50 / p95`,
      `${fmtMs(r.narrowA.p50Ms)} / ${fmtMs(r.narrowA.p95Ms)}`,
      "< 20.0 ms p95",
      badge(r.narrowA.p95Ms < 20, !isPg),
    ],
    [
      "Empty Fresh Run (100 conc) p50 / p95",
      `${fmtMs(r.emptyProbe.p50Ms)} / ${fmtMs(r.emptyProbe.p95Ms)} (${r.emptyProbe.shortCircuitedCount}/100 O(1), db=${r.emptyProbe.singleFlightDbQueries}, inval=${r.emptyProbe.writeInvalidationOk ? "ok" : "fail"})`,
      "< 1.0 ms p95",
      badge(r.gates.emptyScopeShortCircuit && r.emptyProbe.p95Ms < 1, !isPg),
    ],
    [
      "Concurrent 16w Search p50 / p95",
      `${fmtMs(r.concurrentProbe.searchP50Ms)} / ${fmtMs(r.concurrentProbe.searchP95Ms)} (${r.concurrentProbe.searchQueries} q, ${r.concurrentProbe.searchErrors} err)`,
      `< ${r.maxConcurrentP95Ms.toFixed(1)} ms p95`,
      badge(
        r.concurrentProbe.searchErrors === 0 &&
          r.concurrentProbe.searchP95Ms < r.maxConcurrentP95Ms,
        !isPg,
      ),
    ],
    [
      "Concurrent Ingest + 5 MB Async Doc",
      `${r.concurrentProbe.ingestItemsPerSec.toFixed(1)} items/s (${r.concurrentProbe.ingestedItems} items + ${(r.concurrentProbe.fiveMbBytes / 1048576).toFixed(1)} MB / ${r.concurrentProbe.fiveMbChunksInserted} ch)`,
      ">= 100 items/s",
      badge(r.concurrentProbe.ingestItemsPerSec >= 100, !isPg),
    ],
    [
      "Event-Loop Delay p50 / p95 / max",
      `${fmtMs(r.concurrentProbe.eventLoopDelayP50Ms)} / ${fmtMs(r.concurrentProbe.eventLoopDelayP95Ms)} / ${fmtMs(r.concurrentProbe.eventLoopDelayMaxMs)}`,
      "< 5.0 ms p95",
      badge(r.concurrentProbe.eventLoopDelayP95Ms < 5, !isPg),
    ],
  ];

  if (r.laneBVec && r.narrowBVec) {
    const liftPp = (r.laneBVec.b3Recall10 - r.laneA.b3Recall10) * 100;
    rows.push(
      [
        `Lane B-vec (${r.vecDims}d HNSW) B3 Recall@10`,
        `${fmtPct(r.laneBVec.b3Recall10)} (+${liftPp.toFixed(1)} pp)`,
        ">= +25.0 pp lift",
        badge(r.gates.vecB3Lift),
      ],
      [
        "Lane B-vec B1@5 / B4@10 / B4 P@1",
        `${fmtPct(r.laneBVec.b1Recall5)} / ${fmtPct(r.laneBVec.b4Recall10)} / ${fmtPct(r.laneBVec.b4Precision1)}`,
        "0 regression",
        badge(r.gates.vecZeroRegression),
      ],
      [
        "Lane B-vec Scoped / Narrow p95",
        `${fmtMs(r.laneBVec.p95Ms)} / ${fmtMs(r.narrowBVec.p95Ms)}`,
        "< 50.0 ms p95",
        badge(r.laneBVec.p95Ms < 50 && r.narrowBVec.p95Ms < 50, !isPg),
      ],
    );
  }

  console.log("| Metric | Measured | Goal 6 Gate | Status |");
  console.log("| :--- | :--- | :--- | :---: |");
  for (const [metric, val, gate, status] of rows) {
    console.log(`| ${metric} | ${val} | ${gate} | ${status} |`);
  }

  if (r.laneA.misses.length > 0) {
    console.log(`\nLane A non-B3 misses: ${r.laneA.misses.join(", ")}`);
  }
  if (!isPg) {
    console.log(
      "\n* PGlite runs single-threaded in-process WASM; latency/throughput/event-loop gates are enforced on real PostgreSQL 18 (`--pg-url`).",
    );
  }
  console.log(
    `\nOverall scale verdict (${r.corpus.chunks} chunks): ${r.allPassed ? "PASS" : "FAIL"}`,
  );
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const started = performance.now();
  /** @type {Array<Awaited<ReturnType<typeof runScale>>>} */
  const results = [];

  for (const scale of cfg.scales) {
    const res = await runScale(cfg, scale);
    results.push(res);
    printScaleReport(res);
  }

  if (cfg.jsonOut) {
    await mkdir(dirname(cfg.jsonOut), { recursive: true });
    await writeFile(
      cfg.jsonOut,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          mode: cfg.pglite ? "pglite" : "pg",
          seed: cfg.seed,
          pgvectorRequested: cfg.pgvector,
          totalElapsedMs: round2(performance.now() - started),
          scales: results,
        },
        null,
        2,
      ),
      "utf8",
    );
    console.log(`\nWrote JSON report: ${cfg.jsonOut}`);
  }

  const ok = results.every((r) => r.allPassed);
  if (!ok) {
    process.exitCode = 1;
  }
}

await main();
