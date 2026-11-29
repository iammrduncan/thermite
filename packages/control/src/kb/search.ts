import {
  compilePgTsQueries,
  fuseRrfCandidates,
  type KbCandidate,
  type KbCompiledQuery,
  type KbScopeFilter,
  parseKbQuery,
  type RrfLaneInput,
} from "@thermite/core/kb";
import type { KbSearchLane, PluginHost, PluginSql } from "@thermite/core/plugin";

type S = string;
type Row = Record<S, unknown>;
type R<T> = Readonly<T>;
type ScopeKey = { collectionIds: readonly S[]; runId?: S | null };
type M1 = { itemId: number; collectionId: S; runId: S | null; kind: S; outcome: S | null };
type Meta = M1 & { slot: S; title: S; authority: number; snippet: S };
type Ctx1 = { sql: PluginSql; pluginHost?: PluginHost; queryTimeoutMs: number };
export type KbSearchContext = R<Ctx1 & { isScopeEmpty: (scope: ScopeKey) => Promise<boolean> }>;
type In1 = { query: S; scope: KbScopeFilter; limit?: number; suggest?: boolean };
export type KbSearchInput = R<In1 & { signal?: AbortSignal }>;
type H1 = { chunkId?: number; headingPath?: S; score: number; lanes: readonly S[] };
export type KbSearchHit = R<Meta & H1>;
type R1 = { hits: readonly KbSearchHit[]; emptyScope: boolean; suggestions: readonly S[] };
export type KbSearchResult = R<R1 & { query: KbCompiledQuery }>;
type Q1 = { itemId: number; chunkId: number; collectionId: S; runId: S | null; title: S };
type Q2 = { headingPath: S; snippet: S; charStart: number; charEnd: number };
export type KbQuoteMatch = R<Q1 & Q2>;

const AUTH = "(0.15+0.85*power(i.authority::float8/100.0,2))";
const FILT = `($3::boolean OR i.kind<>'transcript') AND ($4::text[] IS NULL OR i.kind=ANY($4::text[])) AND ($5::text[] IS NULL OR i.outcome=ANY($5::text[])) AND ($6::text[] IS NULL OR i.slot=ANY($6::text[]))`;
const IWHERE = `i.collection_id=ANY($1::text[]) AND ($2::text IS NULL OR i.run_id=$2) AND ${FILT}`;
const CWHERE = `c.collection_id=ANY($1::text[]) AND i.collection_id=ANY($1::text[]) AND ($2::text IS NULL OR c.run_id=$2) AND ${FILT}`;
const CCOLS =
  "c.id AS chunk_id,c.item_id,i.collection_id,i.run_id,i.kind,i.outcome,i.slot,i.title,i.authority,c.heading_path,c.content";
