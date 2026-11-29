import { createHash, randomBytes } from "node:crypto";
import { runLiveSubject } from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import { authorityForKind, chunkKbDocument, type KbScopeFilter } from "@thermite/core/kb";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import type { ControlBus } from "../bus/index.ts";
import {
  findExactQuote,
  type KbSearchContext,
  type KbSearchInput,
  searchKnowledge,
} from "./search.ts";

type S = string;
type Row = Record<S, unknown>;
type R<T> = Readonly<T>;
type Rec = R<Row>;
type Job = { itemId: number; collectionId: S; runId: S | null; version: number; title: S; text: S };
export type KbCollectionKind = "campaign" | "shared";
type C1 = { collectionId: S; name: S; kind: KbCollectionKind; campaignId?: S; description?: S };
export type KbCollection = R<C1 & { itemCount: number; updatedAt: S }>;
export type KbBlob = R<{ sha256: S; bytes: number; mime: S; content: S; extractedAt: S }>;
export type KbLinkInput = R<{ rel: S; targetId: number }>;
export type KbLinkRecord = R<{ itemId: number; version: number; rel: S; targetId: number }>;
type W1 = { collectionId: S; runId?: S | null; slot?: S; kind?: S; ref?: S; title: S; content: S };
type W2 = { mime?: S; blobPath?: S; outcome?: S | null; authority?: number; meta?: Rec; by?: S };
export type KbWriteItemInput = R<W1 & W2 & { links?: readonly KbLinkInput[]; syncIndex?: boolean }>;
type WR1 = { itemId: number; version: number; collectionId: S; blobSha256: S | null };
export type KbWriteItemResult = R<WR1>;
type I1 = { itemId: number; collectionId: S; runId: S | null; slot: S; kind: S; ref: S };
type I2 = { version: number; title: S; body: S; content: S; outcome: S | null; authority: number };
export type KbItemRecord = R<I1 & I2 & { meta: Rec; blobSha256: S | null; updatedAt: S }>;
type V1 = { itemId: number; version: number; title: S; body: S; blobSha256: S | null };
export type KbVersionRecord = R<V1 & { meta: Rec; by: S; at: S }>;
type G1 = { granteeCollection: S; targetCollection: S; grantedBy: S; grantedAt: S };
export type KbGrantRecord = R<G1>;
type RS1 = { runId: S; ownRunOnly: boolean; collections: readonly S[]; updatedAt: S };
export type KbRunScopeRecord = R<RS1>;
type RI1 = {
  collectionIds?: readonly S[];
  campaignId?: S;
  campaignIds?: readonly S[];
  runId?: S;
  granteeCollection?: S;
};
export type ResolveReadableInput = R<RI1>;
export type ResolvedScope = R<{ collectionIds: S[]; ownRunOnly: boolean; runId?: S }>;
type O1 = { sql: PluginSql; pluginHost?: PluginHost; bus?: ControlBus };
type O2 = { queryTimeoutMs?: number; maxBlobInlineChars?: number };
export type KnowledgeStoreOptions = R<O1 & O2>;
export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>;
type ColIn = R<{
  collectionId?: S;
  name: S;
  kind?: KbCollectionKind;
  campaignId?: S;
  description?: S;
}>;
type ScopeArg = { collectionIds: readonly S[]; runId?: S | null };
type BlobOpts = { blobPath?: S; signal?: AbortSignal; maxChars?: number };
type ColFilter = { kind?: KbCollectionKind; campaignId?: S };
type ScopeSet = { ownRunOnly?: boolean; collections?: readonly S[] };

const BATCH = 200;
const [str, num] = [String, Number];
const opt = (v: unknown): S | null => (v == null ? null : str(v));
const iso = (v: unknown): S => (v instanceof Date ? v.toISOString() : str(v));
const rnd = (p: S) => `${p}_${randomBytes(8).toString("hex")}`;
const yieldTurn = () => new Promise<void>((r) => setImmediate(r));
const uniq = (a: readonly S[]) => [...new Set(a)];
const asRec = (v: unknown): Row =>
  (typeof v === "string" ? JSON.parse(v) : v && typeof v === "object" ? v : {}) as Row;
