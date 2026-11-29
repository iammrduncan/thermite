import { PGlite, type Transaction } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { PluginSql } from "@thermite/core/plugin";

type Row = Record<string, unknown>;
type QueryTarget = Pick<PGlite, "query"> | Pick<Transaction, "query">;

export type TestPgSql = PluginSql & {
  readonly db: PGlite;
  end(): Promise<void>;
};

function compileTemplate(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) {
    text += `$${i + 1}${strings[i + 1] ?? ""}`;
  }
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction, nextSavepoint: () => string): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    const res = await tx.query<T>(text, params);
    return res.rows;
  };
  exec.unsafe = async <T extends Row = Row>(
    query: string,
    params?: readonly unknown[],
  ): Promise<T[]> => {
    const res = await tx.query<T>(query, params ? [...params] : undefined);
    return res.rows;
  };
  exec.begin = async <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> => {
    const sp = nextSavepoint();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const result = await fn(wrapTx(tx, nextSavepoint));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw err;
    }
  };
  return exec;
}

export async function createTestPgSql(dataDir = "memory://"): Promise<TestPgSql> {
  const db = new PGlite(dataDir, { extensions: { pg_trgm } });
  await db.waitReady;
  let spCounter = 0;
  const nextSavepoint = () => `sp_${++spCounter}`;

  const runQuery = async <T extends Row = Row>(
    target: QueryTarget,
    text: string,
    params?: readonly unknown[],
  ): Promise<T[]> => {
    const res = await target.query<T>(text, params ? [...params] : undefined);
    return res.rows;
  };

  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return runQuery<T>(db, text, params);
  }) as TestPgSql;

  sql.unsafe = <T extends Row = Row>(query: string, params?: readonly unknown[]): Promise<T[]> =>
    runQuery<T>(db, query, params);
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx, nextSavepoint)));
  Object.defineProperty(sql, "db", { value: db, enumerable: true });
  sql.end = () => db.close();
  return sql;
}