const ISEL = `SELECT i.id AS item_id,i.collection_id,i.run_id,i.kind,i.outcome,i.slot,i.title,i.authority,COALESCE(NULLIF(v.body,''),LEFT(b.content,240),i.title) AS snippet FROM kb_items i LEFT JOIN kb_versions v ON v.item_id=i.id AND v.version=i.version LEFT JOIN kb_blobs b ON b.sha256=i.blob_sha256`;
const REC_SQL = `WITH top AS (SELECT i.id,i.collection_id,i.run_id,i.kind,i.outcome,i.slot,i.title,i.authority,i.version,i.blob_sha256,i.updated_at FROM kb_items i WHERE ${IWHERE} ORDER BY i.updated_at DESC,i.id DESC LIMIT $7) SELECT top.id AS item_id,top.collection_id,top.run_id,top.kind,top.outcome,top.slot,top.title,top.authority,COALESCE(NULLIF(v.body,''),LEFT(b.content,240),top.title) AS snippet FROM top LEFT JOIN kb_versions v ON v.item_id=top.id AND v.version=top.version LEFT JOIN kb_blobs b ON b.sha256=top.blob_sha256 ORDER BY top.updated_at DESC,top.id DESC`;
const SUG_SQL = `SELECT i.title,GREATEST(similarity(i.title,$1),word_similarity($1,i.title)) AS sim FROM kb_items i WHERE i.collection_id=ANY($2::text[]) AND ($3::text IS NULL OR i.run_id=$3) AND ($4::boolean OR i.kind<>'transcript') AND (i.title % $1 OR $1 <% i.title OR similarity(i.title,$1)>=0.15) ORDER BY sim DESC,i.title ASC LIMIT 15`;
const QUOTE_SQL = `SELECT c.id AS chunk_id,c.item_id,c.collection_id,c.run_id,i.title,c.heading_path,c.content,c.char_start,c.char_end FROM kb_chunks c JOIN kb_items i ON i.id=c.item_id WHERE c.collection_id=ANY($1::text[]) AND i.collection_id=ANY($1::text[]) AND ($2::text IS NULL OR c.run_id=$2) AND ($3::boolean OR i.kind<>'transcript') AND c.content ILIKE $4 ORDER BY i.authority DESC,c.id ASC LIMIT $5`;
const [str, num] = [String, Number];
const opt = (v: unknown): S | null => (v == null ? null : str(v));
const esc = (s: S) => s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
const runOf = (s: KbScopeFilter) => (s.runId && s.ownRunOnly !== false ? s.runId : null);
const arrOrNull = (a?: readonly S[]) => (a?.length ? [...a] : null);
const ftsSql = (lane: S, col: S, cfg: S, p: number) =>
  `(SELECT '${lane}'::text AS lane,${CCOLS},(ts_rank_cd(c.${col},q,32)*${AUTH}) AS score FROM kb_chunks c JOIN kb_items i ON i.id=c.item_id,to_tsquery('${cfg}',$${p}) q WHERE ${CWHERE} AND c.${col} @@ q ORDER BY score DESC,c.id ASC LIMIT $7)`;
const qSql = <T extends Row>(sql: PluginSql, q: S, p: readonly unknown[]): Promise<T[]> => {
  if (!sql.unsafe) throw new Error("PluginSql missing unsafe()");
  return sql.unsafe<T>(q, p);
};

