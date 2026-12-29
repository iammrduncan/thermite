import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import { lookupApiModelPricing, SUBSCRIPTION_AUTH_KINDS } from "@thermite/core/providers";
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

/**
 * Monotonic version stamped on `thermite_llm_requests.pricing_version` whenever
 * `modeled_cost_usd` is precomputed from the bundled API rate card. Bump when
 * bundled list rates change so startup backfill re-prices historical rows.
 */
export const CURRENT_PRICING_VERSION = 1;

const JSONB_NUMERIC_RE = "^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$";
const SUBSCRIPTION_AUTH_SQL_LIST = SUBSCRIPTION_AUTH_KINDS.map((k) => `'${k}'`).join(", ");

const LLM_ONLY_MEASURE_FIELDS = new Set<string>(["duration_ms", "ttft_ms"]);
const LLM_ONLY_POSITIVE_FILTER_FIELDS = new Set<string>([
  "duration_ms",
  "ttft_ms",
  "status",
  "outcome",
]);

function safeJsonbNumber(textExpr: string): string {
  return `(CASE WHEN (${textExpr}) ~ '${JSONB_NUMERIC_RE}' THEN (${textExpr})::DOUBLE PRECISION END)`;
}

function buildUsageEventSelectSql(opts: {
  wherePredicates: readonly string[];
  useCoverageCte: boolean;
}): string {
  const covJoins = opts.useCoverageCte
    ? `
    LEFT JOIN _cov_att ca
      ON ca.run_id = e.run_id
     AND ca.attempt_id = (e.payload->>'attemptId')
     AND ca.max_ms >= e.at - 3600000
     AND ca.min_ms <= e.at + 60000
    LEFT JOIN _cov_hr ch0
      ON ch0.run_id = e.run_id
     AND ch0.hr = (e.at / 3600000)::BIGINT
     AND ch0.max_ms >= e.at - 3600000
     AND ch0.min_ms <= e.at + 60000
    LEFT JOIN _cov_hr ch_prev
      ON ch_prev.run_id = e.run_id
     AND ch_prev.hr = ((e.at / 3600000)::BIGINT - 1)
     AND ch_prev.max_ms >= e.at - 3600000
     AND ch_prev.min_ms <= e.at + 60000
    LEFT JOIN _cov_hr ch_next
      ON ch_next.run_id = e.run_id
     AND ch_next.hr = ((e.at / 3600000)::BIGINT + 1)
     AND ch_next.max_ms >= e.at - 3600000
     AND ch_next.min_ms <= e.at + 60000`
    : "";
  const covWhere = opts.useCoverageCte
    ? [
        "ca.run_id IS NULL",
        "ch0.run_id IS NULL",
        "ch_prev.run_id IS NULL",
        "ch_next.run_id IS NULL",
      ]
    : [
        `NOT EXISTS (
          SELECT 1 FROM thermite_llm_requests lr2
          WHERE lr2.run_id = e.run_id
            AND lr2.started_at_ms >= e.at - 3600000
            AND lr2.started_at_ms <= e.at + 60000
            AND (
              (e.payload->>'attemptId' IS NOT NULL AND lr2.attempt_id = e.payload->>'attemptId')
              OR (
                COALESCE(NULLIF(e.payload->'model'->>'modelId', ''), '') <> ''
                AND lr2.model_id = e.payload->'model'->>'modelId'
              )
              OR lr2.role = COALESCE(NULLIF(e.payload->>'role', ''), lr2.role)
            )
        )`,
      ];
  const allWhere = [
    "e.type = 'usage.recorded'",
    "e.run_id IS NOT NULL",
    ...opts.wherePredicates,
    ...covWhere,
  ];
  return `SELECT
    e.run_id::TEXT AS run_id,
    (r.data->>'campaignId')::TEXT AS campaign_id,
    (e.payload->>'attemptId')::TEXT AS attempt_id,
    (e.payload->>'laneId')::TEXT AS lane_id,
    COALESCE(NULLIF(e.payload->>'role', ''), 'worker')::TEXT AS role,
    COALESCE(NULLIF(e.payload->'model'->>'providerId', ''), '')::TEXT AS provider_id,
    COALESCE(NULLIF(e.payload->'model'->>'modelId', ''), '')::TEXT AS model_id,
    (CASE
       WHEN LOWER(COALESCE(e.payload->'model'->>'providerKind', '')) IN ('openai-chatgpt', 'grok', 'claude-subscription')
       THEN 'plan'
       ELSE 'usage_event'
     END)::TEXT AS api_shape,
    NULL::INT AS http_status,
    NULL::TEXT AS stop_reason,
    e.at::BIGINT AS started_at_ms,
    NULL::DOUBLE PRECISION AS duration_ms,
    NULL::DOUBLE PRECISION AS ttft_ms,
    COALESCE(${safeJsonbNumber("e.payload->'usage'->>'inputTokens'")}, 0)::DOUBLE PRECISION AS tokens_in,
    COALESCE(${safeJsonbNumber("e.payload->'usage'->>'outputTokens'")}, 0)::DOUBLE PRECISION AS tokens_out,
    (COALESCE(${safeJsonbNumber("e.payload->'usage'->>'inputTokens'")}, 0) + COALESCE(${safeJsonbNumber("e.payload->'usage'->>'outputTokens'")}, 0))::DOUBLE PRECISION AS total_tokens,
    COALESCE(${safeJsonbNumber("e.payload->'usage'->>'cacheReadTokens'")}, 0)::DOUBLE PRECISION AS cache_read_tokens,
    COALESCE(${safeJsonbNumber("e.payload->'usage'->>'cacheWriteTokens'")}, 0)::DOUBLE PRECISION AS cache_write_tokens,
    COALESCE(${safeJsonbNumber("e.payload->'usage'->>'reasoningTokens'")}, 0)::DOUBLE PRECISION AS reasoning_tokens,
    ${safeJsonbNumber("e.payload->'usage'->>'costUsd'")}::DOUBLE PRECISION AS cost_usd,
    ${safeJsonbNumber("e.payload->'usage'->>'modeledCostUsd'")}::DOUBLE PRECISION AS modeled_cost_usd,
    (CASE WHEN (${safeJsonbNumber("e.payload->'usage'->>'modeledCostUsd'")}) IS NOT NULL THEN ${CURRENT_PRICING_VERSION}::SMALLINT ELSE 0::SMALLINT END) AS pricing_version,
    0::DOUBLE PRECISION AS request_bytes,
    0::DOUBLE PRECISION AS response_bytes,
    GREATEST(COALESCE(${safeJsonbNumber("e.payload->'usage'->>'calls'")}, 1), 1)::DOUBLE PRECISION AS request_calls
  FROM thermite_events e
  LEFT JOIN thermite_projections r
    ON r.table_name = 'runs' AND r.id = e.run_id${covJoins}
  WHERE ${allWhere.join(" AND ")}`;
}

