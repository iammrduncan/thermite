import { randomBytes } from "node:crypto";
import {
  type CampaignDraftDetail,
  CampaignDraftDetailSchema,
  type CampaignDraftEntry,
  type CampaignDraftSaveInputSchema,
  type CampaignDraftStatus,
  type CampaignDraftSummary,
  CampaignDraftSummarySchema,
  type DoorAuth,
  isOwnerSessionAuth,
  MAX_CAMPAIGN_DRAFT_YAML_BYTES,
  MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL,
} from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import { validateSafeRepoUrl } from "@thermite/core/git";
import type { RunMode } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import type { z } from "zod";

const MAX_DRAFT_JSON_BYTES = 256 * 1024;
const LAUNCHED_DRAFT_PRUNE_DAYS = 30;
const DAY_MS = 86_400_000;
const EMBEDDED_URL_CREDS_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const FORBIDDEN_SECRET_KEYS = new Set([
  "apiKey",
  "api_key",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "serviceAccount",
  "service_account",
  "privateKey",
  "private_key",
  "pat",
  "gitToken",
  "git_token",
  "sshKey",
  "ssh_key",
  "sshPrivateKey",
  "ssh_private_key",
  "passphrase",
  "password",
  "clientSecret",
  "client_secret",
]);

type DraftSummaryRow = {
  draft_id: string;
  owner_principal_id: string;
  name: string;
  mode: string;
  entry: string;
  template_id: string | null;
  blank_mode: string | null;
  repo_url: string | null;
  device: string | null;
  guided_session_id: string | null;
  guided_scope_id: string | null;
  dry_run_valid: boolean | null;
  summary_note: string | null;
  status: string;
  launched_run_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type DraftDetailRow = DraftSummaryRow & {
  git_credential_id: string | null;
  yaml: string;
  structured_state: unknown;
  last_dry_run: unknown;
  launched_campaign_id: string | null;
};

export type CampaignDraftSaveParsed = Omit<
  z.output<typeof CampaignDraftSaveInputSchema>,
  "mode" | "entry" | "yaml"
> & {
  readonly mode?: z.output<typeof CampaignDraftSaveInputSchema>["mode"];
  readonly entry?: z.output<typeof CampaignDraftSaveInputSchema>["entry"];
  readonly yaml?: string;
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

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  let val: unknown = raw;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return null;
    }
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function normalizeMode(raw: string | null | undefined): RunMode {
  if (raw === "goal" || raw === "research") return raw;
  return "hill_climb";
}

function normalizeEntry(raw: string | null | undefined): CampaignDraftEntry {
  if (raw === "guided" || raw === "template_guided") return raw;
  return "manual";
}

function normalizeStatus(raw: string | null | undefined): CampaignDraftStatus {
  return raw === "launched" ? "launched" : "draft";
}

function trimNullableStr(v: string | null | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function assertNoDraftSecrets(val: unknown, pathLabel: string, depth = 0): void {
  if (depth > 10) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Draft payload "${pathLabel}" exceeds maximum nesting depth of 10.`,
    );
  }
  if (val === null || val === undefined) return;
  if (typeof val === "string") {
    if (EMBEDDED_URL_CREDS_RE.test(val)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Embedded URL credentials are not allowed in "${pathLabel}". Use a saved gitCredentialId instead.`,
      );
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      assertNoDraftSecrets(val[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const nextPath = `${pathLabel}.${k}`;
      if (FORBIDDEN_SECRET_KEYS.has(k)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Secret key "${nextPath}" cannot be persisted in a campaign draft.`,
        );
      }
      assertNoDraftSecrets(v, nextPath, depth + 1);
    }
  }
}

function mapSummaryRow(row: DraftSummaryRow): CampaignDraftSummary {
  return CampaignDraftSummarySchema.parse({
    draftId: String(row.draft_id),
    name: String(row.name ?? ""),
    mode: normalizeMode(row.mode),
    entry: normalizeEntry(row.entry),
    templateId: row.template_id ?? null,
    blankMode:
      row.blank_mode === "hill_climb" || row.blank_mode === "goal" || row.blank_mode === "research"
        ? row.blank_mode
        : null,
    repoUrl: row.repo_url ?? null,
    device: row.device ?? null,
    guidedSessionId: row.guided_session_id ?? null,
    guidedScopeId: row.guided_scope_id ?? null,
    dryRunValid: typeof row.dry_run_valid === "boolean" ? row.dry_run_valid : null,
    summaryNote: row.summary_note ?? null,
    status: normalizeStatus(row.status),
    launchedRunId: row.launched_run_id ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  });
}

function mapDetailRow(row: DraftDetailRow): CampaignDraftDetail {
  const structuredState = parseJsonRecord(row.structured_state);
  const lastDryRun = parseJsonRecord(row.last_dry_run);
  const derivedDryRunValid =
    typeof row.dry_run_valid === "boolean"
      ? row.dry_run_valid
      : typeof lastDryRun?.valid === "boolean"
        ? lastDryRun.valid
        : null;
  return CampaignDraftDetailSchema.parse({
    ...mapSummaryRow({ ...row, dry_run_valid: derivedDryRunValid }),
    yaml: String(row.yaml ?? ""),
    gitCredentialId: row.git_credential_id ?? null,
    structuredState: structuredState ?? {},
    lastDryRun,
  });
}

/**
 * Resolves the principal owner key for `thermite_campaign_drafts`:
 * interactive owner browser / loopback sessions share `"owner"` across sessions/devices,
 * in-process copilot calls (e.g. Thermy) inherit their caller's `delegatedOwnerPrincipalId`
 * so saved drafts are visible to the human/token caller who requested them,
 * and Bearer PolicyGrant tokens stay strictly isolated by `actorPrincipalId`.
 */
export function resolveDraftOwnerPrincipalId(auth: DoorAuth, actorPrincipalId: string): string {
  if (isOwnerSessionAuth(auth)) return "owner";
  const delegated = auth.delegatedOwnerPrincipalId?.trim();
  if (delegated) return delegated;
  return actorPrincipalId;
}

const SUMMARY_COLS = `draft_id, owner_principal_id, name, mode, entry, template_id, blank_mode, repo_url, device, guided_session_id, guided_scope_id, dry_run_valid, summary_note, status, launched_run_id, created_at, updated_at`;
const DETAIL_COLS = `${SUMMARY_COLS}, git_credential_id, yaml, structured_state, last_dry_run, launched_campaign_id`;

export async function listCampaignDrafts(
  sql: PluginSql,
  opts: Readonly<{
    ownerPrincipalId: string;
    limit?: number;
    includeLaunched?: boolean;
  }>,
): Promise<CampaignDraftSummary[]> {
  const limit = Math.max(
    1,
    Math.min(
      Math.trunc(opts.limit ?? MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL),
      MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL,
    ),
  );
  const rows = opts.includeLaunched
    ? await qSql<DraftSummaryRow>(
        sql,
        `SELECT ${SUMMARY_COLS}
         FROM thermite_campaign_drafts
         WHERE owner_principal_id = $1
         ORDER BY updated_at DESC, draft_id DESC
         LIMIT $2`,
        [opts.ownerPrincipalId, limit],
      )
    : await qSql<DraftSummaryRow>(
        sql,
        `SELECT ${SUMMARY_COLS}
         FROM thermite_campaign_drafts
         WHERE owner_principal_id = $1 AND status = 'draft'
         ORDER BY updated_at DESC, draft_id DESC
         LIMIT $2`,
        [opts.ownerPrincipalId, limit],
      );
  return rows.map(mapSummaryRow);
}

export async function getCampaignDraft(
  sql: PluginSql,
  opts: Readonly<{ ownerPrincipalId: string; draftId: string }>,
): Promise<CampaignDraftDetail> {
  const rows = await qSql<DraftDetailRow>(
    sql,
    `SELECT ${DETAIL_COLS}
     FROM thermite_campaign_drafts
     WHERE draft_id = $1 AND owner_principal_id = $2`,
    [opts.draftId, opts.ownerPrincipalId],
  );
  const row = rows[0];
  if (!row) {
    throw new ThermiteError("NOT_FOUND", `Campaign draft "${opts.draftId}" not found.`);
  }
  return mapDetailRow(row);
}

export async function saveCampaignDraft(
  sql: PluginSql,
  opts: Readonly<{
    ownerPrincipalId: string;
    input: CampaignDraftSaveParsed;
    nowMs: number;
  }>,
): Promise<CampaignDraftDetail> {
  const { ownerPrincipalId, input, nowMs } = opts;
  if (input.yaml !== undefined) {
    if (Buffer.byteLength(input.yaml, "utf8") > MAX_CAMPAIGN_DRAFT_YAML_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Draft YAML exceeds maximum size of ${MAX_CAMPAIGN_DRAFT_YAML_BYTES} bytes (256 KiB).`,
      );
    }
    if (EMBEDDED_URL_CREDS_RE.test(input.yaml)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Embedded URL credentials are not allowed in campaign draft YAML. Use a saved gitCredentialId instead.",
      );
    }
  }

  const cleanRepoUrl = trimNullableStr(input.repoUrl);
  if (cleanRepoUrl) {
    const rc = validateSafeRepoUrl(cleanRepoUrl);
    if (!rc.ok) {
      throw new ThermiteError("VALIDATION_ERROR", rc.error);
    }
  }

  if (input.structuredState !== undefined && input.structuredState !== null) {
    assertNoDraftSecrets(input.structuredState, "structuredState");
    const serialized = JSON.stringify(input.structuredState);
    if (Buffer.byteLength(serialized, "utf8") > MAX_DRAFT_JSON_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `structuredState exceeds maximum size of ${MAX_DRAFT_JSON_BYTES} bytes.`,
      );
    }
  }
  if (input.lastDryRun !== undefined && input.lastDryRun !== null) {
    assertNoDraftSecrets(input.lastDryRun, "lastDryRun");
    const serialized = JSON.stringify(input.lastDryRun);
    if (Buffer.byteLength(serialized, "utf8") > MAX_DRAFT_JSON_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `lastDryRun exceeds maximum size of ${MAX_DRAFT_JSON_BYTES} bytes.`,
      );
    }
  }

  const cleanGitCredId = trimNullableStr(input.gitCredentialId);
  if (cleanGitCredId) {
    const credRows = await qSql<{ id: string }>(
      sql,
      `SELECT id FROM thermite_git_credentials WHERE id = $1`,
      [cleanGitCredId],
    );
    if (!credRows[0]) {
      throw new ThermiteError("NOT_FOUND", `Git credential "${cleanGitCredId}" not found.`);
    }
  }

  const draftId = input.draftId ?? `draft_${randomBytes(8).toString("hex")}`;
  const nowIso = new Date(nowMs).toISOString();

  return runTx(sql, async (tx) => {
    const existingRows = await qSql<DraftDetailRow>(
      tx,
      `SELECT ${DETAIL_COLS}
       FROM thermite_campaign_drafts
       WHERE draft_id = $1
       FOR UPDATE`,
      [draftId],
    );
    const existing = existingRows[0];

    if (existing) {
      if (existing.owner_principal_id !== ownerPrincipalId) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Campaign draft "${draftId}" belongs to another principal.`,
        );
      }
      if (existing.status === "launched") {
        throw new ThermiteError(
          "CONFLICT",
          `Campaign draft "${draftId}" has already been launched and cannot be overwritten.`,
        );
      }
      if (input.expectedUpdatedAt !== undefined) {
        const expectedMs = Date.parse(input.expectedUpdatedAt);
        const currentIso = toIso(existing.updated_at);
        const currentMs = Date.parse(currentIso);
        if (!Number.isFinite(expectedMs) || expectedMs !== currentMs) {
          throw new ThermiteError(
            "CONFLICT",
            "Campaign draft was modified elsewhere; reload the latest version before saving.",
            { currentUpdatedAt: currentIso },
          );
        }
      }
    } else {
      if (input.expectedUpdatedAt !== undefined) {
        throw new ThermiteError(
          "CONFLICT",
          `Campaign draft "${draftId}" was deleted or does not exist for optimistic update.`,
        );
      }
      const countRows = await qSql<{ cnt: number }>(
        tx,
        `SELECT COUNT(*)::int AS cnt
         FROM thermite_campaign_drafts
         WHERE owner_principal_id = $1 AND status = 'draft'`,
        [ownerPrincipalId],
      );
      const activeCount = Number(countRows[0]?.cnt ?? 0);
      if (activeCount >= MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Maximum of ${MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL} active campaign drafts per principal reached. Delete an existing draft before creating another.`,
        );
      }
    }

    const yaml = input.yaml ?? existing?.yaml ?? "";
    const name = input.name !== undefined ? input.name.trim() : (existing?.name ?? "");
    const mode =
      input.mode !== undefined
        ? normalizeMode(input.mode)
        : existing
          ? normalizeMode(existing.mode)
          : "hill_climb";
    const entry =
      input.entry !== undefined
        ? normalizeEntry(input.entry)
        : existing
          ? normalizeEntry(existing.entry)
          : "manual";
    const templateId =
      input.templateId !== undefined
        ? (trimNullableStr(input.templateId) ?? null)
        : (existing?.template_id ?? null);
    const blankMode =
      input.blankMode !== undefined ? (input.blankMode ?? null) : (existing?.blank_mode ?? null);
    const repoUrl = cleanRepoUrl !== undefined ? cleanRepoUrl : (existing?.repo_url ?? null);
    const structuredStateObj =
      input.structuredState !== undefined
        ? (input.structuredState ?? {})
        : (parseJsonRecord(existing?.structured_state) ?? {});
    const derivedDevice =
      typeof structuredStateObj.device === "string" && structuredStateObj.device.trim()
        ? structuredStateObj.device.trim()
        : null;
    const device =
      input.device !== undefined
        ? (trimNullableStr(input.device) ?? null)
        : (derivedDevice ?? existing?.device ?? null);
    const gitCredentialId =
      cleanGitCredId !== undefined ? cleanGitCredId : (existing?.git_credential_id ?? null);
    const guidedSessionId =
      input.guidedSessionId !== undefined
        ? (trimNullableStr(input.guidedSessionId) ?? null)
        : (existing?.guided_session_id ?? null);
    const guidedScopeId =
      input.guidedScopeId !== undefined
        ? (trimNullableStr(input.guidedScopeId) ?? null)
        : (existing?.guided_scope_id ?? null);
    const lastDryRunObj =
      input.lastDryRun !== undefined
        ? (input.lastDryRun ?? null)
        : parseJsonRecord(existing?.last_dry_run);
    const dryRunValid =
      input.dryRunValid !== undefined
        ? (input.dryRunValid ?? null)
        : typeof lastDryRunObj?.valid === "boolean"
          ? lastDryRunObj.valid
          : (existing?.dry_run_valid ?? null);
    const summaryNote =
      input.summaryNote !== undefined
        ? (trimNullableStr(input.summaryNote) ?? null)
        : (existing?.summary_note ?? null);

    const structuredStateJson = JSON.stringify(structuredStateObj);
    const lastDryRunJson = lastDryRunObj !== null ? JSON.stringify(lastDryRunObj) : null;

    const savedRows = await qSql<DraftDetailRow>(
      tx,
      `INSERT INTO thermite_campaign_drafts (
         draft_id, owner_principal_id, name, mode, entry, template_id, blank_mode, repo_url, device,
         git_credential_id, yaml, structured_state, guided_session_id, guided_scope_id,
         last_dry_run, dry_run_valid, summary_note, status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10, $11, $12::jsonb, $13, $14,
         $15::jsonb, $16, $17, 'draft', $18::timestamptz, $18::timestamptz
       )
       ON CONFLICT (draft_id) DO UPDATE SET
         name = EXCLUDED.name,
         mode = EXCLUDED.mode,
         entry = EXCLUDED.entry,
         template_id = EXCLUDED.template_id,
         blank_mode = EXCLUDED.blank_mode,
         repo_url = EXCLUDED.repo_url,
         device = EXCLUDED.device,
         git_credential_id = EXCLUDED.git_credential_id,
         yaml = EXCLUDED.yaml,
         structured_state = EXCLUDED.structured_state,
         guided_session_id = EXCLUDED.guided_session_id,
         guided_scope_id = EXCLUDED.guided_scope_id,
         last_dry_run = EXCLUDED.last_dry_run,
         dry_run_valid = EXCLUDED.dry_run_valid,
         summary_note = EXCLUDED.summary_note,
         updated_at = EXCLUDED.updated_at
       WHERE thermite_campaign_drafts.owner_principal_id = EXCLUDED.owner_principal_id
         AND thermite_campaign_drafts.status = 'draft'
       RETURNING ${DETAIL_COLS}`,
      [
        draftId,
        ownerPrincipalId,
        name,
        mode,
        entry,
        templateId,
        blankMode,
        repoUrl,
        device,
        gitCredentialId,
        yaml,
        structuredStateJson,
        guidedSessionId,
        guidedScopeId,
        lastDryRunJson,
        dryRunValid,
        summaryNote,
        nowIso,
      ],
    );
    const saved = savedRows[0];
    if (!saved) {
      const conflictRows = await qSql<Pick<DraftSummaryRow, "owner_principal_id" | "status">>(
        tx,
        `SELECT owner_principal_id, status
         FROM thermite_campaign_drafts
         WHERE draft_id = $1`,
        [draftId],
      );
      const conflicted = conflictRows[0];
      if (conflicted) {
        if (conflicted.owner_principal_id !== ownerPrincipalId) {
          throw new ThermiteError(
            "FORBIDDEN",
            `Campaign draft "${draftId}" belongs to another principal.`,
          );
        }
        if (conflicted.status === "launched") {
          throw new ThermiteError(
            "CONFLICT",
            `Campaign draft "${draftId}" has already been launched and cannot be overwritten.`,
          );
        }
      }
      throw new ThermiteError("INTERNAL", `Failed to persist campaign draft "${draftId}".`);
    }
    return mapDetailRow(saved);
  });
}

