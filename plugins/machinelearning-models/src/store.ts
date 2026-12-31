import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import type { ArtifactStorageTarget } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import type { ModelFormat } from "./hf-client.ts";

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");

export type MlModelSourceKind = "huggingface" | "url" | "local";
export type MlPresenceSource = "cached" | "local";
export type MlPresenceStatus = "verified" | "warming" | "stale" | "error";

export type MlModelRecord = Readonly<{
  id: string;
  slug: string;
  sourceKind: MlModelSourceKind;
  repoId?: string;
  sourceUrl?: string;
  revision?: string;
  manifestDigest: string;
  format: ModelFormat;
  hasPickleWeights: boolean;
  gated: boolean;
  license?: string;
  totalBytes: number;
  fileCount: number;
  fileGlobs: readonly string[];
  defaultTarget: string;
  defaultEnv: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}>;

export type MlModelFileRecord = Readonly<{
  modelId: string;
  path: string;
  sizeBytes: number;
  sha256: string | null;
  isLfs: boolean;
}>;

export type MlMachinePresenceRecord = Readonly<{
  machineId: string;
  slug: string;
  source: MlPresenceSource;
  storageTarget: ArtifactStorageTarget;
  status: MlPresenceStatus;
  digest?: string;
  sizeBytes: number;
  activeRunCount: number;
  format?: string;
  hasPickleWeights: boolean;
  lastVerifiedAt?: string;
  lastSeenAt: string;
  errorDetail?: string;
}>;

export type MlPluginSettings = Readonly<{
  showNavItem: boolean;
  defaultStorageTarget: ArtifactStorageTarget;
  maxArtifactCacheGb: number;
  minFreeDiskGb: number;
  requireSha256: boolean;
  autoDiscoverHeartbeat: boolean;
  scanRoots: readonly string[];
}>;

export const DEFAULT_ML_SETTINGS: MlPluginSettings = Object.freeze({
  showNavItem: true,
  defaultStorageTarget: "container_volume",
  maxArtifactCacheGb: 200,
  minFreeDiskGb: 10,
  requireSha256: true,
  autoDiscoverHeartbeat: true,
  scanRoots: [],
});

export type ListModelsFilter = Readonly<{
  source?: MlModelSourceKind;
  machineId?: string;
  q?: string;
  activeOnly?: boolean;
  limit?: number;
  cursor?: string;
}>;

type Row = Record<string, unknown>;

function qSql<T extends Row = Row>(
  sql: PluginSql,
  query: string,
  params?: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) {
    throw new ThermiteError(
      "INTERNAL",
      "PluginSql requires unsafe() for plugin_machinelearning_models.",
    );
  }
  return sql.unsafe<T>(query, params);
}

function isoStr(raw: unknown): string {
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw;
  }
  return new Date().toISOString();
}

