import { defineAction } from "@thermite/core/api";
import {
  DASHBOARD_ID_RE,
  DashboardSaveInputSchema,
  DashboardSchema,
  DashboardScopeSchema,
} from "@thermite/core/telemetry";
import { z } from "zod";

export const DashboardsListInputSchema = z.object({
  scope: DashboardScopeSchema.optional().describe(
    "Filter dashboards by visibility scope (workspace, run, or campaign).",
  ),
  scopeId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Filter dashboards attached to this run or campaign scope ID."),
  includeBuiltin: z
    .boolean()
    .optional()
    .describe("Include built-in read-only starter dashboards (defaults to true)."),
});
export type DashboardsListInput = z.output<typeof DashboardsListInputSchema>;

export const DashboardsListOutputSchema = z.object({
  dashboards: z
    .array(DashboardSchema)
    .describe("Built-in and custom telemetry dashboards visible to the caller."),
  editable: z
    .boolean()
    .describe("Whether custom dashboard editing is enabled on this Control instance."),
});
export type DashboardsListOutput = z.output<typeof DashboardsListOutputSchema>;

export const DashboardsSaveOutputSchema = z.object({
  dashboard: DashboardSchema.describe("Created or updated telemetry dashboard record."),
});
export type DashboardsSaveOutput = z.output<typeof DashboardsSaveOutputSchema>;

export const DashboardsDeleteInputSchema = z.object({
  dashboardId: z
    .string()
    .regex(DASHBOARD_ID_RE)
    .describe("Identifier of the custom telemetry dashboard to delete."),
});
export type DashboardsDeleteInput = z.output<typeof DashboardsDeleteInputSchema>;

export const DashboardsDeleteOutputSchema = z.object({
  deleted: z.literal(true).describe("Confirmation that the custom dashboard was deleted."),
  dashboardId: z.string().regex(DASHBOARD_ID_RE).describe("Deleted dashboard identifier."),
});
export type DashboardsDeleteOutput = z.output<typeof DashboardsDeleteOutputSchema>;

export const DASHBOARDS_PLUGIN_ACTIONS = {
  list: defineAction({
    name: "dashboards.list",
    summary: "List built-in starter and custom telemetry dashboards visible within caller scope.",
    capability: "dashboards:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/dashboards/items", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin dashboards list" },
    input: DashboardsListInputSchema,
    output: DashboardsListOutputSchema,
  }),
  save: defineAction({
    name: "dashboards.save",
    summary: "Create or update a custom telemetry dashboard (built-in starters are read-only).",
    capability: "dashboards:write",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/dashboards/items", cacheControl: "no-store" },
    cli: { path: "thermite plugin dashboards save" },
    input: DashboardSaveInputSchema,
    output: DashboardsSaveOutputSchema,
  }),
  delete: defineAction({
    name: "dashboards.delete",
    summary: "Delete a custom telemetry dashboard (built-in starters cannot be deleted).",
    capability: "dashboards:write",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "DELETE",
      path: "/v1/plugins/dashboards/items/:dashboardId",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite plugin dashboards delete" },
    input: DashboardsDeleteInputSchema,
    output: DashboardsDeleteOutputSchema,
  }),
} as const;
