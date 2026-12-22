import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import type { PolicyGrant } from "@thermite/core/policy";
import {
  type Dashboard,
  type DashboardSaveInput,
  DashboardSaveInputSchema,
  DashboardSchema,
  type DashboardScope,
  type DashboardWindow,
} from "@thermite/core/telemetry";
import { BUILTIN_STARTER_DASHBOARD_IDS, BUILTIN_STARTER_DASHBOARDS } from "./starters.ts";

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");

type DashboardRow = {
  id: string;
  name: string;
  description: string;
  scope: string;
  scope_id: string | null;
  scope_run_ids: string[] | null;
  scope_campaign_ids: string[] | null;
  time_range: string;
  version: number | string;
  builtin: boolean;
  widgets_json: unknown;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

export type ListDashboardsFilter = Readonly<{
  scope?: DashboardScope;
  scopeId?: string;
  includeBuiltin?: boolean;
}>;

export type DashboardsStore = Readonly<{
  init(): Promise<void>;
  list(grant: PolicyGrant, filter?: ListDashboardsFilter): Promise<Dashboard[]>;
  save(grant: PolicyGrant, principalId: string, rawInput: unknown): Promise<Dashboard>;
  delete(grant: PolicyGrant, dashboardId: string): Promise<{ deleted: true; dashboardId: string }>;
}>;

const qSql = <T extends Record<string, unknown>>(
  sql: PluginSql,
  query: string,
  params?: readonly unknown[],
): Promise<T[]> => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe().");
  return sql.unsafe<T>(query, params);
};

const runTx = <T>(sql: PluginSql, fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
  sql.begin ? sql.begin(fn) : fn(sql);

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return (raw ?? fallback) as T;
}

function toIso(v: string | Date | null | undefined): string {
  if (!v) return new Date(0).toISOString();
  if (v instanceof Date) return v.toISOString();
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v);
}

function normalizeStringArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    const out = [
      ...new Set(raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)),
    ];
    return out.length > 0 ? out : null;
  }
  return null;
}

function dedupeIds(items: readonly (string | null | undefined)[]): string[] | null {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : null;
}

function isGrantScoped(grant: PolicyGrant): boolean {
  const scope = grant.scope;
  if (!scope) return false;
  return scope.runIds !== undefined || scope.campaignIds !== undefined;
}

function isSubset(
  values: readonly string[] | null | undefined,
  allowed: readonly string[] | undefined,
): boolean {
  if (!values || values.length === 0) return false;
  if (!allowed || allowed.length === 0) return false;
  return values.every((v) => allowed.includes(v));
}

function hasAnyForbiddenId(
  values: readonly string[] | null | undefined,
  allowed: readonly string[] | undefined,
): boolean {
  if (!values || values.length === 0) return false;
  if (!allowed) return true;
  return values.some((v) => !allowed.includes(v));
}

/**
 * Checks whether a caller's `PolicyGrant` is allowed to read or mutate a non-builtin dashboard.
 * Scoped grants (any `runIds` or `campaignIds` restriction) cannot touch workspace-wide
 * dashboards (`scope = 'workspace'` with no contained run/campaign IDs) or out-of-scope records.
 */
function canGrantAccessCustomRow(
  grant: PolicyGrant,
  row: Readonly<{
    scope: string;
    scope_id: string | null;
    scope_run_ids: string[] | null;
    scope_campaign_ids: string[] | null;
  }>,
): boolean {
  if (!isGrantScoped(grant)) return true;
  const grantRuns = grant.scope?.runIds;
  const grantCamps = grant.scope?.campaignIds;
  const rowRuns = normalizeStringArray(row.scope_run_ids);
  const rowCamps = normalizeStringArray(row.scope_campaign_ids);

  if (row.scope === "run") {
    if (!row.scope_id || !grantRuns?.includes(row.scope_id)) return false;
    if (rowRuns && hasAnyForbiddenId(rowRuns, grantRuns)) return false;
    if (rowCamps && hasAnyForbiddenId(rowCamps, grantCamps)) return false;
    return true;
  }

  if (row.scope === "campaign") {
    if (!row.scope_id || !grantCamps?.includes(row.scope_id)) return false;
    if (rowCamps && hasAnyForbiddenId(rowCamps, grantCamps)) return false;
    if (rowRuns && hasAnyForbiddenId(rowRuns, grantRuns)) return false;
    return true;
  }

  // scope === "workspace": scoped grant may only access if explicitly narrowed to in-scope IDs.
  const hasRuns = Boolean(rowRuns && rowRuns.length > 0);
  const hasCamps = Boolean(rowCamps && rowCamps.length > 0);
  if (!hasRuns && !hasCamps) return false;
  if (hasRuns && !isSubset(rowRuns, grantRuns)) return false;
  if (hasCamps && !isSubset(rowCamps, grantCamps)) return false;
  return true;
}