const Q_UPSERT = `INSERT INTO kb_items (collection_id,run_id,slot,kind,ref,version,title,outcome,authority,meta,blob_sha256,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9::jsonb,$10,NOW()) ON CONFLICT (collection_id,run_id,slot,kind,ref) DO UPDATE SET version=kb_items.version+1,title=EXCLUDED.title,outcome=EXCLUDED.outcome,authority=EXCLUDED.authority,meta=EXCLUDED.meta,blob_sha256=EXCLUDED.blob_sha256,updated_at=NOW() RETURNING id,version`;
const Q_ITEM = `SELECT i.*,v.body,b.content AS blob_content FROM kb_items i LEFT JOIN kb_versions v ON v.item_id=i.id AND v.version=i.version LEFT JOIN kb_blobs b ON b.sha256=i.blob_sha256 WHERE i.id=$1`;
const Q_SCOPE = `INSERT INTO kb_run_scopes (run_id,own_run_only,collections,updated_at) VALUES ($1,$2,$3::text[],NOW()) ON CONFLICT (run_id) DO UPDATE SET own_run_only=EXCLUDED.own_run_only,collections=EXCLUDED.collections,updated_at=NOW() RETURNING run_id,own_run_only,collections,updated_at`;
const Q_COLS = `SELECT * FROM kb_collections WHERE ($1::text IS NULL OR kind=$1) AND ($2::text IS NULL OR campaign_id=$2) ORDER BY updated_at DESC,id ASC`;
const Q_VER = `SELECT item_id,version,title,body,blob_sha256,meta,by,at FROM kb_versions WHERE item_id=$1 ORDER BY version ASC`;
const Q_BLOB = `SELECT sha256,bytes,mime,content,extracted_at FROM kb_blobs WHERE sha256=$1`;
const Q_GRANT = `INSERT INTO kb_grants (grantee_collection,target_collection,granted_by,granted_at) VALUES ($1,$2,$3,NOW()) ON CONFLICT (grantee_collection,target_collection) DO UPDATE SET granted_by=EXCLUDED.granted_by,granted_at=NOW() RETURNING *`;

const mapCol = (r: Row): KbCollection => {
  const kind: KbCollectionKind = r.kind === "shared" ? "shared" : "campaign";
  const a = { collectionId: str(r.id), name: str(r.name), kind, itemCount: num(r.item_count ?? 0) };
  const b = {
    ...(r.campaign_id != null ? { campaignId: str(r.campaign_id) } : {}),
    ...(r.description != null ? { description: str(r.description) } : {}),
  };
  return { ...a, ...b, updatedAt: iso(r.updated_at) };
};
const mapBlob = (r: Row): KbBlob => {
  const a = { sha256: str(r.sha256), bytes: num(r.bytes), mime: str(r.mime) };
  return { ...a, content: str(r.content), extractedAt: iso(r.extracted_at) };
};
const mapGrant = (r: Row): KbGrantRecord => {
  const [g, t] = [str(r.grantee_collection), str(r.target_collection)];
  const a = { granteeCollection: g, targetCollection: t };
  return { ...a, grantedBy: str(r.granted_by), grantedAt: iso(r.granted_at) };
};
const mapScope = (r: Row): KbRunScopeRecord => {
  const cols = Array.isArray(r.collections) ? r.collections.map(str) : [];
  const a = { runId: str(r.run_id), ownRunOnly: Boolean(r.own_run_only) };
  return { ...a, collections: cols, updatedAt: iso(r.updated_at) };
};
const mapVer = (r: Row): KbVersionRecord => {
  const a = { itemId: num(r.item_id), version: num(r.version), title: str(r.title) };
  const b = { body: str(r.body ?? ""), blobSha256: opt(r.blob_sha256), meta: asRec(r.meta) };
  return { ...a, ...b, by: str(r.by), at: iso(r.at) };
};
const mapLink = (r: Row): KbLinkRecord => {
  const a = { itemId: num(r.item_id), version: num(r.version) };
  return { ...a, rel: str(r.rel), targetId: num(r.target_id) };
};
const mapItem = (r: Row): KbItemRecord => {
  const body = str(r.body ?? "");
  const content = r.blob_content != null ? str(r.blob_content) : body;
  const a = { itemId: num(r.id), collectionId: str(r.collection_id), runId: opt(r.run_id) };
  const b = { slot: str(r.slot), kind: str(r.kind), ref: str(r.ref), version: num(r.version) };
  const c = { title: str(r.title), body, content, outcome: opt(r.outcome) };
  const d = { authority: num(r.authority), meta: asRec(r.meta), blobSha256: opt(r.blob_sha256) };
  return { ...a, ...b, ...c, ...d, updatedAt: iso(r.updated_at) };
};
const qSql = <T extends Row>(sql: PluginSql, q: S, p: readonly unknown[]) => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(q, p);
};
const withTx = <T>(sql: PluginSql, fn: (tx: PluginSql) => Promise<T>) =>
  sql.begin ? sql.begin(fn) : fn(sql);
