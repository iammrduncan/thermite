import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  ANALYTICS_BUCKET_SQL_ALIAS,
  type AnalyticsDataset,
  type AnalyticsDimension,
  type AnalyticsFilter,
  type AnalyticsQueryOutput,
  type AnalyticsRow,
  type AnalyticsRowValue,
  analyticsGroupSqlAlias,
  analyticsMeasureSqlAlias,
  type MeasureSpec,
  type QuerySpec,
  resolveAnalyticsTimeRange,
  resolveEffectiveTimeBucketSec,
  validateAnalyticsQuerySpec,
} from "@thermite/core/telemetry";
import { isEmptyScope, pushScopeClause, type TelemetryScopeContext } from "./scope.ts";

export const DEFAULT_ANALYTICS_STATEMENT_TIMEOUT_MS = 5_000;

const JSONB_NUMERIC_RE = "^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$";

function safeJsonbNumber(textExpr: string): string {
  return `(CASE WHEN (${textExpr}) ~ '${JSONB_NUMERIC_RE}' THEN (${textExpr})::DOUBLE PRECISION END)`;
}

type DatasetSqlSpec = Readonly<{
  fromSql: string;
  baseWhere?: string;
  timeCol: string;
  runCol: string;
  campaignCol: string;
  requireNonNullRun: boolean;
  dimensions: Readonly<Partial<Record<AnalyticsDimension, string>>>;
  measures: Readonly<Record<string, string>>;
}>;

const DATASET_SQL_SPECS: Readonly<Record<AnalyticsDataset, DatasetSqlSpec>> = Object.freeze({
  llm_requests: Object.freeze<DatasetSqlSpec>({
    fromSql: "thermite_llm_requests t",
    timeCol: "t.started_at_ms",
    runCol: "t.run_id",
    campaignCol: "t.campaign_id",
    requireNonNullRun: false,
    dimensions: Object.freeze({
      model: "t.model_id",
      provider: "t.provider_id",
      run_id: "t.run_id",
      campaign_id: "t.campaign_id",
      lane_id: "t.lane_id",
      role: "t.role",
      status: "t.http_status::TEXT",
      outcome: "t.stop_reason",
    }),
    measures: Object.freeze({
      total_tokens: "t.total_tokens::DOUBLE PRECISION",
      tokens_in: "t.tokens_in::DOUBLE PRECISION",
      tokens_out: "t.tokens_out::DOUBLE PRECISION",
      cache_read_tokens: "t.cache_read_tokens::DOUBLE PRECISION",
      cache_write_tokens: "t.cache_write_tokens::DOUBLE PRECISION",
      reasoning_tokens: "t.reasoning_tokens::DOUBLE PRECISION",
      cost_usd: "t.cost_usd::DOUBLE PRECISION",
      duration_ms: "t.duration_ms::DOUBLE PRECISION",
      ttft_ms: "t.ttft_ms::DOUBLE PRECISION",
      request_bytes: "t.request_bytes::DOUBLE PRECISION",
      response_bytes: "t.response_bytes::DOUBLE PRECISION",
    }),
  }),
  logs: Object.freeze<DatasetSqlSpec>({
    fromSql: "thermite_log_chunks t",
    timeCol: "t.start_ms",
    runCol: "t.run_id",
    campaignCol: "t.campaign_id",
    requireNonNullRun: true,
    dimensions: Object.freeze({
      source: "t.source",
      stream: "t.stream",
      level: "t.level",
      run_id: "t.run_id",
      campaign_id: "t.campaign_id",
      lane_id: "t.lane_id",
      machine_id: "t.machine_id",
      step_id: "t.step_id",
    }),
    measures: Object.freeze({
      line_count: "t.line_count::DOUBLE PRECISION",
      byte_count: "t.byte_count::DOUBLE PRECISION",
    }),
  }),
  attempts: Object.freeze<DatasetSqlSpec>({
    fromSql:
      "thermite_projections a LEFT JOIN thermite_projections r ON r.table_name = 'runs' AND r.id = a.run_id",
    baseWhere: "a.table_name = 'attempts'",
    timeCol: "a.updated_at",
    runCol: "a.run_id",
    campaignCol: "(r.data->>'campaignId')",
    requireNonNullRun: true,
    dimensions: Object.freeze({
      run_id: "a.run_id",
      campaign_id: "(r.data->>'campaignId')",
      lane_id: "(a.data->>'laneId')",
      model: "(a.data->'model'->>'modelId')",
      provider: "(a.data->'model'->>'providerId')",
      outcome: "(a.data->'verdict'->>'outcome')",
      status: "(a.data->>'status')",
    }),
    measures: Object.freeze({
      primary_metric: safeJsonbNumber("a.data->'verdict'->'metrics'->>'primary'"),
      score: safeJsonbNumber("a.data->'verdict'->>'score'"),
      metric_delta: `COALESCE(${safeJsonbNumber("a.data->>'metricDelta'")}, ${safeJsonbNumber("a.data->'verdict'->>'metricDelta'")})`,
      tokens_in: safeJsonbNumber("a.data->'usage'->>'inputTokens'"),
      tokens_out: safeJsonbNumber("a.data->'usage'->>'outputTokens'"),
      cost_usd: safeJsonbNumber("a.data->'usage'->>'costUsd'"),
    }),
  }),
  events: Object.freeze<DatasetSqlSpec>({
    fromSql:
      "thermite_events e LEFT JOIN thermite_projections r ON r.table_name = 'runs' AND r.id = e.run_id",
    timeCol: "e.at",
    runCol: "e.run_id",
    campaignCol: "COALESCE(r.data->>'campaignId', e.payload->>'campaignId')",
    requireNonNullRun: true,
    dimensions: Object.freeze({
      source: "e.type",
      run_id: "e.run_id",
      campaign_id: "COALESCE(r.data->>'campaignId', e.payload->>'campaignId')",
      machine_id: "e.machine_id",
      outcome: "COALESCE(e.payload->>'outcome', e.payload->'verdict'->>'outcome')",
      status: "(e.payload->>'status')",
    }),
    measures: Object.freeze({}),
  }),
  machines: Object.freeze<DatasetSqlSpec>({
    fromSql: "thermite_metric_samples t",
    timeCol: "t.bucket_ms",
    runCol: "t.run_id",
    campaignCol: "t.campaign_id",
    requireNonNullRun: true,
    dimensions: Object.freeze({
      machine_id: "t.machine_id",
      source: "t.metric",
      run_id: "t.run_id",
      campaign_id: "t.campaign_id",
      status: "t.scope_key",
    }),
    measures: Object.freeze({
      val_avg: "(t.val_sum / NULLIF(t.sample_count, 0))::DOUBLE PRECISION",
      val_max: "t.val_max::DOUBLE PRECISION",
      val_min: "t.val_min::DOUBLE PRECISION",
      val_sum: "t.val_sum::DOUBLE PRECISION",
      sample_count: "t.sample_count::DOUBLE PRECISION",
    }),
  }),
});

