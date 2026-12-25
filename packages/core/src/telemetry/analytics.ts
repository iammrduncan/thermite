import { z } from "zod";
import { ThermiteError } from "../errors.ts";

export const ANALYTICS_DATASETS = [
  "llm_requests",
  "logs",
  "attempts",
  "events",
  "machines",
] as const;
export const AnalyticsDatasetSchema = z.enum(ANALYTICS_DATASETS);
export type AnalyticsDataset = z.output<typeof AnalyticsDatasetSchema>;

export const ANALYTICS_AGGREGATIONS = ["count", "sum", "avg", "min", "max", "p50", "p95"] as const;
export const MeasureAggSchema = z.enum(ANALYTICS_AGGREGATIONS);
export const AnalyticsAggSchema = MeasureAggSchema;
export type MeasureAgg = z.output<typeof MeasureAggSchema>;
export type AnalyticsAgg = MeasureAgg;

export const ANALYTICS_DIMENSIONS = [
  "model",
  "provider",
  "run_id",
  "campaign_id",
  "lane_id",
  "role",
  "machine_id",
  "source",
  "stream",
  "level",
  "outcome",
  "status",
  "step_id",
] as const;
export const AnalyticsDimensionSchema = z.enum(ANALYTICS_DIMENSIONS);
export type AnalyticsDimension = z.output<typeof AnalyticsDimensionSchema>;

export const ANALYTICS_FILTER_OPS = [
  "eq",
  "neq",
  "in",
  "not_in",
  "gte",
  "lte",
  "contains",
] as const;
export const AnalyticsFilterOpSchema = z.enum(ANALYTICS_FILTER_OPS);
export type AnalyticsFilterOp = z.output<typeof AnalyticsFilterOpSchema>;

export const ANALYTICS_TIME_RANGES = ["15m", "1h", "6h", "24h", "7d", "14d", "30d", "90d"] as const;
export const AnalyticsTimeRangeSchema = z.enum(ANALYTICS_TIME_RANGES);
export type AnalyticsTimeRange = z.output<typeof AnalyticsTimeRangeSchema>;

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export const ANALYTICS_TIME_RANGE_MS: Readonly<Record<AnalyticsTimeRange, number>> = Object.freeze({
  "15m": 15 * MS_PER_MINUTE,
  "1h": MS_PER_HOUR,
  "6h": 6 * MS_PER_HOUR,
  "24h": 24 * MS_PER_HOUR,
  "7d": 7 * MS_PER_DAY,
  "14d": 14 * MS_PER_DAY,
  "30d": 30 * MS_PER_DAY,
  "90d": 90 * MS_PER_DAY,
});

export const ANALYTICS_IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const ANALYTICS_MAX_MEASURES = 6;
export const ANALYTICS_MAX_GROUP_BY = 3;
export const ANALYTICS_MAX_FILTERS = 16;
export const ANALYTICS_MAX_ORDER_BY = 3;
export const ANALYTICS_MAX_LIMIT = 500;
export const ANALYTICS_DEFAULT_LIMIT = 100;
export const ANALYTICS_MIN_BUCKET_SEC = 60;
export const ANALYTICS_MAX_BUCKET_SEC = 86_400;
export const ANALYTICS_MAX_BUCKETS = 240;
export const ANALYTICS_MAX_SPAN_DAYS = 90;
export const ANALYTICS_MAX_SPAN_MS = ANALYTICS_MAX_SPAN_DAYS * MS_PER_DAY;
export const ANALYTICS_DEFAULT_SPAN_MS = 24 * MS_PER_HOUR;

export const ANALYTICS_BUCKET_SQL_ALIAS = "bucket_ms" as const;
export const ANALYTICS_GROUP_SQL_ALIASES = ["g0", "g1", "g2"] as const;
export type AnalyticsGroupSqlAlias = (typeof ANALYTICS_GROUP_SQL_ALIASES)[number];
export const ANALYTICS_MEASURE_SQL_ALIASES = ["m0", "m1", "m2", "m3", "m4", "m5"] as const;
export type AnalyticsMeasureSqlAlias = (typeof ANALYTICS_MEASURE_SQL_ALIASES)[number];

const NICE_BUCKET_STEPS_SEC = [
  60, 300, 900, 1_800, 3_600, 7_200, 14_400, 21_600, 43_200, 86_400,
] as const;

