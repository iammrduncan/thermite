import type { PluginSql } from "@thermite/core/plugin";
import { FxFencedError, type Persistence } from "libfx";

export const HARNESS_PERSISTENCE_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS thermite_harness_journal (session_id TEXT NOT NULL, seq BIGINT NOT NULL, cursor TEXT NOT NULL, prev_cursor TEXT NOT NULL, idempotency_key TEXT NOT NULL, barrier BOOLEAN NOT NULL DEFAULT FALSE, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (session_id, seq), UNIQUE (session_id, cursor), UNIQUE (session_id, prev_cursor), UNIQUE (session_id, idempotency_key))",
  "CREATE TABLE IF NOT EXISTS thermite_harness_checkpoints (session_id TEXT PRIMARY KEY, through_cursor TEXT NOT NULL, data BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
];

type Cp = { through_cursor: string; data: unknown };
type Row = { cursor: string; data: unknown };
type Head = { seq: string | number; cursor: string };
type Cur = { cursor: string };
type Seq = { seq: string | number };
type AppendIn = Parameters<Persistence["append"]>[0];

function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  if (v instanceof ArrayBuffer) return new Uint8Array(v).slice();
  if (typeof v !== "string") throw new TypeError("Unexpected BYTEA value from PostgreSQL");
  return toBytes(v.startsWith("\\x") ? Buffer.from(v.slice(2), "hex") : Buffer.from(v, "utf8"));
}

const is23505 = (e: unknown): boolean => {
  const r = e && typeof e === "object" ? (e as { code?: unknown; cause?: unknown }) : null;
  return r?.code === "23505" || (r?.cause !== undefined && is23505(r.cause));
};

export function createPgHarnessPersistence(sql: PluginSql, sid: string) {
  const dupOf = (q: PluginSql, k: string) =>
    q<Cur>`SELECT cursor FROM thermite_harness_journal WHERE session_id=${sid} AND idempotency_key=${k} LIMIT 1`;
  const headOf = (q: PluginSql) =>
    q<Head>`SELECT seq, cursor FROM thermite_harness_journal WHERE session_id=${sid} ORDER BY seq DESC LIMIT 1`;
  const seqOf = (c: string) =>
    sql<Seq>`SELECT seq FROM thermite_harness_journal WHERE session_id=${sid} AND cursor=${c} LIMIT 1`;
  return {
    async load() {
      const [cp] =
        await sql<Cp>`SELECT through_cursor, data FROM thermite_harness_checkpoints WHERE session_id=${sid} LIMIT 1`;
      const [latest] = await headOf(sql);
      const cpSeq = cp ? (await seqOf(cp.through_cursor))[0]?.seq : 0;
      const rows =
        await sql<Row>`SELECT cursor, data FROM thermite_harness_journal WHERE session_id=${sid} AND seq > ${Number(cpSeq ?? 0)} ORDER BY seq ASC`;
      const chk = cp ? { checkpoint: { through: cp.through_cursor, data: toBytes(cp.data) } } : {};
      const journal = rows.map((r) => ({ cursor: r.cursor, data: toBytes(r.data) }));
      return { ...chk, journal, head: latest?.cursor ?? cp?.through_cursor ?? null };
    },
    async append({ expected, idempotencyKey, data, barrier }: AppendIn) {
      const write = async (tx: PluginSql) => {
        const [dup] = await dupOf(tx, idempotencyKey);
        if (dup) return { cursor: dup.cursor };
        const [latest] = await headOf(tx);
        const head = latest?.cursor ?? null;
        if (expected !== head) throw new FxFencedError(`fenced: ${expected} !== ${head}`);
        const seq = latest ? Number(latest.seq) + 1 : 1;
        const cursor = String(seq);
        await tx`INSERT INTO thermite_harness_journal (session_id, seq, cursor, prev_cursor, idempotency_key, barrier, data) VALUES (${sid}, ${seq}, ${cursor}, ${expected ?? ""}, ${idempotencyKey}, ${barrier}, ${data.slice()})`;
        return { cursor };
      };
      try {
        return await (sql.begin ? sql.begin(write) : write(sql));
      } catch (err) {
        if (!is23505(err)) throw err;
        const [dup] = await dupOf(sql, idempotencyKey);
        if (dup) return { cursor: dup.cursor };
        throw new FxFencedError(`fenced append: cursor conflict on ${sid}`);
      }
    },
    async saveCheckpoint({ through, data }: { through: string; data: Uint8Array }) {
      await sql`INSERT INTO thermite_harness_checkpoints (session_id, through_cursor, data, updated_at) VALUES (${sid}, ${through}, ${data.slice()}, NOW()) ON CONFLICT (session_id) DO UPDATE SET through_cursor=EXCLUDED.through_cursor, data=EXCLUDED.data, updated_at=NOW()`;
    },
  } satisfies Persistence;
}

export type PgHarnessPersistence = ReturnType<typeof createPgHarnessPersistence>;