export type CompiledAnalyticsQuery = Readonly<{
  spec: QuerySpec;
  sqlText: string;
  params: readonly unknown[];
  fromMs: number;
  toMs: number;
  effectiveBucketSec: number | null;
  empty: boolean;
}>;

export type RunAnalyticsQueryOptions = Readonly<{
  nowMs?: number;
  statementTimeoutMs?: number;
}>;

function escapeLike(s: string): string {
  return s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function compileMeasureExpr(dataset: AnalyticsDataset, ds: DatasetSqlSpec, m: MeasureSpec): string {
  if (m.agg === "count") {
    if (!m.field) return "COUNT(*)::DOUBLE PRECISION";
    const fieldExpr = ds.measures[m.field];
    if (!fieldExpr) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Measure field "${m.field}" is not allowed for dataset "${dataset}".`,
      );
    }
    return `COUNT(${fieldExpr})::DOUBLE PRECISION`;
  }
  const field = m.field;
  if (!field) {
    throw new ThermiteError("VALIDATION_ERROR", `Aggregation "${m.agg}" requires a measure field.`);
  }
  const fieldExpr = ds.measures[field];
  if (!fieldExpr) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Measure field "${field}" is not allowed for dataset "${dataset}".`,
    );
  }
  if (dataset === "machines" && field === "val_avg" && m.agg === "avg") {
    return "(SUM(t.val_sum) / NULLIF(SUM(t.sample_count), 0))::DOUBLE PRECISION";
  }
  switch (m.agg) {
    case "sum":
      return `COALESCE(SUM(${fieldExpr}), 0)::DOUBLE PRECISION`;
    case "avg":
      return `AVG(${fieldExpr})::DOUBLE PRECISION`;
    case "min":
      return `MIN(${fieldExpr})::DOUBLE PRECISION`;
    case "max":
      return `MAX(${fieldExpr})::DOUBLE PRECISION`;
    case "p50":
      return `(percentile_cont(0.50) WITHIN GROUP (ORDER BY ${fieldExpr}) FILTER (WHERE ${fieldExpr} IS NOT NULL))::DOUBLE PRECISION`;
    case "p95":
      return `(percentile_cont(0.95) WITHIN GROUP (ORDER BY ${fieldExpr}) FILTER (WHERE ${fieldExpr} IS NOT NULL))::DOUBLE PRECISION`;
  }
}