/**
 * Unified `FROM` source for LLM request analytics & run/attempt cost rollups:
 * reads exact per-request rows from `thermite_llm_requests` AND supplements any
 * historical/evicted/pre-telemetry windows from immutable `thermite_events`
 * (`type = 'usage.recorded'`) without double-counting covered windows.
 * Exposes alias `t` and joined `thermite_providers` alias `p`.
 */
export const LLM_REQUESTS_AND_USAGE_FROM_SQL = `(
  SELECT
    lr.run_id::TEXT AS run_id,
    lr.campaign_id::TEXT AS campaign_id,
    lr.attempt_id::TEXT AS attempt_id,
    lr.lane_id::TEXT AS lane_id,
    lr.role::TEXT AS role,
    lr.provider_id::TEXT AS provider_id,
    lr.model_id::TEXT AS model_id,
    lr.api_shape::TEXT AS api_shape,
    lr.http_status::INT AS http_status,
    lr.stop_reason::TEXT AS stop_reason,
    lr.started_at_ms::BIGINT AS started_at_ms,
    lr.duration_ms::DOUBLE PRECISION AS duration_ms,
    lr.ttft_ms::DOUBLE PRECISION AS ttft_ms,
    lr.tokens_in::DOUBLE PRECISION AS tokens_in,
    lr.tokens_out::DOUBLE PRECISION AS tokens_out,
    lr.total_tokens::DOUBLE PRECISION AS total_tokens,
    lr.cache_read_tokens::DOUBLE PRECISION AS cache_read_tokens,
    lr.cache_write_tokens::DOUBLE PRECISION AS cache_write_tokens,
    lr.reasoning_tokens::DOUBLE PRECISION AS reasoning_tokens,
    lr.cost_usd::DOUBLE PRECISION AS cost_usd,
    lr.modeled_cost_usd::DOUBLE PRECISION AS modeled_cost_usd,
    lr.pricing_version::SMALLINT AS pricing_version,
    lr.request_bytes::DOUBLE PRECISION AS request_bytes,
    lr.response_bytes::DOUBLE PRECISION AS response_bytes,
    1::DOUBLE PRECISION AS request_calls
  FROM thermite_llm_requests lr
  UNION ALL
  ${buildUsageEventSelectSql({ wherePredicates: [], useCoverageCte: false })}
) t LEFT JOIN thermite_providers p ON p.id = t.provider_id`;

/**
 * Static SQL predicate identifying subscription-plan LLM rows (`api_shape = 'plan'` or a
 * subscription provider `auth_kind`). Assumes table aliases `t` and
 * `p` (`LEFT JOIN thermite_providers p ON p.id = t.provider_id`).
 */
export const SUBSCRIPTION_LLM_ROW_SQL = `(t.api_shape = 'plan' OR p.auth_kind IN (${SUBSCRIPTION_AUTH_SQL_LIST}))`;

const SUBSCRIPTION_LR_ROW_SQL = `(lr.api_shape = 'plan' OR p.auth_kind IN (${SUBSCRIPTION_AUTH_SQL_LIST}))`;

export type FallbackModelRateRow = Readonly<{
  modelId: string;
  inRate: number;
  cachedRate: number;
  writeRate: number;
  outRate: number;
  thresh: number | null;
  inMult: number;
  outMult: number;
}>;

export type EffectiveLlmCostSqlOptions = Readonly<{
  /** When true, joins `_mr mr` CTE for unbackfilled (`pricing_version < CURRENT_PRICING_VERSION`) rows. */
  hasRateCte?: boolean;
  /** When false (direct single-table `thermite_llm_requests` scan), skips dividing by `t.request_calls`. */
  hasRequestCallsColumn?: boolean;
}>;

/**
 * Zero-regex SQL expression for `thermite_llm_requests` effective USD cost.
 * Uses precomputed `t.modeled_cost_usd` for backfilled rows (`pricing_version >= CURRENT_PRICING_VERSION`),
 * with optional compact inline `VALUES` CTE (`_mr`) fallback for unbackfilled or `usage.recorded` rows.
 * Assumes aliases `t` and `p` (`LEFT JOIN thermite_providers p ON p.id = t.provider_id`),
 * plus optional `mr` (`LEFT JOIN _mr mr ON mr.model_id = t.model_id`) when `hasRateCte` is true.
 */
export function buildEffectiveLlmCostSqlExpr(
  modelSubscriptionCostWithApiPricing: boolean,
  opts?: EffectiveLlmCostSqlOptions,
): string {
  if (!modelSubscriptionCostWithApiPricing) {
    return `(CASE WHEN ${SUBSCRIPTION_LLM_ROW_SQL} THEN NULL::DOUBLE PRECISION ELSE t.cost_usd::DOUBLE PRECISION END)`;
  }
  const fallbackPositiveCost =
    "(CASE WHEN t.cost_usd > 0 THEN t.cost_usd::DOUBLE PRECISION ELSE NULL::DOUBLE PRECISION END)";
  if (!opts?.hasRateCte) {
    return `(CASE WHEN ${SUBSCRIPTION_LLM_ROW_SQL} THEN COALESCE(CASE WHEN t.pricing_version >= ${CURRENT_PRICING_VERSION} THEN t.modeled_cost_usd ELSE NULL::DOUBLE PRECISION END, ${fallbackPositiveCost})::DOUBLE PRECISION ELSE t.cost_usd::DOUBLE PRECISION END)`;
  }
  const cachedIn =
    "LEAST(GREATEST(COALESCE(t.cache_read_tokens, 0), 0), GREATEST(COALESCE(t.tokens_in, 0), 0))::DOUBLE PRECISION";
  const writeIn =
    "LEAST(GREATEST(COALESCE(t.cache_write_tokens, 0), 0), GREATEST(COALESCE(t.tokens_in, 0) - LEAST(GREATEST(COALESCE(t.cache_read_tokens, 0), 0), GREATEST(COALESCE(t.tokens_in, 0), 0)), 0))::DOUBLE PRECISION";
  const uncachedIn = `GREATEST(COALESCE(t.tokens_in, 0) - (${cachedIn}) - (${writeIn}), 0)::DOUBLE PRECISION`;
  const outTok = "GREATEST(COALESCE(t.tokens_out, 0), 0)::DOUBLE PRECISION";
  const perCallTokensIn =
    opts.hasRequestCallsColumn === false
      ? "COALESCE(t.tokens_in, 0)::DOUBLE PRECISION"
      : "(COALESCE(t.tokens_in, 0)::DOUBLE PRECISION / GREATEST(COALESCE(t.request_calls, 1), 1)::DOUBLE PRECISION)";
  const inBase = `((${uncachedIn}) * mr.in_rate + (${cachedIn}) * mr.cached_rate + (${writeIn}) * mr.write_rate)`;
  const outBase = `((${outTok}) * mr.out_rate)`;
  const cteCost = `(CASE WHEN t.pricing_version < ${CURRENT_PRICING_VERSION} AND mr.model_id IS NOT NULL AND GREATEST(COALESCE(t.tokens_in, 0), 0) + GREATEST(COALESCE(t.tokens_out, 0), 0) > 0 THEN (CASE WHEN mr.thresh IS NOT NULL AND ${perCallTokensIn} > mr.thresh THEN ((${inBase}) * mr.in_mult + (${outBase}) * mr.out_mult) ELSE ((${inBase}) + (${outBase})) END) / 1000000.0 ELSE NULL::DOUBLE PRECISION END)`;
  return `(CASE WHEN ${SUBSCRIPTION_LLM_ROW_SQL} THEN COALESCE(CASE WHEN t.pricing_version >= ${CURRENT_PRICING_VERSION} THEN t.modeled_cost_usd ELSE NULL::DOUBLE PRECISION END, ${cteCost}, ${fallbackPositiveCost})::DOUBLE PRECISION ELSE t.cost_usd::DOUBLE PRECISION END)`;
}

