import { PLUGIN_SLUG_RE } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import postgres from "postgres";

type Row = Record<string, unknown>;
type PgParams = readonly postgres.ParameterOrFragment<never>[];
type PgUnsafeParams = postgres.ParameterOrJSON<never>[];
type PgQueryable = postgres.Sql | postgres.TransactionSql;

export type CloseablePluginSql = PluginSql & { end(): Promise<void> };

function requireUnsafe(sql: PluginSql) {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql missing unsafe()");
  return sql.unsafe;
}

function wrapPg(raw: PgQueryable): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => Array.from(await raw<T[]>(strings, ...(values as PgParams)));
  exec.unsafe = async <T extends Row = Row>(
    query: string,
    params?: readonly unknown[],
  ): Promise<T[]> =>
    Array.from(await raw.unsafe<T[]>(query, params ? ([...params] as PgUnsafeParams) : undefined));
  exec.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    (raw as postgres.Sql).begin((tx) => fn(wrapPg(tx))) as Promise<T>;
  return exec;
}

export function createPgSql(url: string, opts?: { max?: number }): CloseablePluginSql {
  const raw = postgres(url, { max: opts?.max ?? 20, onnotice: () => {} });
  const sql = wrapPg(raw) as CloseablePluginSql;
  sql.end = () => raw.end({ timeout: 5 });
  return sql;
}

export function pluginSchemaName(pluginName: string): string {
  if (!PLUGIN_SLUG_RE.test(pluginName)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid plugin name for schema: ${pluginName}`);
  }
  return `plugin_${pluginName.replaceAll("-", "_")}`;
}

function wrapScopedTx(tx: PluginSql, setPath: string): PluginSql {
  const exec = <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => tx<T>(strings, ...values);
  exec.unsafe = <T extends Row = Row>(q: string, params?: readonly unknown[]) =>
    requireUnsafe(tx)<T>(q, params);
  exec.begin = <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> =>
    tx.begin
      ? tx.begin(async (inner) => {
          await requireUnsafe(inner)(setPath);
          return fn(wrapScopedTx(inner, setPath));
        })
      : fn(exec);
  return exec;
}

export async function createPluginSql(base: PluginSql, pluginName: string): Promise<PluginSql> {
  if (!base.begin) throw new ThermiteError("INTERNAL", "PluginSql requires begin() for isolation");
  const schema = pluginSchemaName(pluginName);
  const setPath = `SET LOCAL search_path TO "${schema}"`;
  await requireUnsafe(base)(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  const runBegin = base.begin.bind(base);
  const runScoped = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    runBegin(async (tx) => {
      await requireUnsafe(tx)(setPath);
      return fn(wrapScopedTx(tx, setPath));
    });
  const scoped: PluginSql = <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => runScoped((tx) => tx<T>(strings, ...values));
  scoped.unsafe = <T extends Row = Row>(q: string, params?: readonly unknown[]) =>
    runScoped((tx) => requireUnsafe(tx)<T>(q, params));
  scoped.begin = runScoped;
  return scoped;
}