export type AnalyticsDatasetSpec = Readonly<{
  readonly dimensions: readonly AnalyticsDimension[];
  readonly measures: readonly string[];
}>;

/**
 * Static allowlist of valid dimensions and numeric measure fields per analytics dataset.
 * Control's SQL compiler binds every table/column exclusively from static maps matching this table.
 */
export const ANALYTICS_DATASET_SPECS: Readonly<Record<AnalyticsDataset, AnalyticsDatasetSpec>> =
  Object.freeze<Record<AnalyticsDataset, AnalyticsDatasetSpec>>({
    llm_requests: Object.freeze<AnalyticsDatasetSpec>({
      dimensions: [
        "model",
        "provider",
        "run_id",
        "campaign_id",
        "lane_id",
        "role",
        "status",
        "outcome",
      ],
      measures: [
        "total_tokens",
        "tokens_in",
        "tokens_out",
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
        "cost_usd",
        "duration_ms",
        "ttft_ms",
        "request_bytes",
        "response_bytes",
      ],
    }),
    logs: Object.freeze<AnalyticsDatasetSpec>({
      dimensions: [
        "source",
        "stream",
        "level",
        "run_id",
        "campaign_id",
        "lane_id",
        "machine_id",
        "step_id",
      ],
      measures: ["line_count", "byte_count"],
    }),
    attempts: Object.freeze<AnalyticsDatasetSpec>({
      dimensions: ["run_id", "campaign_id", "lane_id", "model", "provider", "outcome", "status"],
      measures: ["primary_metric", "score", "metric_delta", "tokens_in", "tokens_out", "cost_usd"],
    }),
    events: Object.freeze<AnalyticsDatasetSpec>({
      dimensions: ["source", "run_id", "campaign_id", "machine_id", "outcome", "status"],
      measures: [],
    }),
    machines: Object.freeze<AnalyticsDatasetSpec>({
      dimensions: ["machine_id", "source", "run_id", "campaign_id", "status"],
      measures: ["val_avg", "val_max", "val_min", "val_sum", "sample_count"],
    }),
  });

export function isAllowedDatasetDimension(
  dataset: AnalyticsDataset,
  dim: string,
): dim is AnalyticsDimension {
  return (ANALYTICS_DATASET_SPECS[dataset].dimensions as readonly string[]).includes(dim);
}

export function isAllowedDatasetMeasure(dataset: AnalyticsDataset, field: string): boolean {
  return ANALYTICS_DATASET_SPECS[dataset].measures.includes(field);
}

export function isAllowedDatasetFilterField(dataset: AnalyticsDataset, field: string): boolean {
  return isAllowedDatasetDimension(dataset, field) || isAllowedDatasetMeasure(dataset, field);
}

export function analyticsGroupSqlAlias(index: number): AnalyticsGroupSqlAlias {
  const alias = ANALYTICS_GROUP_SQL_ALIASES[index];
  if (!alias) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `groupBy index ${index} exceeds maximum ${ANALYTICS_MAX_GROUP_BY}.`,
    );
  }
  return alias;
}

export function analyticsMeasureSqlAlias(index: number): AnalyticsMeasureSqlAlias {
  const alias = ANALYTICS_MEASURE_SQL_ALIASES[index];
  if (!alias) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `measure index ${index} exceeds maximum ${ANALYTICS_MAX_MEASURES}.`,
    );
  }
  return alias;
}

export const MeasureSpecSchema = z.object({
  agg: MeasureAggSchema.describe("Aggregation function (count, sum, avg, min, max, p50, or p95)."),
  field: z
    .string()
    .regex(ANALYTICS_IDENTIFIER_RE)
    .optional()
    .describe("Numeric dataset measure column to aggregate; optional when agg is count."),
  alias: z
    .string()
    .regex(ANALYTICS_IDENTIFIER_RE)
    .describe("Output column alias for this aggregated measure in returned rows."),
});
export type MeasureSpec = z.output<typeof MeasureSpecSchema>;