function makeSnippet(text: S, needles: readonly S[], maxLen = 240): S {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let hit = -1;
  for (const n of needles) {
    const idx = n ? low.indexOf(n.toLowerCase()) : -1;
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  const start = hit > 40 ? Math.max(0, hit - 40) : 0;
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "..." : ""}${clean.slice(start, end)}${end < clean.length ? "..." : ""}`;
}

function rowMeta(r: Row, needles: readonly S[]): Meta {
  const a = { itemId: num(r.item_id), collectionId: str(r.collection_id), runId: opt(r.run_id) };
  const b = { kind: str(r.kind), outcome: opt(r.outcome), slot: str(r.slot), title: str(r.title) };
  const snippet = makeSnippet(str(r.snippet ?? r.content ?? r.title ?? ""), needles);
  return { ...a, ...b, authority: num(r.authority ?? 50), snippet };
}

const isValidId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const stripNul = (s: S) => s.replaceAll("\0", "");

async function runLane(
  lane: KbSearchLane,
  q: KbCompiledQuery,
  scope: KbScopeFilter,
  limit: number,
  sig: AbortSignal,
): Promise<RrfLaneInput> {
  const weight = lane.weight ?? 1.0;
  if (sig.aborted) return { name: lane.name, weight, candidates: [] };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_res, rej) => {
    onAbort = () => rej(new Error(`KB lane "${lane.name}" timed out`));
    sig.addEventListener("abort", onAbort, { once: true });
  });
  const p = Promise.resolve().then(() => lane.search(q, scope, limit, sig));
  void p.catch(() => null);
  try {
    const raw = await Promise.race([p, aborted]);
    return {
      name: lane.name,
      weight,
      candidates: Array.isArray(raw) ? raw.filter((c) => isValidId(c?.itemId)) : [],
    };
  } catch (err) {
    void err;
    return { name: lane.name, weight, candidates: [] };
  } finally {
    if (onAbort) sig.removeEventListener("abort", onAbort);
  }
}

export async function searchKnowledge(
  ctx: KbSearchContext,
  i: KbSearchInput,
): Promise<KbSearchResult> {
  const rawQuery = stripNul(i.query);
  const parsed = parseKbQuery(rawQuery);
  const limit = Math.max(1, Math.min(100, i.limit ?? 10));
  const cols = [...new Set(i.scope.collectionIds)];
  const runId = runOf(i.scope);
  const f = parsed.filters;
  const [kinds, outcomes, slots] = [arrOrNull(f.kinds), arrOrNull(f.outcomes), arrOrNull(f.slots)];
  const incTx = Boolean(i.scope.includeTranscripts) || (kinds?.includes("transcript") ?? false);
  if (cols.length === 0 || (await ctx.isScopeEmpty({ collectionIds: cols, runId }))) {
    return { hits: [], emptyScope: true, suggestions: [], query: parsed };
  }

  const comp = compilePgTsQueries(parsed);
  const needles = [...parsed.phrases, ...parsed.terms];
  const base: unknown[] = [cols, runId, incTx, kinds, outcomes, slots];
  if (!comp.enQuery && !comp.codeQuery && comp.trgmPatterns.length === 0) {
    const rows = await qSql<Row>(ctx.sql, REC_SQL, [...base, limit]);
    const hits = rows.map((r) => ({ ...rowMeta(r, []), score: 1, lanes: ["recent"] }));
    return { hits, emptyScope: false, suggestions: [], query: parsed };
  }

  const candLim = Math.max(60, Math.min(120, limit * 6));
  const params: unknown[] = [...base, candLim];
  const branches: S[] = [];
  if (comp.enQuery) branches.push(ftsSql("fts_en", "tsv_en", "english", params.push(comp.enQuery)));
  if (comp.codeQuery)
    branches.push(ftsSql("fts_code", "tsv_code", "simple", params.push(comp.codeQuery)));
  if (comp.trgmPatterns.length > 0) {
    const [pat1, pat2] = comp.trgmPatterns;
    const p1 = params.push(pat1);
    const preds = [`c.content ILIKE $${p1}`];
    if (pat2) preds.push(`c.content ILIKE $${params.push(pat2)}`);
    if (parsed.excluded.length > 0) {
      const pe = params.push(parsed.excluded.map((e) => `%${esc(e)}%`));
      preds.push(
        `NOT (c.content ILIKE ANY($${pe}::text[]) OR c.heading_path ILIKE ANY($${pe}::text[]))`,
      );
    }
    const sc = `((CASE WHEN c.heading_path ILIKE $${p1} THEN 1.5 ELSE 1.0 END)*${AUTH})`;
    branches.push(
      `(SELECT 'trgm'::text AS lane,${CCOLS},${sc} AS score FROM kb_chunks c JOIN kb_items i ON i.id=c.item_id WHERE ${CWHERE} AND ${preds.join(" AND ")} ORDER BY score DESC,c.id ASC LIMIT 60)`,
    );
  }

  const lanes = ctx.pluginHost ? [...ctx.pluginHost.kb.lanes.values()] : [];
  const tSig = AbortSignal.timeout(ctx.queryTimeoutMs);
  const sig = i.signal ? AbortSignal.any([i.signal, tSig]) : tSig;
  const runOpt = runId ? { runId, ownRunOnly: true } : {};
  const pScope: KbScopeFilter = { collectionIds: cols, ...runOpt, includeTranscripts: incTx };
  const unionSql = `SELECT * FROM (${branches.join(" UNION ALL ")}) combined`;
  const [pgRaw, ...pRes] = await Promise.all([
    qSql<Row>(ctx.sql, unionSql, params),
    ...lanes.map((l) => runLane(l, parsed, pScope, candLim, sig)),
  ]);

  let pgRows = pgRaw;
  if (pgRows.length === 0 && comp.enFallbackQuery && comp.enFallbackQuery !== comp.enQuery) {
    const fbSql = ftsSql("fts_en", "tsv_en", "english", 8);
    pgRows = await qSql<Row>(ctx.sql, fbSql, [...base, candLim, comp.enFallbackQuery]);
  }

  const meta = new Map<number, Meta>();
  const bkts: Record<S, KbCandidate[]> = { fts_en: [], fts_code: [], trgm: [] };
  for (const r of pgRows) {
    const m = rowMeta(r, needles);
    if (!meta.has(m.itemId)) meta.set(m.itemId, m);
    const c = { itemId: m.itemId, chunkId: num(r.chunk_id), score: num(r.score ?? 0) };
    bkts[str(r.lane)]?.push({ ...c, snippet: m.snippet, headingPath: str(r.heading_path ?? "") });
  }
  for (const list of Object.values(bkts))
    list.sort((a, b) => b.score - a.score || (a.chunkId ?? 0) - (b.chunkId ?? 0));

  const pIds = pRes.flatMap((x) => x.candidates.map((c) => c.itemId)).filter(isValidId);
  const missing = [...new Set(pIds.filter((id) => !meta.has(id)))];
  if (missing.length > 0) {
    const hydQ = `${ISEL} WHERE i.id=ANY($7::bigint[]) AND ${IWHERE}`;
    for (const r of await qSql<Row>(ctx.sql, hydQ, [...base, missing])) {
      const m = rowMeta(r, needles);
      meta.set(m.itemId, m);
    }
  }

  const rrf: RrfLaneInput[] = [];
  for (const [name, weight] of [
    ["fts_en", 1],
    ["fts_code", 1.2],
    ["trgm", 1.1],
  ] as const) {
    if (bkts[name]?.length) rrf.push({ name, weight, candidates: bkts[name] });
  }
  for (const pr of pRes) {
    const scoped = pr.candidates.filter((c) => meta.has(c.itemId));
    if (scoped.length > 0) rrf.push({ ...pr, candidates: scoped });
  }

  const authByItem = new Map([...meta].map(([id, m]) => [id, m.authority]));
  const hits: KbSearchHit[] = [];
  for (const h of fuseRrfCandidates(rrf, { k: 60, authorityByItem: authByItem, limit })) {
    const m = meta.get(h.itemId);
    if (!m) continue;
    const snip = h.snippet ? makeSnippet(h.snippet, needles) : m.snippet;
    const cid = h.chunkId !== undefined ? { chunkId: h.chunkId } : {};
    const hp = h.headingPath ? { headingPath: h.headingPath } : {};
    hits.push({ ...m, ...cid, ...hp, snippet: snip, score: h.score, lanes: h.lanes });
  }

  let suggestions: S[] = [];
  if (hits.length === 0 && i.suggest) {
    const qText = stripNul(needles.join(" ").trim() || rawQuery.trim());
    if (qText.length >= 2) {
      const sRows = await qSql<Row>(ctx.sql, SUG_SQL, [qText, cols, runId, incTx]);
      suggestions = [...new Set(sRows.map((r) => str(r.title)))].slice(0, 5);
    }
  }
  return { hits, emptyScope: false, suggestions, query: parsed };
}

export async function findExactQuote(
  ctx: KbSearchContext,
  quote: S,
  scope: KbScopeFilter,
  limit = 10,
): Promise<KbQuoteMatch[]> {
  const q = stripNul(quote).trim();
  const cols = [...new Set(scope.collectionIds)];
  const runId = runOf(scope);
  if (!q || cols.length === 0 || (await ctx.isScopeEmpty({ collectionIds: cols, runId })))
    return [];
  const lim = Math.max(1, Math.min(100, limit));
  const p = [cols, runId, Boolean(scope.includeTranscripts), `%${esc(q)}%`, lim];
  return (await qSql<Row>(ctx.sql, QUOTE_SQL, p)).map((r) => {
    const a = {
      itemId: num(r.item_id),
      chunkId: num(r.chunk_id),
      collectionId: str(r.collection_id),
    };
    const b = { runId: opt(r.run_id), title: str(r.title), headingPath: str(r.heading_path ?? "") };
    const snip = makeSnippet(str(r.content ?? ""), [q]);
    return { ...a, ...b, snippet: snip, charStart: num(r.char_start), charEnd: num(r.char_end) };
  });
}
