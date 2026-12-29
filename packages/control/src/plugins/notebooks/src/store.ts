import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import type { CampaignRuntimeMount } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import type { PolicyGrant } from "@thermite/core/policy";
import {
  buildStarterNotebook,
  collectReferencedBlobHashes,
  extractOutputBlobs,
  generateNotebookId,
  hydrateOutputBlobs,
  type NbformatDocument,
  type NbOutput,
  NOTEBOOK_ID_RE,
  normalizeNbformatDocument,
  SHA256_HEX_RE,
  type StarterTemplate,
  workspaceVolumeForNotebook,
} from "./nbformat.ts";

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");
const CELL_COUNT_SQL = readFileSync(
  new URL("../migrations/002_cell_count.sql", import.meta.url),
  "utf8",
);
const MAX_REVISIONS_PER_NOTEBOOK = 25;

export type NotebookScope = "workspace" | "run" | "campaign";
export type NotebookNetworkMode = "offline" | "egress";
export type NotebookWorkspaceMode = "persistent" | "ephemeral";
export type KernelSessionState =
  "starting" | "idle" | "busy" | "restarting" | "disconnected" | "stopped";
export type KernelClientKind = "web" | "vscode" | "mcp" | "cli" | "api";

export interface NotebookAttachRun {
  readonly runId: string;
  readonly commitRef?: string;
}

export interface NotebookTargetDefaults {
  readonly machineId?: string;
  readonly deviceIds?: readonly string[];
  readonly gpuMilliShare?: number;
  readonly cpuCores?: number;
  readonly memoryMb?: number;
  readonly exclusive?: boolean;
  readonly image?: string;
  readonly kernelSpec?: string;
  readonly networkMode?: NotebookNetworkMode;
  readonly workspaceMode?: NotebookWorkspaceMode;
  readonly idleTimeoutSec?: number;
  readonly attachRun?: NotebookAttachRun | null;
  readonly mounts?: readonly CampaignRuntimeMount[];
}

export interface NotebookSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly scope: NotebookScope;
  readonly scopeId: string | null;
  readonly scopeRunIds: readonly string[] | null;
  readonly scopeCampaignIds: readonly string[] | null;
  readonly defaultTarget: NotebookTargetDefaults;
  readonly revision: number;
  readonly htmlTrusted: boolean;
  readonly workspaceVolume: string;
  readonly cellCount: number;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NotebookRecord extends NotebookSummary {
  readonly doc: NbformatDocument;
}

export interface KernelSessionRecord {
  readonly sessionId: string;
  readonly notebookId: string | null;
  readonly machineId: string;
  readonly runnerBootId: string | null;
  readonly deviceIds: readonly string[];
  readonly milliShare: number;
  readonly wallId: string | null;
  readonly image: string | null;
  readonly networkMode: NotebookNetworkMode;
  readonly attachRunId: string | null;
  readonly attachCommitRef: string | null;
  readonly mounts: readonly CampaignRuntimeMount[];
  readonly clientKind: string;
  readonly state: KernelSessionState;
  readonly idleTimeoutSec: number;
  readonly startedBy: string | null;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly stoppedAt: string | null;
  readonly stopReason: string | null;
}

export interface OutputBlobRecord {
  readonly sha256: string;
  readonly mime: string;
  readonly byteSize: number;
  readonly data: Buffer;
}