/**
 * Bounded write-invalidated in-memory cache for run & attempt effective cost rollups.
 * Keyed per `PluginSql` via WeakMap so tests and Control instances stay isolated.
 */
export type CostRollup = Readonly<{
  effectiveCostUsd: number | null;
  hasSubscriptionRows: boolean;
}>;

const COST_CACHE_MAX_ENTRIES = 512;
const COST_CACHE_TTL_MS = 15_000;

type CostCacheEntry = Readonly<{
  rollup: CostRollup | null;
  cachedWallMs: number;
  runId: string;
}>;

export type RunCostCache = Readonly<{
  get(key: string): { hit: true; value: CostRollup | null } | { hit: false };
  set(key: string, runId: string, value: CostRollup | null): void;
  invalidateRun(runId: string): void;
  invalidateAll(): void;
}>;

const costCacheBySql = new WeakMap<PluginSql, RunCostCache>();

export function createRunCostCache(
  opts?: Readonly<{ maxEntries?: number; ttlMs?: number }>,
): RunCostCache {
  const maxEntries = Math.max(16, Math.floor(opts?.maxEntries ?? COST_CACHE_MAX_ENTRIES));
  const ttlMs = Math.max(500, Math.floor(opts?.ttlMs ?? COST_CACHE_TTL_MS));
  const entries = new Map<string, CostCacheEntry>();
  const keysByRun = new Map<string, Set<string>>();

  const removeKey = (key: string) => {
    const prev = entries.get(key);
    if (!prev) return;
    entries.delete(key);
    const set = keysByRun.get(prev.runId);
    if (set) {
      set.delete(key);
      if (set.size === 0) keysByRun.delete(prev.runId);
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return { hit: false };
      if (Date.now() - entry.cachedWallMs >= ttlMs) {
        removeKey(key);
        return { hit: false };
      }
      // Refresh LRU order
      entries.delete(key);
      entries.set(key, entry);
      return { hit: true, value: entry.rollup };
    },
    set(key, runId, value) {
      if (entries.has(key)) removeKey(key);
      entries.set(key, { rollup: value, cachedWallMs: Date.now(), runId });
      let set = keysByRun.get(runId);
      if (!set) {
        set = new Set<string>();
        keysByRun.set(runId, set);
      }
      set.add(key);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        removeKey(oldest);
      }
    },
    invalidateRun(runId) {
      const set = keysByRun.get(runId);
      if (!set) return;
      for (const k of set) entries.delete(k);
      keysByRun.delete(runId);
    },
    invalidateAll() {
      entries.clear();
      keysByRun.clear();
    },
  };
}

export function getRunCostCache(sql: PluginSql): RunCostCache {
  let cache = costCacheBySql.get(sql);
  if (!cache) {
    cache = createRunCostCache();
    costCacheBySql.set(sql, cache);
  }
  return cache;
}

export function invalidateRunCostCache(sql: PluginSql, runId?: string): void {
  const cache = costCacheBySql.get(sql);
  if (!cache) return;
  if (runId) cache.invalidateRun(runId);
  else cache.invalidateAll();
}

type CostAcc = {
  costSum: number;
  pricedCount: number;
  hasSub: boolean;
};

type GroupedUnpricedRow = {
  group_key: string;
  model_id: string | null;
  is_sub: boolean | null;
  ctx_bucket: string | number;
  has_tokens: boolean | null;
  row_count: string | number;
  sum_uncached_in: string | number | null;
  sum_cached_in: string | number | null;
  sum_write_in: string | number | null;
  sum_out: string | number | null;
  sum_pos_cost: string | number | null;
  pos_cost_count: string | number;
  sum_raw_cost: string | number | null;
  raw_cost_count: string | number;
};

function getOrCreateAcc(map: Map<string, CostAcc>, key: string): CostAcc {
  let acc = map.get(key);
  if (!acc) {
    acc = { costSum: 0, pricedCount: 0, hasSub: false };
    map.set(key, acc);
  }
  return acc;
}

function accumulateGroupedCostRows(
  map: Map<string, CostAcc>,
  rows: readonly GroupedUnpricedRow[],
  modelSubCost: boolean,
): void {
  for (const row of rows) {
    const key = String(row.group_key);
    const acc = getOrCreateAcc(map, key);
    const isSub = Boolean(row.is_sub);
    if (isSub) {
      acc.hasSub = true;
      if (!modelSubCost) continue;
      const pricing = row.has_tokens ? lookupApiModelPricing(row.model_id) : null;
      if (pricing) {
        const bucket = Number(row.ctx_bucket) || 0;
        const thresh = pricing.longContextThresholdTokens;
        const isLong =
          thresh !== undefined &&
          ((thresh <= 200_000 && bucket >= 1) || (thresh <= 272_000 && bucket >= 2));
        const inMult = isLong ? (pricing.longInputMultiplier ?? 1) : 1;
        const outMult = isLong ? (pricing.longOutputMultiplier ?? 1) : 1;
        const writePer1M = pricing.cacheWritePer1M ?? pricing.inputPer1M;
        const uncachedIn = Number(row.sum_uncached_in ?? 0);
        const cachedIn = Number(row.sum_cached_in ?? 0);
        const writeIn = Number(row.sum_write_in ?? 0);
        const outTok = Number(row.sum_out ?? 0);
        const usd =
          ((uncachedIn * pricing.inputPer1M +
            cachedIn * pricing.cachedInputPer1M +
            writeIn * writePer1M) *
            inMult +
            outTok * pricing.outputPer1M * outMult) /
          1_000_000;
        if (Number.isFinite(usd) && usd >= 0) {
          acc.costSum += usd;
          acc.pricedCount += Number(row.row_count ?? 0);
        }
      } else {
        const posCnt = Number(row.pos_cost_count ?? 0);
        if (posCnt > 0) {
          const posSum = Number(row.sum_pos_cost ?? 0);
          if (Number.isFinite(posSum) && posSum >= 0) {
            acc.costSum += posSum;
            acc.pricedCount += posCnt;
          }
        }
      }
    } else {
      const rawCnt = Number(row.raw_cost_count ?? 0);
      if (rawCnt > 0) {
        const rawSum = Number(row.sum_raw_cost ?? 0);
        if (Number.isFinite(rawSum) && rawSum >= 0) {
          acc.costSum += rawSum;
          acc.pricedCount += rawCnt;
        }
      }
    }
  }
}

