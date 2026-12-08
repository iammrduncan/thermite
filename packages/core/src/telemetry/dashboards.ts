import { z } from "zod";
import {
  ANALYTICS_DEFAULT_LIMIT,
  ANALYTICS_MAX_BUCKET_SEC,
  ANALYTICS_MAX_FILTERS,
  ANALYTICS_MAX_GROUP_BY,
  ANALYTICS_MAX_LIMIT,
  ANALYTICS_MAX_MEASURES,
  ANALYTICS_MAX_ORDER_BY,
  ANALYTICS_MIN_BUCKET_SEC,
  AnalyticsDatasetSchema,
  AnalyticsDimensionSchema,
  AnalyticsFilterSchema,
  AnalyticsOrderBySchema,
  AnalyticsTimeRangeSchema,
  MeasureSpecSchema,
  type QuerySpec,
  validateAnalyticsQueryConstraints,
} from "./analytics.ts";
import {
  LOG_EXCLUDE_SPEC_RE,
  LogLevelSchema,
  type LogSort,
  LogSortSchema,
  type LogSource,
  LogSourceSchema,
  LogStreamSchema,
} from "./types.ts";

export const WIDGET_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const DASHBOARD_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const EXPLORER_VIEW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const DASHBOARD_COL_SPANS = [4, 6, 12] as const;
export const DashboardColSpanSchema = z.union([z.literal(4), z.literal(6), z.literal(12)]);
export type DashboardColSpan = z.output<typeof DashboardColSpanSchema>;

export const DASHBOARD_WIDGET_TYPES = ["bar", "stacked_bar", "line", "stat", "table"] as const;
export const DashboardWidgetTypeSchema = z.enum(DASHBOARD_WIDGET_TYPES);
export type DashboardWidgetType = z.output<typeof DashboardWidgetTypeSchema>;

export const DASHBOARD_TABLE_MODES = ["query", "rollup"] as const;
export const DashboardTableModeSchema = z.enum(DASHBOARD_TABLE_MODES);
export type DashboardTableMode = z.output<typeof DashboardTableModeSchema>;

export const DASHBOARD_TABLE_ROW_LIMITS = [10, 20, 50, 100] as const;
export const DashboardTableRowLimitSchema = z.union([
  z.literal(10),
  z.literal(20),
  z.literal(50),
  z.literal(100),
]);
export type DashboardTableRowLimit = z.output<typeof DashboardTableRowLimitSchema>;

export const DASHBOARD_TABLE_ROW_SORTS = ["newest", "oldest", "slowest"] as const;
export const DashboardTableRowSortSchema = z.enum(DASHBOARD_TABLE_ROW_SORTS);
export type DashboardTableRowSort = z.output<typeof DashboardTableRowSortSchema>;

export const DASHBOARD_TABLE_COLUMNS = ["time", "source", "run", "metrics", "content"] as const;
export const DashboardTableColumnSchema = z.enum(DASHBOARD_TABLE_COLUMNS);
export type DashboardTableColumn = z.output<typeof DashboardTableColumnSchema>;

export const DASHBOARD_SCOPES = ["workspace", "run", "campaign"] as const;
export const DashboardScopeSchema = z.enum(DASHBOARD_SCOPES);
export type DashboardScope = z.output<typeof DashboardScopeSchema>;

export const DASHBOARD_WINDOWS = ["15m", "1h", "6h", "24h", "7d", "14d", "30d"] as const;
export const DashboardWindowSchema = z.enum(DASHBOARD_WINDOWS);
export type DashboardWindow = z.output<typeof DashboardWindowSchema>;

export const DASHBOARD_MAX_WIDGETS = 24;

export const DashboardDrilldownSchema = z.object({
  mode: z.enum(["logs", "inspector"]).default("logs"),
  source: LogSourceSchema.optional(),
  passDimensions: z.array(AnalyticsDimensionSchema).max(ANALYTICS_MAX_GROUP_BY).optional(),
});
export type DashboardDrilldown = z.output<typeof DashboardDrilldownSchema>;

/**
 * Explorer query Table widget backed by `logs.query` (`tableMode: "query"`).
 * Renders live raw Explorer rows with optional bounded content preview and click-to-drill-down.
 */
export const ExplorerQueryTableWidgetSchema = z.object({
  id: z.string().regex(WIDGET_ID_RE),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(160).optional(),
  type: z.literal("table"),
  tableMode: z.literal("query"),
  colSpan: DashboardColSpanSchema.default(12),
  savedViewId: z.string().regex(EXPLORER_VIEW_ID_RE).optional(),
  explorerQuery: z.string().max(500).optional(),
  sources: z.array(LogSourceSchema).max(6).optional(),
  rowLimit: DashboardTableRowLimitSchema.default(20),
  rowSort: DashboardTableRowSortSchema.default("newest"),
  columns: z
    .array(DashboardTableColumnSchema)
    .min(1)
    .max(DASHBOARD_TABLE_COLUMNS.length)
    .refine((cols) => new Set(cols).size === cols.length, "Duplicate table columns")
    .default(["time", "source", "run", "metrics", "content"]),
  includeContentPreview: z.boolean().optional(),
  drilldown: DashboardDrilldownSchema.optional(),
});
export type ExplorerQueryTableWidget = z.output<typeof ExplorerQueryTableWidgetSchema>;