const must = <T>(v: T | undefined, msg: S): T => {
  if (v === undefined) throw new ThermiteError("INTERNAL", msg);
  return v;
};

export function createKnowledgeStore(opts: KnowledgeStoreOptions) {
  const { sql, pluginHost, bus } = opts;
  const queryTimeoutMs = opts.queryTimeoutMs ?? 5_000;
  const maxBlobInlineChars = opts.maxBlobInlineChars ?? 2048;

  const memo = new Map<S, boolean>();
  const inFlight = new Map<S, Promise<boolean>>();
  const gen = new Map<S, number>();
  const keysByCol = new Map<S, Set<S>>();
  const runByKey = new Map<S, S | null>();
  const invScope = (colId: S, runId: S | null, insertOnly: boolean) => {
    for (const k of keysByCol.get(colId) ?? []) {
      const kr = runByKey.get(k) ?? null;
      const keep = insertOnly && memo.get(k) !== true && !inFlight.has(k);
      if ((kr !== null && kr !== runId) || keep) continue;
      memo.delete(k);
      inFlight.delete(k);
      gen.set(k, (gen.get(k) ?? 0) + 1);
    }
  };

  async function isScopeEmpty(scope: ScopeArg): Promise<boolean> {
    const cols = uniq(scope.collectionIds).sort();
    if (cols.length === 0) return true;
    const rid = scope.runId || null;
    const key = JSON.stringify([cols, rid]);
    const hit = memo.get(key) ?? inFlight.get(key);
    if (hit !== undefined) return hit;
    const g0 = gen.get(key) ?? 0;
    runByKey.set(key, rid);
    for (const c of cols) (keysByCol.get(c) ?? keysByCol.set(c, new Set()).get(c))?.add(key);
    const q = rid
      ? "SELECT 1 FROM kb_items WHERE collection_id=ANY($1::text[]) AND run_id=$2 LIMIT 1"
      : "SELECT 1 FROM kb_collections WHERE id=ANY($1::text[]) AND item_count>0 LIMIT 1";
    const probe = qSql<Row>(sql, q, rid ? [cols, rid] : [cols])
      .then((rows) => {
        const empty = rows.length === 0;
        if ((gen.get(key) ?? 0) === g0) memo.set(key, empty);
        return empty;
      })
      .finally(() => {
        if (inFlight.get(key) === probe) inFlight.delete(key);
      });
    inFlight.set(key, probe);
    return probe;
  }

  let indexTail: Promise<void> = Promise.resolve();
  let pendingJobs = 0;
  let lastIndexError: unknown = null;

  async function insertBatch(t: PluginSql, job: Job, batch: ReturnType<typeof chunkKbDocument>) {
    if (batch.length === 0) return;
    const [vals, tups]: [unknown[], S[]] = [[], []];
    for (const c of batch) {
      const hp = c.headingPath ? `${job.title} > ${c.headingPath}` : job.title;
      const b = vals.length;
      const a = [job.itemId, job.collectionId, job.runId, c.chunkNo, hp];
      vals.push(...a, c.charStart, c.charEnd, c.content);
      const t1 = `$${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5}`;
      tups.push(`(${t1},$${b + 6},$${b + 7},$${b + 8})`);
    }
    const q = `INSERT INTO kb_chunks (item_id,collection_id,run_id,chunk_no,heading_path,char_start,char_end,content) VALUES ${tups.join(",")}`;
    await qSql(t, q, vals);
  }

  async function indexItem(job: Job): Promise<void> {
    const [cur] = await sql<Row>`SELECT version FROM kb_items WHERE id=${job.itemId}`;
    if (!cur || num(cur.version) !== job.version) return;
    const raw = chunkKbDocument(job.text);
    const fb0 = { chunkNo: 0, headingPath: "", charStart: 0, charEnd: 0, content: job.title };
    const drafts = raw.length > 0 ? raw : job.title.trim() ? [fb0] : [];
    if (drafts.length <= BATCH) {
      await withTx(sql, async (tx) => {
        await tx`DELETE FROM kb_chunks WHERE item_id=${job.itemId}`;
        await insertBatch(tx, job, drafts);
      });
    } else {
      await sql`DELETE FROM kb_chunks WHERE item_id=${job.itemId}`;
      for (let i = 0; i < drafts.length; i += BATCH) {
        await insertBatch(sql, job, drafts.slice(i, i + BATCH));
        if (i + BATCH < drafts.length) await yieldTurn();
      }
    }
    if (pluginHost) {
      try {
        const { itemId, collectionId, version } = job;
        await pluginHost.emitKbItemIndexed({ itemId, collectionId, version });
      } catch (err) {
        lastIndexError = err;
      }
    }
  }

  function enqueueIndex(job: Job, sync: boolean): Promise<void> {
    pendingJobs += 1;
    const run = indexTail.then(() => indexItem(job).finally(() => (pendingJobs -= 1)));
    indexTail = run.then(
      () => undefined,
      (err) => {
        lastIndexError = err;
      },
    );
    return sync ? run : Promise.resolve();
  }

  async function putBlob(content: S, mime = "text/plain", bOpts?: BlobOpts): Promise<KbBlob> {
    let text = content;
    if (bOpts?.blobPath && mime !== "text/plain" && pluginHost) {
      const exts = pluginHost.kb.extractors;
      const ext = exts.find((e) => e.mimeTypes.includes(mime) || e.mimeTypes.includes("*"));
      if (ext) {
        const maxChars = bOpts.maxChars ?? 5_000_000;
        const lim = { maxChars, timeoutMs: queryTimeoutMs };
        const sig = bOpts.signal ?? AbortSignal.timeout(queryTimeoutMs);
        text = (await ext.extract(bOpts.blobPath, lim, sig)).text.slice(0, maxChars);
      }
    }
    const bytes = Buffer.byteLength(text, "utf8");
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    await sql`INSERT INTO kb_blobs (sha256,bytes,mime,content) VALUES (${sha256},${bytes},${mime},${text}) ON CONFLICT (sha256) DO NOTHING`;
    const [r] = await qSql<Row>(sql, Q_BLOB, [sha256]);
    const fb = { sha256, bytes, mime, content: text, extractedAt: new Date().toISOString() };
    return r ? mapBlob(r) : fb;
  }

  const expandGrants = async (base: readonly S[]) => {
    if (base.length === 0) return [];
    const q = "SELECT target_collection FROM kb_grants WHERE grantee_collection=ANY($1::text[])";
    const targets = (await qSql<Row>(sql, q, [base])).map((r) => str(r.target_collection));
    return uniq([...base, ...targets]);
  };
  const getRunScope = async (runId: S): Promise<KbRunScopeRecord | null> => {
    const [r] = await sql<Row>`SELECT * FROM kb_run_scopes WHERE run_id=${runId}`;
    return r ? mapScope(r) : null;
  };
  const searchCtx: KbSearchContext = { sql, pluginHost, queryTimeoutMs, isScopeEmpty };

  return {
    isScopeEmpty,
    async createCollection(i: ColIn): Promise<KbCollection> {
      const [id, kind, cid, desc] = [
        i.collectionId ?? rnd("kbc"),
        i.kind ?? "campaign",
        i.campaignId ?? null,
        i.description ?? null,
      ];
      const [r] =
        await sql<Row>`INSERT INTO kb_collections (id,name,kind,campaign_id,description) VALUES (${id},${i.name},${kind},${cid},${desc}) RETURNING *`;
      return mapCol(must(r, "Failed to create KB collection"));
    },
    async listCollections(f?: ColFilter): Promise<KbCollection[]> {
      return (await qSql<Row>(sql, Q_COLS, [f?.kind ?? null, f?.campaignId ?? null])).map(mapCol);
    },
    async getCollection(id: S): Promise<KbCollection | null> {
      const [r] = await sql<Row>`SELECT * FROM kb_collections WHERE id=${id}`;
      return r ? mapCol(r) : null;
    },
    putBlob,
    async getBlob(sha256: S): Promise<KbBlob | null> {
      const [r] = await qSql<Row>(sql, Q_BLOB, [sha256]);
      return r ? mapBlob(r) : null;
    },
    async writeItem(i: KbWriteItemInput): Promise<KbWriteItemResult> {
      const [col] = await sql`SELECT id FROM kb_collections WHERE id=${i.collectionId}`;
      if (!col) throw new ThermiteError("NOT_FOUND", `Collection "${i.collectionId}" not found.`);
      const mime = i.mime ?? "text/plain";
      const needBlob = mime !== "text/plain" || i.content.length > maxBlobInlineChars;
      const blob = needBlob ? await putBlob(i.content, mime, { blobPath: i.blobPath }) : null;
      const [text, body, sha] = blob
        ? [blob.content, "", blob.sha256]
        : [i.content, i.content, null];
      const kind = i.kind ?? "note";
      const [slot, ref, runId] = [i.slot ?? "owner", i.ref ?? rnd("ref"), i.runId || null];
      const rawAuth = i.authority ?? authorityForKind(kind);
      if (!Number.isFinite(rawAuth) || rawAuth < 0 || rawAuth > 100)
        throw new ThermiteError("VALIDATION_ERROR", `Invalid KB authority: ${str(rawAuth)}`);
      const auth = Math.round(rawAuth);
      const meta = JSON.stringify(i.meta ?? {});
      const uP = [
        i.collectionId,
        runId,
        slot,
        kind,
        ref,
        i.title,
        i.outcome ?? null,
        auth,
        meta,
        sha,
      ];

      const { itemId, version } = await withTx(sql, async (tx) => {
        const row = must((await qSql<Row>(tx, Q_UPSERT, uP))[0], "Failed to upsert KB item");
        const [iid, ver] = [num(row.id), num(row.version)];
        await tx`INSERT INTO kb_versions (item_id,version,title,body,blob_sha256,meta,by,at) VALUES (${iid},${ver},${i.title},${body},${sha},${meta}::jsonb,${i.by ?? "system"},NOW())`;
        for (const l of i.links ?? [])
          await tx`INSERT INTO kb_links (item_id,version,rel,target_id) VALUES (${iid},${ver},${l.rel},${l.targetId}) ON CONFLICT DO NOTHING`;
        const inc = ver === 1 ? 1 : 0;
        await tx`UPDATE kb_collections SET item_count=item_count+${inc},updated_at=NOW() WHERE id=${i.collectionId}`;
        return { itemId: iid, version: ver };
      });

      invScope(i.collectionId, runId, true);
      const ev = {
        type: "kb.index_requested",
        itemId,
        collectionId: i.collectionId,
        version,
        runId,
      };
      if (bus)
        await bus.publishLive(runId ? runLiveSubject(runId, "kb") : "t.run.global.live.kb", ev);
      const job = { itemId, collectionId: i.collectionId, runId, version, title: i.title, text };
      await enqueueIndex(job, Boolean(i.syncIndex));
      return { itemId, version, collectionId: i.collectionId, blobSha256: sha };
    },
    async deleteItem(itemId: number): Promise<boolean> {
      const del = await withTx(sql, async (tx) => {
        const [r] =
          await tx<Row>`DELETE FROM kb_items WHERE id=${itemId} RETURNING collection_id,run_id`;
        if (!r) return null;
        await tx`UPDATE kb_collections SET item_count=GREATEST(item_count-1,0),updated_at=NOW() WHERE id=${str(r.collection_id)}`;
        return { collectionId: str(r.collection_id), runId: opt(r.run_id) };
      });
      if (!del) return false;
      invScope(del.collectionId, del.runId, false);
      return true;
    },
    async getItem(itemId: number): Promise<KbItemRecord | null> {
      const [r] = await qSql<Row>(sql, Q_ITEM, [itemId]);
      return r ? mapItem(r) : null;
    },
    async listVersions(itemId: number): Promise<KbVersionRecord[]> {
      return (await qSql<Row>(sql, Q_VER, [itemId])).map(mapVer);
    },
    async listLinks(itemId: number, ver?: number): Promise<KbLinkRecord[]> {
      const rows =
        ver !== undefined
          ? await sql<Row>`SELECT * FROM kb_links WHERE item_id=${itemId} AND version=${ver} ORDER BY rel,target_id`
          : await sql<Row>`SELECT * FROM kb_links WHERE item_id=${itemId} ORDER BY version,rel,target_id`;
      return rows.map(mapLink);
    },
    async flushIndexQueue() {
      while (pendingJobs > 0) await indexTail;
      await indexTail;
    },
    getLastIndexError: () => lastIndexError,
    async grantCollection(grantee: S, target: S, grantedBy: S): Promise<KbGrantRecord> {
      const ids = uniq([grantee, target]);
      const q = "SELECT id FROM kb_collections WHERE id=ANY($1::text[])";
      if ((await qSql<Row>(sql, q, [ids])).length < ids.length)
        throw new ThermiteError("NOT_FOUND", "Grantee or target KB collection not found.");
      const [r] = await qSql<Row>(sql, Q_GRANT, [grantee, target, grantedBy]);
      return mapGrant(must(r, "Failed to save KB grant"));
    },
    async revokeGrant(grantee: S, target: S) {
      const r =
        await sql`DELETE FROM kb_grants WHERE grantee_collection=${grantee} AND target_collection=${target} RETURNING target_collection`;
      return r.length > 0;
    },
    async listGrants(grantee?: S) {
      const q = grantee
        ? "SELECT * FROM kb_grants WHERE grantee_collection=$1 ORDER BY target_collection"
        : "SELECT * FROM kb_grants ORDER BY grantee_collection,target_collection";
      return (await qSql<Row>(sql, q, grantee ? [grantee] : [])).map(mapGrant);
    },
    async setRunScope(runId: S, o: ScopeSet) {
      const p = [runId, Boolean(o.ownRunOnly), uniq(o.collections ?? [])];
      return mapScope(must((await qSql<Row>(sql, Q_SCOPE, p))[0], "Failed to set KB run scope"));
    },
    getRunScope,
    async resolveReadableCollections(i?: ResolveReadableInput): Promise<ResolvedScope> {
      const byCamps = async (cs: readonly S[]) =>
        cs.length === 0
          ? []
          : (
              await qSql<Row>(
                sql,
                "SELECT id FROM kb_collections WHERE campaign_id=ANY($1::text[]) ORDER BY id",
                [cs],
              )
            ).map((r) => str(r.id));
      let seed: S[] | null = null;
      if (i?.granteeCollection !== undefined) {
        seed = await expandGrants([i.granteeCollection]);
      } else if (i?.campaignId !== undefined || i?.campaignIds !== undefined) {
        const cids =
          i.campaignId !== undefined && i.campaignIds !== undefined
            ? i.campaignIds.includes(i.campaignId)
              ? [i.campaignId]
              : []
            : i.campaignId !== undefined
              ? [i.campaignId]
              : uniq(i.campaignIds ?? []);
        seed = await expandGrants(await byCamps(cids));
      }
      const runId = i?.runId || undefined;
      let runAllowed: S[] | null = null;
      let ownRunOnly = false;
      if (runId) {
        const rs = await getRunScope(runId);
        ownRunOnly = rs ? rs.ownRunOnly : true;
        if (rs) runAllowed = rs.collections.length ? await expandGrants(rs.collections) : [];
      }
      const req = i?.collectionIds !== undefined ? uniq(i.collectionIds) : null;
      const axes = [seed, runAllowed, req].filter((x): x is S[] => x !== null);
      const collectionIds =
        axes.length === 0
          ? (await sql<Row>`SELECT id FROM kb_collections ORDER BY id`).map((r) => str(r.id))
          : axes.reduce((acc, cur) => {
              const s = new Set(cur);
              return acc.filter((id) => s.has(id));
            });
      return { collectionIds, ownRunOnly, ...(runId ? { runId } : {}) };
    },
    search: (i: KbSearchInput) => searchKnowledge(searchCtx, i),
    findExactQuote: (q: S, s: KbScopeFilter, limit?: number) =>
      findExactQuote(searchCtx, q, s, limit),
  };
}