export interface ListNotebooksFilter {
  readonly scope?: NotebookScope;
  readonly scopeId?: string;
  readonly runId?: string;
  readonly machineId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CreateNotebookInput {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly template?: StarterTemplate;
  readonly scope?: NotebookScope;
  readonly scopeId?: string | null;
  readonly scopeRunIds?: readonly string[] | null;
  readonly scopeCampaignIds?: readonly string[] | null;
  readonly defaultTarget?: NotebookTargetDefaults;
  readonly doc?: unknown;
}

export interface SaveNotebookInput {
  readonly notebookId: string;
  readonly expectedRevision?: number;
  readonly title?: string;
  readonly description?: string;
  readonly scope?: NotebookScope;
  readonly scopeId?: string | null;
  readonly scopeRunIds?: readonly string[] | null;
  readonly scopeCampaignIds?: readonly string[] | null;
  readonly defaultTarget?: NotebookTargetDefaults;
  readonly doc?: unknown;
  readonly trustHtml?: boolean;
}

export interface ImportNotebookInput {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly scope?: NotebookScope;
  readonly scopeId?: string | null;
  readonly scopeRunIds?: readonly string[] | null;
  readonly scopeCampaignIds?: readonly string[] | null;
  readonly defaultTarget?: NotebookTargetDefaults;
  readonly ipynb: unknown;
}

type NotebookSummaryRow = {
  id: string;
  title: string;
  description: string;
  scope: string;
  scope_id: string | null;
  scope_run_ids: string[] | null;
  scope_campaign_ids: string[] | null;
  default_target_json: unknown;
  cell_count: number | string;
  revision: number | string;
  html_trusted: boolean;
  workspace_volume: string;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type NotebookRow = NotebookSummaryRow & {
  doc_json: unknown;
};

type BlobRow = {
  sha256: string;
  mime: string;
  byte_size: number | string;
  data: Buffer | Uint8Array | string;
};

type SessionRow = {
  session_id: string;
  notebook_id: string | null;
  machine_id: string;
  runner_boot_id: string | null;
  device_ids: string[] | null;
  milli_share: number | string;
  wall_id: string | null;
  image: string | null;
  network_mode: string;
  attach_run_id: string | null;
  attach_commit_ref: string | null;
  mounts_json: unknown;
  client_kind: string;
  state: string;
  idle_timeout_sec: number | string;
  started_by: string | null;
  started_at: string | Date;
  last_activity_at: string | Date;
  stopped_at: string | Date | null;
  stop_reason: string | null;
};

type UserSettingRow = {
  principal_id: string;
  plugin_id: string;
  settings_json: unknown;
  updated_at: string | Date;
};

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

function toIsoNullable(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return toIso(v);
}

function toBuffer(raw: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (typeof raw === "string") {
    if (raw.startsWith("\\x")) return Buffer.from(raw.slice(2), "hex");
    return Buffer.from(raw, "base64");
  }
  return Buffer.alloc(0);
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

export function isGrantScoped(grant: PolicyGrant | null | undefined): boolean {
  const scope = grant?.scope;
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

export function canGrantAccessNotebookRow(
  grant: PolicyGrant | null | undefined,
  row: Readonly<{
    scope: string;
    scope_id: string | null;
    scope_run_ids: readonly string[] | null;
    scope_campaign_ids: readonly string[] | null;
  }>,
): boolean {
  if (!isGrantScoped(grant)) return true;
  const grantRuns = grant?.scope?.runIds;
  const grantCamps = grant?.scope?.campaignIds;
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
  const hasRuns = Boolean(rowRuns && rowRuns.length > 0);
  const hasCamps = Boolean(rowCamps && rowCamps.length > 0);
  if (!hasRuns && !hasCamps) return false;
  if (hasRuns && !isSubset(rowRuns, grantRuns)) return false;
  if (hasCamps && !isSubset(rowCamps, grantCamps)) return false;
  return true;
}

function normalizeScopeFields(
  input: Readonly<{
    scope?: NotebookScope;
    scopeId?: string | null;
    scopeRunIds?: readonly string[] | null;
    scopeCampaignIds?: readonly string[] | null;
    attachRunId?: string | null;
  }>,
): Readonly<{
  scope: NotebookScope;
  scopeId: string | null;
  scopeRunIds: string[] | null;
  scopeCampaignIds: string[] | null;
}> {
  const scope: NotebookScope = input.scope ?? "workspace";
  if (scope === "run") {
    const scopeId = input.scopeId?.trim() || input.attachRunId?.trim() || null;
    if (!scopeId) {
      throw new ThermiteError("VALIDATION_ERROR", 'scope="run" requires a non-empty scopeId.');
    }
    return {
      scope: "run",
      scopeId,
      scopeRunIds: dedupeIds([scopeId, ...(input.scopeRunIds ?? [])]),
      scopeCampaignIds: dedupeIds(input.scopeCampaignIds ?? []),
    };
  }
  if (scope === "campaign") {
    const scopeId = input.scopeId?.trim() || null;
    if (!scopeId) {
      throw new ThermiteError("VALIDATION_ERROR", 'scope="campaign" requires a non-empty scopeId.');
    }
    return {
      scope: "campaign",
      scopeId,
      scopeRunIds: dedupeIds([...(input.scopeRunIds ?? []), input.attachRunId]),
      scopeCampaignIds: dedupeIds([scopeId, ...(input.scopeCampaignIds ?? [])]),
    };
  }
  return {
    scope: "workspace",
    scopeId: null,
    scopeRunIds: dedupeIds([...(input.scopeRunIds ?? []), input.attachRunId]),
    scopeCampaignIds: dedupeIds(input.scopeCampaignIds ?? []),
  };
}

function assertFilterInScope(grant: PolicyGrant, filter?: ListNotebooksFilter): void {
  if (!filter || !isGrantScoped(grant)) return;
  const grantRuns = grant.scope?.runIds;
  const grantCamps = grant.scope?.campaignIds;
  if (filter.scope === "run" && filter.scopeId && !grantRuns?.includes(filter.scopeId)) {
    throw new ThermiteError("FORBIDDEN", `Run "${filter.scopeId}" is outside caller scope.`);
  }
  if (filter.runId && !grantRuns?.includes(filter.runId)) {
    throw new ThermiteError("FORBIDDEN", `Run "${filter.runId}" is outside caller scope.`);
  }
  if (filter.scope === "campaign" && filter.scopeId && !grantCamps?.includes(filter.scopeId)) {
    throw new ThermiteError("FORBIDDEN", `Campaign "${filter.scopeId}" is outside caller scope.`);
  }
}

function assertWriteTargetInScope(
  grant: PolicyGrant,
  target: Readonly<{
    scope: NotebookScope;
    scopeId: string | null;
    scopeRunIds: readonly string[] | null;
    scopeCampaignIds: readonly string[] | null;
  }>,
): void {
  if (!isGrantScoped(grant)) return;
  const ok = canGrantAccessNotebookRow(grant, {
    scope: target.scope,
    scope_id: target.scopeId,
    scope_run_ids: target.scopeRunIds,
    scope_campaign_ids: target.scopeCampaignIds,
  });
  if (!ok) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Scoped grant cannot create or modify workspace-wide or out-of-scope notebooks.",
    );
  }
}

function mapSummary(row: NotebookSummaryRow): NotebookSummary {
  const defaultTarget = parseJsonValue<NotebookTargetDefaults>(row.default_target_json, {});
  const cellCount = Math.max(0, Number(row.cell_count) || 0);
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description ?? ""),
    scope: row.scope as NotebookScope,
    scopeId: row.scope_id ?? null,
    scopeRunIds: normalizeStringArray(row.scope_run_ids),
    scopeCampaignIds: normalizeStringArray(row.scope_campaign_ids),
    defaultTarget,
    revision: Math.max(1, Number(row.revision) || 1),
    htmlTrusted: Boolean(row.html_trusted),
    workspaceVolume: String(row.workspace_volume),
    cellCount,
    createdBy: row.created_by ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapSessionRow(row: SessionRow): KernelSessionRecord {
  return {
    sessionId: String(row.session_id),
    notebookId: row.notebook_id ?? null,
    machineId: String(row.machine_id),
    runnerBootId: row.runner_boot_id ?? null,
    deviceIds: normalizeStringArray(row.device_ids) ?? [],
    milliShare: Number(row.milli_share) || 0,
    wallId: row.wall_id ?? null,
    image: row.image ?? null,
    networkMode: row.network_mode === "egress" ? "egress" : "offline",
    attachRunId: row.attach_run_id ?? null,
    attachCommitRef: row.attach_commit_ref ?? null,
    mounts: parseJsonValue<CampaignRuntimeMount[]>(row.mounts_json, []),
    clientKind: String(row.client_kind || "web"),
    state: (row.state as KernelSessionState) || "stopped",
    idleTimeoutSec: Number(row.idle_timeout_sec) || 1800,
    startedBy: row.started_by ?? null,
    startedAt: toIso(row.started_at),
    lastActivityAt: toIso(row.last_activity_at),
    stoppedAt: toIsoNullable(row.stopped_at),
    stopReason: row.stop_reason ?? null,
  };
}

export type NotebooksStore = Readonly<{
  init(): Promise<void>;
  list(grant: PolicyGrant, filter?: ListNotebooksFilter): Promise<NotebookSummary[]>;
  get(grant: PolicyGrant, notebookId: string): Promise<NotebookRecord>;
  getRawSummaryUnscoped(notebookId: string): Promise<NotebookSummary | null>;
  create(
    grant: PolicyGrant,
    principalId: string,
    input: CreateNotebookInput,
  ): Promise<NotebookRecord>;
  importNotebook(
    grant: PolicyGrant,
    principalId: string,
    input: ImportNotebookInput,
  ): Promise<NotebookRecord>;
  save(grant: PolicyGrant, principalId: string, input: SaveNotebookInput): Promise<NotebookRecord>;
  updateCellOutputs(
    notebookId: string,
    cellId: string,
    executionCount: number | null,
    outputs: readonly NbOutput[],
    savedBy: string,
  ): Promise<NotebookRecord | null>;
  delete(
    grant: PolicyGrant,
    notebookId: string,
  ): Promise<{ deleted: true; notebookId: string; workspaceVolume: string; machineId?: string }>;
  getBlob(grant: PolicyGrant, sha256: string): Promise<OutputBlobRecord>;
  listRevisions(notebookId: string): Promise<readonly { revision: number; savedAt: string }[]>;
  insertSession(session: KernelSessionRecord): Promise<void>;
  updateSession(
    sessionId: string,
    patch: Partial<{
      runnerBootId: string | null;
      wallId: string | null;
      image: string | null;
      state: KernelSessionState;
      lastActivityAt: string;
      stoppedAt: string | null;
      stopReason: string | null;
    }>,
  ): Promise<void>;
  getSession(sessionId: string): Promise<KernelSessionRecord | null>;
  listSessions(
    filter?: Readonly<{
      notebookId?: string;
      machineId?: string;
      state?: KernelSessionState;
      activeOnly?: boolean;
    }>,
  ): Promise<KernelSessionRecord[]>;
  markMachineSessionsDisconnected(
    machineId: string,
    reason: string,
    nowIso: string,
  ): Promise<KernelSessionRecord[]>;
  getUserSettings(principalId: string, pluginId: string): Promise<Record<string, unknown> | null>;
  listUserSettings(principalId: string): Promise<ReadonlyMap<string, Record<string, unknown>>>;
  putUserSettings(
    principalId: string,
    pluginId: string,
    settings: Record<string, unknown>,
  ): Promise<void>;
}>;

export function createNotebooksStore(sql: PluginSql, now: () => number = Date.now): NotebooksStore {
  async function init(): Promise<void> {
    await runTx(sql, async (tx) => {
      for (const migrationSql of [INIT_SQL, CELL_COUNT_SQL]) {
        for (const stmt of migrationSql
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)) {
          await qSql(tx, stmt);
        }
      }
    });
  }

  async function loadBlobsMap(
    tx: PluginSql,
    hashes: readonly string[],
  ): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    if (hashes.length === 0) return out;
    const rows = await qSql<BlobRow>(
      tx,
      "SELECT sha256, mime, byte_size, data FROM output_blobs WHERE sha256 = ANY($1::text[])",
      [hashes],
    );
    for (const row of rows) {
      out.set(String(row.sha256), toBuffer(row.data));
    }
    return out;
  }