/**
 * Aggregated chart, stat, or rollup Table widget backed by `analytics.query`.
 * When `type === "table"`, `tableMode: "rollup"` is required; non-table widgets omit `tableMode`.
 */
export const AnalyticsDashboardWidgetSchema = z
  .object({
    id: z.string().regex(WIDGET_ID_RE),
    title: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(160).optional(),
    type: DashboardWidgetTypeSchema,
    tableMode: z.literal("rollup").optional(),
    colSpan: DashboardColSpanSchema.default(6),
    dataset: AnalyticsDatasetSchema,
    measures: z.array(MeasureSpecSchema).min(1).max(ANALYTICS_MAX_MEASURES),
    groupBy: z.array(AnalyticsDimensionSchema).max(ANALYTICS_MAX_GROUP_BY).default([]),
    timeBucketSec: z
      .number()
      .int()
      .min(ANALYTICS_MIN_BUCKET_SEC)
      .max(ANALYTICS_MAX_BUCKET_SEC)
      .optional(),
    filters: z.array(AnalyticsFilterSchema).max(ANALYTICS_MAX_FILTERS).default([]),
    orderBy: z.array(AnalyticsOrderBySchema).max(ANALYTICS_MAX_ORDER_BY).default([]),
    limit: z.number().int().min(1).max(ANALYTICS_MAX_LIMIT).default(ANALYTICS_DEFAULT_LIMIT),
    timeRange: AnalyticsTimeRangeSchema.optional(),
    unit: z.string().trim().min(1).max(32).optional(),
    drilldown: DashboardDrilldownSchema.optional(),
  })
  .superRefine((w, ctx) => {
    if (w.type === "table" && w.tableMode !== "rollup") {
      ctx.addIssue({
        code: "custom",
        path: ["tableMode"],
        message: 'Table widgets backed by analytics.query must declare tableMode: "rollup".',
      });
    }
    if (w.type !== "table" && w.tableMode !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tableMode"],
        message: `tableMode is only valid for "table" widgets, not "${w.type}".`,
      });
    }
    validateAnalyticsQueryConstraints(w, ctx);
  });
export type AnalyticsDashboardWidget = z.output<typeof AnalyticsDashboardWidgetSchema>;

export const DashboardWidgetSchema = z.union([
  ExplorerQueryTableWidgetSchema,
  AnalyticsDashboardWidgetSchema,
]);
export type DashboardWidget = z.output<typeof DashboardWidgetSchema>;

const WidgetsListSchema = z
  .array(DashboardWidgetSchema)
  .max(DASHBOARD_MAX_WIDGETS)
  .refine(
    (ws) => new Set(ws.map((w) => w.id)).size === ws.length,
    "Duplicate widget id in dashboard",
  );

export const DashboardLayoutSpecSchema = z.object({
  version: z.number().int().positive().default(1),
  defaultWindow: DashboardWindowSchema.default("24h"),
  widgets: WidgetsListSchema,
});
export type DashboardLayoutSpec = z.output<typeof DashboardLayoutSpecSchema>;

function validateDashboardScope(
  d: Readonly<{ scope: DashboardScope; scopeId?: string | null }>,
  ctx: z.RefinementCtx,
): void {
  if (d.scope === "workspace") {
    if (d.scopeId !== undefined && d.scopeId !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeId"],
        message: 'scopeId must be omitted or null when scope is "workspace".',
      });
    }
  } else if (!d.scopeId) {
    ctx.addIssue({
      code: "custom",
      path: ["scopeId"],
      message: `scopeId is required when scope is "${d.scope}".`,
    });
  }
}

export const DashboardSchema = z
  .object({
    id: z.string().regex(DASHBOARD_ID_RE),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    builtin: z.boolean().default(false),
    scope: DashboardScopeSchema.default("workspace"),
    scopeId: z.string().min(1).max(128).nullable().optional(),
    scopeRunIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
    scopeCampaignIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
    version: z.number().int().positive().default(1),
    defaultWindow: DashboardWindowSchema.default("24h"),
    widgets: WidgetsListSchema,
    createdBy: z.string().min(1).max(128).nullable().optional(),
    createdAt: z.string().min(1).max(64).optional(),
    updatedAt: z.string().min(1).max(64),
  })
  .superRefine(validateDashboardScope);
export type Dashboard = z.output<typeof DashboardSchema>;

export const DashboardSaveInputSchema = z
  .object({
    id: z.string().regex(DASHBOARD_ID_RE).optional(),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    scope: DashboardScopeSchema.default("workspace"),
    scopeId: z.string().min(1).max(128).nullable().optional(),
    scopeRunIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
    scopeCampaignIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
    defaultWindow: DashboardWindowSchema.default("24h"),
    widgets: WidgetsListSchema,
  })
  .superRefine(validateDashboardScope);