function parseJsonVal<T>(raw: unknown, fallback: T): T {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function mapModelRow(r: Row): MlModelRecord {
  const globs = parseJsonVal<unknown>(r.file_globs, []);
  return {
    id: String(r.id),
    slug: String(r.slug),
    sourceKind: String(r.source_kind) as MlModelSourceKind,
    ...(r.repo_id ? { repoId: String(r.repo_id) } : {}),
    ...(r.source_url ? { sourceUrl: String(r.source_url) } : {}),
    ...(r.revision ? { revision: String(r.revision) } : {}),
    manifestDigest: String(r.manifest_digest),
    format: String(r.format) as ModelFormat,
    hasPickleWeights: Boolean(r.has_pickle_weights),
    gated: Boolean(r.gated),
    ...(r.license ? { license: String(r.license) } : {}),
    totalBytes: Number(r.total_bytes ?? 0),
    fileCount: Number(r.file_count ?? 0),
    fileGlobs: Array.isArray(globs) ? globs.filter((x): x is string => typeof x === "string") : [],
    defaultTarget: String(r.default_target),
    defaultEnv: String(r.default_env ?? "MODEL_PATH"),
    pinned: Boolean(r.pinned),
    createdAt: isoStr(r.created_at),
    updatedAt: isoStr(r.updated_at),
  };
}

function mapFileRow(r: Row): MlModelFileRecord {
  return {
    modelId: String(r.model_id),
    path: String(r.rel_path),
    sizeBytes: Number(r.size_bytes ?? 0),
    sha256: r.sha256 ? String(r.sha256) : null,
    isLfs: Boolean(r.is_lfs),
  };
}

function mapPresenceRow(r: Row): MlMachinePresenceRecord {
  return {
    machineId: String(r.machine_id),
    slug: String(r.slug),
    source: String(r.source) as MlPresenceSource,
    storageTarget: (r.storage_target === "runner_host"
      ? "runner_host"
      : "container_volume") as ArtifactStorageTarget,
    status: String(r.status) as MlPresenceStatus,
    ...(r.digest ? { digest: String(r.digest) } : {}),
    sizeBytes: Number(r.size_bytes ?? 0),
    activeRunCount: Number(r.active_run_count ?? 0),
    ...(r.format ? { format: String(r.format) } : {}),
    hasPickleWeights: Boolean(r.has_pickle_weights),
    ...(r.last_verified_at ? { lastVerifiedAt: isoStr(r.last_verified_at) } : {}),
    lastSeenAt: isoStr(r.last_seen_at),
    ...(r.error_detail ? { errorDetail: String(r.error_detail) } : {}),
  };
}

export function createMlModelStore(sql: PluginSql) {
  async function init(): Promise<void> {
    const cleaned = INIT_SQL.split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    const statements = cleaned
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await qSql(sql, stmt);
    }
  }

  async function upsertModel(
    input: Readonly<{
      id?: string;
      slug: string;
      sourceKind: MlModelSourceKind;
      repoId?: string;
      sourceUrl?: string;
      revision?: string;
      manifestDigest: string;
      format: ModelFormat;
      hasPickleWeights: boolean;
      gated: boolean;
      license?: string;
      totalBytes: number;
      fileGlobs?: readonly string[];
      defaultTarget: string;
      defaultEnv?: string;
      pinned?: boolean;
      idempotencyKey?: string;
    }>,
    files: readonly { path: string; sizeBytes: number; sha256: string | null; isLfs: boolean }[],
  ): Promise<{ model: MlModelRecord; files: readonly MlModelFileRecord[] }> {
    const modelId = input.id ?? `mlm_${randomBytes(8).toString("hex")}`;
    const rows = await qSql<Row>(
      sql,
      `INSERT INTO plugin_machinelearning_models.models (
        id, slug, source_kind, repo_id, source_url, revision, manifest_digest,
        format, has_pickle_weights, gated, license, total_bytes, file_count,
        file_globs, default_target, default_env, pinned, idempotency_key,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13,
        $14::jsonb, $15, $16, $17, $18,
        NOW(), NOW()
      )
      ON CONFLICT (slug) DO UPDATE SET
        source_kind = EXCLUDED.source_kind,
        repo_id = EXCLUDED.repo_id,
        source_url = EXCLUDED.source_url,
        revision = EXCLUDED.revision,
        manifest_digest = EXCLUDED.manifest_digest,
        format = EXCLUDED.format,
        has_pickle_weights = EXCLUDED.has_pickle_weights,
        gated = EXCLUDED.gated,
        license = EXCLUDED.license,
        total_bytes = EXCLUDED.total_bytes,
        file_count = EXCLUDED.file_count,
        file_globs = EXCLUDED.file_globs,
        default_target = EXCLUDED.default_target,
        default_env = EXCLUDED.default_env,
        pinned = EXCLUDED.pinned,
        updated_at = NOW()
      RETURNING *`,
      [
        modelId,
        input.slug,
        input.sourceKind,
        input.repoId ?? null,
        input.sourceUrl ?? null,
        input.revision ?? null,
        input.manifestDigest,
        input.format,
        input.hasPickleWeights,
        input.gated,
        input.license ?? null,
        input.totalBytes,
        files.length,
        JSON.stringify(input.fileGlobs ?? []),
        input.defaultTarget,
        input.defaultEnv ?? "MODEL_PATH",
        input.pinned ?? true,
        input.idempotencyKey ?? null,
      ],
    );
    const saved = mapModelRow(rows[0] as Row);

    await qSql(sql, "DELETE FROM plugin_machinelearning_models.model_files WHERE model_id = $1", [
      saved.id,
    ]);
    const savedFiles: MlModelFileRecord[] = [];
    for (const f of files) {
      await qSql(
        sql,
        `INSERT INTO plugin_machinelearning_models.model_files
          (model_id, rel_path, size_bytes, sha256, is_lfs)
         VALUES ($1, $2, $3, $4, $5)`,
        [saved.id, f.path, f.sizeBytes, f.sha256, f.isLfs],
      );
      savedFiles.push({
        modelId: saved.id,
        path: f.path,
        sizeBytes: f.sizeBytes,
        sha256: f.sha256,
        isLfs: f.isLfs,
      });
    }
    return { model: saved, files: savedFiles };
  }

  async function getModelByIdempotencyKey(
    key: string,
  ): Promise<{ model: MlModelRecord; files: readonly MlModelFileRecord[] } | null> {
    const rows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.models WHERE idempotency_key = $1",
      [key],
    );
    if (rows.length === 0) return null;
    const model = mapModelRow(rows[0] as Row);
    const fileRows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.model_files WHERE model_id = $1 ORDER BY rel_path ASC",
      [model.id],
    );
    return { model, files: fileRows.map(mapFileRow) };
  }

  async function getModelBySlug(slug: string): Promise<{
    model: MlModelRecord;
    files: readonly MlModelFileRecord[];
    machines: readonly MlMachinePresenceRecord[];
    manifestPreview: Readonly<Record<string, unknown>>;
  } | null> {
    const rows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.models WHERE slug = $1",
      [slug],
    );
    if (rows.length === 0) return null;
    const model = mapModelRow(rows[0] as Row);
    const fileRows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.model_files WHERE model_id = $1 ORDER BY rel_path ASC",
      [model.id],
    );
    const machineRows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.machine_models WHERE slug = $1 ORDER BY machine_id ASC",
      [slug],
    );
    const files = fileRows.map(mapFileRow);
    const machines = machineRows.map(mapPresenceRow);
    const manifestPreview = {
      schemaVersion: 1,
      provider: "machinelearning-models",
      artifact: model.slug,
      source: model.sourceKind,
      ...(model.repoId ? { repoId: model.repoId } : {}),
      ...(model.sourceUrl ? { sourceUrl: model.sourceUrl } : {}),
      ...(model.revision ? { commitSha: model.revision } : {}),
      manifestDigest: model.manifestDigest,
      totalBytes: model.totalBytes,
      files: files.map((f) => ({ path: f.path, sizeBytes: f.sizeBytes, sha256: f.sha256 })),
    };
    return { model, files, machines, manifestPreview };
  }

  async function listModels(filter?: ListModelsFilter): Promise<{
    items: readonly (MlModelRecord & {
      machines: readonly MlMachinePresenceRecord[];
      activeRunCount: number;
    })[];
    nextCursor?: string;
    cacheSummary: Readonly<{
      totalModels: number;
      pinnedCount: number;
      localCount: number;
      totalCachedBytes: number;
      activeRunCount: number;
    }>;
  }> {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));
    const offset = filter?.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0;

    const allModelRows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.models ORDER BY updated_at DESC, slug ASC",
    );
    const allPresenceRows = await qSql<Row>(
      sql,
      "SELECT * FROM plugin_machinelearning_models.machine_models ORDER BY machine_id ASC, slug ASC",
    );

    const presenceBySlug = new Map<string, MlMachinePresenceRecord[]>();
    let totalCachedBytes = 0;
    let totalActiveRuns = 0;

    for (const r of allPresenceRows) {
      const p = mapPresenceRow(r);
      const list = presenceBySlug.get(p.slug) ?? [];
      list.push(p);
      presenceBySlug.set(p.slug, list);
      if (p.source === "cached") totalCachedBytes += p.sizeBytes;
      totalActiveRuns += p.activeRunCount;
    }

    const modelsBySlug = new Map<string, MlModelRecord>();
    for (const r of allModelRows) {
      const m = mapModelRow(r);
      modelsBySlug.set(m.slug, m);
    }

    // Include discovered runner-local models even if not explicitly pinned in `models`.
    for (const [slug, presences] of presenceBySlug.entries()) {
      if (modelsBySlug.has(slug)) continue;
      const first = presences[0];
      if (!first) continue;
      modelsBySlug.set(slug, {
        id: `local_${slug.replace(/[^a-z0-9]/g, "_")}`,
        slug,
        sourceKind: "local",
        manifestDigest:
          first.digest ?? "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        format: (first.format as ModelFormat) ?? "unknown",
        hasPickleWeights: first.hasPickleWeights,
        gated: false,
        totalBytes: first.sizeBytes,
        fileCount: 1,
        fileGlobs: [],
        defaultTarget: `/models/${slug.replace(/^ml\/(?:local\/)?/, "")}`,
        defaultEnv: "MODEL_PATH",
        pinned: false,
        createdAt: first.lastSeenAt,
        updatedAt: first.lastSeenAt,
      });
    }

    const allCombined = [...modelsBySlug.values()].map((m) => {
      const machines = presenceBySlug.get(m.slug) ?? [];
      const activeRunCount = machines.reduce((sum, p) => sum + p.activeRunCount, 0);
      return { ...m, machines, activeRunCount };
    });

    const q = filter?.q?.trim().toLowerCase();
    const filtered = allCombined.filter((item) => {
      if (filter?.source && item.sourceKind !== filter.source) return false;
      if (filter?.machineId && !item.machines.some((m) => m.machineId === filter.machineId))
        return false;
      if (filter?.activeOnly && item.activeRunCount <= 0) return false;
      if (q) {
        const hay =
          `${item.slug} ${item.repoId ?? ""} ${item.sourceUrl ?? ""} ${item.format}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const page = filtered.slice(offset, offset + limit);
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : undefined;

    return {
      items: page,
      ...(nextCursor ? { nextCursor } : {}),
      cacheSummary: {
        totalModels: allCombined.length,
        pinnedCount: allCombined.filter((m) => m.pinned).length,
        localCount: allCombined.filter((m) => m.sourceKind === "local").length,
        totalCachedBytes,
        activeRunCount: totalActiveRuns,
      },
    };
  }

  async function deleteModel(
    slug: string,
  ): Promise<{ deleted: boolean; activeMachineIds: string[] }> {
    const activeRows = await qSql<{ machine_id: string; active_run_count: number }>(
      sql,
      "SELECT machine_id, active_run_count FROM plugin_machinelearning_models.machine_models WHERE slug = $1 AND active_run_count > 0",
      [slug],
    );
    const activeMachineIds = activeRows.map((r) => String(r.machine_id));
    const existing = await qSql<{ id: string }>(
      sql,
      "SELECT id FROM plugin_machinelearning_models.models WHERE slug = $1",
      [slug],
    );
    if (existing.length === 0) return { deleted: false, activeMachineIds };
    await qSql(sql, "DELETE FROM plugin_machinelearning_models.models WHERE slug = $1", [slug]);
    return { deleted: true, activeMachineIds };
  }

  async function upsertMachinePresence(
    rec: Readonly<{
      machineId: string;
      slug: string;
      source: MlPresenceSource;
      storageTarget: ArtifactStorageTarget;
      status: MlPresenceStatus;
      digest?: string;
      sizeBytes?: number;
      activeRunCount?: number;
      format?: string;
      hasPickleWeights?: boolean;
      lastVerifiedAt?: string;
      lastSeenAt?: string;
      errorDetail?: string | null;
    }>,
  ): Promise<void> {
    await qSql(
      sql,
      `INSERT INTO plugin_machinelearning_models.machine_models (
        machine_id, slug, source, storage_target, status, digest, size_bytes,
        active_run_count, format, has_pickle_weights, last_verified_at, last_seen_at, error_detail
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($13::timestamptz, NOW()), $12)
      ON CONFLICT (machine_id, slug) DO UPDATE SET
        source = EXCLUDED.source,
        storage_target = EXCLUDED.storage_target,
        status = EXCLUDED.status,
        digest = COALESCE(EXCLUDED.digest, plugin_machinelearning_models.machine_models.digest),
        size_bytes = EXCLUDED.size_bytes,
        active_run_count = EXCLUDED.active_run_count,
        format = COALESCE(EXCLUDED.format, plugin_machinelearning_models.machine_models.format),
        has_pickle_weights = EXCLUDED.has_pickle_weights,
        last_verified_at = COALESCE(EXCLUDED.last_verified_at, plugin_machinelearning_models.machine_models.last_verified_at),
        last_seen_at = COALESCE($13::timestamptz, NOW()),
        error_detail = EXCLUDED.error_detail`,
      [
        rec.machineId,
        rec.slug,
        rec.source,
        rec.storageTarget,
        rec.status,
        rec.digest ?? null,
        rec.sizeBytes ?? 0,
        rec.activeRunCount ?? 0,
        rec.format ?? null,
        rec.hasPickleWeights ?? false,
        rec.lastVerifiedAt ?? null,
        rec.errorDetail ?? null,
        rec.lastSeenAt ?? null,
      ],
    );
  }

  async function listMachinePresence(
    machineId?: string,
  ): Promise<readonly MlMachinePresenceRecord[]> {
    const rows = machineId
      ? await qSql<Row>(
          sql,
          "SELECT * FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1 ORDER BY slug ASC",
          [machineId],
        )
      : await qSql<Row>(
          sql,
          "SELECT * FROM plugin_machinelearning_models.machine_models ORDER BY machine_id ASC, slug ASC",
        );
    return rows.map(mapPresenceRow);
  }

  async function removeStaleMachinePresence(
    machineId: string,
    presentSlugs: readonly string[],
    opts?: Readonly<{ preserveCachedWhenEmpty?: boolean }>,
  ): Promise<void> {
    if (presentSlugs.length === 0) {
      const query = opts?.preserveCachedWhenEmpty
        ? "DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1 AND status <> 'warming' AND source <> 'cached'"
        : "DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1 AND status <> 'warming'";
      await qSql(sql, query, [machineId]);
      return;
    }
    const existing = await listMachinePresence(machineId);
    const keep = new Set(presentSlugs);
    for (const row of existing) {
      if (!keep.has(row.slug) && row.status !== "warming") {
        await qSql(
          sql,
          "DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1 AND slug = $2",
          [machineId, row.slug],
        );
      }
    }
  }

  async function deleteMachinePresence(machineId: string): Promise<void> {
    await qSql(
      sql,
      "DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1",
      [machineId],
    );
  }

  async function clearWarmingPresence(machineId: string, slug: string): Promise<void> {
    await qSql(
      sql,
      "DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1 AND slug = $2 AND status = 'warming'",
      [machineId, slug],
    );
  }

  async function clearExpiredWarmingPresence(
    machineId: string,
    cutoffIso: string,
    presentSlugs: readonly string[],
  ): Promise<void> {
    const existing = await listMachinePresence(machineId);
    const keep = new Set(presentSlugs);
    const cutoffMs = Date.parse(cutoffIso);
    if (!Number.isFinite(cutoffMs)) return;
    for (const row of existing) {
      if (row.status !== "warming" || keep.has(row.slug)) continue;
      const seenMs = Date.parse(row.lastSeenAt);
      if (Number.isFinite(seenMs) && seenMs < cutoffMs) {
        await clearWarmingPresence(machineId, row.slug);
      }
    }
  }

  async function getSettingValue<T>(key: string, fallback: T): Promise<T> {
    const rows = await qSql<{ value_json: unknown }>(
      sql,
      "SELECT value_json FROM plugin_machinelearning_models.settings WHERE key = $1",
      [key],
    );
    if (rows.length === 0) return fallback;
    return parseJsonVal<T>(rows[0]?.value_json, fallback);
  }

  async function setSettingValue(key: string, value: unknown): Promise<void> {
    await qSql(
      sql,
      `INSERT INTO plugin_machinelearning_models.settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [key, JSON.stringify(value)],
    );
  }

  async function getSettings(
    defaults: MlPluginSettings = DEFAULT_ML_SETTINGS,
  ): Promise<MlPluginSettings> {
    const rows = await qSql<{ key: string; value_json: unknown }>(
      sql,
      "SELECT key, value_json FROM plugin_machinelearning_models.settings",
    );
    const merged: Record<string, unknown> = { ...defaults };
    for (const r of rows) {
      if (r.key in defaults) {
        merged[r.key] = parseJsonVal(r.value_json, (defaults as Record<string, unknown>)[r.key]);
      }
    }
    return {
      showNavItem: Boolean(merged.showNavItem),
      defaultStorageTarget:
        merged.defaultStorageTarget === "runner_host" ? "runner_host" : "container_volume",
      maxArtifactCacheGb: Number(merged.maxArtifactCacheGb ?? defaults.maxArtifactCacheGb),
      minFreeDiskGb: Number(merged.minFreeDiskGb ?? defaults.minFreeDiskGb),
      requireSha256: Boolean(merged.requireSha256),
      autoDiscoverHeartbeat: Boolean(merged.autoDiscoverHeartbeat),
      scanRoots: Array.isArray(merged.scanRoots)
        ? merged.scanRoots.filter((x): x is string => typeof x === "string")
        : [],
    };
  }

  async function patchSettings(
    patch: Partial<MlPluginSettings>,
    defaults: MlPluginSettings = DEFAULT_ML_SETTINGS,
  ): Promise<MlPluginSettings> {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (k in defaults) {
        await setSettingValue(k, v);
      }
    }
    return getSettings(defaults);
  }

  return {
    init,
    upsertModel,
    getModelByIdempotencyKey,
    getModelBySlug,
    listModels,
    deleteModel,
    upsertMachinePresence,
    listMachinePresence,
    removeStaleMachinePresence,
    deleteMachinePresence,
    clearWarmingPresence,
    clearExpiredWarmingPresence,
    getSettingValue,
    setSettingValue,
    getSettings,
    patchSettings,
  };
}

export type MlModelStore = ReturnType<typeof createMlModelStore>;
