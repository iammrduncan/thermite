import { createHash } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import { normalizeKbPath } from "@thermite/core/kb";
import type { KbCandidate, KbCompiledQuery, KbScopeFilter, PluginSql } from "@thermite/core/plugin";
import { assertDims, assertModel } from "./embedder.ts";

type S = string;
type Row = Record<S, unknown>;
export type SemanticBackend = "pgvector" | "jsonb";
export type ChunkRow = ReturnType<typeof mapChunkRow>;
export type SemanticStoreConfig = Readonly<{
  model: S;
  dims: number;
  efSearch: number;
  minCosine: number;
}>;
export type SemanticStore = Awaited<ReturnType<typeof createSemanticStore>>;
type Scored = { itemId: number; chunkId: number; score: number; content: S; headingPath: S };

const valE = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const escPrefix = (s: S) =>
  s.replaceAll("\0", "").replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
const escLike = (s: S) => `%${escPrefix(s)}%`;
const arrOrNull = (a?: readonly S[]) => (a?.length ? [...a] : null);
const tryNormPath = (raw?: S): S | null => {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return normalizeKbPath(trimmed) || null;
  } catch (err) {
    void err;
    return null;
  }
};
const qSql = <T extends Row>(sql: PluginSql, q: S, p?: readonly unknown[]) => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(q, p);
};
const CHUNK_SEL =
  "SELECT id,item_id,collection_id,run_id,heading_path,content FROM public.kb_chunks";
const Q_EXIST =
  "SELECT chunk_id,content_sha256 FROM chunk_embeddings WHERE model=$1 AND dims=$2 AND chunk_id=ANY($3::bigint[])";
const Q_COUNT = "SELECT COUNT(*) AS c FROM chunk_embeddings WHERE model=$1 AND dims=$2";
const Q_IDX =
  "CREATE INDEX IF NOT EXISTS idx_kb_sem_scope ON chunk_embeddings (model, dims, collection_id, run_id)";
const WORKER_EXCL = "(i.slot IS NULL OR (i.slot<>'worker' AND i.slot NOT LIKE 'worker:%'))";
const SCOPE_FILT =
  `e.collection_id=ANY($1::text[]) AND i.collection_id=ANY($1::text[]) ` +
  `AND ($2::text IS NULL OR (e.run_id=$2 AND i.run_id=$2)) ` +
  `AND ($3::boolean OR i.kind<>'transcript') ` +
  `AND ($4::text[] IS NULL OR i.kind=ANY($4::text[])) ` +
  `AND ($5::text[] IS NULL OR i.outcome=ANY($5::text[])) ` +
  `AND ($6::text[] IS NULL OR i.slot=ANY($6::text[]))`;
const scopeHierarchyFilt = (p: number) =>
  `($${p}::text IS NULL OR i.path=$${p} OR i.path LIKE $${p + 1} ESCAPE '\\') ` +
  `AND ($${p + 2}::text[] IS NULL OR i.path=ANY($${p + 2}::text[]) OR i.path LIKE ANY($${p + 3}::text[])) ` +
  `AND (NOT $${p + 4}::boolean OR ${WORKER_EXCL})`;
const PROBE_VEC = `SELECT 1 AS ok FROM pg_extension e JOIN pg_type t ON t.typnamespace=e.extnamespace JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' AND t.typname='halfvec' AND n.nspname='public' LIMIT 1`;

export const sha256Hex = (text: S): S => createHash("sha256").update(text, "utf8").digest("hex");
export const chunkEmbeddingText = (hp: S, content: S): S => {
  const [h, b] = [hp.trim(), content.trim()];
  return !h || h === b ? b || h : `${h}\n${b}`;
};
export const hnswIndexName = (model: S, dims: number): S =>
  `idx_kb_sem_hnsw_${sha256Hex(`${assertModel(model)}:${assertDims(dims)}`).slice(0, 16)}`;

export function buildHalfvecHnswIndexSql(model: S, dims: number): S {
  const [m, d] = [assertModel(model), assertDims(dims)];
  return `CREATE INDEX IF NOT EXISTS ${hnswIndexName(m, d)}\n  ON chunk_embeddings\n  USING hnsw ((embedding::public.halfvec(${d})) public.halfvec_cosine_ops)\n  WITH (m = 16, ef_construction = 64)\n  WHERE model = '${m}' AND dims = ${d}`;
}