export type DashboardSaveInput = z.output<typeof DashboardSaveInputSchema>;

export const ExplorerViewQuerySpecSchema = z.object({
  sources: z.array(LogSourceSchema).max(6).optional(),
  streams: z.array(LogStreamSchema).max(7).optional(),
  levels: z.array(LogLevelSchema).max(4).optional(),
  runId: z.string().min(1).max(128).optional(),
  campaignId: z.string().min(1).max(128).optional(),
  attemptId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(200).optional(),
  stepId: z.string().min(1).max(128).optional(),
  machineId: z.string().min(1).max(128).optional(),
  laneId: z.string().min(1).max(128).optional(),
  modelId: z.string().min(1).max(128).optional(),
  providerId: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(64).optional(),
  exclude: z.array(z.string().regex(LOG_EXCLUDE_SPEC_RE)).max(20).optional(),
  q: z.string().max(500).optional(),
  window: DashboardWindowSchema.optional(),
  sort: LogSortSchema.optional(),
  order: z.enum(["desc", "asc"]).optional(),
});
export type ExplorerViewQuerySpec = z.output<typeof ExplorerViewQuerySpecSchema>;

export const ExplorerViewSchema = z.object({
  id: z.string().regex(EXPLORER_VIEW_ID_RE),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  builtin: z.boolean().optional(),
  scopeRunIds: z.array(z.string().min(1).max(128)).max(50).nullable(),
  scopeCampaignIds: z.array(z.string().min(1).max(128)).max(50).nullable(),
  querySpec: ExplorerViewQuerySpecSchema,
  createdBy: z.string().min(1).max(128).nullable().optional(),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type ExplorerView = z.output<typeof ExplorerViewSchema>;

export const ExplorerViewSaveInputSchema = z.object({
  id: z.string().regex(EXPLORER_VIEW_ID_RE).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  scopeRunIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
  scopeCampaignIds: z.array(z.string().min(1).max(128)).max(50).nullable().optional(),
  querySpec: ExplorerViewQuerySpecSchema,
});
export type ExplorerViewSaveInput = z.output<typeof ExplorerViewSaveInputSchema>;

export function isExplorerQueryTableWidget(
  widget: DashboardWidget,
): widget is ExplorerQueryTableWidget {
  return widget.type === "table" && widget.tableMode === "query";
}

export function isAnalyticsDashboardWidget(
  widget: DashboardWidget,
): widget is AnalyticsDashboardWidget {
  return !isExplorerQueryTableWidget(widget);
}

/**
 * Converts an analytics dashboard widget directly into a `QuerySpec` for `analytics.query`.
 */
export function dashboardWidgetToAnalyticsQuery(
  widget: AnalyticsDashboardWidget,
  overrides?: Readonly<{ fromMs?: number; toMs?: number }>,
): QuerySpec {
  return {
    dataset: widget.dataset,
    measures: [...widget.measures],
    groupBy: [...widget.groupBy],
    ...(widget.timeBucketSec !== undefined ? { timeBucketSec: widget.timeBucketSec } : {}),
    filters: [...widget.filters],
    ...(widget.timeRange !== undefined ? { timeRange: widget.timeRange } : {}),
    ...(overrides?.fromMs !== undefined ? { fromMs: overrides.fromMs } : {}),
    ...(overrides?.toMs !== undefined ? { toMs: overrides.toMs } : {}),
    orderBy: [...widget.orderBy],
    limit: widget.limit,
  };
}

export type WidgetLogsQueryParams = Readonly<{
  q?: string;
  sources?: LogSource[];
  limit: DashboardTableRowLimit;
  sort: LogSort;
  order: "asc" | "desc";
  includeContentPreview: boolean;
  fromMs?: number;
  toMs?: number;
}>;

/**
 * Converts an Explorer query Table widget (`tableMode: "query"`) into `logs.query` inputs.
 */
export function dashboardWidgetToLogsQueryParams(
  widget: ExplorerQueryTableWidget,
  overrides?: Readonly<{ fromMs?: number; toMs?: number; savedViewQuery?: string }>,
): WidgetLogsQueryParams {
  const effectiveQ = widget.explorerQuery?.trim() || overrides?.savedViewQuery?.trim() || undefined;
  const sort: LogSort = widget.rowSort === "slowest" ? "duration" : "time";
  const order: "asc" | "desc" = widget.rowSort === "oldest" ? "asc" : "desc";
  const includeContentPreview = widget.includeContentPreview ?? widget.columns.includes("content");
  return {
    ...(effectiveQ !== undefined ? { q: effectiveQ } : {}),
    ...(widget.sources && widget.sources.length > 0 ? { sources: [...widget.sources] } : {}),
    limit: widget.rowLimit,
    sort,
    order,
    includeContentPreview,
    ...(overrides?.fromMs !== undefined ? { fromMs: overrides.fromMs } : {}),
    ...(overrides?.toMs !== undefined ? { toMs: overrides.toMs } : {}),
  };
}