function finalizeCostAccMap(map: Map<string, CostAcc>): Map<string, CostRollup> {
  const out = new Map<string, CostRollup>();
  for (const [k, acc] of map.entries()) {
    const effectiveCostUsd =
      acc.pricedCount > 0 && Number.isFinite(acc.costSum) && acc.costSum >= 0
        ? Math.round(acc.costSum * 1e6) / 1e6
        : null;
    out.set(k, { effectiveCostUsd, hasSubscriptionRows: acc.hasSub });
  }
  return out;
}

function buildClampedTokenSumSql(
  inExpr: string,
  outExpr: string,
  cacheReadExpr: string,
  cacheWriteExpr: string,
): string {
  const cRead = `LEAST(GREATEST(COALESCE(${cacheReadExpr}, 0), 0), GREATEST(COALESCE(${inExpr}, 0), 0))::DOUBLE PRECISION`;
  const cWrite = `LEAST(GREATEST(COALESCE(${cacheWriteExpr}, 0), 0), GREATEST(COALESCE(${inExpr}, 0) - LEAST(GREATEST(COALESCE(${cacheReadExpr}, 0), 0), GREATEST(COALESCE(${inExpr}, 0), 0)), 0))::DOUBLE PRECISION`;
  const uncached = `GREATEST(COALESCE(${inExpr}, 0) - (${cRead}) - (${cWrite}), 0)::DOUBLE PRECISION`;
  return `
    SUM(${uncached})::DOUBLE PRECISION AS sum_uncached_in,
    SUM(${cRead})::DOUBLE PRECISION AS sum_cached_in,
    SUM(${cWrite})::DOUBLE PRECISION AS sum_write_in,
    SUM(GREATEST(COALESCE(${outExpr}, 0), 0))::DOUBLE PRECISION AS sum_out`;
}

/**
 * Fast, zero-regex run effective cost loader (`0` `REGEXP_REPLACE`, `0` extra PG tables).
 * Uses precomputed `modeled_cost_usd` directly for backfilled rows, grouped TS fallback
 * strictly for any `pricing_version < CURRENT_PRICING_VERSION` rows, and bounded CTE
 * hash anti-join for uncovered `usage.recorded` events (skipped completely via indexed
 * `EXISTS` probe when absent).
 */
export async function loadEffectiveRunCosts(
  sql: PluginSql,
  runIds: readonly string[],
  modelSubCost: boolean,
): Promise<Map<string, CostRollup>> {
  const accMap = new Map<string, CostAcc>();
  if (runIds.length === 0 || !sql.unsafe) return new Map();

  const ids = [...new Set(runIds)];

  const backfilledCostExpr = modelSubCost
    ? `(CASE WHEN ${SUBSCRIPTION_LR_ROW_SQL} THEN COALESCE(lr.modeled_cost_usd, NULLIF(lr.cost_usd, 0))::DOUBLE PRECISION ELSE lr.cost_usd::DOUBLE PRECISION END)`
    : `(CASE WHEN ${SUBSCRIPTION_LR_ROW_SQL} THEN NULL::DOUBLE PRECISION ELSE lr.cost_usd::DOUBLE PRECISION END)`;

  const backfilledFilter = modelSubCost
    ? `lr.pricing_version >= ${CURRENT_PRICING_VERSION}`
    : "TRUE";

  const [llmAggRows, usageProbe] = await Promise.all([
    sql.unsafe<{
      run_id: string;
      effective_cost_usd: string | number | null;
      priced_count: string | number;
      has_sub: boolean | null;
      unbackfilled_count: string | number;
    }>(
      `SELECT lr.run_id,
              SUM(${backfilledCostExpr}) FILTER (WHERE ${backfilledFilter})::DOUBLE PRECISION AS effective_cost_usd,
              COUNT(*) FILTER (WHERE ${backfilledFilter} AND (${backfilledCostExpr}) IS NOT NULL)::INT AS priced_count,
              BOOL_OR(${SUBSCRIPTION_LR_ROW_SQL}) AS has_sub,
              COUNT(*) FILTER (WHERE NOT (${backfilledFilter}))::INT AS unbackfilled_count
         FROM thermite_llm_requests lr
         LEFT JOIN thermite_providers p ON p.id = lr.provider_id
        WHERE lr.run_id = ANY($1::text[])
        GROUP BY lr.run_id`,
      [ids],
    ),
    sql.unsafe<{ ok: number }>(
      `SELECT 1 AS ok
         FROM thermite_events
        WHERE type = 'usage.recorded'
          AND run_id = ANY($1::text[])
        LIMIT 1`,
      [ids],
    ),
  ]);

  const unbackfilledRunIds: string[] = [];
  for (const row of llmAggRows) {
    const rid = String(row.run_id);
    const acc = getOrCreateAcc(accMap, rid);
    if (row.has_sub) acc.hasSub = true;
    const priced = Number(row.priced_count ?? 0);
    if (priced > 0 && row.effective_cost_usd !== null) {
      const val = Number(row.effective_cost_usd);
      if (Number.isFinite(val) && val >= 0) {
        acc.costSum += val;
        acc.pricedCount += priced;
      }
    }
    if (Number(row.unbackfilled_count ?? 0) > 0) {
      unbackfilledRunIds.push(rid);
    }
  }

  const followups: Promise<void>[] = [];

  if (modelSubCost && unbackfilledRunIds.length > 0) {
    const tokenSums = buildClampedTokenSumSql(
      "lr.tokens_in",
      "lr.tokens_out",
      "lr.cache_read_tokens",
      "lr.cache_write_tokens",
    );
    followups.push(
      sql
        .unsafe<GroupedUnpricedRow>(
          `SELECT lr.run_id AS group_key,
                  lr.model_id,
                  (${SUBSCRIPTION_LR_ROW_SQL}) AS is_sub,
                  (CASE
                     WHEN COALESCE(lr.tokens_in, 0) > 272000 THEN 2
                     WHEN COALESCE(lr.tokens_in, 0) > 200000 THEN 1
                     ELSE 0
                   END)::INT AS ctx_bucket,
                  (GREATEST(COALESCE(lr.tokens_in, 0), 0) + GREATEST(COALESCE(lr.tokens_out, 0), 0) > 0) AS has_tokens,
                  COUNT(*)::INT AS row_count,
                  ${tokenSums},
                  SUM(CASE WHEN lr.cost_usd > 0 THEN lr.cost_usd ELSE 0 END)::DOUBLE PRECISION AS sum_pos_cost,
                  COUNT(*) FILTER (WHERE lr.cost_usd > 0)::INT AS pos_cost_count,
                  SUM(lr.cost_usd)::DOUBLE PRECISION AS sum_raw_cost,
                  COUNT(lr.cost_usd)::INT AS raw_cost_count
             FROM thermite_llm_requests lr
             LEFT JOIN thermite_providers p ON p.id = lr.provider_id
            WHERE lr.run_id = ANY($1::text[])
              AND lr.pricing_version < $2::smallint
            GROUP BY 1, 2, 3, 4, 5`,
          [unbackfilledRunIds, CURRENT_PRICING_VERSION],
        )
        .then((rows) => accumulateGroupedCostRows(accMap, rows, modelSubCost)),
    );
  }

  if (usageProbe.length > 0) {
    const usageSelect = buildUsageEventSelectSql({
      wherePredicates: ["e.run_id = ANY($1::text[])"],
      useCoverageCte: true,
    });
    const tokenSums = buildClampedTokenSumSql(
      "t.tokens_in",
      "t.tokens_out",
      "t.cache_read_tokens",
      "t.cache_write_tokens",
    );
    const perCallIn =
      "(COALESCE(t.tokens_in, 0)::DOUBLE PRECISION / GREATEST(COALESCE(t.request_calls, 1), 1)::DOUBLE PRECISION)";
    followups.push(
      sql
        .unsafe<GroupedUnpricedRow>(
          `WITH _cov_att AS MATERIALIZED (
             SELECT run_id, attempt_id, MIN(started_at_ms) AS min_ms, MAX(started_at_ms) AS max_ms
               FROM thermite_llm_requests
              WHERE run_id = ANY($1::text[]) AND attempt_id IS NOT NULL
              GROUP BY run_id, attempt_id
           ),
           _cov_hr AS MATERIALIZED (
             SELECT run_id, (started_at_ms / 3600000)::BIGINT AS hr, MIN(started_at_ms) AS min_ms, MAX(started_at_ms) AS max_ms
               FROM thermite_llm_requests
              WHERE run_id = ANY($1::text[])
              GROUP BY run_id, (started_at_ms / 3600000)::BIGINT
           )
           SELECT t.run_id AS group_key,
                  t.model_id,
                  (${SUBSCRIPTION_LLM_ROW_SQL}) AS is_sub,
                  (CASE
                     WHEN ${perCallIn} > 272000 THEN 2
                     WHEN ${perCallIn} > 200000 THEN 1
                     ELSE 0
                   END)::INT AS ctx_bucket,
                  (GREATEST(COALESCE(t.tokens_in, 0), 0) + GREATEST(COALESCE(t.tokens_out, 0), 0) > 0) AS has_tokens,
                  COUNT(*)::INT AS row_count,
                  ${tokenSums},
                  SUM(CASE WHEN t.cost_usd > 0 THEN t.cost_usd ELSE 0 END)::DOUBLE PRECISION AS sum_pos_cost,
                  COUNT(*) FILTER (WHERE t.cost_usd > 0)::INT AS pos_cost_count,
                  SUM(t.cost_usd)::DOUBLE PRECISION AS sum_raw_cost,
                  COUNT(t.cost_usd)::INT AS raw_cost_count
             FROM (${usageSelect}) t
             LEFT JOIN thermite_providers p ON p.id = t.provider_id
            GROUP BY 1, 2, 3, 4, 5`,
          [ids],
        )
        .then((rows) => accumulateGroupedCostRows(accMap, rows, modelSubCost)),
    );
  }

  if (followups.length > 0) await Promise.all(followups);
  return finalizeCostAccMap(accMap);
}