export function formatHalfvecLiteral(vec: readonly number[]): S {
  assertDims(vec.length);
  const parts = vec.map((v, i) => {
    if (typeof v !== "number" || !Number.isFinite(v)) throw valE(`Non-finite value at ${i}.`);
    return v === 0 ? "0" : String(v);
  });
  return `[${parts.join(",")}]`;
}

export function buildHalfvecSearchSql(opts: { model: S; dims: number; hasExcluded?: boolean }): S {
  const [m, d] = [assertModel(opts.model), assertDims(opts.dims)];
  const dist = `(e.embedding::public.halfvec(${d})) OPERATOR(public.<=>) $7::public.halfvec(${d})`;
  const ex = opts.hasExcluded
    ? " AND NOT (c.content ILIKE ANY($15::text[]) OR c.heading_path ILIKE ANY($15::text[]))"
    : "";
  return `WITH ranked AS (SELECT e.chunk_id,e.item_id,c.heading_path,c.content,${dist} AS dist FROM chunk_embeddings e JOIN public.kb_chunks c ON c.id=e.chunk_id JOIN public.kb_items i ON i.id=e.item_id WHERE e.embedding IS NOT NULL AND e.model='${m}' AND e.dims=${d} AND ${SCOPE_FILT} AND ${scopeHierarchyFilt(10)}${ex} ORDER BY ${dist} ASC LIMIT $8) SELECT chunk_id,item_id,heading_path,content,(1.0 - dist) AS cosine FROM ranked WHERE dist <> 'NaN'::float8 AND dist <= (1.0 - $9) ORDER BY cosine DESC, chunk_id ASC`;
}

function mapChunkRow(r: Row) {
  const [headingPath, content] = [String(r.heading_path ?? ""), String(r.content ?? "")];
  const text = chunkEmbeddingText(headingPath, content);
  const id = {
    chunkId: Number(r.id),
    itemId: Number(r.item_id),
    collectionId: String(r.collection_id),
  };
  const runId = r.run_id == null ? null : String(r.run_id);
  return { ...id, runId, headingPath, content, text, contentSha256: sha256Hex(text) } as const;
}

function dedupeCandidates(rows: readonly Scored[], limit: number): KbCandidate[] {
  const [seen, out] = [new Set<number>(), [] as KbCandidate[]];
  for (const r of rows) {
    if (seen.has(r.itemId)) continue;
    seen.add(r.itemId);
    const snippet = r.content.replace(/\s+/g, " ").trim().slice(0, 400);
    const meta = {
      ...(snippet ? { snippet } : {}),
      ...(r.headingPath ? { headingPath: r.headingPath } : {}),
    };
    out.push({ itemId: r.itemId, chunkId: r.chunkId, score: r.score, ...meta });
    if (out.length >= limit) break;
  }
  return out;
}

const toScored = (r: Row, score: number): Scored => {
  const a = { itemId: Number(r.item_id), chunkId: Number(r.chunk_id), score };
  return { ...a, content: String(r.content ?? ""), headingPath: String(r.heading_path ?? "") };
};