function parseNumericFilterValue(value: unknown, field: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Filter on numeric field "${field}" requires a finite number.`,
    );
  }
  return n;
}

function pushFilterSql(
  where: string[],
  params: unknown[],
  dataset: AnalyticsDataset,
  ds: DatasetSqlSpec,
  f: AnalyticsFilter,
): void {
  const dimExpr = ds.dimensions[f.field as AnalyticsDimension];
  if (dimExpr) {
    switch (f.op) {
      case "eq": {
        const p = params.push(String(f.value));
        where.push(`${dimExpr} = $${p}::TEXT`);
        return;
      }
      case "neq": {
        const p = params.push(String(f.value));
        where.push(`(${dimExpr} IS NULL OR ${dimExpr} <> $${p}::TEXT)`);
        return;
      }
      case "in": {
        if (!Array.isArray(f.value) || f.value.length === 0) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Filter "${f.field}" op "in" requires a non-empty array.`,
          );
        }
        const p = params.push(f.value.map(String));
        where.push(`${dimExpr} = ANY($${p}::TEXT[])`);
        return;
      }
      case "not_in": {
        if (!Array.isArray(f.value) || f.value.length === 0) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Filter "${f.field}" op "not_in" requires a non-empty array.`,
          );
        }
        const p = params.push(f.value.map(String));
        where.push(`(${dimExpr} IS NULL OR NOT (${dimExpr} = ANY($${p}::TEXT[])))`);
        return;
      }
      case "gte": {
        const p = params.push(String(f.value));
        where.push(`${dimExpr} >= $${p}::TEXT`);
        return;
      }
      case "lte": {
        const p = params.push(String(f.value));
        where.push(`${dimExpr} <= $${p}::TEXT`);
        return;
      }
      case "contains": {
        if (typeof f.value !== "string") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Filter "${f.field}" op "contains" requires a string.`,
          );
        }
        const p = params.push(`%${escapeLike(f.value)}%`);
        where.push(`${dimExpr} ILIKE $${p} ESCAPE '\\'`);
        return;
      }
    }
  }

  const measExpr = ds.measures[f.field];
  if (measExpr) {
    switch (f.op) {
      case "eq": {
        const p = params.push(parseNumericFilterValue(f.value, f.field));
        where.push(`${measExpr} = $${p}::DOUBLE PRECISION`);
        return;
      }
      case "neq": {
        const p = params.push(parseNumericFilterValue(f.value, f.field));
        where.push(`(${measExpr} IS NULL OR ${measExpr} <> $${p}::DOUBLE PRECISION)`);
        return;
      }
      case "gte": {
        const p = params.push(parseNumericFilterValue(f.value, f.field));
        where.push(`${measExpr} >= $${p}::DOUBLE PRECISION`);
        return;
      }
      case "lte": {
        const p = params.push(parseNumericFilterValue(f.value, f.field));
        where.push(`${measExpr} <= $${p}::DOUBLE PRECISION`);
        return;
      }
      case "in": {
        if (!Array.isArray(f.value) || f.value.length === 0) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Filter "${f.field}" op "in" requires a non-empty array.`,
          );
        }
        const nums = f.value.map((v) => parseNumericFilterValue(v, f.field));
        const p = params.push(nums);
        where.push(`${measExpr} = ANY($${p}::DOUBLE PRECISION[])`);
        return;
      }
      case "not_in": {
        if (!Array.isArray(f.value) || f.value.length === 0) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Filter "${f.field}" op "not_in" requires a non-empty array.`,
          );
        }
        const nums = f.value.map((v) => parseNumericFilterValue(v, f.field));
        const p = params.push(nums);
        where.push(`(${measExpr} IS NULL OR NOT (${measExpr} = ANY($${p}::DOUBLE PRECISION[])))`);
        return;
      }
      case "contains": {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Operator "contains" is not supported on numeric field "${f.field}".`,
        );
      }
    }
  }

  throw new ThermiteError(
    "VALIDATION_ERROR",
    `Filter field "${f.field}" is not allowed for dataset "${dataset}".`,
  );
}

/**
 * Pure zero-SQL-injection compiler for `analytics.query`.
 * Every table, column, and aggregate expression comes strictly from static allowlist maps,
 * all SELECT/ORDER aliases use fixed internal identifiers (`bucket_ms`, `g0..g2`, `m0..m5`),
 * and all filter/time/limit/scope values bind exclusively via `$N` parameters.
 */
export function compileAnalyticsQuery(
  rawSpec: QuerySpec,
  scopeCtx: TelemetryScopeContext,
  nowMs: number,
): CompiledAnalyticsQuery {
  const spec = validateAnalyticsQuerySpec(rawSpec);
  const ds = DATASET_SQL_SPECS[spec.dataset];
  const { fromMs, toMs } = resolveAnalyticsTimeRange(spec, nowMs);
  const effectiveBucketSec = resolveEffectiveTimeBucketSec(fromMs, toMs, spec.timeBucketSec);

  if (isEmptyScope(scopeCtx)) {
    return {
      spec,
      sqlText: "",
      params: [],
      fromMs,
      toMs,
      effectiveBucketSec,
      empty: true,
    };
  }

  const selectCols: string[] = [];
  const groupPositions: number[] = [];
  const where: string[] = [];
  const params: unknown[] = [];

  if (ds.baseWhere) where.push(ds.baseWhere);

  // 1. Optional exact 64-bit integer time-bucketing (`bucket_ms`)
  if (effectiveBucketSec !== null) {
    const bucketMs = effectiveBucketSec * 1_000;
    const pBucket = params.push(bucketMs);
    selectCols.push(
      `((${ds.timeCol} / $${pBucket}::BIGINT) * $${pBucket}::BIGINT)::BIGINT AS ${ANALYTICS_BUCKET_SQL_ALIAS}`,
    );
    groupPositions.push(selectCols.length);
  }

  // 2. Group dimensions with fixed internal aliases `g0..g2`
  const groupAliasByDim = new Map<AnalyticsDimension, string>();
  for (let i = 0; i < spec.groupBy.length; i += 1) {
    const dim = spec.groupBy[i];
    if (!dim) continue;
    const expr = ds.dimensions[dim];
    if (!expr) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Dimension "${dim}" is not allowed for dataset "${spec.dataset}".`,
      );
    }
    const sqlAlias = analyticsGroupSqlAlias(i);
    selectCols.push(`${expr} AS ${sqlAlias}`);
    groupPositions.push(selectCols.length);
    groupAliasByDim.set(dim, sqlAlias);
  }

  // 3. Measures with fixed internal aliases `m0..m5`
  const measureAliasByCaller = new Map<string, string>();
  for (let i = 0; i < spec.measures.length; i += 1) {
    const m = spec.measures[i];
    if (!m) continue;
    const sqlAlias = analyticsMeasureSqlAlias(i);
    const expr = compileMeasureExpr(spec.dataset, ds, m);
    selectCols.push(`${expr} AS ${sqlAlias}`);
    measureAliasByCaller.set(m.alias, sqlAlias);
  }

  // 4. Time range bounds (`$N::BIGINT`)
  const pFrom = params.push(fromMs);
  const pTo = params.push(toMs);
  where.push(`${ds.timeCol} >= $${pFrom}::BIGINT`);
  where.push(`${ds.timeCol} <= $${pTo}::BIGINT`);

  // 5. Mandatory PolicyGrant SQL scoping
  if (!pushScopeClause(where, params, scopeCtx, ds.runCol, ds.campaignCol, ds.requireNonNullRun)) {
    return {
      spec,
      sqlText: "",
      params: [],
      fromMs,
      toMs,
      effectiveBucketSec,
      empty: true,
    };
  }

  // 6. Caller filters (all values bound via `$N`)
  for (const f of spec.filters) {
    pushFilterSql(where, params, spec.dataset, ds, f);
  }

  // 7. ORDER BY mapped strictly to fixed internal aliases (`bucket_ms`, `g0..g2`, `m0..m5`)
  const orderClauses: string[] = [];
  if (spec.orderBy.length > 0) {
    for (const ord of spec.orderBy) {
      const dir = ord.dir === "asc" ? "ASC" : "DESC";
      if (ord.field === ANALYTICS_BUCKET_SQL_ALIAS) {
        if (effectiveBucketSec === null) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            'orderBy "bucket_ms" requires timeBucketSec to be set.',
          );
        }
        orderClauses.push(`${ANALYTICS_BUCKET_SQL_ALIAS} ${dir}`);
        continue;
      }
      const gAlias = groupAliasByDim.get(ord.field as AnalyticsDimension);
      if (gAlias) {
        orderClauses.push(`${gAlias} ${dir} NULLS LAST`);
        continue;
      }
      const mAlias = measureAliasByCaller.get(ord.field);
      if (mAlias) {
        orderClauses.push(`${mAlias} ${dir} NULLS LAST`);
        continue;
      }
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `orderBy field "${ord.field}" must match "bucket_ms", a groupBy dimension, or a measure alias.`,
      );
    }
  } else if (effectiveBucketSec !== null) {
    orderClauses.push(`${ANALYTICS_BUCKET_SQL_ALIAS} ASC`);
  } else if (spec.measures.length > 0) {
    orderClauses.push(`${analyticsMeasureSqlAlias(0)} DESC NULLS LAST`);
  }

  // 8. LIMIT (`limit + 1` to detect `truncated`)
  const pLim = params.push(spec.limit + 1);

  const groupSql = groupPositions.length > 0 ? `GROUP BY ${groupPositions.join(", ")}` : "";
  const orderSql = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(", ")}` : "";
  const sqlText = [
    `SELECT ${selectCols.join(", ")}`,
    `FROM ${ds.fromSql}`,
    `WHERE ${where.join(" AND ")}`,
    groupSql,
    orderSql,
    `LIMIT $${pLim}::INT`,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    spec,
    sqlText,
    params,
    fromMs,
    toMs,
    effectiveBucketSec,
    empty: false,
  };
}

function toFiniteNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Executes an allowlisted parameterized `analytics.query` inside a transaction with
 * `SET LOCAL statement_timeout` (never leaking session-level settings onto pooled connections).
 */
export async function runAnalyticsQuery(
  sql: PluginSql,
  rawSpec: QuerySpec,
  scopeCtx: TelemetryScopeContext,
  opts?: RunAnalyticsQueryOptions,
): Promise<AnalyticsQueryOutput> {
  const nowMs = Math.floor(opts?.nowMs ?? Date.now());
  const compiled = compileAnalyticsQuery(rawSpec, scopeCtx, nowMs);
  if (compiled.empty) {
    return {
      dataset: compiled.spec.dataset,
      effectiveBucketSec: compiled.effectiveBucketSec,
      fromMs: compiled.fromMs,
      toMs: compiled.toMs,
      rows: [],
      truncated: false,
    };
  }

  const timeoutMs = Math.max(
    100,
    Math.min(
      30_000,
      Math.floor(opts?.statementTimeoutMs ?? DEFAULT_ANALYTICS_STATEMENT_TIMEOUT_MS),
    ),
  );

  const execOn = async (tx: PluginSql): Promise<Record<string, unknown>[]> => {
    if (!tx.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
    if (sql.begin) {
      await tx.unsafe("SAVEPOINT thermite_analytics_timeout");
      try {
        await tx.unsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
        await tx.unsafe("RELEASE SAVEPOINT thermite_analytics_timeout");
      } catch {
        // PGlite single-threaded WASM may reject statement_timeout GUC; keep transaction healthy.
        await tx.unsafe("ROLLBACK TO SAVEPOINT thermite_analytics_timeout");
      }
    }
    return tx.unsafe<Record<string, unknown>>(compiled.sqlText, compiled.params);
  };

  const rawRows = await (sql.begin ? sql.begin(execOn) : execOn(sql));
  const truncated = rawRows.length > compiled.spec.limit;
  const page = truncated ? rawRows.slice(0, compiled.spec.limit) : rawRows;

  const rows: AnalyticsRow[] = page.map((raw) => {
    const out: Record<string, AnalyticsRowValue> = {};
    if (compiled.effectiveBucketSec !== null) {
      out[ANALYTICS_BUCKET_SQL_ALIAS] = toFiniteNumberOrNull(raw[ANALYTICS_BUCKET_SQL_ALIAS]);
    }
    for (let i = 0; i < compiled.spec.groupBy.length; i += 1) {
      const dim = compiled.spec.groupBy[i];
      if (!dim) continue;
      const val = raw[analyticsGroupSqlAlias(i)];
      out[dim] = val === null || val === undefined ? null : String(val);
    }
    for (let i = 0; i < compiled.spec.measures.length; i += 1) {
      const m = compiled.spec.measures[i];
      if (!m) continue;
      out[m.alias] = toFiniteNumberOrNull(raw[analyticsMeasureSqlAlias(i)]);
    }
    return out;
  });

  return {
    dataset: compiled.spec.dataset,
    effectiveBucketSec: compiled.effectiveBucketSec,
    fromMs: compiled.fromMs,
    toMs: compiled.toMs,
    rows,
    truncated,
  };
}