/**
 * Fast, zero-regex per-attempt effective cost loader for a single run (`0` `REGEXP_REPLACE`).
 */
export async function loadEffectiveAttemptCosts(
  sql: PluginSql,
  runId: string,
  attemptIds: readonly string[],
  modelSubCost: boolean,
): Promise<Map<string, CostRollup>> {
  const accMap = new Map<string, CostAcc>();
  if (attemptIds.length === 0 || !sql.unsafe) return new Map();

  const ids = [...new Set(attemptIds)];

  const backfilledCostExpr = modelSubCost
    ? `(CASE WHEN ${SUBSCRIPTION_LR_ROW_SQL} THEN COALESCE(lr.modeled_cost_usd, NULLIF(lr.cost_usd, 0))::DOUBLE PRECISION ELSE lr.cost_usd::DOUBLE PRECISION END)`
    : `(CASE WHEN ${SUBSCRIPTION_LR_ROW_SQL} THEN NULL::DOUBLE PRECISION ELSE lr.cost_usd::DOUBLE PRECISION END)`;

  const backfilledFilter = modelSubCost
    ? `lr.pricing_version >= ${CURRENT_PRICING_VERSION}`
    : "TRUE";

  const [llmAggRows, usageProbe] = await Promise.all([
    sql.unsafe<{
      attempt_id: string;
      effective_cost_usd: string | number | null;
      priced_count: string | number;
      has_sub: boolean | null;
      unbackfilled_count: string | number;
    }>(
      `SELECT lr.attempt_id,
              SUM(${backfilledCostExpr}) FILTER (WHERE ${backfilledFilter})::DOUBLE PRECISION AS effective_cost_usd,
              COUNT(*) FILTER (WHERE ${backfilledFilter} AND (${backfilledCostExpr}) IS NOT NULL)::INT AS priced_count,
              BOOL_OR(${SUBSCRIPTION_LR_ROW_SQL}) AS has_sub,
              COUNT(*) FILTER (WHERE NOT (${backfilledFilter}))::INT AS unbackfilled_count
         FROM thermite_llm_requests lr
         LEFT JOIN thermite_providers p ON p.id = lr.provider_id
        WHERE lr.run_id = $1
          AND lr.attempt_id = ANY($2::text[])
        GROUP BY lr.attempt_id`,
      [runId, ids],
    ),
    sql.unsafe<{ ok: number }>(
      `SELECT 1 AS ok
         FROM thermite_events
        WHERE type = 'usage.recorded'
          AND run_id = $1
        LIMIT 1`,
      [runId],
    ),
  ]);

  const unbackfilledAttIds: string[] = [];
  for (const row of llmAggRows) {
    const aid = String(row.attempt_id);
    const acc = getOrCreateAcc(accMap, aid);
    if (row.has_sub) acc.hasSub = true;
    const priced = Number(row.priced_count ?? 0);
    if (priced > 0 && row.effective_cost_usd !== null) {
      const val = Number(row.effective_cost_usd);
      if (Number.isFinite(val) && val >= 0) {
        acc.costSum += val;
        acc.pricedCount += priced;
      }
    }
    if (Number(row.unbackfilled_count ?? 0) > 0) {
      unbackfilledAttIds.push(aid);
    }
  }

  const followups: Promise<void>[] = [];

  if (modelSubCost && unbackfilledAttIds.length > 0) {
    const tokenSums = buildClampedTokenSumSql(
      "lr.tokens_in",
      "lr.tokens_out",
      "lr.cache_read_tokens",
      "lr.cache_write_tokens",
    );
    followups.push(
      sql
        .unsafe<GroupedUnpricedRow>(
          `SELECT lr.attempt_id AS group_key,
                  lr.model_id,
                  (${SUBSCRIPTION_LR_ROW_SQL}) AS is_sub,
                  (CASE
                     WHEN COALESCE(lr.tokens_in, 0) > 272000 THEN 2
                     WHEN COALESCE(lr.tokens_in, 0) > 200000 THEN 1
                     ELSE 0
                   END)::INT AS ctx_bucket,
                  (GREATEST(COALESCE(lr.tokens_in, 0), 0) + GREATEST(COALESCE(lr.tokens_out, 0), 0) > 0) AS has_tokens,
                  COUNT(*)::INT AS row_count,
                  ${tokenSums},
                  SUM(CASE WHEN lr.cost_usd > 0 THEN lr.cost_usd ELSE 0 END)::DOUBLE PRECISION AS sum_pos_cost,
                  COUNT(*) FILTER (WHERE lr.cost_usd > 0)::INT AS pos_cost_count,
                  SUM(lr.cost_usd)::DOUBLE PRECISION AS sum_raw_cost,
                  COUNT(lr.cost_usd)::INT AS raw_cost_count
             FROM thermite_llm_requests lr
             LEFT JOIN thermite_providers p ON p.id = lr.provider_id
            WHERE lr.run_id = $1
              AND lr.attempt_id = ANY($2::text[])
              AND lr.pricing_version < $3::smallint
            GROUP BY 1, 2, 3, 4, 5`,
          [runId, unbackfilledAttIds, CURRENT_PRICING_VERSION],
        )
        .then((rows) => accumulateGroupedCostRows(accMap, rows, modelSubCost)),
    );
  }

  if (usageProbe.length > 0) {
    const usageSelect = buildUsageEventSelectSql({
      wherePredicates: ["e.run_id = $1", "(e.payload->>'attemptId') = ANY($2::text[])"],
      useCoverageCte: true,
    });
    const tokenSums = buildClampedTokenSumSql(
      "t.tokens_in",
      "t.tokens_out",
      "t.cache_read_tokens",
      "t.cache_write_tokens",
    );
    const perCallIn =
      "(COALESCE(t.tokens_in, 0)::DOUBLE PRECISION / GREATEST(COALESCE(t.request_calls, 1), 1)::DOUBLE PRECISION)";
    followups.push(
      sql
        .unsafe<GroupedUnpricedRow>(
          `WITH _cov_att AS MATERIALIZED (
             SELECT run_id, attempt_id, MIN(started_at_ms) AS min_ms, MAX(started_at_ms) AS max_ms
               FROM thermite_llm_requests
              WHERE run_id = $1 AND attempt_id = ANY($2::text[])
              GROUP BY run_id, attempt_id
           ),
           _cov_hr AS MATERIALIZED (
             SELECT run_id, (started_at_ms / 3600000)::BIGINT AS hr, MIN(started_at_ms) AS min_ms, MAX(started_at_ms) AS max_ms
               FROM thermite_llm_requests
              WHERE run_id = $1
              GROUP BY run_id, (started_at_ms / 3600000)::BIGINT
           )
           SELECT t.attempt_id AS group_key,
                  t.model_id,
                  (${SUBSCRIPTION_LLM_ROW_SQL}) AS is_sub,
                  (CASE
                     WHEN ${perCallIn} > 272000 THEN 2
                     WHEN ${perCallIn} > 200000 THEN 1
                     ELSE 0
                   END)::INT AS ctx_bucket,
                  (GREATEST(COALESCE(t.tokens_in, 0), 0) + GREATEST(COALESCE(t.tokens_out, 0), 0) > 0) AS has_tokens,
                  COUNT(*)::INT AS row_count,
                  ${tokenSums},
                  SUM(CASE WHEN t.cost_usd > 0 THEN t.cost_usd ELSE 0 END)::DOUBLE PRECISION AS sum_pos_cost,
                  COUNT(*) FILTER (WHERE t.cost_usd > 0)::INT AS pos_cost_count,
                  SUM(t.cost_usd)::DOUBLE PRECISION AS sum_raw_cost,
                  COUNT(t.cost_usd)::INT AS raw_cost_count
             FROM (${usageSelect}) t
             LEFT JOIN thermite_providers p ON p.id = t.provider_id
            GROUP BY 1, 2, 3, 4, 5`,
          [runId, ids],
        )
        .then((rows) => accumulateGroupedCostRows(accMap, rows, modelSubCost)),
    );
  }

  if (followups.length > 0) await Promise.all(followups);
  return finalizeCostAccMap(accMap);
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
    fromSql: LLM_REQUESTS_AND_USAGE_FROM_SQL,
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
  modelSubscriptionCostWithApiPricing?: boolean;
}>;