export async function createSemanticStore(sql: PluginSql, cfg: SemanticStoreConfig) {
  const [model, dims] = [assertModel(cfg.model), assertDims(cfg.dims)];
  if (!Number.isInteger(cfg.efSearch) || cfg.efSearch < 1 || cfg.efSearch > 1000)
    throw valE("Invalid efSearch.");
  if (!Number.isFinite(cfg.minCosine) || cfg.minCosine < 0 || cfg.minCosine > 1)
    throw valE("Invalid minCosine.");

  let hasPgvector = (await qSql(sql, PROBE_VEC)).length > 0;
  if (!hasPgvector) {
    try {
      await qSql(sql, "CREATE EXTENSION IF NOT EXISTS vector SCHEMA public");
      hasPgvector = (await qSql(sql, PROBE_VEC)).length > 0;
    } catch {
      hasPgvector = false;
    }
  }
  const backend: SemanticBackend = hasPgvector ? "pgvector" : "jsonb";
  const vecCol = hasPgvector
    ? "embedding public.halfvec NOT NULL"
    : "embedding_json JSONB NOT NULL";
  await qSql(
    sql,
    `CREATE TABLE IF NOT EXISTS chunk_embeddings (chunk_id BIGINT NOT NULL REFERENCES public.kb_chunks(id) ON DELETE CASCADE, item_id BIGINT NOT NULL REFERENCES public.kb_items(id) ON DELETE CASCADE, collection_id TEXT NOT NULL, run_id TEXT, model TEXT NOT NULL, dims INT NOT NULL, content_sha256 TEXT NOT NULL, ${vecCol}, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (chunk_id, model, dims))`,
  );
  if (hasPgvector) {
    await qSql(
      sql,
      "ALTER TABLE chunk_embeddings ADD COLUMN IF NOT EXISTS embedding public.halfvec",
    );
    const legacy = await qSql(
      sql,
      "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='chunk_embeddings' AND column_name='embedding_json' AND is_nullable='NO' LIMIT 1",
    );
    if (legacy.length > 0)
      await qSql(sql, "ALTER TABLE chunk_embeddings ALTER COLUMN embedding_json DROP NOT NULL");
  }
  await qSql(sql, Q_IDX);

  let idxTask: Promise<void> | null = null;
  const ensureIndex = async () => {
    if (!hasPgvector) return;
    idxTask ??= qSql(sql, buildHalfvecHnswIndexSql(model, dims)).then(
      () => undefined,
      (e) => {
        idxTask = null;
        throw e;
      },
    );
    await idxTask;
  };

  async function upsertEmbeddings(rows: readonly (ChunkRow & { vector: readonly number[] })[]) {
    if (!rows.length) return;
    await ensureIndex();
    const [vals, tups]: [unknown[], S[]] = [[], []];
    const [col, cast] = hasPgvector ? ["embedding", "public.halfvec"] : ["embedding_json", "jsonb"];
    for (const r of rows) {
      const b = vals.length;
      const enc = hasPgvector ? formatHalfvecLiteral(r.vector) : JSON.stringify(r.vector);
      vals.push(r.chunkId, r.itemId, r.collectionId, r.runId, model, dims, r.contentSha256, enc);
      const t1 = `$${b + 1}::bigint,$${b + 2}::bigint,$${b + 3}::text,$${b + 4}::text`;
      tups.push(`(${t1},$${b + 5}::text,$${b + 6}::int,$${b + 7}::text,$${b + 8}::${cast})`);
    }
    const q = `INSERT INTO chunk_embeddings (chunk_id,item_id,collection_id,run_id,model,dims,content_sha256,${col},updated_at) SELECT v.chunk_id,v.item_id,v.collection_id,v.run_id,v.model,v.dims,v.content_sha256,v.vec,NOW() FROM (VALUES ${tups.join(",")}) AS v(chunk_id,item_id,collection_id,run_id,model,dims,content_sha256,vec) JOIN public.kb_chunks c ON c.id=v.chunk_id JOIN public.kb_items i ON i.id=v.item_id ON CONFLICT (chunk_id,model,dims) DO UPDATE SET item_id=EXCLUDED.item_id,collection_id=EXCLUDED.collection_id,run_id=EXCLUDED.run_id,content_sha256=EXCLUDED.content_sha256,${col}=EXCLUDED.${col},updated_at=NOW()`;
    await qSql(sql, q, vals);
  }

  async function search(
    qVec: readonly number[],
    query: KbCompiledQuery,
    scope: KbScopeFilter,
    limit: number,
  ) {
    const cols = [...new Set(scope.collectionIds)];
    if (!cols.length || limit <= 0) return [];
    const f = query.filters;
    const [kinds, outcomes, slots] = [
      arrOrNull(f.kinds),
      arrOrNull(f.outcomes),
      arrOrNull(f.slots),
    ];
    const runId = scope.runId && scope.ownRunOnly !== false ? scope.runId : null;
    const incTx = Boolean(scope.includeTranscripts) || (kinds?.includes("transcript") ?? false);
    const rawPathPrefix = scope.pathPrefix?.trim();
    const pathExact = rawPathPrefix ? tryNormPath(rawPathPrefix) : null;
    if (rawPathPrefix && !pathExact) return [];
    const pathLike = pathExact ? `${escPrefix(pathExact)}/%` : null;
    const rawInlinePaths = f.pathPrefixes ?? [];
    const inlineClean = rawInlinePaths.map((p) => tryNormPath(p)).filter((p): p is S => p !== null);
    if (rawInlinePaths.length > 0 && inlineClean.length === 0) return [];
    const inlinePathExacts = inlineClean.length ? inlineClean : null;
    const inlinePathLikes = inlineClean.length ? inlineClean.map((p) => `${escPrefix(p)}/%`) : null;
    const excludeWorkerSlots = Boolean(scope.excludeWorkerSlots);
    const excluded = query.excluded.length ? query.excluded.map(escLike) : null;
    const base: unknown[] = [cols, runId, incTx, kinds, outcomes, slots];
    const hier: unknown[] = [
      pathExact,
      pathLike,
      inlinePathExacts,
      inlinePathLikes,
      excludeWorkerSlots,
    ];
    if (hasPgvector) {
      await ensureIndex();
      const sSql = buildHalfvecSearchSql({ model, dims, hasExcluded: Boolean(excluded) });
      const candLim = Math.min(400, Math.max(limit * 4, 40));
      const p = [
        ...base,
        formatHalfvecLiteral(qVec),
        candLim,
        cfg.minCosine,
        ...hier,
        ...(excluded ? [excluded] : []),
      ];
      const runTx = async (tx: PluginSql) => {
        await qSql(tx, "SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
        await qSql(tx, `SET LOCAL hnsw.ef_search = ${cfg.efSearch}`);
        return qSql<Row>(tx, sSql, p);
      };
      const rows = await (sql.begin ? sql.begin(runTx) : runTx(sql));
      const valid = rows.flatMap((r) => {
        const cos = Number(r.cosine);
        return Number.isFinite(cos) && cos >= cfg.minCosine
          ? [toScored(r, Math.max(-1, Math.min(1, cos)))]
          : [];
      });
      return dedupeCandidates(valid, limit);
    }
    const ex = excluded
      ? " AND NOT (c.content ILIKE ANY($14::text[]) OR c.heading_path ILIKE ANY($14::text[]))"
      : "";
    const q = `SELECT e.chunk_id,e.item_id,c.heading_path,c.content,e.embedding_json FROM chunk_embeddings e JOIN public.kb_chunks c ON c.id=e.chunk_id JOIN public.kb_items i ON i.id=e.item_id WHERE e.embedding_json IS NOT NULL AND ${SCOPE_FILT} AND e.model=$7 AND e.dims=$8 AND ${scopeHierarchyFilt(9)}${ex}`;
    const scored: Scored[] = [];
    for (const r of await qSql<Row>(sql, q, [
      ...base,
      model,
      dims,
      ...hier,
      ...(excluded ? [excluded] : []),
    ])) {
      const raw =
        typeof r.embedding_json === "string"
          ? (JSON.parse(r.embedding_json) as unknown)
          : r.embedding_json;
      if (!Array.isArray(raw) || raw.length !== dims) continue;
      let dot = 0;
      for (let i = 0; i < dims; i += 1) dot += (qVec[i] ?? 0) * Number(raw[i] ?? 0);
      if (!Number.isFinite(dot)) continue;
      const score = Math.max(-1, Math.min(1, dot));
      if (score >= cfg.minCosine) scored.push(toScored(r, score));
    }
    scored.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
    return dedupeCandidates(scored, limit);
  }

  const colNotNull = hasPgvector ? "embedding IS NOT NULL" : "embedding_json IS NOT NULL";
  const loadChunks = async (where: S, params: readonly unknown[], lim?: S) =>
    (
      await qSql<Row>(
        sql,
        `${CHUNK_SEL} WHERE ${where} ORDER BY id ASC${lim ? ` LIMIT ${lim}` : ""}`,
        params,
      )
    ).map(mapChunkRow);
  return {
    backend,
    model,
    dims,
    ensureIndex,
    upsertEmbeddings,
    search,
    loadChunksByItems: (ids: readonly number[]) =>
      ids.length ? loadChunks("item_id=ANY($1::bigint[])", [ids]) : Promise.resolve([]),
    loadChunkPage: (afterId: number, lim: number, colId?: S) =>
      colId
        ? loadChunks("id>$1 AND collection_id=$2", [afterId, colId, lim], "$3")
        : loadChunks("id>$1", [afterId, lim], "$2"),
    existingHashes: async (ids: readonly number[]) => {
      const out = new Map<number, S>();
      if (!ids.length) return out;
      for (const r of await qSql<Row>(sql, `${Q_EXIST} AND ${colNotNull}`, [model, dims, ids]))
        out.set(Number(r.chunk_id), String(r.content_sha256));
      return out;
    },
    countEmbeddings: async () =>
      Number((await qSql<Row>(sql, `${Q_COUNT} AND ${colNotNull}`, [model, dims]))[0]?.c ?? 0),
  };
}
