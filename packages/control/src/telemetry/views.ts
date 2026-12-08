import { randomBytes } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  type ExplorerView,
  type ExplorerViewQuerySpec,
  ExplorerViewQuerySpecSchema,
  type ExplorerViewSaveInput,
  ExplorerViewSchema,
  parseLogQuery,
} from "@thermite/core/telemetry";
import {
  assertRequestedScopeAllowed,
  isEmptyScope,
  isScopeArraysContained,
  type TelemetryRunRef,
  type TelemetryScopeContext,
} from "./scope.ts";

type ExplorerViewRow = {
  id: string;
  name: string;
  description: string;
  scope_run_ids: string[] | null;
  scope_campaign_ids: string[] | null;
  query_spec: unknown;
  created_by: string;
  created_at: string | Date;
  updated_at: string | Date;
};

function qSql<T extends Record<string, unknown>>(
  sql: PluginSql,
  query: string,
  params: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");
  return sql.unsafe<T>(query, params);
}

function runTx<T>(sql: PluginSql, fn: (tx: PluginSql) => Promise<T>): Promise<T> {
  return sql.begin ? sql.begin(fn) : fn(sql);
}

function toIso(v: string | Date): string {
  if (v instanceof Date) return v.toISOString();
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v);
}

function parseQuerySpec(raw: unknown): ExplorerViewQuerySpec {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  }
  const parsed = ExplorerViewQuerySpecSchema.safeParse(obj);
  return parsed.success ? parsed.data : {};
}