export type CompileAnalyticsQueryOptions = Readonly<{
  modelSubscriptionCostWithApiPricing?: boolean;
  /** Override whether `usage.recorded` events are unioned for `llm_requests`. */
  includeUsageEvents?: boolean;
  /** Optional inline rate-card rows bound into `_mr` CTE for unbackfilled / `usage.recorded` rows. */
  fallbackModelRates?: readonly FallbackModelRateRow[];
}>;

function isLlmRequestsOnlySpec(spec: QuerySpec): boolean {
  if (spec.dataset !== "llm_requests") return false;
  for (const f of spec.filters) {
    if (
      LLM_ONLY_POSITIVE_FILTER_FIELDS.has(f.field) &&
      (f.op === "eq" || f.op === "in" || f.op === "gte" || f.op === "lte" || f.op === "contains")
    ) {
      return true;
    }
  }
  if (
    spec.measures.length > 0 &&
    spec.measures.every((m) => m.field !== undefined && LLM_ONLY_MEASURE_FIELDS.has(m.field))
  ) {
    return true;
  }
  return false;
}

function specReferencesCostUsd(spec: QuerySpec): boolean {
  if (spec.dataset !== "llm_requests") return false;
  if (spec.measures.some((m) => m.field === "cost_usd")) return true;
  if (spec.filters.some((f) => f.field === "cost_usd")) return true;
  return false;
}

function extractPushdownRunIds(
  spec: QuerySpec,
  scopeCtx: TelemetryScopeContext,
): readonly string[] | null {
  let narrowed: Set<string> | null = null;
  const intersect = (vals: readonly string[]) => {
    const incoming = new Set(vals);
    if (narrowed === null) {
      narrowed = incoming;
    } else {
      for (const id of [...narrowed]) {
        if (!incoming.has(id)) narrowed.delete(id);
      }
    }
  };
  if (!scopeCtx.unrestricted && scopeCtx.allowedRunIds && scopeCtx.allowedRunIds.length > 0) {
    intersect(scopeCtx.allowedRunIds);
  }
  for (const f of spec.filters) {
    if (f.field !== "run_id") continue;
    if (f.op === "eq" && typeof f.value === "string") {
      intersect([f.value]);
    } else if (f.op === "in" && Array.isArray(f.value)) {
      intersect(f.value.map(String));
    }
  }
  return narrowed ? [...narrowed] : null;
}

