import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { runLiveSubject } from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import {
  authorityForKind,
  chunkKbDocument,
  isAttemptLogPath,
  type KbExtractMeta,
  type KbScopeFilter,
  listAncestorPaths,
  normalizeKbPath,
  validateKbPath,
} from "@thermite/core/kb";
import type { ControlState } from "@thermite/core/machine";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import type { ControlBus } from "../bus/index.ts";
import {
  findExactQuote,
  type KbSearchContext,
  type KbSearchInput,
  searchKnowledge,
} from "./search.ts";
import {
  buildKbTreeEntries,
  type KbTreeEntry,
  type KbTreeFileInput,
  projectVirtualAttemptLogTreeFiles,
} from "./virtual-attempt-log.ts";

type S = string;
type Row = Record<S, unknown>;
type R<T> = Readonly<T>;
type Rec = R<Row>;
type Job = { itemId: number; collectionId: S; runId: S | null; version: number; title: S; text: S };

export const DEFAULT_KB_QUERY_TIMEOUT_MS = 5_000;
export const DEFAULT_KB_EXTRACT_TIMEOUT_MS = 15_000;
export const MAX_KB_UPLOAD_DECODED_BYTES = 10 * 1024 * 1024;

export type KbCollectionKind = "campaign" | "shared" | "private";
type C1 = { collectionId: S; name: S; kind: KbCollectionKind; campaignId?: S; description?: S };
export type KbCollection = R<
  C1 & { autoGrantNewCampaigns: boolean; itemCount: number; updatedAt: S }
>;
export type KbCreateCollectionInput = R<{
  collectionId?: S;
  name: S;
  kind?: KbCollectionKind;
  campaignId?: S;
  description?: S;
  autoGrantNewCampaigns?: boolean;
}>;
export type KbUpdateCollectionPatch = R<{
  name?: S;
  description?: S | null;
  autoGrantNewCampaigns?: boolean;
}>;
export type KbBlob = R<{
  sha256: S;
  bytes: number;
  mime: S;
  content: S;
  filename: S | null;
  rawSha256: S | null;
  extractedAt: S;
}>;
export type KbLinkInput = R<{ rel: S; targetId: number }>;
export type KbLinkRecord = R<{ itemId: number; version: number; rel: S; targetId: number }>;
type W1 = {
  collectionId: S;
  runId?: S | null;
  slot?: S;
  kind?: S;
  ref?: S;
  path?: S;
  title: S;
  content: S;
};
type W2 = {
  mime?: S;
  blobPath?: S;
  filename?: S;
  outcome?: S | null;
  authority?: number;
  expectedVersion?: number;
  meta?: Rec;
  by?: S;
};
export type KbWriteItemInput = R<W1 & W2 & { links?: readonly KbLinkInput[]; syncIndex?: boolean }>;
type WR1 = { itemId: number; version: number; collectionId: S; path: S; blobSha256: S | null };
export type KbWriteItemResult = R<WR1>;
export type KbUpdateItemPatch = R<{
  title?: S;
  content?: S;
  path?: S | null;
  kind?: S;
  tags?: readonly S[];
  meta?: Rec;
  outcome?: S | null;
  authority?: number;
  expectedVersion?: number;
  by?: S;
  syncIndex?: boolean;
}>;
type I1 = { itemId: number; collectionId: S; runId: S | null; slot: S; kind: S; ref: S; path: S };
type I2 = { version: number; title: S; body: S; content: S; outcome: S | null; authority: number };
export type KbItemRecord = R<
  I1 &
    I2 & {
      mime?: S;
      filename?: S;
      rawSha256?: S;
      meta: Rec;
      blobSha256: S | null;
      updatedAt: S;
    }
>;
type V1 = { itemId: number; version: number; title: S; body: S; path: S; blobSha256: S | null };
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
  includeGranted?: boolean;
};
export type ResolveReadableInput = R<RI1>;
export type ResolvedScope = R<{ collectionIds: S[]; ownRunOnly: boolean; runId?: S }>;
export type KbListTreeOptions = R<{
  collectionId: S;
  runId?: S;
  prefix?: S;
  depth?: number;
  includeTranscripts?: boolean;
  state?: ControlState;
  campaignId?: S;
  includeHidden?: boolean;
  virtualFiles?: readonly KbTreeFileInput[];
}>;
export type KbListTreeResult = R<{
  collectionId: S;
  prefix: S;
  entries: readonly KbTreeEntry[];
}>;
export type KbUploadBlobInput = R<{
  collectionId: S;
  filename: S;
  mime?: S;
  data?: Buffer | Uint8Array | S;
  contentBase64?: S;
  path?: S;
  title?: S;
  kind?: S;
  tags?: readonly S[];
  runId?: S | null;
  slot?: S;
  by?: S;
  meta?: Rec;
  signal?: AbortSignal;
  syncIndex?: boolean;
}>;
export type KbUploadBlobResult = R<{
  itemId: number;
  version: number;
  versionId: S;
  collectionId: S;
  path: S;
  filename: S;
  mime: S;
  rawSha256: S;
  sizeBytes: number;
  extractedChars: number;
  pages?: number;
}>;
type O1 = { sql: PluginSql; pluginHost?: PluginHost; bus?: ControlBus };
type O2 = {
  dataDir?: S;
  blobsDir?: S;
  queryTimeoutMs?: number;
  extractTimeoutMs?: number;
  maxBlobInlineChars?: number;
};
export type KnowledgeStoreOptions = R<O1 & O2>;
export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>;
type ScopeArg = { collectionIds: readonly S[]; runId?: S | null };
type BlobOpts = {
  blobPath?: S;
  filename?: S;
  rawSha256?: S;
  signal?: AbortSignal;
  maxChars?: number;
};
type ColFilter = { kind?: KbCollectionKind; campaignId?: S };
type ScopeSet = { ownRunOnly?: boolean; collections?: readonly S[] };

const BATCH = 200;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DIRECT_TEXT_MIMES = new Set<S>([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/x-ndjson",
  "application/yaml",
  "text/yaml",
  "text/x-yaml",
  "application/toml",
  "text/x-shellscript",
]);
const EXT_MIMES: R<Record<S, S>> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/plain",
  ".mjs": "text/plain",
  ".py": "text/plain",
  ".c": "text/plain",
  ".cc": "text/plain",
  ".cpp": "text/plain",
  ".cu": "text/plain",
  ".h": "text/plain",
  ".hpp": "text/plain",
  ".rs": "text/plain",
  ".zig": "text/plain",
  ".sh": "text/x-shellscript",
  ".sql": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const [str, num] = [String, Number];
const opt = (v: unknown): S | null => (v == null ? null : str(v));
const iso = (v: unknown): S => (v instanceof Date ? v.toISOString() : str(v));
const rnd = (p: S) => `${p}_${randomBytes(8).toString("hex")}`;
const yieldTurn = () => new Promise<void>((r) => setImmediate(r));
const uniq = (a: readonly S[]) => [...new Set(a)];
const escLike = (s: S) => s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
const asRec = (v: unknown): Row =>
  (typeof v === "string" ? JSON.parse(v) : v && typeof v === "object" ? v : {}) as Row;