  async function hydrateRow(tx: PluginSql, row: NotebookRow): Promise<NotebookRecord> {
    const summary = mapSummary(row);
    const storedDoc = normalizeNbformatDocument(parseJsonValue<unknown>(row.doc_json, {}));
    const doc = await hydrateOutputBlobs(storedDoc, (hashes) => loadBlobsMap(tx, hashes));
    return { ...summary, doc };
  }

  async function gcOrphanBlobs(tx: PluginSql): Promise<void> {
    const nbRows = await qSql<{ doc_json: unknown }>(tx, "SELECT doc_json FROM notebooks");
    const revRows = await qSql<{ doc_json: unknown }>(
      tx,
      "SELECT doc_json FROM notebook_revisions",
    );
    const keep = new Set<string>();
    for (const r of nbRows) {
      for (const h of collectReferencedBlobHashes(parseJsonValue(r.doc_json, {}))) keep.add(h);
    }
    for (const r of revRows) {
      for (const h of collectReferencedBlobHashes(parseJsonValue(r.doc_json, {}))) keep.add(h);
    }
    const blobRows = await qSql<{ sha256: string }>(tx, "SELECT sha256 FROM output_blobs");
    const orphanHashes = blobRows.map((r) => String(r.sha256)).filter((h) => !keep.has(h));
    if (orphanHashes.length > 0) {
      await qSql(tx, "DELETE FROM output_blobs WHERE sha256 = ANY($1::text[])", [orphanHashes]);
    }
  }