function resolveDatasetSqlSpec(
  dataset: AnalyticsDataset,
  opts?: {
    modelSubscriptionCostWithApiPricing?: boolean;
    hasRateCte?: boolean;
    includeUsageEvents?: boolean;
  },
): DatasetSqlSpec {
  const base = DATASET_SQL_SPECS[dataset];
  if (dataset !== "llm_requests") return base;
  const modelSubCost = opts?.modelSubscriptionCostWithApiPricing ?? true;
  return {
    ...base,
    measures: {
      ...base.measures,
      cost_usd: buildEffectiveLlmCostSqlExpr(modelSubCost, {
        hasRateCte: opts?.hasRateCte === true,
        hasRequestCallsColumn: opts?.includeUsageEvents !== false,
      }),
    },
  };
}

function escapeLike(s: string): string {
  return s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function compileMeasureExpr(
  dataset: AnalyticsDataset,
  ds: DatasetSqlSpec,
  m: MeasureSpec,
  includeUsageEvents: boolean,
): string {
  if (m.agg === "count") {
    if (!m.field) {
      return dataset === "llm_requests" && includeUsageEvents
        ? "COALESCE(SUM(t.request_calls), 0)::DOUBLE PRECISION"
        : "COUNT(*)::DOUBLE PRECISION";
    }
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
  opts?: CompileAnalyticsQueryOptions,
): CompiledAnalyticsQuery {
  const spec = validateAnalyticsQuerySpec(rawSpec);
  const llmOnly = isLlmRequestsOnlySpec(spec);
  const includeUsageEvents =
    spec.dataset === "llm_requests" ? !llmOnly && opts?.includeUsageEvents !== false : false;
  const fallbackRates =
    spec.dataset === "llm_requests" && (opts?.modelSubscriptionCostWithApiPricing ?? true)
      ? (opts?.fallbackModelRates ?? [])
      : [];
  const hasRateCte = fallbackRates.length > 0;
  const ds = resolveDatasetSqlSpec(spec.dataset, {
    modelSubscriptionCostWithApiPricing: opts?.modelSubscriptionCostWithApiPricing,
    hasRateCte,
    includeUsageEvents,
  });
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

  const pushRunIds = spec.dataset === "llm_requests" ? extractPushdownRunIds(spec, scopeCtx) : null;
  if (pushRunIds !== null && pushRunIds.length === 0) {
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
  const ctes: string[] = [];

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
    const expr = compileMeasureExpr(spec.dataset, ds, m, includeUsageEvents);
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

  // 7. Build FROM clause (with predicate pushdown & CTEs for `llm_requests`)
  let fromSql = ds.fromSql;
  if (spec.dataset === "llm_requests") {
    if (hasRateCte) {
      const tuples: string[] = [];
      for (const r of fallbackRates) {
        const pId = params.push(r.modelId);
        const pIn = params.push(r.inRate);
        const pCached = params.push(r.cachedRate);
        const pWrite = params.push(r.writeRate);
        const pOut = params.push(r.outRate);
        const pThresh = params.push(r.thresh);
        const pInMult = params.push(r.inMult);
        const pOutMult = params.push(r.outMult);
        tuples.push(
          `($${pId}::TEXT, $${pIn}::DOUBLE PRECISION, $${pCached}::DOUBLE PRECISION, $${pWrite}::DOUBLE PRECISION, $${pOut}::DOUBLE PRECISION, $${pThresh}::DOUBLE PRECISION, $${pInMult}::DOUBLE PRECISION, $${pOutMult}::DOUBLE PRECISION)`,
        );
      }
      ctes.push(
        `_mr (model_id, in_rate, cached_rate, write_rate, out_rate, thresh, in_mult, out_mult) AS (VALUES ${tuples.join(", ")})`,
      );
    }
    const mrJoin = hasRateCte ? " LEFT JOIN _mr mr ON mr.model_id = t.model_id" : "";
    if (!includeUsageEvents) {
      fromSql = `thermite_llm_requests t LEFT JOIN thermite_providers p ON p.id = t.provider_id${mrJoin}`;
    } else {
      const pCovFrom = params.push(fromMs - 3_600_000);
      const pCovTo = params.push(toMs + 60_000);
      const pPushRuns = pushRunIds !== null ? params.push(pushRunIds) : null;
      const lrRunPred = pPushRuns !== null ? ` AND lr.run_id = ANY($${pPushRuns}::TEXT[])` : "";
      const covRunPred = pPushRuns !== null ? ` AND lr2.run_id = ANY($${pPushRuns}::TEXT[])` : "";
      const usagePreds = [`e.at >= $${pFrom}::BIGINT`, `e.at <= $${pTo}::BIGINT`];
      if (pPushRuns !== null) usagePreds.push(`e.run_id = ANY($${pPushRuns}::TEXT[])`);

      ctes.push(
        `_cov_att AS MATERIALIZED (SELECT lr2.run_id, lr2.attempt_id, MIN(lr2.started_at_ms) AS min_ms, MAX(lr2.started_at_ms) AS max_ms FROM thermite_llm_requests lr2 WHERE lr2.started_at_ms >= $${pCovFrom}::BIGINT AND lr2.started_at_ms <= $${pCovTo}::BIGINT AND lr2.attempt_id IS NOT NULL${covRunPred} GROUP BY lr2.run_id, lr2.attempt_id)`,
      );
      ctes.push(
        `_cov_hr AS MATERIALIZED (SELECT lr2.run_id, (lr2.started_at_ms / 3600000)::BIGINT AS hr, MIN(lr2.started_at_ms) AS min_ms, MAX(lr2.started_at_ms) AS max_ms FROM thermite_llm_requests lr2 WHERE lr2.started_at_ms >= $${pCovFrom}::BIGINT AND lr2.started_at_ms <= $${pCovTo}::BIGINT${covRunPred} GROUP BY lr2.run_id, (lr2.started_at_ms / 3600000)::BIGINT)`,
      );

      const lrArm = `SELECT
        lr.run_id::TEXT AS run_id,
        lr.campaign_id::TEXT AS campaign_id,
        lr.attempt_id::TEXT AS attempt_id,
        lr.lane_id::TEXT AS lane_id,
        lr.role::TEXT AS role,
        lr.provider_id::TEXT AS provider_id,
        lr.model_id::TEXT AS model_id,
        lr.api_shape::TEXT AS api_shape,
        lr.http_status::INT AS http_status,
        lr.stop_reason::TEXT AS stop_reason,
        lr.started_at_ms::BIGINT AS started_at_ms,
        lr.duration_ms::DOUBLE PRECISION AS duration_ms,
        lr.ttft_ms::DOUBLE PRECISION AS ttft_ms,
        lr.tokens_in::DOUBLE PRECISION AS tokens_in,
        lr.tokens_out::DOUBLE PRECISION AS tokens_out,
        lr.total_tokens::DOUBLE PRECISION AS total_tokens,
        lr.cache_read_tokens::DOUBLE PRECISION AS cache_read_tokens,
        lr.cache_write_tokens::DOUBLE PRECISION AS cache_write_tokens,
        lr.reasoning_tokens::DOUBLE PRECISION AS reasoning_tokens,
        lr.cost_usd::DOUBLE PRECISION AS cost_usd,
        lr.modeled_cost_usd::DOUBLE PRECISION AS modeled_cost_usd,
        lr.pricing_version::SMALLINT AS pricing_version,
        lr.request_bytes::DOUBLE PRECISION AS request_bytes,
        lr.response_bytes::DOUBLE PRECISION AS response_bytes,
        1::DOUBLE PRECISION AS request_calls
      FROM thermite_llm_requests lr
      WHERE lr.started_at_ms >= $${pFrom}::BIGINT AND lr.started_at_ms <= $${pTo}::BIGINT${lrRunPred}`;
      const usageArm = buildUsageEventSelectSql({
        wherePredicates: usagePreds,
        useCoverageCte: true,
      });
      fromSql = `(${lrArm} UNION ALL ${usageArm}) t LEFT JOIN thermite_providers p ON p.id = t.provider_id${mrJoin}`;
    }
  }

  // 8. ORDER BY mapped strictly to fixed internal aliases (`bucket_ms`, `g0..g2`, `m0..m5`)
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

  // 9. LIMIT (`limit + 1` to detect `truncated`)
  const pLim = params.push(spec.limit + 1);

  const withSql = ctes.length > 0 ? `WITH ${ctes.join(", ")}` : "";
  const groupSql = groupPositions.length > 0 ? `GROUP BY ${groupPositions.join(", ")}` : "";
  const orderSql = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(", ")}` : "";
  const sqlText = [
    withSql,
    `SELECT ${selectCols.join(", ")}`,
    `FROM ${fromSql}`,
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

async function resolveFallbackModelRates(
  tx: PluginSql,
  fromMs: number,
  toMs: number,
  pushRunIds: readonly string[] | null,
  includeUsageEvents: boolean,
): Promise<FallbackModelRateRow[]> {
  if (!tx.unsafe) return [];
  const runClauseLr = pushRunIds !== null ? " AND run_id = ANY($4::TEXT[])" : "";
  const lrParams =
    pushRunIds !== null
      ? [fromMs, toMs, CURRENT_PRICING_VERSION, [...pushRunIds]]
      : [fromMs, toMs, CURRENT_PRICING_VERSION];

  const runClauseEv = pushRunIds !== null ? " AND run_id = ANY($3::TEXT[])" : "";
  const evParams = pushRunIds !== null ? [fromMs, toMs, [...pushRunIds]] : [fromMs, toMs];

  const [lrModels, evModels] = await Promise.all([
    tx.unsafe<{ model_id: string }>(
      `SELECT DISTINCT model_id
         FROM thermite_llm_requests
        WHERE started_at_ms >= $1::BIGINT
          AND started_at_ms <= $2::BIGINT
          AND pricing_version < $3::SMALLINT${runClauseLr}`,
      lrParams,
    ),
    includeUsageEvents
      ? tx.unsafe<{ model_id: string }>(
          `SELECT DISTINCT COALESCE(NULLIF(payload->'model'->>'modelId', ''), '') AS model_id
             FROM thermite_events
            WHERE type = 'usage.recorded'
              AND run_id IS NOT NULL
              AND at >= $1::BIGINT
              AND at <= $2::BIGINT
              AND (payload->'usage'->>'modeledCostUsd') IS NULL${runClauseEv}`,
          evParams,
        )
      : Promise.resolve<{ model_id: string }[]>([]),
  ]);

  const seen = new Set<string>();
  const out: FallbackModelRateRow[] = [];
  for (const row of [...lrModels, ...evModels]) {
    const mid = typeof row.model_id === "string" ? row.model_id : "";
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    const pricing = lookupApiModelPricing(mid);
    if (!pricing) continue;
    out.push({
      modelId: mid,
      inRate: pricing.inputPer1M,
      cachedRate: pricing.cachedInputPer1M,
      writeRate: pricing.cacheWritePer1M ?? pricing.inputPer1M,
      outRate: pricing.outputPer1M,
      thresh:
        pricing.longContextThresholdTokens !== undefined
          ? Math.trunc(pricing.longContextThresholdTokens)
          : null,
      inMult: pricing.longInputMultiplier ?? 1,
      outMult: pricing.longOutputMultiplier ?? 1,
    });
  }
  return out;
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
  const spec = validateAnalyticsQuerySpec(rawSpec);
  const { fromMs, toMs } = resolveAnalyticsTimeRange(spec, nowMs);
  const effectiveBucketSec = resolveEffectiveTimeBucketSec(fromMs, toMs, spec.timeBucketSec);

  if (isEmptyScope(scopeCtx)) {
    return {
      dataset: spec.dataset,
      effectiveBucketSec,
      fromMs,
      toMs,
      rows: [],
      truncated: false,
    };
  }

  const pushRunIds = spec.dataset === "llm_requests" ? extractPushdownRunIds(spec, scopeCtx) : null;
  if (pushRunIds !== null && pushRunIds.length === 0) {
    return {
      dataset: spec.dataset,
      effectiveBucketSec,
      fromMs,
      toMs,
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
  const modelSubCost = opts?.modelSubscriptionCostWithApiPricing ?? true;

  let compiledRef: CompiledAnalyticsQuery | null = null;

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

    let includeUsageEvents = false;
    let fallbackModelRates: readonly FallbackModelRateRow[] = [];

    if (spec.dataset === "llm_requests") {
      if (!isLlmRequestsOnlySpec(spec)) {
        const probeParams = pushRunIds !== null ? [fromMs, toMs, [...pushRunIds]] : [fromMs, toMs];
        const probeRunClause = pushRunIds !== null ? " AND run_id = ANY($3::TEXT[])" : "";
        const probe = await tx.unsafe<{ ok: number }>(
          `SELECT 1 AS ok
             FROM thermite_events
            WHERE type = 'usage.recorded'
              AND run_id IS NOT NULL
              AND at >= $1::BIGINT
              AND at <= $2::BIGINT${probeRunClause}
            LIMIT 1`,
          probeParams,
        );
        includeUsageEvents = probe.length > 0;
      }
      if (modelSubCost && specReferencesCostUsd(spec)) {
        fallbackModelRates = await resolveFallbackModelRates(
          tx,
          fromMs,
          toMs,
          pushRunIds,
          includeUsageEvents,
        );
      }
    }

    const compiled = compileAnalyticsQuery(spec, scopeCtx, nowMs, {
      modelSubscriptionCostWithApiPricing: modelSubCost,
      includeUsageEvents,
      fallbackModelRates,
    });
    compiledRef = compiled;
    if (compiled.empty) return [];
    return tx.unsafe<Record<string, unknown>>(compiled.sqlText, compiled.params);
  };

  const rawRows = await (sql.begin ? sql.begin(execOn) : execOn(sql));
  const compiled =
    compiledRef ??
    compileAnalyticsQuery(spec, scopeCtx, nowMs, {
      modelSubscriptionCostWithApiPricing: modelSubCost,
      includeUsageEvents: false,
    });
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