const isPgUniqueErr = (e: unknown): boolean =>
  Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");

const parseKindStrict = (raw: unknown): KbCollectionKind => {
  if (raw === "campaign" || raw === "shared" || raw === "private") return raw;
  throw new ThermiteError("VALIDATION_ERROR", `Invalid KB collection kind "${str(raw)}".`);
};
const parseKindRow = (raw: unknown): KbCollectionKind =>
  raw === "shared" ? "shared" : raw === "private" ? "private" : "campaign";

const Q_UPSERT = `INSERT INTO kb_items (collection_id,run_id,slot,kind,ref,version,title,outcome,authority,meta,blob_sha256,path,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9::jsonb,$10,$11,NOW()) ON CONFLICT (collection_id,run_id,slot,kind,ref) DO UPDATE SET version=kb_items.version+1,title=EXCLUDED.title,outcome=EXCLUDED.outcome,authority=EXCLUDED.authority,meta=EXCLUDED.meta,blob_sha256=EXCLUDED.blob_sha256,path=CASE WHEN EXCLUDED.path<>'' THEN EXCLUDED.path ELSE kb_items.path END,updated_at=NOW() WHERE ($12::int IS NULL OR kb_items.version=$12::int) RETURNING id,version,path`;
const Q_ITEM = `SELECT i.*,v.body,b.content AS blob_content,b.mime AS blob_mime,b.filename AS blob_filename,b.raw_sha256 AS blob_raw_sha256 FROM kb_items i LEFT JOIN kb_versions v ON v.item_id=i.id AND v.version=i.version LEFT JOIN kb_blobs b ON b.sha256=i.blob_sha256 WHERE i.id=$1`;
const Q_SCOPE = `INSERT INTO kb_run_scopes (run_id,own_run_only,collections,updated_at) VALUES ($1,$2,$3::text[],NOW()) ON CONFLICT (run_id) DO UPDATE SET own_run_only=EXCLUDED.own_run_only,collections=EXCLUDED.collections,updated_at=NOW() RETURNING run_id,own_run_only,collections,updated_at`;
const Q_COLS = `SELECT * FROM kb_collections WHERE ($1::text IS NULL OR kind=$1) AND ($2::text IS NULL OR campaign_id=$2) ORDER BY updated_at DESC,id ASC`;
const Q_VER = `SELECT item_id,version,title,body,path,blob_sha256,meta,by,at FROM kb_versions WHERE item_id=$1 ORDER BY version ASC`;
const Q_BLOB = `SELECT sha256,bytes,mime,content,filename,raw_sha256,extracted_at FROM kb_blobs WHERE sha256=$1`;
const Q_GRANT = `INSERT INTO kb_grants (grantee_collection,target_collection,granted_by,granted_at) VALUES ($1,$2,$3,NOW()) ON CONFLICT (grantee_collection,target_collection) DO UPDATE SET granted_by=EXCLUDED.granted_by,granted_at=NOW() RETURNING *`;

const mapCol = (r: Row): KbCollection => {
  const kind = parseKindRow(r.kind);
  const a = {
    collectionId: str(r.id),
    name: str(r.name),
    kind,
    autoGrantNewCampaigns: Boolean(r.auto_grant_new_campaigns),
    itemCount: num(r.item_count ?? 0),
  };
  const b = {
    ...(r.campaign_id != null ? { campaignId: str(r.campaign_id) } : {}),
    ...(r.description != null ? { description: str(r.description) } : {}),
  };
  return { ...a, ...b, updatedAt: iso(r.updated_at) };
};
const mapBlob = (r: Row): KbBlob => {
  const a = { sha256: str(r.sha256), bytes: num(r.bytes), mime: str(r.mime) };
  return {
    ...a,
    content: str(r.content),
    filename: opt(r.filename),
    rawSha256: opt(r.raw_sha256),
    extractedAt: iso(r.extracted_at),
  };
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
  const a = {
    itemId: num(r.item_id),
    version: num(r.version),
    title: str(r.title),
    path: str(r.path ?? ""),
  };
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
  const meta = asRec(r.meta);
  const mime =
    typeof meta.mime === "string" && meta.mime
      ? meta.mime
      : r.blob_mime != null
        ? str(r.blob_mime)
        : undefined;
  const filename =
    typeof meta.filename === "string" && meta.filename
      ? meta.filename
      : r.blob_filename != null
        ? str(r.blob_filename)
        : undefined;
  const rawSha256 =
    typeof meta.rawSha256 === "string" && meta.rawSha256
      ? meta.rawSha256
      : r.blob_raw_sha256 != null
        ? str(r.blob_raw_sha256)
        : undefined;
  const a = {
    itemId: num(r.id),
    collectionId: str(r.collection_id),
    runId: opt(r.run_id),
    path: str(r.path ?? ""),
  };
  const b = { slot: str(r.slot), kind: str(r.kind), ref: str(r.ref), version: num(r.version) };
  const c = { title: str(r.title), body, content, outcome: opt(r.outcome) };
  const d = {
    authority: num(r.authority),
    meta,
    blobSha256: opt(r.blob_sha256),
    ...(mime ? { mime } : {}),
    ...(filename ? { filename } : {}),
    ...(rawSha256 ? { rawSha256 } : {}),
  };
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

export function assertValidMutableKbPath(rawPath: S | undefined | null): S {
  if (rawPath === undefined || rawPath === null || rawPath === "") return "";
  if (isAttemptLogPath(rawPath)) {
    throw new ThermiteError("FORBIDDEN", 'Paths under "attempt-log/" are virtual and read-only.');
  }
  const checked = validateKbPath(rawPath);
  if (!checked.ok) {
    throw new ThermiteError("VALIDATION_ERROR", checked.error);
  }
  if (isAttemptLogPath(checked.path)) {
    throw new ThermiteError("FORBIDDEN", 'Paths under "attempt-log/" are virtual and read-only.');
  }
  return checked.path;
}

function sanitizeUploadFilename(raw: S): S {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new ThermiteError("VALIDATION_ERROR", "Upload filename must be 1..256 characters.");
  }
  if (trimmed.includes("\0") || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Upload filename must not contain path separators.",
    );
  }
  if (trimmed === "." || trimmed === "..") {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid upload filename.");
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new ThermiteError("VALIDATION_ERROR", "Upload filename contains control characters.");
    }
  }
  return trimmed;
}

function inferMimeForUpload(rawMime: S | undefined, filename: S): S {
  const explicit = rawMime?.split(";", 1)[0]?.trim().toLowerCase();
  if (explicit) return explicit;
  const dot = filename.lastIndexOf(".");
  if (dot >= 0) {
    const ext = filename.slice(dot).toLowerCase();
    const mapped = EXT_MIMES[ext];
    if (mapped) return mapped;
  }
  return "application/octet-stream";
}

function decodeBase64Strict(raw: S): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid base64 payload in contentBase64.");
  }
  return Buffer.from(cleaned, "base64");
}