  async function list(
    grant: PolicyGrant,
    filter?: ListNotebooksFilter,
  ): Promise<NotebookSummary[]> {
    assertFilterInScope(grant, filter);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.scope) {
      params.push(filter.scope);
      clauses.push(`scope = $${params.length}`);
    }
    if (filter?.scopeId) {
      params.push(filter.scopeId);
      clauses.push(`scope_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      typeof filter?.limit === "number" && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(200, Math.floor(filter.limit)))
        : undefined;
    const offset =
      typeof filter?.offset === "number" && Number.isFinite(filter.offset)
        ? Math.max(0, Math.floor(filter.offset))
        : 0;
    const canPushPaginationToSql = !isGrantScoped(grant) && !filter?.runId && !filter?.machineId;
    let sqlPagination = "";
    if (canPushPaginationToSql) {
      if (limit !== undefined) {
        params.push(limit);
        sqlPagination += ` LIMIT $${params.length}`;
      }
      if (offset > 0) {
        params.push(offset);
        sqlPagination += ` OFFSET $${params.length}`;
      }
    }
    const rows = await qSql<NotebookSummaryRow>(
      sql,
      `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
              default_target_json, cell_count, revision, html_trusted, workspace_volume,
              created_by, created_at, updated_at
         FROM notebooks
         ${where}
        ORDER BY updated_at DESC, id ASC${sqlPagination}`,
      params,
    );
    const visible: NotebookSummary[] = [];
    for (const row of rows) {
      if (!canGrantAccessNotebookRow(grant, row)) continue;
      const summary = mapSummary(row);
      if (filter?.runId) {
        const matchesRun =
          (summary.scope === "run" && summary.scopeId === filter.runId) ||
          summary.scopeRunIds?.includes(filter.runId) ||
          summary.defaultTarget.attachRun?.runId === filter.runId;
        if (!matchesRun) continue;
      }
      if (filter?.machineId && summary.defaultTarget.machineId !== filter.machineId) {
        continue;
      }
      visible.push(summary);
    }
    if (!canPushPaginationToSql && (limit !== undefined || offset > 0)) {
      return limit !== undefined ? visible.slice(offset, offset + limit) : visible.slice(offset);
    }
    return visible;
  }

  async function get(grant: PolicyGrant, notebookId: string): Promise<NotebookRecord> {
    const rows = await qSql<NotebookRow>(
      sql,
      `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
              default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
              created_by, created_at, updated_at
         FROM notebooks
        WHERE id = $1`,
      [notebookId],
    );
    const row = rows[0];
    if (!row) {
      throw new ThermiteError("NOT_FOUND", `Notebook "${notebookId}" not found.`);
    }
    if (!canGrantAccessNotebookRow(grant, row)) {
      throw new ThermiteError("FORBIDDEN", `Notebook "${notebookId}" is outside caller scope.`);
    }
    return hydrateRow(sql, row);
  }

  async function getRawSummaryUnscoped(notebookId: string): Promise<NotebookSummary | null> {
    const rows = await qSql<NotebookSummaryRow>(
      sql,
      `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
              default_target_json, cell_count, revision, html_trusted, workspace_volume,
              created_by, created_at, updated_at
         FROM notebooks
        WHERE id = $1`,
      [notebookId],
    );
    return rows[0] ? mapSummary(rows[0]) : null;
  }

  async function insertNewNotebook(
    grant: PolicyGrant,
    principalId: string,
    opts: Readonly<{
      id?: string;
      title: string;
      description?: string;
      scope?: NotebookScope;
      scopeId?: string | null;
      scopeRunIds?: readonly string[] | null;
      scopeCampaignIds?: readonly string[] | null;
      defaultTarget?: NotebookTargetDefaults;
      normalizedDoc: NbformatDocument;
    }>,
  ): Promise<NotebookRecord> {
    const title = opts.title.trim();
    if (!title || title.length > 200) {
      throw new ThermiteError("VALIDATION_ERROR", "Notebook title must be 1..200 characters.");
    }
    const id = opts.id?.trim() || generateNotebookId();
    if (!NOTEBOOK_ID_RE.test(id)) {
      throw new ThermiteError("VALIDATION_ERROR", `Invalid notebook id "${id}".`);
    }
    const defaultTarget = opts.defaultTarget ?? {};
    const scopeFields = normalizeScopeFields({
      scope: opts.scope,
      scopeId: opts.scopeId,
      scopeRunIds: opts.scopeRunIds,
      scopeCampaignIds: opts.scopeCampaignIds,
      attachRunId: defaultTarget.attachRun?.runId ?? null,
    });
    assertWriteTargetInScope(grant, scopeFields);

    const { storedDoc, blobs } = extractOutputBlobs(opts.normalizedDoc);
    const workspaceVolume = workspaceVolumeForNotebook(id);
    const nowIso = new Date(now()).toISOString();

    return runTx(sql, async (tx) => {
      const existing = await qSql<{ id: string }>(tx, "SELECT id FROM notebooks WHERE id = $1", [
        id,
      ]);
      if (existing.length > 0) {
        throw new ThermiteError("CONFLICT", `Notebook "${id}" already exists.`);
      }
      for (const blob of blobs) {
        await qSql(
          tx,
          `INSERT INTO output_blobs (sha256, mime, byte_size, data, created_at)
           VALUES ($1, $2, $3, $4, $5::timestamptz)
           ON CONFLICT (sha256) DO NOTHING`,
          [blob.sha256, blob.mime, blob.byteSize, blob.data, nowIso],
        );
      }
      const cellCount = Array.isArray(storedDoc.cells) ? storedDoc.cells.length : 0;
      const inserted = await qSql<NotebookRow>(
        tx,
        `INSERT INTO notebooks (
          id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
          default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
          created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6::text[], $7::text[],
          $8::jsonb, $9::jsonb, $13, 1, FALSE, $10,
          $11, $12::timestamptz, $12::timestamptz
        )
        RETURNING id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                  default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                  created_by, created_at, updated_at`,
        [
          id,
          title,
          opts.description?.trim() ?? "",
          scopeFields.scope,
          scopeFields.scopeId,
          scopeFields.scopeRunIds,
          scopeFields.scopeCampaignIds,
          JSON.stringify(defaultTarget),
          JSON.stringify(storedDoc),
          workspaceVolume,
          principalId,
          nowIso,
          cellCount,
        ],
      );
      await qSql(
        tx,
        `INSERT INTO notebook_revisions (notebook_id, revision, doc_json, saved_by, saved_at)
         VALUES ($1, 1, $2::jsonb, $3, $4::timestamptz)`,
        [id, JSON.stringify(storedDoc), principalId, nowIso],
      );
      const row = inserted[0];
      if (!row) throw new ThermiteError("INTERNAL", "Failed to create notebook.");
      return hydrateRow(tx, row);
    });
  }

  async function create(
    grant: PolicyGrant,
    principalId: string,
    input: CreateNotebookInput,
  ): Promise<NotebookRecord> {
    const normalizedDoc =
      input.doc !== undefined
        ? normalizeNbformatDocument(input.doc, { stripTrust: true })
        : buildStarterNotebook(input.template ?? "blank", {
            title: input.title,
            runId: input.defaultTarget?.attachRun?.runId,
            commitRef: input.defaultTarget?.attachRun?.commitRef,
            machineId: input.defaultTarget?.machineId,
          });
    return insertNewNotebook(grant, principalId, {
      id: input.id,
      title: input.title,
      description: input.description,
      scope: input.scope,
      scopeId: input.scopeId,
      scopeRunIds: input.scopeRunIds,
      scopeCampaignIds: input.scopeCampaignIds,
      defaultTarget: input.defaultTarget,
      normalizedDoc,
    });
  }

  async function importNotebook(
    grant: PolicyGrant,
    principalId: string,
    input: ImportNotebookInput,
  ): Promise<NotebookRecord> {
    const normalizedDoc = normalizeNbformatDocument(input.ipynb, { stripTrust: true });
    return insertNewNotebook(grant, principalId, {
      id: input.id,
      title: input.title,
      description: input.description,
      scope: input.scope,
      scopeId: input.scopeId,
      scopeRunIds: input.scopeRunIds,
      scopeCampaignIds: input.scopeCampaignIds,
      defaultTarget: input.defaultTarget,
      normalizedDoc,
    });
  }

  async function save(
    grant: PolicyGrant,
    principalId: string,
    input: SaveNotebookInput,
  ): Promise<NotebookRecord> {
    const nowIso = new Date(now()).toISOString();
    return runTx(sql, async (tx) => {
      const existingRows = await qSql<NotebookRow>(
        tx,
        `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                created_by, created_at, updated_at
           FROM notebooks
          WHERE id = $1`,
        [input.notebookId],
      );
      const current = existingRows[0];
      if (!current) {
        throw new ThermiteError("NOT_FOUND", `Notebook "${input.notebookId}" not found.`);
      }
      if (!canGrantAccessNotebookRow(grant, current)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Notebook "${input.notebookId}" is outside caller scope.`,
        );
      }
      const currentRevision = Math.max(1, Number(current.revision) || 1);
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        throw new ThermiteError(
          "CONFLICT",
          `Notebook "${input.notebookId}" revision conflict (expected ${input.expectedRevision}, actual ${currentRevision}).`,
          {
            notebookId: input.notebookId,
            expectedRevision: input.expectedRevision,
            actualRevision: currentRevision,
          },
        );
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : String(current.title);
      if (!nextTitle || nextTitle.length > 200) {
        throw new ThermiteError("VALIDATION_ERROR", "Notebook title must be 1..200 characters.");
      }
      const nextDescription =
        input.description !== undefined ? input.description.trim() : String(current.description);
      const currentTarget = parseJsonValue<NotebookTargetDefaults>(current.default_target_json, {});
      const nextTarget = input.defaultTarget !== undefined ? input.defaultTarget : currentTarget;