export const AnalyticsFilterSchema = z
  .object({
    field: z
      .string()
      .regex(ANALYTICS_IDENTIFIER_RE)
      .describe("Allowlisted dataset dimension or numeric measure column to filter on."),
    op: AnalyticsFilterOpSchema.describe(
      "Comparison operator (eq, neq, in, not_in, gte, lte, or contains).",
    ),
    value: z
      .union([
        z.string().max(200),
        z.number().finite(),
        z.array(z.string().max(200)).min(1).max(50),
      ])
      .describe("Scalar comparison value, or non-empty string array for in/not_in operators."),
  })
  .superRefine((f, ctx) => {
    if (f.op === "in" || f.op === "not_in") {
      if (!Array.isArray(f.value)) {
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message: `Filter operator "${f.op}" requires a non-empty string array.`,
        });
      }
    } else if (f.op === "contains") {
      if (typeof f.value !== "string") {
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message: 'Filter operator "contains" requires a string value.',
        });
      }
    } else if (Array.isArray(f.value)) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `Filter operator "${f.op}" requires a scalar value, not an array.`,
      });
    }
  });
export type AnalyticsFilter = z.output<typeof AnalyticsFilterSchema>;

export const AnalyticsOrderBySchema = z.object({
  field: z
    .string()
    .regex(ANALYTICS_IDENTIFIER_RE)
    .describe('Column to sort by ("bucket_ms", a groupBy dimension, or a measure alias).'),
  dir: z.enum(["asc", "desc"]).default("desc").describe("Sort direction (asc or desc)."),
});
export type AnalyticsOrderBy = z.output<typeof AnalyticsOrderBySchema>;

export type AnalyticsQueryConstraintTarget = Readonly<{
  dataset: AnalyticsDataset;
  measures: readonly MeasureSpec[];
  groupBy: readonly AnalyticsDimension[];
  timeBucketSec?: number;
  filters: readonly AnalyticsFilter[];
  fromMs?: number;
  toMs?: number;
  orderBy: readonly AnalyticsOrderBy[];
}>;

/**
 * Shared pure cross-field validator used by both `QuerySpecSchema` (`analytics.query`)
 * and `AnalyticsDashboardWidgetSchema`.
 */
export function validateAnalyticsQueryConstraints(
  spec: AnalyticsQueryConstraintTarget,
  ctx: z.RefinementCtx,
): void {
  const seenGroup = new Set<string>();
  for (let i = 0; i < spec.groupBy.length; i += 1) {
    const dim = spec.groupBy[i];
    if (!dim) continue;
    if (!isAllowedDatasetDimension(spec.dataset, dim)) {
      ctx.addIssue({
        code: "custom",
        path: ["groupBy", i],
        message: `Dimension "${dim}" is not allowed for dataset "${spec.dataset}".`,
      });
    }
    if (seenGroup.has(dim)) {
      ctx.addIssue({
        code: "custom",
        path: ["groupBy", i],
        message: `Duplicate groupBy dimension "${dim}".`,
      });
    }
    seenGroup.add(dim);
  }

  const seenAliases = new Set<string>();
  for (let i = 0; i < spec.measures.length; i += 1) {
    const m = spec.measures[i];
    if (!m) continue;
    if (m.alias === ANALYTICS_BUCKET_SQL_ALIAS || seenGroup.has(m.alias)) {
      ctx.addIssue({
        code: "custom",
        path: ["measures", i, "alias"],
        message: `Measure alias "${m.alias}" collides with a bucket or groupBy key.`,
      });
    }
    if (seenAliases.has(m.alias)) {
      ctx.addIssue({
        code: "custom",
        path: ["measures", i, "alias"],
        message: `Duplicate measure alias "${m.alias}".`,
      });
    }
    seenAliases.add(m.alias);

    if (m.agg === "count") {
      if (m.field !== undefined && !isAllowedDatasetMeasure(spec.dataset, m.field)) {
        ctx.addIssue({
          code: "custom",
          path: ["measures", i, "field"],
          message: `Measure field "${m.field}" is not allowed for dataset "${spec.dataset}".`,
        });
      }
    } else if (!m.field) {
      ctx.addIssue({
        code: "custom",
        path: ["measures", i, "field"],
        message: `Aggregation "${m.agg}" requires a measure field.`,
      });
    } else if (!isAllowedDatasetMeasure(spec.dataset, m.field)) {
      ctx.addIssue({
        code: "custom",
        path: ["measures", i, "field"],
        message: `Measure field "${m.field}" is not allowed for dataset "${spec.dataset}".`,
      });
    }
  }

  for (let i = 0; i < spec.filters.length; i += 1) {
    const f = spec.filters[i];
    if (!f) continue;
    if (!isAllowedDatasetFilterField(spec.dataset, f.field)) {
      ctx.addIssue({
        code: "custom",
        path: ["filters", i, "field"],
        message: `Filter field "${f.field}" is not allowed for dataset "${spec.dataset}".`,
      });
    }
  }

  for (let i = 0; i < spec.orderBy.length; i += 1) {
    const ord = spec.orderBy[i];
    if (!ord) continue;
    if (ord.field === ANALYTICS_BUCKET_SQL_ALIAS) {
      if (spec.timeBucketSec === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["orderBy", i, "field"],
          message: 'orderBy "bucket_ms" requires timeBucketSec to be set.',
        });
      }
      continue;
    }
    if (!seenGroup.has(ord.field) && !seenAliases.has(ord.field)) {
      ctx.addIssue({
        code: "custom",
        path: ["orderBy", i, "field"],
        message: `orderBy field "${ord.field}" must match "bucket_ms", a groupBy dimension, or a measure alias.`,
      });
    }
  }

  if (spec.fromMs !== undefined && spec.toMs !== undefined) {
    if (spec.fromMs > spec.toMs) {
      ctx.addIssue({
        code: "custom",
        path: ["toMs"],
        message: "toMs must be greater than or equal to fromMs.",
      });
    } else if (spec.toMs - spec.fromMs > ANALYTICS_MAX_SPAN_MS) {
      ctx.addIssue({
        code: "custom",
        path: ["toMs"],
        message: `Analytics query span cannot exceed ${ANALYTICS_MAX_SPAN_DAYS} days.`,
      });
    }
  }
}