function normalizeScopeArray(raw: readonly string[] | null | undefined): string[] | null {
  if (!raw || raw.length === 0) return null;
  const deduped = [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
  return deduped.length > 0 ? deduped : null;
}

function mapViewRow(row: ExplorerViewRow): ExplorerView {
  const scopeRunIds = Array.isArray(row.scope_run_ids) ? [...row.scope_run_ids] : null;
  const scopeCampaignIds = Array.isArray(row.scope_campaign_ids)
    ? [...row.scope_campaign_ids]
    : null;
  return ExplorerViewSchema.parse({
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    scopeRunIds,
    scopeCampaignIds,
    querySpec: parseQuerySpec(row.query_spec),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  });
}

function assertQuerySpecScope(
  querySpec: ExplorerViewQuerySpec,
  scopeCtx: TelemetryScopeContext,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
): void {
  if (scopeCtx.unrestricted) return;
  const runIds = new Set<string>();
  const campaignIds = new Set<string>();
  if (querySpec.runId) runIds.add(querySpec.runId);
  if (querySpec.campaignId) campaignIds.add(querySpec.campaignId);
  if (querySpec.q) {
    const parsed = parseLogQuery(querySpec.q);
    for (const chip of parsed.include) {
      if (chip.key === "runId") runIds.add(chip.value);
      if (chip.key === "campaignId") campaignIds.add(chip.value);
    }
  }
  assertRequestedScopeAllowed(scopeCtx, { runIds, campaignIds }, runsById);
}

export async function getExplorerViewById(
  sql: PluginSql,
  viewId: string,
  scopeCtx: TelemetryScopeContext,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
): Promise<
  | Readonly<{ status: "ok"; view: ExplorerView }>
  | Readonly<{ status: "not_found" }>
  | Readonly<{ status: "forbidden" }>
> {
  const rows = await qSql<ExplorerViewRow>(
    sql,
    `SELECT id, name, description, scope_run_ids, scope_campaign_ids, query_spec, created_by, created_at, updated_at
     FROM thermite_explorer_views
     WHERE id = $1`,
    [viewId],
  );
  const row = rows[0];
  if (!row) return { status: "not_found" };
  const view = mapViewRow(row);
  if (!isScopeArraysContained(scopeCtx, view.scopeRunIds, view.scopeCampaignIds, runsById)) {
    return { status: "forbidden" };
  }
  return { status: "ok", view };
}

export async function listExplorerViews(
  sql: PluginSql,
  input: Readonly<{ runId?: string; campaignId?: string }>,
  scopeCtx: TelemetryScopeContext,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
): Promise<ExplorerView[]> {
  if (!scopeCtx.unrestricted) {
    if (isEmptyScope(scopeCtx)) return [];
    assertRequestedScopeAllowed(
      scopeCtx,
      {
        ...(input.runId ? { runIds: [input.runId] } : {}),
        ...(input.campaignId ? { campaignIds: [input.campaignId] } : {}),
      },
      runsById,
    );
  }

  const whereSql = scopeCtx.unrestricted
    ? ""
    : "WHERE (scope_run_ids IS NOT NULL OR scope_campaign_ids IS NOT NULL)";
  const rows = await qSql<ExplorerViewRow>(
    sql,
    `SELECT id, name, description, scope_run_ids, scope_campaign_ids, query_spec, created_by, created_at, updated_at
     FROM thermite_explorer_views
     ${whereSql}
     ORDER BY updated_at DESC, id ASC`,
    [],
  );

  const targetRunCampaign = input.runId ? runsById[input.runId]?.campaignId : undefined;
  const out: ExplorerView[] = [];
  for (const row of rows) {
    const view = mapViewRow(row);
    if (!isScopeArraysContained(scopeCtx, view.scopeRunIds, view.scopeCampaignIds, runsById)) {
      continue;
    }
    const isWorkspaceWide = view.scopeRunIds === null && view.scopeCampaignIds === null;
    if (input.runId) {
      const matchesRun =
        isWorkspaceWide ||
        Boolean(view.scopeRunIds?.includes(input.runId)) ||
        Boolean(targetRunCampaign && view.scopeCampaignIds?.includes(targetRunCampaign));
      if (!matchesRun) continue;
    }
    if (input.campaignId) {
      const matchesCamp =
        isWorkspaceWide ||
        Boolean(view.scopeCampaignIds?.includes(input.campaignId)) ||
        Boolean(view.scopeRunIds?.some((rid) => runsById[rid]?.campaignId === input.campaignId));
      if (!matchesCamp) continue;
    }
    out.push(view);
  }
  return out;
}

export async function saveExplorerView(
  sql: PluginSql,
  input: ExplorerViewSaveInput,
  actorPrincipalId: string,
  scopeCtx: TelemetryScopeContext,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
): Promise<ExplorerView> {
  let scopeRunIds: string[] | null;
  let scopeCampaignIds: string[] | null;

  if (scopeCtx.unrestricted) {
    scopeRunIds = normalizeScopeArray(input.scopeRunIds);
    scopeCampaignIds = normalizeScopeArray(input.scopeCampaignIds);
  } else {
    if (isEmptyScope(scopeCtx)) {
      throw new ThermiteError("FORBIDDEN", "Grant scope has no accessible runs or campaigns.");
    }
    const explicitRunProvided = input.scopeRunIds !== undefined;
    const explicitCampProvided = input.scopeCampaignIds !== undefined;
    if (!explicitRunProvided && !explicitCampProvided) {
      // Auto-bind strictly to caller's grant scope (no workspace-wide escalation).
      if (scopeCtx.allowedCampaignIds.length > 0) {
        scopeRunIds = null;
        scopeCampaignIds = [...scopeCtx.allowedCampaignIds];
      } else {
        scopeRunIds = [...scopeCtx.allowedRunIds];
        scopeCampaignIds = null;
      }
    } else {
      scopeRunIds = normalizeScopeArray(input.scopeRunIds);
      scopeCampaignIds = normalizeScopeArray(input.scopeCampaignIds);
    }

    if (!isScopeArraysContained(scopeCtx, scopeRunIds, scopeCampaignIds, runsById)) {
      throw new ThermiteError(
        "FORBIDDEN",
        "Scoped grants cannot create or update workspace-wide or out-of-scope saved views.",
      );
    }
    assertQuerySpecScope(input.querySpec, scopeCtx, runsById);
  }

  const id = input.id ?? `view_${randomBytes(6).toString("hex")}`;
  const description = input.description ?? "";
  const querySpecJson = JSON.stringify(input.querySpec);

  return runTx(sql, async (tx) => {
    const existingRows = await qSql<
      Pick<ExplorerViewRow, "id" | "scope_run_ids" | "scope_campaign_ids">
    >(
      tx,
      `SELECT id, scope_run_ids, scope_campaign_ids
       FROM thermite_explorer_views
       WHERE id = $1
       FOR UPDATE`,
      [id],
    );
    const existing = existingRows[0];
    if (existing && !scopeCtx.unrestricted) {
      const exRuns = Array.isArray(existing.scope_run_ids) ? existing.scope_run_ids : null;
      const exCamps = Array.isArray(existing.scope_campaign_ids)
        ? existing.scope_campaign_ids
        : null;
      if (!isScopeArraysContained(scopeCtx, exRuns, exCamps, runsById)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Cannot overwrite workspace-wide or out-of-scope saved view "${id}".`,
        );
      }
    }

    const savedRows = await qSql<ExplorerViewRow>(
      tx,
      `INSERT INTO thermite_explorer_views (
         id, name, description, scope_run_ids, scope_campaign_ids, query_spec, created_by
       ) VALUES (
         $1, $2, $3, $4::text[], $5::text[], $6::jsonb, $7
       )
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         scope_run_ids = EXCLUDED.scope_run_ids,
         scope_campaign_ids = EXCLUDED.scope_campaign_ids,
         query_spec = EXCLUDED.query_spec,
         updated_at = NOW()
       RETURNING id, name, description, scope_run_ids, scope_campaign_ids, query_spec, created_by, created_at, updated_at`,
      [id, input.name, description, scopeRunIds, scopeCampaignIds, querySpecJson, actorPrincipalId],
    );
    const saved = savedRows[0];
    if (!saved) {
      throw new ThermiteError("INTERNAL", `Failed to persist saved view "${id}".`);
    }
    return mapViewRow(saved);
  });
}

export async function deleteExplorerView(
  sql: PluginSql,
  viewId: string,
  scopeCtx: TelemetryScopeContext,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
): Promise<{ viewId: string; deleted: true }> {
  return runTx(sql, async (tx) => {
    const existingRows = await qSql<
      Pick<ExplorerViewRow, "id" | "scope_run_ids" | "scope_campaign_ids">
    >(
      tx,
      `SELECT id, scope_run_ids, scope_campaign_ids
       FROM thermite_explorer_views
       WHERE id = $1
       FOR UPDATE`,
      [viewId],
    );
    const existing = existingRows[0];
    if (!existing) {
      if (!scopeCtx.unrestricted) {
        throw new ThermiteError("FORBIDDEN", `Saved view "${viewId}" is outside grant scope.`);
      }
      throw new ThermiteError("NOT_FOUND", `Saved view "${viewId}" not found.`);
    }
    if (!scopeCtx.unrestricted) {
      const exRuns = Array.isArray(existing.scope_run_ids) ? existing.scope_run_ids : null;
      const exCamps = Array.isArray(existing.scope_campaign_ids)
        ? existing.scope_campaign_ids
        : null;
      if (!isScopeArraysContained(scopeCtx, exRuns, exCamps, runsById)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Cannot delete workspace-wide or out-of-scope saved view "${viewId}".`,
        );
      }
    }
    await qSql(tx, "DELETE FROM thermite_explorer_views WHERE id = $1", [viewId]);
    return { viewId, deleted: true as const };
  });
}