      const scopeChanged =
        input.scope !== undefined ||
        input.scopeId !== undefined ||
        input.scopeRunIds !== undefined ||
        input.scopeCampaignIds !== undefined;
      const nextScopeFields = scopeChanged
        ? normalizeScopeFields({
            scope: input.scope ?? (current.scope as NotebookScope),
            scopeId: input.scopeId !== undefined ? input.scopeId : current.scope_id,
            scopeRunIds:
              input.scopeRunIds !== undefined
                ? input.scopeRunIds
                : normalizeStringArray(current.scope_run_ids),
            scopeCampaignIds:
              input.scopeCampaignIds !== undefined
                ? input.scopeCampaignIds
                : normalizeStringArray(current.scope_campaign_ids),
            attachRunId: nextTarget.attachRun?.runId ?? null,
          })
        : {
            scope: current.scope as NotebookScope,
            scopeId: current.scope_id,
            scopeRunIds: normalizeStringArray(current.scope_run_ids),
            scopeCampaignIds: normalizeStringArray(current.scope_campaign_ids),
          };
      assertWriteTargetInScope(grant, nextScopeFields);

      let storedDoc: NbformatDocument;
      let blobsToInsert: ReturnType<typeof extractOutputBlobs>["blobs"] = [];
      if (input.doc !== undefined) {
        const normalized = normalizeNbformatDocument(input.doc);
        const extracted = extractOutputBlobs(normalized);
        storedDoc = extracted.storedDoc;
        blobsToInsert = extracted.blobs;
      } else {
        storedDoc = normalizeNbformatDocument(parseJsonValue<unknown>(current.doc_json, {}));
      }