export const QuerySpecSchema = z
  .object({
    dataset: AnalyticsDatasetSchema.describe(
      "Telemetry dataset to aggregate (llm_requests, logs, attempts, events, or machines).",
    ),
    measures: z
      .array(MeasureSpecSchema)
      .min(1)
      .max(ANALYTICS_MAX_MEASURES)
      .describe("One to six metric aggregations to compute over the dataset."),
    groupBy: z
      .array(AnalyticsDimensionSchema)
      .max(ANALYTICS_MAX_GROUP_BY)
      .default([])
      .describe("Up to three allowlisted dataset dimensions to group rows by."),
    timeBucketSec: z
      .number()
      .int()
      .min(ANALYTICS_MIN_BUCKET_SEC)
      .max(ANALYTICS_MAX_BUCKET_SEC)
      .optional()
      .describe("Time-series bucket width in seconds (60–86400); auto-widened if >240 buckets."),
    filters: z
      .array(AnalyticsFilterSchema)
      .max(ANALYTICS_MAX_FILTERS)
      .default([])
      .describe("Up to 16 field filter predicates applied before aggregation."),
    timeRange: AnalyticsTimeRangeSchema.optional().describe(
      "Relative lookback window preset (15m–90d) used when explicit timestamps are omitted.",
    ),
    fromMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Inclusive start of time window in Unix epoch milliseconds."),
    toMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Inclusive end of time window in Unix epoch milliseconds (max 90-day span)."),
    orderBy: z
      .array(AnalyticsOrderBySchema)
      .max(ANALYTICS_MAX_ORDER_BY)
      .default([])
      .describe(
        "Up to three sort clauses referencing bucket_ms, groupBy keys, or measure aliases.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ANALYTICS_MAX_LIMIT)
      .default(ANALYTICS_DEFAULT_LIMIT)
      .describe("Maximum number of aggregated rows to return (1–500, default 100)."),
  })
  .superRefine(validateAnalyticsQueryConstraints);

export const AnalyticsQueryInputSchema = QuerySpecSchema;
export type QuerySpec = z.output<typeof QuerySpecSchema>;
export type AnalyticsQueryInput = QuerySpec;

export const AnalyticsRowValueSchema = z.union([z.string(), z.number(), z.null()]);
export type AnalyticsRowValue = z.output<typeof AnalyticsRowValueSchema>;

export const AnalyticsRowSchema = z.record(z.string(), AnalyticsRowValueSchema);
export type AnalyticsRow = z.output<typeof AnalyticsRowSchema>;

export const AnalyticsQueryOutputSchema = z.object({
  dataset: AnalyticsDatasetSchema.describe("Dataset that was queried."),
  effectiveBucketSec: z
    .number()
    .int()
    .nullable()
    .describe("Actual time bucket width in seconds after auto-widening, or null if unbucketed."),
  fromMs: z
    .number()
    .int()
    .describe("Resolved inclusive start timestamp in Unix epoch milliseconds."),
  toMs: z.number().int().describe("Resolved inclusive end timestamp in Unix epoch milliseconds."),
  rows: z
    .array(AnalyticsRowSchema)
    .describe("Aggregated result rows keyed by dimension and measure aliases."),
  truncated: z
    .boolean()
    .describe("True when additional matching rows exceeded the requested limit."),
});
export type AnalyticsQueryOutput = z.output<typeof AnalyticsQueryOutputSchema>;

export function validateAnalyticsQuerySpec(raw: unknown): QuerySpec {
  const parsed = QuerySpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Invalid analytics query spec.",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export type ResolvedAnalyticsTimeRange = Readonly<{
  fromMs: number;
  toMs: number;
}>;

/**
 * Pure Sans-I/O time-range resolver requiring an explicit `nowMs` timestamp.
 * Enforces `fromMs <= toMs` and the `90d` mechanical maximum span.
 */
export function resolveAnalyticsTimeRange(
  spec: Readonly<{
    fromMs?: number;
    toMs?: number;
    timeRange?: AnalyticsTimeRange;
  }>,
  nowMs: number,
): ResolvedAnalyticsTimeRange {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new ThermiteError("VALIDATION_ERROR", "nowMs must be a non-negative finite number.");
  }
  const safeNow = Math.floor(nowMs);
  const spanMs = spec.timeRange
    ? ANALYTICS_TIME_RANGE_MS[spec.timeRange]
    : ANALYTICS_DEFAULT_SPAN_MS;

  let fromMs: number;
  let toMs: number;
  if (spec.fromMs !== undefined && spec.toMs !== undefined) {
    fromMs = Math.floor(spec.fromMs);
    toMs = Math.floor(spec.toMs);
  } else if (spec.toMs !== undefined) {
    toMs = Math.floor(spec.toMs);
    fromMs = Math.max(0, toMs - spanMs);
  } else if (spec.fromMs !== undefined) {
    fromMs = Math.floor(spec.fromMs);
    toMs = safeNow;
  } else {
    toMs = safeNow;
    fromMs = Math.max(0, safeNow - spanMs);
  }

  if (fromMs > toMs) {
    throw new ThermiteError("VALIDATION_ERROR", "Analytics query fromMs must be <= toMs.");
  }
  if (toMs - fromMs > ANALYTICS_MAX_SPAN_MS) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Analytics query span cannot exceed ${ANALYTICS_MAX_SPAN_DAYS} days.`,
    );
  }
  return { fromMs, toMs };
}

/**
 * Computes the effective exact integer `timeBucketSec` (60..86400), automatically widening
 * when `(toMs - fromMs) / (requestedBucketSec * 1000)` exceeds `ANALYTICS_MAX_BUCKETS` (240).
 */
export function resolveEffectiveTimeBucketSec(
  fromMs: number,
  toMs: number,
  requestedBucketSec?: number,
): number | null {
  if (requestedBucketSec === undefined) return null;
  if (!Number.isFinite(requestedBucketSec) || requestedBucketSec < ANALYTICS_MIN_BUCKET_SEC) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `timeBucketSec must be an integer between ${ANALYTICS_MIN_BUCKET_SEC} and ${ANALYTICS_MAX_BUCKET_SEC}.`,
    );
  }
  const requested = Math.min(
    ANALYTICS_MAX_BUCKET_SEC,
    Math.max(ANALYTICS_MIN_BUCKET_SEC, Math.floor(requestedBucketSec)),
  );
  const spanMs = Math.max(0, Math.floor(toMs) - Math.floor(fromMs));
  if (spanMs === 0) return requested;

  const bucketCount = spanMs / (requested * 1000);
  if (bucketCount <= ANALYTICS_MAX_BUCKETS) return requested;

  const minSec = Math.ceil(spanMs / (ANALYTICS_MAX_BUCKETS * 1000));
  for (const step of NICE_BUCKET_STEPS_SEC) {
    if (step >= minSec) return step;
  }
  return ANALYTICS_MAX_BUCKET_SEC;
}