export async function deleteCampaignDraft(
  sql: PluginSql,
  opts: Readonly<{ ownerPrincipalId: string; draftId: string }>,
): Promise<{ deleted: true; draftId: string }> {
  const deletedRows = await qSql<{ draft_id: string }>(
    sql,
    `DELETE FROM thermite_campaign_drafts
     WHERE draft_id = $1 AND owner_principal_id = $2
     RETURNING draft_id`,
    [opts.draftId, opts.ownerPrincipalId],
  );
  if (!deletedRows[0]) {
    throw new ThermiteError("NOT_FOUND", `Campaign draft "${opts.draftId}" not found.`);
  }
  return { deleted: true as const, draftId: opts.draftId };
}

export async function pruneOldLaunchedDrafts(
  sql: PluginSql,
  nowMs: number,
  maxAgeDays = LAUNCHED_DRAFT_PRUNE_DAYS,
): Promise<number> {
  const cutoffIso = new Date(nowMs - Math.max(1, maxAgeDays) * DAY_MS).toISOString();
  const rows = await qSql<{ draft_id: string }>(
    sql,
    `DELETE FROM thermite_campaign_drafts
     WHERE status = 'launched' AND updated_at < $1::timestamptz
     RETURNING draft_id`,
    [cutoffIso],
  );
  return rows.length;
}