      const nextRevision = currentRevision + 1;
      const nextTrusted =
        input.trustHtml !== undefined ? Boolean(input.trustHtml) : Boolean(current.html_trusted);

      for (const blob of blobsToInsert) {
        await qSql(
          tx,
          `INSERT INTO output_blobs (sha256, mime, byte_size, data, created_at)
           VALUES ($1, $2, $3, $4, $5::timestamptz)
           ON CONFLICT (sha256) DO NOTHING`,
          [blob.sha256, blob.mime, blob.byteSize, blob.data, nowIso],
        );
      }

      const nextCellCount = Array.isArray(storedDoc.cells) ? storedDoc.cells.length : 0;
      const updatedRows = await qSql<NotebookRow>(
        tx,
        `UPDATE notebooks
            SET title = $2,
                description = $3,
                scope = $4,
                scope_id = $5,
                scope_run_ids = $6::text[],
                scope_campaign_ids = $7::text[],
                default_target_json = $8::jsonb,
                doc_json = $9::jsonb,
                cell_count = $14,
                revision = $10,
                html_trusted = $11,
                updated_at = $12::timestamptz
          WHERE id = $1 AND revision = $13
        RETURNING id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                  default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                  created_by, created_at, updated_at`,
        [
          input.notebookId,
          nextTitle,
          nextDescription,
          nextScopeFields.scope,
          nextScopeFields.scopeId,
          nextScopeFields.scopeRunIds,
          nextScopeFields.scopeCampaignIds,
          JSON.stringify(nextTarget),
          JSON.stringify(storedDoc),
          nextRevision,
          nextTrusted,
          nowIso,
          currentRevision,
          nextCellCount,
        ],
      );
      const updated = updatedRows[0];
      if (!updated) {
        throw new ThermiteError(
          "CONFLICT",
          `Notebook "${input.notebookId}" was modified concurrently.`,
        );
      }

      await qSql(
        tx,
        `INSERT INTO notebook_revisions (notebook_id, revision, doc_json, saved_by, saved_at)
         VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz)`,
        [input.notebookId, nextRevision, JSON.stringify(storedDoc), principalId, nowIso],
      );

      // Retain at most the latest 25 revisions per notebook.
      await qSql(
        tx,
        `DELETE FROM notebook_revisions
          WHERE notebook_id = $1
            AND revision NOT IN (
              SELECT revision
                FROM notebook_revisions
               WHERE notebook_id = $1
               ORDER BY revision DESC
               LIMIT $2
            )`,
        [input.notebookId, MAX_REVISIONS_PER_NOTEBOOK],
      );