async function assertPathInsideDir(targetPath: S, rootDir: S): Promise<S> {
  const rootResolved = resolve(rootDir);
  let rootReal = rootResolved;
  try {
    rootReal = await realpath(rootResolved);
  } catch (err) {
    void err;
    rootReal = rootResolved;
  }
  let targetReal: S;
  try {
    targetReal = await realpath(targetPath);
  } catch (err) {
    void err;
    targetReal = resolve(targetPath);
  }
  const rel = relative(rootReal, targetReal);
  if (
    !rel ||
    rel.startsWith("..") ||
    rel.includes(`..${sep}`) ||
    resolve(rootReal, rel) !== targetReal
  ) {
    throw new ThermiteError("FORBIDDEN", "Blob path escapes configured kb-blobs directory.");
  }
  return targetReal;
}

async function assertNoPathCollision(
  tx: PluginSql,
  collectionId: S,
  itemPath: S,
  excludeItemId?: number,
): Promise<void> {
  if (!itemPath) return;
  const excl = excludeItemId ?? null;
  const ancestors = listAncestorPaths(itemPath);
  if (ancestors.length > 0) {
    const [ancHit] = await qSql<Row>(
      tx,
      "SELECT id,path FROM kb_items WHERE collection_id=$1 AND path=ANY($2::text[]) AND ($3::bigint IS NULL OR id<>$3) LIMIT 1",
      [collectionId, ancestors, excl],
    );
    if (ancHit) {
      throw new ThermiteError(
        "CONFLICT",
        `KB path "${itemPath}" collides with existing file at ancestor "${str(ancHit.path)}".`,
      );
    }
  }
  const [childHit] = await qSql<Row>(
    tx,
    "SELECT id,path FROM kb_items WHERE collection_id=$1 AND path LIKE $2 ESCAPE '\\' AND ($3::bigint IS NULL OR id<>$3) LIMIT 1",
    [collectionId, `${escLike(itemPath)}/%`, excl],
  );
  if (childHit) {
    throw new ThermiteError(
      "CONFLICT",
      `KB path "${itemPath}" collides with existing directory containing "${str(childHit.path)}".`,
    );
  }
}