export async function markCampaignDraftLaunched(
  sql: PluginSql,
  opts: Readonly<{
    ownerPrincipalId: string;
    draftId?: string;
    launchedCampaignId?: string;
    launchedRunId?: string;
    nowMs: number;
  }>,
): Promise<CampaignDraftDetail | null> {
  const nowIso = new Date(opts.nowMs).toISOString();
  const cutoffIso = new Date(opts.nowMs - LAUNCHED_DRAFT_PRUNE_DAYS * DAY_MS).toISOString();
  let updated: DraftDetailRow | undefined;

  if (opts.draftId) {
    const rows = await qSql<DraftDetailRow>(
      sql,
      `UPDATE thermite_campaign_drafts
       SET status = 'launched',
           launched_campaign_id = COALESCE($3, launched_campaign_id),
           launched_run_id = COALESCE($4, launched_run_id),
           updated_at = $5::timestamptz
       WHERE draft_id = $1 AND owner_principal_id = $2
       RETURNING ${DETAIL_COLS}`,
      [
        opts.draftId,
        opts.ownerPrincipalId,
        opts.launchedCampaignId ?? null,
        opts.launchedRunId ?? null,
        nowIso,
      ],
    );
    updated = rows[0];
  } else if (opts.launchedCampaignId && opts.launchedRunId) {
    const rows = await qSql<DraftDetailRow>(
      sql,
      `UPDATE thermite_campaign_drafts
       SET launched_run_id = $3,
           updated_at = $4::timestamptz
       WHERE owner_principal_id = $1
         AND launched_campaign_id = $2
         AND status = 'launched'
         AND launched_run_id IS NULL
       RETURNING ${DETAIL_COLS}`,
      [opts.ownerPrincipalId, opts.launchedCampaignId, opts.launchedRunId, nowIso],
    );
    updated = rows[0];
  }

  await qSql(
    sql,
    `DELETE FROM thermite_campaign_drafts
     WHERE owner_principal_id = $1
       AND status = 'launched'
       AND updated_at < $2::timestamptz`,
    [opts.ownerPrincipalId, cutoffIso],
  );

  return updated ? mapDetailRow(updated) : null;
}