      await gcOrphanBlobs(tx);
      return hydrateRow(tx, updated);
    });
  }

  async function updateCellOutputs(
    notebookId: string,
    cellId: string,
    executionCount: number | null,
    outputs: readonly NbOutput[],
    savedBy: string,
  ): Promise<NotebookRecord | null> {
    const nowIso = new Date(now()).toISOString();
    return runTx(sql, async (tx) => {
      const rows = await qSql<NotebookRow>(
        tx,
        `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                created_by, created_at, updated_at
           FROM notebooks
          WHERE id = $1`,
        [notebookId],
      );
      const row = rows[0];
      if (!row) return null;
      const hydrated = await hydrateRow(tx, row);
      let found = false;
      const nextCells = hydrated.doc.cells.map((cell) => {
        if (cell.id !== cellId || cell.cell_type !== "code") return cell;
        found = true;
        return {
          ...cell,
          execution_count: executionCount,
          outputs: [...outputs],
        };
      });
      if (!found) return hydrated;

      const normalized = normalizeNbformatDocument({
        ...hydrated.doc,
        cells: nextCells,
      });
      const { storedDoc, blobs } = extractOutputBlobs(normalized);
      const nextRevision = hydrated.revision + 1;

      for (const blob of blobs) {
        await qSql(
          tx,
          `INSERT INTO output_blobs (sha256, mime, byte_size, data, created_at)
           VALUES ($1, $2, $3, $4, $5::timestamptz)
           ON CONFLICT (sha256) DO NOTHING`,
          [blob.sha256, blob.mime, blob.byteSize, blob.data, nowIso],
        );
      }

      const nextCellCount = Array.isArray(storedDoc.cells) ? storedDoc.cells.length : 0;
      const updatedRows = await qSql<NotebookRow>(
        tx,
        `UPDATE notebooks
            SET doc_json = $2::jsonb,
                cell_count = $5,
                revision = $3,
                updated_at = $4::timestamptz
          WHERE id = $1
        RETURNING id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                  default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                  created_by, created_at, updated_at`,
        [notebookId, JSON.stringify(storedDoc), nextRevision, nowIso, nextCellCount],
      );
      await qSql(
        tx,
        `INSERT INTO notebook_revisions (notebook_id, revision, doc_json, saved_by, saved_at)
         VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz)`,
        [notebookId, nextRevision, JSON.stringify(storedDoc), savedBy, nowIso],
      );
      await qSql(
        tx,
        `DELETE FROM notebook_revisions
          WHERE notebook_id = $1
            AND revision NOT IN (
              SELECT revision
                FROM notebook_revisions
               WHERE notebook_id = $1
               ORDER BY revision DESC
               LIMIT $2
            )`,
        [notebookId, MAX_REVISIONS_PER_NOTEBOOK],
      );
      await gcOrphanBlobs(tx);
      const updated = updatedRows[0];
      return updated ? hydrateRow(tx, updated) : null;
    });
  }

  async function remove(
    grant: PolicyGrant,
    notebookId: string,
  ): Promise<{ deleted: true; notebookId: string; workspaceVolume: string; machineId?: string }> {
    return runTx(sql, async (tx) => {
      const rows = await qSql<NotebookSummaryRow>(
        tx,
        `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                default_target_json, cell_count, revision, html_trusted, workspace_volume,
                created_by, created_at, updated_at
           FROM notebooks
          WHERE id = $1`,
        [notebookId],
      );
      const row = rows[0];
      if (!row) {
        throw new ThermiteError("NOT_FOUND", `Notebook "${notebookId}" not found.`);
      }
      if (!canGrantAccessNotebookRow(grant, row)) {
        throw new ThermiteError("FORBIDDEN", `Notebook "${notebookId}" is outside caller scope.`);
      }
      const target = parseJsonValue<NotebookTargetDefaults>(row.default_target_json, {});
      await qSql(tx, "DELETE FROM notebooks WHERE id = $1", [notebookId]);
      await gcOrphanBlobs(tx);
      return {
        deleted: true,
        notebookId,
        workspaceVolume: String(row.workspace_volume),
        ...(target.machineId ? { machineId: target.machineId } : {}),
      };
    });
  }

  async function getBlob(grant: PolicyGrant, sha256: string): Promise<OutputBlobRecord> {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new ThermiteError("VALIDATION_ERROR", "Invalid blob SHA-256 digest.");
    }
    const rows = await qSql<BlobRow>(
      sql,
      "SELECT sha256, mime, byte_size, data FROM output_blobs WHERE sha256 = $1",
      [sha256],
    );
    const blob = rows[0];
    if (!blob) {
      throw new ThermiteError("NOT_FOUND", `Output blob "${sha256}" not found.`);
    }

    if (isGrantScoped(grant)) {
      const nbRows = await qSql<NotebookRow>(
        sql,
        `SELECT id, title, description, scope, scope_id, scope_run_ids, scope_campaign_ids,
                default_target_json, doc_json, cell_count, revision, html_trusted, workspace_volume,
                created_by, created_at, updated_at
           FROM notebooks`,
      );
      let allowed = false;
      for (const nb of nbRows) {
        if (!canGrantAccessNotebookRow(grant, nb)) continue;
        const hashes = collectReferencedBlobHashes(parseJsonValue(nb.doc_json, {}));
        if (hashes.has(sha256)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        throw new ThermiteError("FORBIDDEN", "Blob is outside caller scope.");
      }
    }

    return {
      sha256: String(blob.sha256),
      mime: String(blob.mime),
      byteSize: Number(blob.byte_size) || 0,
      data: toBuffer(blob.data),
    };
  }

  async function listRevisions(
    notebookId: string,
  ): Promise<readonly { revision: number; savedAt: string }[]> {
    const rows = await qSql<{ revision: number | string; saved_at: string | Date }>(
      sql,
      `SELECT revision, saved_at
         FROM notebook_revisions
        WHERE notebook_id = $1
        ORDER BY revision DESC`,
      [notebookId],
    );
    return rows.map((r) => ({
      revision: Number(r.revision),
      savedAt: toIso(r.saved_at),
    }));
  }

  async function insertSession(session: KernelSessionRecord): Promise<void> {
    await qSql(
      sql,
      `INSERT INTO kernel_sessions (
        session_id, notebook_id, machine_id, runner_boot_id, device_ids, milli_share,
        wall_id, image, network_mode, attach_run_id, attach_commit_ref, mounts_json,
        client_kind, state, idle_timeout_sec, started_by, started_at, last_activity_at,
        stopped_at, stop_reason
      ) VALUES (
        $1, $2, $3, $4, $5::text[], $6,
        $7, $8, $9, $10, $11, $12::jsonb,
        $13, $14, $15, $16, $17::timestamptz, $18::timestamptz,
        $19::timestamptz, $20
      )`,
      [
        session.sessionId,
        session.notebookId,
        session.machineId,
        session.runnerBootId,
        [...session.deviceIds],
        session.milliShare,
        session.wallId,
        session.image,
        session.networkMode,
        session.attachRunId,
        session.attachCommitRef,
        JSON.stringify(session.mounts),
        session.clientKind,
        session.state,
        session.idleTimeoutSec,
        session.startedBy,
        session.startedAt,
        session.lastActivityAt,
        session.stoppedAt,
        session.stopReason,
      ],
    );
  }

  async function updateSession(
    sessionId: string,
    patch: Partial<{
      runnerBootId: string | null;
      wallId: string | null;
      image: string | null;
      state: KernelSessionState;
      lastActivityAt: string;
      stoppedAt: string | null;
      stopReason: string | null;
    }>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [sessionId];
    const push = (col: string, val: unknown, cast = "") => {
      params.push(val);
      sets.push(`${col} = $${params.length}${cast}`);
    };
    if (patch.runnerBootId !== undefined) push("runner_boot_id", patch.runnerBootId);
    if (patch.wallId !== undefined) push("wall_id", patch.wallId);
    if (patch.image !== undefined) push("image", patch.image);
    if (patch.state !== undefined) push("state", patch.state);
    if (patch.lastActivityAt !== undefined)
      push("last_activity_at", patch.lastActivityAt, "::timestamptz");
    if (patch.stoppedAt !== undefined) push("stopped_at", patch.stoppedAt, "::timestamptz");
    if (patch.stopReason !== undefined) push("stop_reason", patch.stopReason);
    if (sets.length === 0) return;
    await qSql(sql, `UPDATE kernel_sessions SET ${sets.join(", ")} WHERE session_id = $1`, params);
  }

  async function getSession(sessionId: string): Promise<KernelSessionRecord | null> {
    const rows = await qSql<SessionRow>(
      sql,
      `SELECT session_id, notebook_id, machine_id, runner_boot_id, device_ids, milli_share,
              wall_id, image, network_mode, attach_run_id, attach_commit_ref, mounts_json,
              client_kind, state, idle_timeout_sec, started_by, started_at, last_activity_at,
              stopped_at, stop_reason
         FROM kernel_sessions
        WHERE session_id = $1`,
      [sessionId],
    );
    return rows[0] ? mapSessionRow(rows[0]) : null;
  }

  async function listSessions(
    filter?: Readonly<{
      notebookId?: string;
      machineId?: string;
      state?: KernelSessionState;
      activeOnly?: boolean;
    }>,
  ): Promise<KernelSessionRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.notebookId) {
      params.push(filter.notebookId);
      clauses.push(`notebook_id = $${params.length}`);
    }
    if (filter?.machineId) {
      params.push(filter.machineId);
      clauses.push(`machine_id = $${params.length}`);
    }
    if (filter?.state) {
      params.push(filter.state);
      clauses.push(`state = $${params.length}`);
    }
    if (filter?.activeOnly) {
      clauses.push(`state NOT IN ('stopped', 'disconnected')`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await qSql<SessionRow>(
      sql,
      `SELECT session_id, notebook_id, machine_id, runner_boot_id, device_ids, milli_share,
              wall_id, image, network_mode, attach_run_id, attach_commit_ref, mounts_json,
              client_kind, state, idle_timeout_sec, started_by, started_at, last_activity_at,
              stopped_at, stop_reason
         FROM kernel_sessions
         ${where}
        ORDER BY started_at DESC, session_id ASC`,
      params,
    );
    return rows.map(mapSessionRow);
  }

  async function markMachineSessionsDisconnected(
    machineId: string,
    reason: string,
    nowIso: string,
  ): Promise<KernelSessionRecord[]> {
    const rows = await qSql<SessionRow>(
      sql,
      `UPDATE kernel_sessions
          SET state = 'disconnected',
              stopped_at = $3::timestamptz,
              stop_reason = $2
        WHERE machine_id = $1
          AND state NOT IN ('stopped', 'disconnected')
      RETURNING session_id, notebook_id, machine_id, runner_boot_id, device_ids, milli_share,
                wall_id, image, network_mode, attach_run_id, attach_commit_ref, mounts_json,
                client_kind, state, idle_timeout_sec, started_by, started_at, last_activity_at,
                stopped_at, stop_reason`,
      [machineId, reason, nowIso],
    );
    return rows.map(mapSessionRow);
  }

  async function getUserSettings(
    principalId: string,
    pluginId: string,
  ): Promise<Record<string, unknown> | null> {
    const rows = await qSql<UserSettingRow>(
      sql,
      `SELECT principal_id, plugin_id, settings_json, updated_at
         FROM user_settings
        WHERE principal_id = $1 AND plugin_id = $2`,
      [principalId, pluginId],
    );
    const row = rows[0];
    return row ? parseJsonValue<Record<string, unknown>>(row.settings_json, {}) : null;
  }

  async function listUserSettings(
    principalId: string,
  ): Promise<ReadonlyMap<string, Record<string, unknown>>> {
    const rows = await qSql<UserSettingRow>(
      sql,
      `SELECT principal_id, plugin_id, settings_json, updated_at
         FROM user_settings
        WHERE principal_id = $1`,
      [principalId],
    );
    const out = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      out.set(String(r.plugin_id), parseJsonValue<Record<string, unknown>>(r.settings_json, {}));
    }
    return out;
  }

  async function putUserSettings(
    principalId: string,
    pluginId: string,
    settings: Record<string, unknown>,
  ): Promise<void> {
    const nowIso = new Date(now()).toISOString();
    await qSql(
      sql,
      `INSERT INTO user_settings (principal_id, plugin_id, settings_json, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::timestamptz)
       ON CONFLICT (principal_id, plugin_id) DO UPDATE SET
         settings_json = EXCLUDED.settings_json,
         updated_at = EXCLUDED.updated_at`,
      [principalId, pluginId, JSON.stringify(settings), nowIso],
    );
  }

  return {
    init,
    list,
    get,
    getRawSummaryUnscoped,
    create,
    importNotebook,
    save,
    updateCellOutputs,
    delete: remove,
    getBlob,
    listRevisions,
    insertSession,
    updateSession,
    getSession,
    listSessions,
    markMachineSessionsDisconnected,
    getUserSettings,
    listUserSettings,
    putUserSettings,
  };
}