function assertFilterInScope(grant: PolicyGrant, filter?: ListDashboardsFilter): void {
  if (!filter || !isGrantScoped(grant)) return;
  const grantRuns = grant.scope?.runIds;
  const grantCamps = grant.scope?.campaignIds;
  if (filter.scope === "run" && filter.scopeId) {
    if (!grantRuns?.includes(filter.scopeId)) {
      throw new ThermiteError("FORBIDDEN", `Run "${filter.scopeId}" is outside caller scope.`);
    }
  }
  if (filter.scope === "campaign" && filter.scopeId) {
    if (!grantCamps?.includes(filter.scopeId)) {
      throw new ThermiteError("FORBIDDEN", `Campaign "${filter.scopeId}" is outside caller scope.`);
    }
  }
}

function assertWriteTargetInScope(
  grant: PolicyGrant,
  target: Readonly<{
    scope: DashboardScope;
    scopeId: string | null;
    scopeRunIds: string[] | null;
    scopeCampaignIds: string[] | null;
  }>,
): void {
  if (!isGrantScoped(grant)) return;
  const ok = canGrantAccessCustomRow(grant, {
    scope: target.scope,
    scope_id: target.scopeId,
    scope_run_ids: target.scopeRunIds,
    scope_campaign_ids: target.scopeCampaignIds,
  });
  if (!ok) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Scoped grant cannot create or modify workspace-wide or out-of-scope dashboards.",
    );
  }
}

function mapRowToDashboard(row: DashboardRow): Dashboard {
  const widgets = parseJsonValue<unknown[]>(row.widgets_json, []);
  return DashboardSchema.parse({
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    builtin: Boolean(row.builtin),
    scope: row.scope as DashboardScope,
    scopeId: row.scope_id ?? null,
    scopeRunIds: normalizeStringArray(row.scope_run_ids),
    scopeCampaignIds: normalizeStringArray(row.scope_campaign_ids),
    version: Math.max(1, Number(row.version) || 1),
    defaultWindow: (row.time_range || "24h") as DashboardWindow,
    widgets,
    createdBy: row.created_by ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  });
}

function normalizeSaveScopeFields(input: DashboardSaveInput): Readonly<{
  scope: DashboardScope;
  scopeId: string | null;
  scopeRunIds: string[] | null;
  scopeCampaignIds: string[] | null;
}> {
  if (input.scope === "run") {
    const scopeId = input.scopeId ?? null;
    return {
      scope: "run",
      scopeId,
      scopeRunIds: dedupeIds([scopeId, ...(input.scopeRunIds ?? [])]),
      scopeCampaignIds: dedupeIds(input.scopeCampaignIds ?? []),
    };
  }
  if (input.scope === "campaign") {
    const scopeId = input.scopeId ?? null;
    return {
      scope: "campaign",
      scopeId,
      scopeRunIds: dedupeIds(input.scopeRunIds ?? []),
      scopeCampaignIds: dedupeIds([scopeId, ...(input.scopeCampaignIds ?? [])]),
    };
  }
  return {
    scope: "workspace",
    scopeId: null,
    scopeRunIds: dedupeIds(input.scopeRunIds ?? []),
    scopeCampaignIds: dedupeIds(input.scopeCampaignIds ?? []),
  };
}