export function createKnowledgeStore(opts: KnowledgeStoreOptions) {
  const { sql, pluginHost, bus } = opts;
  const queryTimeoutMs = opts.queryTimeoutMs ?? DEFAULT_KB_QUERY_TIMEOUT_MS;
  const extractTimeoutMs = opts.extractTimeoutMs ?? DEFAULT_KB_EXTRACT_TIMEOUT_MS;
  const maxBlobInlineChars = opts.maxBlobInlineChars ?? 2048;
  const blobsDir = opts.blobsDir
    ? resolve(opts.blobsDir)
    : opts.dataDir
      ? resolve(opts.dataDir, "kb-blobs")
      : undefined;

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

  async function removeDiskBlobIfOrphan(rawSha256: S): Promise<void> {
    if (!blobsDir || !SHA256_HEX_RE.test(rawSha256)) return;
    const [stillRef] = await qSql<Row>(sql, "SELECT 1 FROM kb_blobs WHERE raw_sha256=$1 LIMIT 1", [
      rawSha256,
    ]);
    if (stillRef) return;
    const target = join(blobsDir, rawSha256);
    try {
      await unlink(target);
    } catch (err) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (code !== "ENOENT") lastIndexError = err;
    }
  }

  async function putBlob(content: S, mime = "text/plain", bOpts?: BlobOpts): Promise<KbBlob> {
    let text = content;
    if (bOpts?.blobPath && mime !== "text/plain" && pluginHost) {
      const exts = pluginHost.kb.extractors;
      const ext = exts.find((e) => e.mimeTypes.includes(mime) || e.mimeTypes.includes("*"));
      if (ext) {
        const extractPath = blobsDir
          ? await assertPathInsideDir(bOpts.blobPath, blobsDir)
          : bOpts.blobPath;
        const maxChars = bOpts.maxChars ?? 5_000_000;
        const lim = { maxChars, timeoutMs: extractTimeoutMs };
        const tSig = AbortSignal.timeout(extractTimeoutMs);
        const sig = bOpts.signal ? AbortSignal.any([bOpts.signal, tSig]) : tSig;
        const meta: KbExtractMeta = {
          mime,
          ...(bOpts.filename ? { filename: bOpts.filename } : {}),
        };
        text = (await ext.extract(extractPath, lim, sig, meta)).text.slice(0, maxChars);
      }
    }
    const bytes = Buffer.byteLength(text, "utf8");
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    await sql`INSERT INTO kb_blobs (sha256,bytes,mime,content,filename,raw_sha256) VALUES (${sha256},${bytes},${mime},${text},${bOpts?.filename ?? null},${bOpts?.rawSha256 ?? null}) ON CONFLICT (sha256) DO NOTHING`;
    const [r] = await qSql<Row>(sql, Q_BLOB, [sha256]);
    const fb: KbBlob = {
      sha256,
      bytes,
      mime,
      content: text,
      filename: bOpts?.filename ?? null,
      rawSha256: bOpts?.rawSha256 ?? null,
      extractedAt: new Date().toISOString(),
    };
    return r ? mapBlob(r) : fb;
  }

  const expandGrants = async (base: readonly S[]) => {
    if (base.length === 0) return [];
    const q =
      "SELECT g.target_collection FROM kb_grants g JOIN kb_collections c ON c.id=g.target_collection WHERE g.grantee_collection=ANY($1::text[]) AND c.kind<>'private'";
    const targets = (await qSql<Row>(sql, q, [base])).map((r) => str(r.target_collection));
    return uniq([...base, ...targets]);
  };
  const getRunScope = async (runId: S): Promise<KbRunScopeRecord | null> => {
    const [r] = await sql<Row>`SELECT * FROM kb_run_scopes WHERE run_id=${runId}`;
    return r ? mapScope(r) : null;
  };
  const searchCtx: KbSearchContext = { sql, pluginHost, queryTimeoutMs, isScopeEmpty };

  async function applyAutoGrantsForCampaign(
    tx: PluginSql,
    campaignCollectionId: S,
    grantedBy = "system:auto_grant",
  ): Promise<number> {
    const rows = await qSql<Row>(
      tx,
      "INSERT INTO kb_grants (grantee_collection,target_collection,granted_by,granted_at) SELECT $1,id,$2,NOW() FROM kb_collections WHERE kind='shared' AND auto_grant_new_campaigns=TRUE AND id<>$1 ON CONFLICT (grantee_collection,target_collection) DO NOTHING RETURNING target_collection",
      [campaignCollectionId, grantedBy],
    );
    return rows.length;
  }

  return {
    isScopeEmpty,
    blobsDir,
    extractTimeoutMs,
    async createCollection(i: KbCreateCollectionInput): Promise<KbCollection> {
      const kind = i.kind !== undefined ? parseKindStrict(i.kind) : "campaign";
      const autoGrant = Boolean(i.autoGrantNewCampaigns);
      if (autoGrant && kind !== "shared") {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          'autoGrantNewCampaigns can only be enabled on "shared" collections.',
        );
      }
      if (kind === "private" && i.campaignId) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Private collections cannot be bound to a campaign.",
        );
      }
      const [id, cid, desc] = [
        i.collectionId ?? rnd("kbc"),
        i.campaignId ?? null,
        i.description ?? null,
      ];
      return withTx(sql, async (tx) => {
        const [r] = await tx<Row>`
          INSERT INTO kb_collections (id,name,kind,campaign_id,description,auto_grant_new_campaigns)
          VALUES (${id},${i.name},${kind},${cid},${desc},${autoGrant})
          RETURNING *
        `;
        const col = mapCol(must(r, "Failed to create KB collection"));
        if (kind === "campaign") {
          await applyAutoGrantsForCampaign(tx, col.collectionId);
        }
        return col;
      });
    },
    async updateCollection(collectionId: S, patch: KbUpdateCollectionPatch): Promise<KbCollection> {
      return withTx(sql, async (tx) => {
        const [curRow] = await tx<Row>`
          SELECT * FROM kb_collections WHERE id=${collectionId} FOR UPDATE
        `;
        if (!curRow) {
          throw new ThermiteError("NOT_FOUND", `Collection "${collectionId}" not found.`);
        }
        const cur = mapCol(curRow);
        if (patch.autoGrantNewCampaigns !== undefined && cur.kind !== "shared") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            'autoGrantNewCampaigns is only allowed on "shared" collections.',
          );
        }
        let nextName = cur.name;
        if (patch.name !== undefined) {
          nextName = patch.name.trim();
          if (!nextName) {
            throw new ThermiteError("VALIDATION_ERROR", "Collection name cannot be empty.");
          }
        }
        const nextDesc =
          patch.description !== undefined ? patch.description : (cur.description ?? null);
        const nextAutoGrant =
          patch.autoGrantNewCampaigns !== undefined
            ? patch.autoGrantNewCampaigns
            : cur.autoGrantNewCampaigns;
        const [updated] = await tx<Row>`
          UPDATE kb_collections
          SET name=${nextName}, description=${nextDesc}, auto_grant_new_campaigns=${nextAutoGrant}, updated_at=NOW()
          WHERE id=${collectionId}
          RETURNING *
        `;
        return mapCol(must(updated, "Failed to update KB collection"));
      });
    },
    async applyAutoGrantsForCampaign(
      campaignCollectionId: S,
      grantedBy = "system:auto_grant",
    ): Promise<number> {
      const [col] =
        await sql<Row>`SELECT id,kind FROM kb_collections WHERE id=${campaignCollectionId}`;
      if (!col) {
        throw new ThermiteError("NOT_FOUND", `Collection "${campaignCollectionId}" not found.`);
      }
      if (parseKindRow(col.kind) !== "campaign") {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Collection "${campaignCollectionId}" is not a campaign collection.`,
        );
      }
      return applyAutoGrantsForCampaign(sql, campaignCollectionId, grantedBy);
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
      const validatedPath = assertValidMutableKbPath(i.path);
      if (
        i.expectedVersion !== undefined &&
        (!Number.isSafeInteger(i.expectedVersion) || i.expectedVersion < 1)
      ) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid expectedVersion: ${str(i.expectedVersion)}`,
        );
      }
      const [col] = await sql`SELECT id FROM kb_collections WHERE id=${i.collectionId}`;
      if (!col) throw new ThermiteError("NOT_FOUND", `Collection "${i.collectionId}" not found.`);
      const mime = i.mime ?? "text/plain";
      const needBlob = mime !== "text/plain" || i.content.length > maxBlobInlineChars;
      const blob = needBlob
        ? await putBlob(i.content, mime, { blobPath: i.blobPath, filename: i.filename })
        : null;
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
      const expVer = i.expectedVersion ?? null;

      const { itemId, version, finalPath } = await withTx(sql, async (tx) => {
        const [locked] = await tx<Row>`
          SELECT id FROM kb_collections WHERE id=${i.collectionId} FOR UPDATE
        `;
        if (!locked) {
          throw new ThermiteError("NOT_FOUND", `Collection "${i.collectionId}" not found.`);
        }
        const [existing] = await qSql<Row>(
          tx,
          "SELECT id,version,path FROM kb_items WHERE collection_id=$1 AND run_id IS NOT DISTINCT FROM $2 AND slot=$3 AND kind=$4 AND ref=$5",
          [i.collectionId, runId, slot, kind, ref],
        );
        if (expVer !== null && (!existing || num(existing.version) !== expVer)) {
          throw new ThermiteError(
            "CONFLICT",
            `KB item version conflict: expected version ${expVer}, found ${existing ? num(existing.version) : "none"}.`,
          );
        }
        const effectivePath = validatedPath || (existing ? str(existing.path ?? "") : "");
        if (effectivePath) {
          await assertNoPathCollision(
            tx,
            i.collectionId,
            effectivePath,
            existing ? num(existing.id) : undefined,
          );
        }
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
          validatedPath,
          expVer,
        ];
        let rows: Row[];
        try {
          rows = await qSql<Row>(tx, Q_UPSERT, uP);
        } catch (err) {
          if (isPgUniqueErr(err)) {
            throw new ThermiteError(
              "CONFLICT",
              `KB item path "${effectivePath || validatedPath}" already exists in collection "${i.collectionId}".`,
            );
          }
          throw err;
        }
        const row = rows[0];
        if (!row) {
          throw new ThermiteError(
            "CONFLICT",
            `KB item version conflict (expectedVersion=${str(expVer)}).`,
          );
        }
        const [iid, ver, storedPath] = [num(row.id), num(row.version), str(row.path ?? "")];
        await tx`INSERT INTO kb_versions (item_id,version,title,body,path,blob_sha256,meta,by,at) VALUES (${iid},${ver},${i.title},${body},${storedPath},${sha},${meta}::jsonb,${i.by ?? "system"},NOW())`;
        for (const l of i.links ?? [])
          await tx`INSERT INTO kb_links (item_id,version,rel,target_id) VALUES (${iid},${ver},${l.rel},${l.targetId}) ON CONFLICT DO NOTHING`;
        const inc = ver === 1 ? 1 : 0;
        await tx`UPDATE kb_collections SET item_count=item_count+${inc},updated_at=NOW() WHERE id=${i.collectionId}`;
        return { itemId: iid, version: ver, finalPath: storedPath };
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
      return { itemId, version, collectionId: i.collectionId, path: finalPath, blobSha256: sha };
    },
    async updateItem(itemId: number, patch: KbUpdateItemPatch): Promise<KbItemRecord> {
      if (!Number.isSafeInteger(itemId) || itemId <= 0) {
        throw new ThermiteError("VALIDATION_ERROR", `Invalid KB itemId "${str(itemId)}".`);
      }
      if (
        patch.expectedVersion !== undefined &&
        (!Number.isSafeInteger(patch.expectedVersion) || patch.expectedVersion < 1)
      ) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid expectedVersion: ${str(patch.expectedVersion)}`,
        );
      }
      if (patch.title !== undefined && !patch.title.trim()) {
        throw new ThermiteError("VALIDATION_ERROR", "KB item title cannot be empty.");
      }
      if (
        patch.authority !== undefined &&
        (!Number.isFinite(patch.authority) || patch.authority < 0 || patch.authority > 100)
      ) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid KB authority: ${str(patch.authority)}`,
        );
      }
      const nextPathParam =
        patch.path !== undefined
          ? patch.path === null || patch.path === ""
            ? ""
            : assertValidMutableKbPath(patch.path)
          : undefined;

      const [peek] = await sql<Row>`SELECT collection_id,path FROM kb_items WHERE id=${itemId}`;
      if (!peek) throw new ThermiteError("NOT_FOUND", `KB item "${itemId}" not found.`);
      if (isAttemptLogPath(str(peek.path ?? ""))) {
        throw new ThermiteError(
          "FORBIDDEN",
          'Paths under "attempt-log/" are virtual and read-only.',
        );
      }
      const colId = str(peek.collection_id);

      let newBlob: KbBlob | null = null;
      if (patch.content !== undefined && patch.content.length > maxBlobInlineChars) {
        newBlob = await putBlob(patch.content, "text/plain");
      }

      const updated = await withTx(sql, async (tx) => {
        await tx`SELECT id FROM kb_collections WHERE id=${colId} FOR UPDATE`;
        const [curRow] = await qSql<Row>(tx, Q_ITEM, [itemId]);
        if (!curRow) throw new ThermiteError("NOT_FOUND", `KB item "${itemId}" not found.`);
        const cur = mapItem(curRow);
        if (isAttemptLogPath(cur.path)) {
          throw new ThermiteError(
            "FORBIDDEN",
            'Paths under "attempt-log/" are virtual and read-only.',
          );
        }
        if (patch.expectedVersion !== undefined && cur.version !== patch.expectedVersion) {
          throw new ThermiteError(
            "CONFLICT",
            `KB item "${itemId}" version conflict: expected ${patch.expectedVersion}, actual ${cur.version}.`,
          );
        }

        const nextTitle = patch.title !== undefined ? patch.title.trim() : cur.title;
        const nextKind = patch.kind !== undefined ? patch.kind : cur.kind;
        const nextPath = nextPathParam !== undefined ? nextPathParam : cur.path;
        const nextOutcome = patch.outcome !== undefined ? patch.outcome : cur.outcome;
        const nextAuth =
          patch.authority !== undefined
            ? Math.round(patch.authority)
            : patch.kind !== undefined && patch.kind !== cur.kind
              ? authorityForKind(nextKind)
              : cur.authority;
        const nextMetaObj: Row = {
          ...cur.meta,
          ...(patch.meta ?? {}),
          ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
        };
        const nextMetaJson = JSON.stringify(nextMetaObj);

        const nextContent = patch.content !== undefined ? patch.content : cur.content;
        const nextBody = patch.content !== undefined ? (newBlob ? "" : patch.content) : cur.body;
        const nextBlobSha =
          patch.content !== undefined ? (newBlob ? newBlob.sha256 : null) : cur.blobSha256;

        if (nextPath) {
          await assertNoPathCollision(tx, cur.collectionId, nextPath, itemId);
        }

        const expVer = patch.expectedVersion ?? null;
        let rows: Row[];
        try {
          rows = await qSql<Row>(
            tx,
            "UPDATE kb_items SET version=version+1,title=$2,kind=$3,path=$4,outcome=$5,authority=$6,meta=$7::jsonb,blob_sha256=$8,updated_at=NOW() WHERE id=$1 AND ($9::int IS NULL OR version=$9::int) RETURNING id,version",
            [
              itemId,
              nextTitle,
              nextKind,
              nextPath,
              nextOutcome,
              nextAuth,
              nextMetaJson,
              nextBlobSha,
              expVer,
            ],
          );
        } catch (err) {
          if (isPgUniqueErr(err)) {
            throw new ThermiteError(
              "CONFLICT",
              `KB item update conflicts with existing path "${nextPath}" or identity in collection "${cur.collectionId}".`,
            );
          }
          throw err;
        }
        const row = rows[0];
        if (!row) {
          throw new ThermiteError(
            "CONFLICT",
            `KB item "${itemId}" version conflict (expected ${str(expVer)}).`,
          );
        }
        const ver = num(row.version);
        await tx`INSERT INTO kb_versions (item_id,version,title,body,path,blob_sha256,meta,by,at) VALUES (${itemId},${ver},${nextTitle},${nextBody},${nextPath},${nextBlobSha},${nextMetaJson}::jsonb,${patch.by ?? "system"},NOW())`;
        await tx`UPDATE kb_collections SET updated_at=NOW() WHERE id=${cur.collectionId}`;
        return {
          collectionId: cur.collectionId,
          runId: cur.runId,
          version: ver,
          title: nextTitle,
          text: nextContent,
        };
      });

      invScope(updated.collectionId, updated.runId, true);
      const ev = {
        type: "kb.index_requested",
        itemId,
        collectionId: updated.collectionId,
        version: updated.version,
        runId: updated.runId,
      };
      if (bus) {
        await bus.publishLive(
          updated.runId ? runLiveSubject(updated.runId, "kb") : "t.run.global.live.kb",
          ev,
        );
      }
      await enqueueIndex(
        {
          itemId,
          collectionId: updated.collectionId,
          runId: updated.runId,
          version: updated.version,
          title: updated.title,
          text: updated.text,
        },
        patch.syncIndex !== false,
      );
      return must(
        await qSql<Row>(sql, Q_ITEM, [itemId]).then((r) => (r[0] ? mapItem(r[0]) : undefined)),
        `KB item "${itemId}" missing after update.`,
      );
    },
    async listTree(treeOpts: KbListTreeOptions): Promise<KbListTreeResult> {
      const [colRow] = await sql<Row>`
        SELECT * FROM kb_collections WHERE id=${treeOpts.collectionId}
      `;
      if (!colRow) {
        throw new ThermiteError("NOT_FOUND", `Collection "${treeOpts.collectionId}" not found.`);
      }
      const col = mapCol(colRow);
      let normPrefix = "";
      if (treeOpts.prefix?.trim()) {
        try {
          normPrefix = normalizeKbPath(treeOpts.prefix);
        } catch (err) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            err instanceof Error ? err.message : `Invalid KB prefix "${treeOpts.prefix}".`,
          );
        }
      }
      const incTx = Boolean(treeOpts.includeTranscripts);
      const depth = Math.max(1, Math.min(16, Math.trunc(treeOpts.depth ?? 1)));
      const likePat = normPrefix ? `${escLike(normPrefix)}/%` : null;

      const virtualFiles: KbTreeFileInput[] = [];
      if (treeOpts.virtualFiles?.length) {
        virtualFiles.push(...treeOpts.virtualFiles);
      } else if (treeOpts.state && col.kind === "campaign") {
        const cid = treeOpts.campaignId ?? col.campaignId;
        if (cid) {
          virtualFiles.push(
            ...projectVirtualAttemptLogTreeFiles({
              state: treeOpts.state,
              collectionId: col.collectionId,
              campaignId: cid,
              ...(treeOpts.runId ? { runId: treeOpts.runId } : {}),
              prefix: normPrefix,
              depth,
              includeHidden: treeOpts.includeHidden,
            }),
          );
        }
      }

      if (depth === 1) {
        const prefixLen = normPrefix ? normPrefix.length + 1 : 0;
        const baseParams: unknown[] = [treeOpts.collectionId, incTx];
        let prefixSql = "";
        if (likePat !== null) {
          const pLike = baseParams.push(likePat);
          prefixSql = ` AND i.path LIKE $${pLike} ESCAPE '\\'`;
        }
        const relExpr = prefixLen > 0 ? `SUBSTRING(i.path FROM ${prefixLen + 1})` : "i.path";

        const [folderRows, fileRows] = await Promise.all([
          qSql<Row>(
            sql,
            `SELECT
               SPLIT_PART(rel, '/', 1) AS folder_name,
               COUNT(DISTINCT SPLIT_PART(rel, '/', 2))::INT AS child_count,
               MAX(updated_at) AS max_updated_at
             FROM (
               SELECT ${relExpr} AS rel, i.updated_at
                 FROM kb_items i
                WHERE i.collection_id = $1
                  AND ($2::boolean OR i.kind <> 'transcript')${prefixSql}
                  AND i.path <> ''
             ) sub
             WHERE POSITION('/' IN rel) > 0
             GROUP BY 1`,
            baseParams,
          ),
          qSql<Row>(
            sql,
            `SELECT i.id, i.path, i.kind, i.title, i.updated_at, i.meta,
                    b.bytes AS blob_bytes, OCTET_LENGTH(COALESCE(v.body, '')) AS body_bytes
               FROM kb_items i
               LEFT JOIN kb_versions v ON v.item_id = i.id AND v.version = i.version
               LEFT JOIN kb_blobs b ON b.sha256 = i.blob_sha256
              WHERE i.collection_id = $1
                AND ($2::boolean OR i.kind <> 'transcript')${prefixSql}
                AND POSITION('/' IN (${relExpr})) = 0
              ORDER BY i.path ASC, i.id ASC`,
            baseParams,
          ),
        ]);

        const folderByPath = new Map<S, KbTreeEntry>();
        for (const r of folderRows) {
          const name = str(r.folder_name ?? "");
          if (!name) continue;
          const folderPath = normPrefix ? `${normPrefix}/${name}` : name;
          folderByPath.set(folderPath, {
            path: folderPath,
            name,
            type: "folder",
            childCount: num(r.child_count ?? 0),
            ...(r.max_updated_at != null ? { updatedAt: iso(r.max_updated_at) } : {}),
          });
        }

        const directFiles: KbTreeEntry[] = [];
        for (const r of fileRows) {
          const itemPath = str(r.path ?? "");
          const title = str(r.title);
          const itemId = str(r.id);
          const meta = asRec(r.meta);
          const metaSize =
            typeof meta.sizeBytes === "number" && Number.isFinite(meta.sizeBytes)
              ? meta.sizeBytes
              : undefined;
          const sizeBytes =
            metaSize ?? (r.blob_bytes != null ? num(r.blob_bytes) : num(r.body_bytes ?? 0));
          const updatedAt = iso(r.updated_at);
          if (!itemPath) {
            if (normPrefix === "") {
              directFiles.push({
                path: "",
                name: title || `#${itemId}`,
                type: "file",
                itemId,
                kind: str(r.kind),
                title,
                updatedAt,
                sizeBytes,
              });
            }
            continue;
          }
          const leaf = normPrefix ? itemPath.slice(normPrefix.length + 1) : itemPath;
          directFiles.push({
            path: itemPath,
            name: leaf || itemPath,
            type: "file",
            itemId,
            kind: str(r.kind),
            title,
            updatedAt,
            sizeBytes,
          });
        }

        const virtualEntries =
          virtualFiles.length > 0
            ? buildKbTreeEntries({ files: virtualFiles, prefix: normPrefix, depth: 1 })
            : [];
        for (const ve of virtualEntries) {
          if (ve.type === "folder") {
            const existing = folderByPath.get(ve.path);
            if (!existing) {
              folderByPath.set(ve.path, ve);
            } else {
              const mergedUpdated =
                ve.updatedAt && (!existing.updatedAt || ve.updatedAt > existing.updatedAt)
                  ? ve.updatedAt
                  : existing.updatedAt;
              folderByPath.set(ve.path, {
                ...existing,
                childCount: (existing.childCount ?? 0) + (ve.childCount ?? 0),
                ...(mergedUpdated ? { updatedAt: mergedUpdated } : {}),
              });
            }
          } else {
            directFiles.push(ve);
          }
        }

        const parentOf = (p: S) => {
          const idx = p.lastIndexOf("/");
          return idx < 0 ? "" : p.slice(0, idx);
        };
        const entries = [...folderByPath.values(), ...directFiles];
        entries.sort((a, b) => {
          const pa = parentOf(a.path);
          const pb = parentOf(b.path);
          if (pa !== pb) return pa.localeCompare(pb);
          if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
          const byName = a.name.localeCompare(b.name);
          if (byName !== 0) return byName;
          return (a.itemId ?? "").localeCompare(b.itemId ?? "");
        });
        return { collectionId: treeOpts.collectionId, prefix: normPrefix, entries };
      }

      const params: unknown[] = [treeOpts.collectionId, incTx];
      let prefixSql = "";
      if (likePat !== null) {
        const pLike = params.push(likePat);
        prefixSql = ` AND i.path LIKE $${pLike} ESCAPE '\\'`;
      }
      const rows = await qSql<Row>(
        sql,
        `SELECT i.id,i.path,i.kind,i.title,i.updated_at,i.meta,b.bytes AS blob_bytes,OCTET_LENGTH(COALESCE(v.body,'')) AS body_bytes FROM kb_items i LEFT JOIN kb_versions v ON v.item_id=i.id AND v.version=i.version LEFT JOIN kb_blobs b ON b.sha256=i.blob_sha256 WHERE i.collection_id=$1 AND ($2::boolean OR i.kind<>'transcript')${prefixSql} ORDER BY i.path ASC,i.id ASC`,
        params,
      );
      const files: KbTreeFileInput[] = rows.map((r) => {
        const meta = asRec(r.meta);
        const metaSize =
          typeof meta.sizeBytes === "number" && Number.isFinite(meta.sizeBytes)
            ? meta.sizeBytes
            : undefined;
        const sizeBytes =
          metaSize ?? (r.blob_bytes != null ? num(r.blob_bytes) : num(r.body_bytes ?? 0));
        return {
          path: str(r.path ?? ""),
          itemId: str(r.id),
          kind: str(r.kind),
          title: str(r.title),
          updatedAt: iso(r.updated_at),
          sizeBytes,
        };
      });
      if (virtualFiles.length > 0) files.push(...virtualFiles);

      const entries = buildKbTreeEntries({
        files,
        prefix: normPrefix,
        depth,
      });
      return { collectionId: treeOpts.collectionId, prefix: normPrefix, entries };
    },
    async uploadBlobItem(input: KbUploadBlobInput): Promise<KbUploadBlobResult> {
      if (!blobsDir) {
        throw new ThermiteError(
          "INTERNAL",
          "KnowledgeStore requires dataDir or blobsDir to store uploaded blobs.",
        );
      }
      const [colRow] = await sql<Row>`
        SELECT id FROM kb_collections WHERE id=${input.collectionId}
      `;
      if (!colRow) {
        throw new ThermiteError("NOT_FOUND", `Collection "${input.collectionId}" not found.`);
      }
      const filename = sanitizeUploadFilename(input.filename);
      const rawTargetPath = input.path?.trim() ? input.path.trim() : `uploads/${filename}`;
      const targetPath = assertValidMutableKbPath(rawTargetPath);
      if (!targetPath) {
        throw new ThermiteError("VALIDATION_ERROR", "Upload path cannot be empty.");
      }

      let rawBuf: Buffer;
      if (input.data instanceof Uint8Array) {
        rawBuf = Buffer.from(input.data);
      } else if (typeof input.contentBase64 === "string") {
        rawBuf = decodeBase64Strict(input.contentBase64);
      } else if (typeof input.data === "string") {
        rawBuf = decodeBase64Strict(input.data);
      } else {
        throw new ThermiteError("VALIDATION_ERROR", "Upload requires data or contentBase64.");
      }
      if (rawBuf.byteLength > MAX_KB_UPLOAD_DECODED_BYTES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Uploaded file exceeds maximum decoded size (${MAX_KB_UPLOAD_DECODED_BYTES} bytes).`,
        );
      }

      const mime = inferMimeForUpload(input.mime, filename);
      const rawSha256 = createHash("sha256").update(rawBuf).digest("hex");
      await mkdir(blobsDir, { recursive: true, mode: 0o700 });
      const finalDiskPath = join(blobsDir, rawSha256);
      const tmpDiskPath = join(blobsDir, `.tmp-${rawSha256}-${randomBytes(6).toString("hex")}`);
      try {
        await writeFile(tmpDiskPath, rawBuf, { mode: 0o600 });
        await chmod(tmpDiskPath, 0o600);
        await rename(tmpDiskPath, finalDiskPath);
      } catch (err) {
        await unlink(tmpDiskPath).catch((cleanupErr) => {
          void cleanupErr;
        });
        throw err;
      }

      let text = "";
      let pages: number | undefined;
      try {
        const confinedPath = await assertPathInsideDir(finalDiskPath, blobsDir);
        const exts = pluginHost?.kb.extractors ?? [];
        const matchedExt = exts.find(
          (e) => e.mimeTypes.includes(mime) || e.mimeTypes.includes("*"),
        );
        if (matchedExt) {
          const maxChars = 5_000_000;
          const lim = {
            maxChars,
            maxBytes: MAX_KB_UPLOAD_DECODED_BYTES,
            timeoutMs: extractTimeoutMs,
          };
          const tSig = AbortSignal.timeout(extractTimeoutMs);
          const sig = input.signal ? AbortSignal.any([input.signal, tSig]) : tSig;
          const extracted = await matchedExt.extract(confinedPath, lim, sig, { mime, filename });
          text = extracted.text.slice(0, maxChars);
          pages = extracted.pages;
        } else if (DIRECT_TEXT_MIMES.has(mime)) {
          if (rawBuf.includes(0)) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              `Unsupported media type "${mime}": binary NUL bytes detected and no extractor matched.`,
              { httpStatus: 415, mime },
            );
          }
          text = rawBuf.toString("utf8");
        } else {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Unsupported media type "${mime}": no KB extractor plugin is enabled for this binary format.`,
            { httpStatus: 415, mime },
          );
        }
      } catch (err) {
        await removeDiskBlobIfOrphan(rawSha256);
        throw err;
      }

      const kind = input.kind ?? "source";
      const slot = input.slot ?? "owner";
      const runId = input.runId || null;
      const title = input.title?.trim() || filename;
      const ref = `upload:${targetPath}`;
      const auth = Math.round(authorityForKind(kind));
      const metaObj: Row = {
        ...(input.meta ?? {}),
        ...(input.tags?.length ? { tags: [...input.tags] } : {}),
        filename,
        mime,
        rawSha256,
        sizeBytes: rawBuf.byteLength,
        extractedChars: text.length,
        ...(pages !== undefined ? { pages } : {}),
      };
      const metaJson = JSON.stringify(metaObj);

      let itemId: number;
      let version: number;
      try {
        const txOut = await withTx(sql, async (tx) => {
          const [locked] = await tx<Row>`
            SELECT id FROM kb_collections WHERE id=${input.collectionId} FOR UPDATE
          `;
          if (!locked) {
            throw new ThermiteError("NOT_FOUND", `Collection "${input.collectionId}" not found.`);
          }
          const [existing] = await qSql<Row>(
            tx,
            "SELECT id FROM kb_items WHERE collection_id=$1 AND run_id IS NOT DISTINCT FROM $2 AND slot=$3 AND kind=$4 AND ref=$5",
            [input.collectionId, runId, slot, kind, ref],
          );
          await assertNoPathCollision(
            tx,
            input.collectionId,
            targetPath,
            existing ? num(existing.id) : undefined,
          );
          await tx`
            INSERT INTO kb_blobs (sha256,bytes,mime,content,filename,raw_sha256)
            VALUES (${rawSha256},${rawBuf.byteLength},${mime},${text},${filename},${rawSha256})
            ON CONFLICT (sha256) DO UPDATE SET
              filename=COALESCE(kb_blobs.filename,EXCLUDED.filename),
              raw_sha256=COALESCE(kb_blobs.raw_sha256,EXCLUDED.raw_sha256)
          `;
          let rows: Row[];
          try {
            rows = await qSql<Row>(tx, Q_UPSERT, [
              input.collectionId,
              runId,
              slot,
              kind,
              ref,
              title,
              null,
              auth,
              metaJson,
              rawSha256,
              targetPath,
              null,
            ]);
          } catch (err) {
            if (isPgUniqueErr(err)) {
              throw new ThermiteError(
                "CONFLICT",
                `KB item path "${targetPath}" already exists in collection "${input.collectionId}".`,
              );
            }
            throw err;
          }
          const row = must(rows[0], "Failed to upsert uploaded KB item");
          const [iid, ver] = [num(row.id), num(row.version)];
          await tx`INSERT INTO kb_versions (item_id,version,title,body,path,blob_sha256,meta,by,at) VALUES (${iid},${ver},${title},${""},${targetPath},${rawSha256},${metaJson}::jsonb,${input.by ?? "system"},NOW())`;
          const inc = ver === 1 ? 1 : 0;
          await tx`UPDATE kb_collections SET item_count=item_count+${inc},updated_at=NOW() WHERE id=${input.collectionId}`;
          return { itemId: iid, version: ver };
        });
        itemId = txOut.itemId;
        version = txOut.version;
      } catch (err) {
        await removeDiskBlobIfOrphan(rawSha256);
        throw err;
      }

      invScope(input.collectionId, runId, true);
      if (bus) {
        await bus.publishLive(runId ? runLiveSubject(runId, "kb") : "t.run.global.live.kb", {
          type: "kb.index_requested",
          itemId,
          collectionId: input.collectionId,
          version,
          runId,
        });
      }
      await enqueueIndex(
        { itemId, collectionId: input.collectionId, runId, version, title, text },
        input.syncIndex !== false,
      );
      return {
        itemId,
        version,
        versionId: `kbv_${itemId}_${version}`,
        collectionId: input.collectionId,
        path: targetPath,
        filename,
        mime,
        rawSha256,
        sizeBytes: rawBuf.byteLength,
        extractedChars: text.length,
        ...(pages !== undefined ? { pages } : {}),
      };
    },
    async deleteItem(itemId: number): Promise<boolean> {
      const del = await withTx(sql, async (tx) => {
        const [itemRow] = await tx<Row>`
          SELECT collection_id,run_id,blob_sha256,meta FROM kb_items WHERE id=${itemId}
        `;
        if (!itemRow) return null;
        const verRows = await tx<Row>`
          SELECT blob_sha256,meta FROM kb_versions WHERE item_id=${itemId}
        `;
        const blobShas = new Set<S>();
        const rawShas = new Set<S>();
        const collectMeta = (shaVal: unknown, metaVal: unknown) => {
          if (shaVal != null) blobShas.add(str(shaVal));
          const m = asRec(metaVal);
          if (typeof m.rawSha256 === "string" && SHA256_HEX_RE.test(m.rawSha256)) {
            rawShas.add(m.rawSha256);
          }
        };
        collectMeta(itemRow.blob_sha256, itemRow.meta);
        for (const vr of verRows) collectMeta(vr.blob_sha256, vr.meta);

        const [r] =
          await tx<Row>`DELETE FROM kb_items WHERE id=${itemId} RETURNING collection_id,run_id`;
        if (!r) return null;
        await tx`UPDATE kb_collections SET item_count=GREATEST(item_count-1,0),updated_at=NOW() WHERE id=${str(r.collection_id)}`;

        for (const sha of blobShas) {
          const [refCheck] = await qSql<Row>(
            tx,
            "SELECT 1 FROM kb_items WHERE blob_sha256=$1 UNION ALL SELECT 1 FROM kb_versions WHERE blob_sha256=$1 LIMIT 1",
            [sha],
          );
          if (!refCheck) {
            const [deletedBlob] = await tx<Row>`
              DELETE FROM kb_blobs WHERE sha256=${sha} RETURNING raw_sha256
            `;
            if (deletedBlob?.raw_sha256 != null) {
              rawShas.add(str(deletedBlob.raw_sha256));
            }
          }
        }

        const orphanRawShas: S[] = [];
        for (const rawSha of rawShas) {
          const [itemRef] = await qSql<Row>(
            tx,
            "SELECT 1 FROM kb_items WHERE meta->>'rawSha256'=$1 UNION ALL SELECT 1 FROM kb_versions WHERE meta->>'rawSha256'=$1 LIMIT 1",
            [rawSha],
          );
          if (!itemRef) {
            await tx`UPDATE kb_blobs SET raw_sha256=NULL WHERE raw_sha256=${rawSha}`;
          }
          const [blobRef] = await qSql<Row>(
            tx,
            "SELECT 1 FROM kb_blobs WHERE raw_sha256=$1 LIMIT 1",
            [rawSha],
          );
          if (!blobRef) orphanRawShas.push(rawSha);
        }

        return {
          collectionId: str(r.collection_id),
          runId: opt(r.run_id),
          orphanRawShas,
        };
      });
      if (!del) return false;
      invScope(del.collectionId, del.runId, false);
      for (const rawSha of del.orphanRawShas) {
        await removeDiskBlobIfOrphan(rawSha);
      }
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
      const q = "SELECT id,kind FROM kb_collections WHERE id=ANY($1::text[])";
      const rows = await qSql<Row>(sql, q, [ids]);
      if (rows.length < ids.length)
        throw new ThermiteError("NOT_FOUND", "Grantee or target KB collection not found.");
      for (const r of rows) {
        if (parseKindRow(r.kind) === "private") {
          throw new ThermiteError(
            "FORBIDDEN",
            `Private KB collection "${str(r.id)}" cannot participate in campaign KB grants.`,
          );
        }
      }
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
      const cols = uniq(o.collections ?? []);
      if (cols.length > 0) {
        const rows = await qSql<Row>(
          sql,
          "SELECT id,kind FROM kb_collections WHERE id=ANY($1::text[])",
          [cols],
        );
        for (const r of rows) {
          if (parseKindRow(r.kind) === "private") {
            throw new ThermiteError(
              "FORBIDDEN",
              `Private KB collection "${str(r.id)}" cannot be attached to a run scope.`,
            );
          }
        }
      }
      const p = [runId, Boolean(o.ownRunOnly), cols];
      return mapScope(must((await qSql<Row>(sql, Q_SCOPE, p))[0], "Failed to set KB run scope"));
    },
    getRunScope,
    async resolveReadableCollections(i?: ResolveReadableInput): Promise<ResolvedScope> {
      const includeGranted = i?.includeGranted !== false;
      const maybeExpand = async (base: readonly S[]) =>
        includeGranted ? expandGrants(base) : uniq(base);
      const byCamps = async (cs: readonly S[]) =>
        cs.length === 0
          ? []
          : (
              await qSql<Row>(
                sql,
                "SELECT id FROM kb_collections WHERE campaign_id=ANY($1::text[]) AND kind<>'private' ORDER BY id",
                [cs],
              )
            ).map((r) => str(r.id));
      let seed: S[] | null = null;
      if (i?.granteeCollection !== undefined) {
        const [gRow] = await qSql<Row>(
          sql,
          "SELECT id FROM kb_collections WHERE id=$1 AND kind<>'private'",
          [i.granteeCollection],
        );
        seed = gRow ? await maybeExpand([i.granteeCollection]) : [];
      } else if (i?.campaignId !== undefined || i?.campaignIds !== undefined) {
        const cids =
          i.campaignId !== undefined && i.campaignIds !== undefined
            ? i.campaignIds.includes(i.campaignId)
              ? [i.campaignId]
              : []
            : i.campaignId !== undefined
              ? [i.campaignId]
              : uniq(i.campaignIds ?? []);
        seed = await maybeExpand(await byCamps(cids));
      }
      const runId = i?.runId || undefined;
      let runAllowed: S[] | null = null;
      let ownRunOnly = false;
      if (runId) {
        const rs = await getRunScope(runId);
        ownRunOnly = rs ? rs.ownRunOnly : true;
        if (rs) runAllowed = rs.collections.length ? await maybeExpand(rs.collections) : [];
      }
      const req = i?.collectionIds !== undefined ? uniq(i.collectionIds) : null;
      const axes = [seed, runAllowed, req].filter((x): x is S[] => x !== null);
      const rawIds =
        axes.length === 0
          ? (await sql<Row>`SELECT id FROM kb_collections WHERE kind<>'private' ORDER BY id`).map(
              (r) => str(r.id),
            )
          : axes.reduce((acc, cur) => {
              const s = new Set(cur);
              return acc.filter((id) => s.has(id));
            });
      const collectionIds =
        rawIds.length === 0
          ? []
          : (
              await qSql<Row>(
                sql,
                "SELECT id FROM kb_collections WHERE id=ANY($1::text[]) AND kind<>'private' ORDER BY id",
                [rawIds],
              )
            ).map((r) => str(r.id));
      return { collectionIds, ownRunOnly, ...(runId ? { runId } : {}) };
    },
    search: (i: KbSearchInput) => searchKnowledge(searchCtx, i),
    findExactQuote: (q: S, s: KbScopeFilter, limit?: number) =>
      findExactQuote(searchCtx, q, s, limit),
  };
}
