import { z } from "zod";
import {
  ANALYTICS_MAX_GROUP_BY,
  AnalyticsDimensionSchema,
  type QuerySpec,
  QuerySpecSchema,
  validateAnalyticsQueryConstraints,
} from "./analytics.ts";
import {
  type LogSort,
  LogSortSchema,
  type LogSource,
  LogSourceSchema,
  LogsFilterBase,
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

const D = <T extends z.ZodType>(t: T, m: string): T => t.describe(m);
const widgetIdS = D(z.string().regex(WIDGET_ID_RE), "Unique widget ID within the dashboard.");
const widgetTitleS = D(z.string().trim().min(1).max(120), "Widget card heading.");
const widgetSubS = D(z.string().trim().max(160).optional(), "Optional secondary subtitle.");
const { fromMs: _dropFrom, toMs: _dropTo, ...widgetQueryFields } = QuerySpecSchema.shape;

export const DashboardDrilldownSchema = D(
  z.object({
    mode: D(
      z.enum(["logs", "inspector"]).default("logs"),
      "Target view on click (logs or inspector).",
    ),
    source: D(LogSourceSchema.optional(), "Optional log source pre-selected on drilldown."),
    passDimensions: D(
      z.array(AnalyticsDimensionSchema).max(ANALYTICS_MAX_GROUP_BY).optional(),
      "Dimensions forwarded from the clicked row into the drilldown filter.",
    ),
  }),
  "Interactive click-through drilldown behavior for a dashboard widget.",
);
export type DashboardDrilldown = z.output<typeof DashboardDrilldownSchema>;

/**
 * Explorer query Table widget backed by `logs.query` (`tableMode: "query"`).
 * Renders live raw Explorer rows with optional bounded content preview and click-to-drill-down.
 */
export const ExplorerQueryTableWidgetSchema = z.object({
  id: widgetIdS,
  title: widgetTitleS,
  subtitle: widgetSubS,
  type: D(z.literal("table"), 'Widget type ("table").'),
  tableMode: D(z.literal("query"), 'Live Explorer log table mode ("query").'),
  colSpan: D(DashboardColSpanSchema.default(12), "Grid width in 12-column units (4, 6, or 12)."),
  savedViewId: D(z.string().regex(EXPLORER_VIEW_ID_RE).optional(), "Saved Explorer view ID."),
  explorerQuery: D(z.string().max(500).optional(), "Inline Explorer search query string."),
  sources: D(z.array(LogSourceSchema).max(6).optional(), "Telemetry sources to include."),
  rowLimit: D(DashboardTableRowLimitSchema.default(20), "Max rows shown (10, 20, 50, or 100)."),
  rowSort: D(DashboardTableRowSortSchema.default("newest"), "Row order (newest, oldest, slowest)."),
  columns: D(
    z
      .array(DashboardTableColumnSchema)
      .min(1)
      .max(DASHBOARD_TABLE_COLUMNS.length)
      .refine((cols) => new Set(cols).size === cols.length, "Duplicate table columns")
      .default(["time", "source", "run", "metrics", "content"]),
    "Ordered visible columns (time, source, run, metrics, content).",
  ),
  includeContentPreview: D(z.boolean().optional(), "Include bounded message previews per row."),
  drilldown: D(DashboardDrilldownSchema.optional(), "Optional click-through drilldown target."),
});
export type ExplorerQueryTableWidget = z.output<typeof ExplorerQueryTableWidgetSchema>;

/**
 * Aggregated chart, stat, or rollup Table widget backed by `analytics.query`.
 * When `type === "table"`, `tableMode: "rollup"` is required; non-table widgets omit `tableMode`.
 */
export const AnalyticsDashboardWidgetSchema = z
  .object({
    id: widgetIdS,
    title: widgetTitleS,
    subtitle: widgetSubS,
    type: D(DashboardWidgetTypeSchema, "Visualization type (bar, stacked_bar, line, stat, table)."),
    tableMode: D(z.literal("rollup").optional(), 'Required "rollup" when type is "table".'),
    colSpan: D(DashboardColSpanSchema.default(6), "Grid width in 12-column units (4, 6, or 12)."),
    ...widgetQueryFields,
    unit: D(z.string().trim().min(1).max(32).optional(), "Display unit (for example ms, USD)."),
    drilldown: D(DashboardDrilldownSchema.optional(), "Optional click-through drilldown target."),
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
    id: z
      .string()
      .regex(DASHBOARD_ID_RE)
      .optional()
      .describe(
        "Optional dashboard slug; omit to create a new dashboard or pass an existing ID to update.",
      ),
    name: z.string().trim().min(1).max(120).describe("Human-readable dashboard name."),
    description: z
      .string()
      .trim()
      .max(500)
      .default("")
      .describe("Short summary of what the dashboard tracks."),
    scope: DashboardScopeSchema.default("workspace").describe(
      "Visibility scope (workspace, run, or campaign).",
    ),
    scopeId: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional()
      .describe(
        "Target run or campaign ID when scope is run/campaign; omit or null for workspace.",
      ),
    scopeRunIds: z
      .array(z.string().min(1).max(128))
      .max(50)
      .nullable()
      .optional()
      .describe("Optional list of run IDs pinned to this dashboard, or null."),
    scopeCampaignIds: z
      .array(z.string().min(1).max(128))
      .max(50)
      .nullable()
      .optional()
      .describe("Optional list of campaign IDs pinned to this dashboard, or null."),
    defaultWindow: DashboardWindowSchema.default("24h").describe(
      "Default relative time window applied to dashboard widgets (15m–30d).",
    ),
    widgets: WidgetsListSchema.describe("Ordered list of up to 24 chart, stat, or table widgets."),
  })
  .superRefine(validateDashboardScope);
export type DashboardSaveInput = z.output<typeof DashboardSaveInputSchema>;

export const ExplorerViewQuerySpecSchema = LogsFilterBase.omit({
  fromMs: true,
  toMs: true,
})
  .extend({
    window: DashboardWindowSchema.optional().describe(
      "Default relative lookback window (15m–30d).",
    ),
    sort: LogSortSchema.optional().describe("Sort key for matched entries (time or duration)."),
    order: z.enum(["desc", "asc"]).optional().describe("Sort direction (desc or asc)."),
  })
  .describe("Structured Explorer filter, search, time window, and sort specification.");
export type ExplorerViewQuerySpec = z.output<typeof ExplorerViewQuerySpecSchema>;

export const ExplorerViewSchema = z.object({
  id: z.string().regex(EXPLORER_VIEW_ID_RE).describe("Unique saved Explorer view identifier."),
  name: z.string().trim().min(1).max(120).describe("Human-readable view name."),
  description: z
    .string()
    .trim()
    .max(500)
    .default("")
    .describe("Short summary of what this view filters."),
  builtin: z
    .boolean()
    .optional()
    .describe("True for read-only built-in views shipped with Control."),
  scopeRunIds: z
    .array(z.string().min(1).max(128))
    .max(50)
    .nullable()
    .describe("Run IDs this view is scoped to, or null for workspace-wide."),
  scopeCampaignIds: z
    .array(z.string().min(1).max(128))
    .max(50)
    .nullable()
    .describe("Campaign IDs this view is scoped to, or null for workspace-wide."),
  querySpec: ExplorerViewQuerySpecSchema.describe("Saved Explorer filter and sort specification."),
  createdBy: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe("Principal ID that created the view."),
  createdAt: z.string().min(1).max(64).describe("ISO-8601 creation timestamp."),
  updatedAt: z.string().min(1).max(64).describe("ISO-8601 last-modified timestamp."),
});
export type ExplorerView = z.output<typeof ExplorerViewSchema>;

export const ExplorerViewSaveInputSchema = z.object({
  id: z
    .string()
    .regex(EXPLORER_VIEW_ID_RE)
    .optional()
    .describe(
      "Optional saved view slug; omit to create a new view or pass an existing ID to update.",
    ),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("Human-readable display name for the saved view."),
  description: z
    .string()
    .trim()
    .max(500)
    .default("")
    .describe("Short summary of what this saved view inspects."),
  scopeRunIds: z
    .array(z.string().min(1).max(128))
    .max(50)
    .nullable()
    .optional()
    .describe("Optional list of run IDs this view is scoped to, or null for workspace-wide."),
  scopeCampaignIds: z
    .array(z.string().min(1).max(128))
    .max(50)
    .nullable()
    .optional()
    .describe("Optional list of campaign IDs this view is scoped to, or null for workspace-wide."),
  querySpec: ExplorerViewQuerySpecSchema.describe(
    "Structured Explorer filter, search, time window, and sort specification.",
  ),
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