export function createDashboardsStore(sql: PluginSql): DashboardsStore {
  async function init(): Promise<void> {
    await runTx(sql, async (tx) => {
      for (const stmt of INIT_SQL.split(";")
        .map((s) => s.trim())
        .filter(Boolean)) {
        await qSql(tx, stmt);
      }

      // Idempotently seed the 3 protected builtin = TRUE starter dashboards.
      for (const starter of BUILTIN_STARTER_DASHBOARDS) {
        await qSql(
          tx,
          `INSERT INTO dashboards (
            id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
            time_range, version, builtin, widgets_json, created_by, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6::text[], $7::text[],
            $8, $9, TRUE, $10::jsonb, $11, $12::timestamptz, $13::timestamptz
          )
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            description = EXCLUDED.description,
            scope = EXCLUDED.scope,
            scope_id = EXCLUDED.scope_id,
            scope_run_ids = EXCLUDED.scope_run_ids,
            scope_campaign_ids = EXCLUDED.scope_campaign_ids,
            time_range = EXCLUDED.time_range,
            version = EXCLUDED.version,
            builtin = TRUE,
            widgets_json = EXCLUDED.widgets_json
          WHERE dashboards.builtin = TRUE`,
          [
            starter.id,
            starter.name,
            starter.description,
            starter.scope,
            starter.scopeId ?? null,
            starter.scopeRunIds ?? null,
            starter.scopeCampaignIds ?? null,
            starter.defaultWindow,
            starter.version,
            JSON.stringify(starter.widgets),
            starter.createdBy ?? "system",
            starter.createdAt ?? starter.updatedAt,
            starter.updatedAt,
          ],
        );
      }
    });
  }

  async function list(grant: PolicyGrant, filter?: ListDashboardsFilter): Promise<Dashboard[]> {
    assertFilterInScope(grant, filter);

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.includeBuiltin === false) {
      clauses.push("builtin = FALSE");
    }
    if (filter?.scope) {
      params.push(filter.scope);
      clauses.push(`(builtin = TRUE OR scope = $${params.length})`);
    }
    if (filter?.scopeId) {
      params.push(filter.scopeId);
      clauses.push(`(builtin = TRUE OR scope_id = $${params.length})`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await qSql<DashboardRow>(
      sql,
      `SELECT id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
              time_range, version, builtin, widgets_json, created_by, created_at, updated_at
         FROM dashboards
         ${where}
        ORDER BY builtin DESC, updated_at DESC, id ASC`,
      params,
    );

    const visible: Dashboard[] = [];
    for (const row of rows) {
      if (row.builtin) {
        if (filter?.includeBuiltin === false) continue;
        if (filter?.scope && filter.scope !== "workspace" && filter.includeBuiltin !== true) {
          // When explicitly filtering to a specific run/campaign without opting into builtins,
          // still include builtins unless includeBuiltin === false (matching starter UX).
        }
        visible.push(mapRowToDashboard(row));
        continue;
      }
      if (!canGrantAccessCustomRow(grant, row)) continue;
      if (filter?.scope && row.scope !== filter.scope) continue;
      if (filter?.scopeId && row.scope_id !== filter.scopeId) continue;
      visible.push(mapRowToDashboard(row));
    }
    return visible;
  }

  async function save(
    grant: PolicyGrant,
    principalId: string,
    rawInput: unknown,
  ): Promise<Dashboard> {
    const parsed = DashboardSaveInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ThermiteError("VALIDATION_ERROR", "Invalid dashboard payload.", {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const scopeFields = normalizeSaveScopeFields(input);
    assertWriteTargetInScope(grant, scopeFields);

    const targetId = input.id ?? `dash_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    if (BUILTIN_STARTER_DASHBOARD_IDS.has(targetId)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Built-in starter dashboard "${targetId}" is read-only. Duplicate it to create an editable copy.`,
      );
    }

    return runTx(sql, async (tx) => {
      const existingRows = await qSql<DashboardRow>(
        tx,
        `SELECT id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                time_range, version, builtin, widgets_json, created_by, created_at, updated_at
           FROM dashboards
          WHERE id = $1
          FOR UPDATE`,
        [targetId],
      );
      const existing = existingRows[0];

      if (existing) {
        if (existing.builtin) {
          throw new ThermiteError(
            "FORBIDDEN",
            `Built-in starter dashboard "${targetId}" is read-only. Duplicate it to create an editable copy.`,
          );
        }
        if (!canGrantAccessCustomRow(grant, existing)) {
          throw new ThermiteError(
            "FORBIDDEN",
            `Dashboard "${targetId}" is outside caller grant scope.`,
          );
        }
        const existingScopeId = existing.scope_id ?? null;
        if (existing.scope !== scopeFields.scope || existingScopeId !== scopeFields.scopeId) {
          throw new ThermiteError(
            "FORBIDDEN",
            `Cross-scope mutation of dashboard "${targetId}" (${existing.scope}:${existingScopeId ?? "workspace"} -> ${scopeFields.scope}:${scopeFields.scopeId ?? "workspace"}) is forbidden.`,
          );
        }

        const nextVersion = Math.max(1, Number(existing.version) || 1) + 1;
        const [updated] = await qSql<DashboardRow>(
          tx,
          `UPDATE dashboards
              SET name = $2,
                  description = $3,
                  scope_run_ids = $4::text[],
                  scope_campaign_ids = $5::text[],
                  time_range = $6,
                  version = $7,
                  widgets_json = $8::jsonb,
                  updated_at = NOW()
            WHERE id = $1
              AND builtin = FALSE
          RETURNING id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                    time_range, version, builtin, widgets_json, created_by, created_at, updated_at`,
          [
            targetId,
            input.name,
            input.description,
            scopeFields.scopeRunIds,
            scopeFields.scopeCampaignIds,
            input.defaultWindow,
            nextVersion,
            JSON.stringify(input.widgets),
          ],
        );
        if (!updated) {
          throw new ThermiteError("FORBIDDEN", `Dashboard "${targetId}" cannot be overwritten.`);
        }
        return mapRowToDashboard(updated);
      }

      const [inserted] = await qSql<DashboardRow>(
        tx,
        `INSERT INTO dashboards (
          id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
          time_range, version, builtin, widgets_json, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6::text[], $7::text[],
          $8, 1, FALSE, $9::jsonb, $10, NOW(), NOW()
        )
        RETURNING id, name, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                  time_range, version, builtin, widgets_json, created_by, created_at, updated_at`,
        [
          targetId,
          input.name,
          input.description,
          scopeFields.scope,
          scopeFields.scopeId,
          scopeFields.scopeRunIds,
          scopeFields.scopeCampaignIds,
          input.defaultWindow,
          JSON.stringify(input.widgets),
          principalId,
        ],
      );
      if (!inserted) {
        throw new ThermiteError("INTERNAL", `Failed to persist dashboard "${targetId}".`);
      }
      return mapRowToDashboard(inserted);
    });
  }

  async function remove(
    grant: PolicyGrant,
    dashboardId: string,
  ): Promise<{ deleted: true; dashboardId: string }> {
    if (BUILTIN_STARTER_DASHBOARD_IDS.has(dashboardId)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Built-in starter dashboard "${dashboardId}" cannot be deleted.`,
      );
    }

    return runTx(sql, async (tx) => {
      const existingRows = await qSql<DashboardRow>(
        tx,
        `SELECT id, scope, scope_id, scope_run_ids, scope_campaign_ids, builtin
           FROM dashboards
          WHERE id = $1
          FOR UPDATE`,
        [dashboardId],
      );
      const existing = existingRows[0];
      if (!existing) {
        throw new ThermiteError("NOT_FOUND", `Dashboard "${dashboardId}" not found.`);
      }
      if (existing.builtin) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Built-in starter dashboard "${dashboardId}" cannot be deleted.`,
        );
      }
      if (!canGrantAccessCustomRow(grant, existing)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Dashboard "${dashboardId}" is outside caller grant scope.`,
        );
      }
      await qSql(tx, "DELETE FROM dashboards WHERE id = $1 AND builtin = FALSE", [dashboardId]);
      return { deleted: true as const, dashboardId };
    });
  }

  return {
    init,
    list,
    save,
    delete: remove,
  };
}
