import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import {
  DEFAULT_FETCH_ORDER,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_CALLS_PER_TURN,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SEARCH_ORDER,
  isWebProviderId,
  MAX_ALLOWED_BODY_BYTES,
  type WebHealthStatus,
  type WebProviderId,
} from "./catalog.ts";

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");

export type WebProviderRecord = Readonly<{
  providerId: WebProviderId;
  enabled: boolean;
  baseUrl: string;
  hasSecret: boolean;
  secretHint: string;
  options: Readonly<Record<string, unknown>>;
  lastHealth: WebHealthStatus;
  lastHealthDetail: string;
  lastTestedAt: string | null;
  updatedAt: string;
}>;

export type WebSettingsRecord = Readonly<{
  searchOrder: readonly WebProviderId[];
  fetchOrder: readonly WebProviderId[];
  parallelFreeEnabled: boolean;
  allowNonAirGappedWorkers: boolean;
  maxCallsPerTurn: number;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  allowDomains: readonly string[];
  blockDomains: readonly string[];
  updatedAt: string;
}>;

export type UpsertWebProviderInput = Readonly<{
  providerId: WebProviderId;
  enabled?: boolean;
  baseUrl?: string;
  hasSecret?: boolean;
  secretHint?: string;
  options?: Readonly<Record<string, unknown>>;
  lastHealth?: WebHealthStatus;
  lastHealthDetail?: string;
  lastTestedAt?: string | null;
}>;

export type UpdateWebSettingsPatch = Readonly<{
  searchOrder?: readonly WebProviderId[];
  fetchOrder?: readonly WebProviderId[];
  parallelFreeEnabled?: boolean;
  allowNonAirGappedWorkers?: boolean;
  maxCallsPerTurn?: number;
  requestTimeoutMs?: number;
  maxBodyBytes?: number;
  allowDomains?: readonly string[];
  blockDomains?: readonly string[];
}>;

export type WebStore = ReturnType<typeof createWebStore>;

type Row = Record<string, unknown>;

const qSql = <T extends Row = Row>(
  sql: PluginSql,
  query: string,
  params?: readonly unknown[],
): Promise<T[]> => {
  if (!sql.unsafe)
    throw new ThermiteError("INTERNAL", "PluginSql requires unsafe() for plugin_web.");
  return sql.unsafe<T>(query, params);
};

const runTx = <T>(sql: PluginSql, fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
  sql.begin ? sql.begin(fn) : fn(sql);

function toIso(raw: unknown): string {
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : raw;
  }
  return new Date(0).toISOString();
}

function toIsoNullable(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return toIso(raw);
}

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseTextArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  if (typeof raw === "string" && raw.startsWith("{") && raw.endsWith("}")) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === "\\" && i + 1 < inner.length) {
        cur += inner[i + 1];
        i += 1;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  }
  return [];
}

function normalizeProviderOrder(
  raw: readonly string[],
  fallback: readonly WebProviderId[],
): readonly WebProviderId[] {
  const out: WebProviderId[] = [];
  const seen = new Set<WebProviderId>();
  for (const id of raw) {
    if (isWebProviderId(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return Object.freeze(out.length > 0 ? out : [...fallback]);
}

function normalizeDomainList(raw: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item
      .trim()
      .toLowerCase()
      .replace(/^\*\./, "")
      .replace(/^\.+|\.+$/g, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return Object.freeze(out);
}

function normalizeHealth(raw: unknown): WebHealthStatus {
  if (raw === "ready" || raw === "unreachable" || raw === "untested") return raw;
  return "untested";
}

function mapProviderRow(row: Row): WebProviderRecord | null {
  const rawId = String(row.provider_id ?? "");
  if (!isWebProviderId(rawId)) return null;
  return Object.freeze({
    providerId: rawId,
    enabled: rawId === "direct" ? true : Boolean(row.enabled),
    baseUrl: String(row.base_url ?? ""),
    hasSecret: Boolean(row.has_secret),
    secretHint: String(row.secret_hint ?? ""),
    options: Object.freeze(parseJsonObj(row.options_json)),
    lastHealth: normalizeHealth(row.last_health),
    lastHealthDetail: String(row.last_health_detail ?? ""),
    lastTestedAt: toIsoNullable(row.last_tested_at),
    updatedAt: toIso(row.updated_at),
  });
}

function mapSettingsRow(row: Row): WebSettingsRecord {
  const rawMaxCalls = Number(row.max_calls_per_turn);
  const rawTimeout = Number(row.request_timeout_ms);
  const rawMaxBody = Number(row.max_body_bytes);
  return Object.freeze({
    searchOrder: normalizeProviderOrder(parseTextArray(row.search_order), DEFAULT_SEARCH_ORDER),
    fetchOrder: normalizeProviderOrder(parseTextArray(row.fetch_order), DEFAULT_FETCH_ORDER),
    parallelFreeEnabled: Boolean(row.parallel_free_enabled),
    allowNonAirGappedWorkers: Boolean(row.allow_non_air_gapped_workers),
    maxCallsPerTurn:
      Number.isFinite(rawMaxCalls) && rawMaxCalls >= 1
        ? Math.min(200, Math.floor(rawMaxCalls))
        : DEFAULT_MAX_CALLS_PER_TURN,
    requestTimeoutMs:
      Number.isFinite(rawTimeout) && rawTimeout >= 1_000
        ? Math.min(60_000, Math.floor(rawTimeout))
        : DEFAULT_REQUEST_TIMEOUT_MS,
    maxBodyBytes:
      Number.isFinite(rawMaxBody) && rawMaxBody >= 16 * 1024
        ? Math.min(MAX_ALLOWED_BODY_BYTES, Math.floor(rawMaxBody))
        : DEFAULT_MAX_BODY_BYTES,
    allowDomains: normalizeDomainList(parseTextArray(row.allow_domains)),
    blockDomains: normalizeDomainList(parseTextArray(row.block_domains)),
    updatedAt: toIso(row.updated_at),
  });
}

export function createWebStore(sql: PluginSql) {
  async function init(): Promise<void> {
    await runTx(sql, async (tx) => {
      for (const stmt of INIT_SQL.split(";")
        .map((s) => s.trim())
        .filter(Boolean)) {
        await qSql(tx, stmt);
      }

      // Seed privacy-strict defaults idempotently (never overwriting owner changes).
      await qSql(
        tx,
        `INSERT INTO web_settings (
           id, search_order, fetch_order, parallel_free_enabled,
           allow_non_air_gapped_workers, max_calls_per_turn, request_timeout_ms, max_body_bytes,
           allow_domains, block_domains, updated_at
         ) VALUES (
           'default', $1::text[], $2::text[], FALSE,
           FALSE, $3, $4, $5,
           ARRAY[]::text[], ARRAY[]::text[], NOW()
         ) ON CONFLICT (id) DO NOTHING`,
        [
          [...DEFAULT_SEARCH_ORDER],
          [...DEFAULT_FETCH_ORDER],
          DEFAULT_MAX_CALLS_PER_TURN,
          DEFAULT_REQUEST_TIMEOUT_MS,
          DEFAULT_MAX_BODY_BYTES,
        ],
      );

      // Direct Fetch is always enabled as the baseline SSRF-safe fetcher.
      await qSql(
        tx,
        `INSERT INTO web_providers (
           provider_id, enabled, base_url, has_secret, secret_hint,
           options_json, last_health, last_health_detail, updated_at
         ) VALUES (
           'direct', TRUE, '', FALSE, '',
           '{}'::jsonb, 'ready', 'Built-in SSRF-safe HTML-to-Markdown fetcher', NOW()
         ) ON CONFLICT (provider_id) DO NOTHING`,
      );
    });
  }

  async function getSettings(): Promise<WebSettingsRecord> {
    const rows = await qSql(sql, "SELECT * FROM web_settings WHERE id = 'default' LIMIT 1");
    const row = rows[0];
    if (!row) {
      return Object.freeze({
        searchOrder: DEFAULT_SEARCH_ORDER,
        fetchOrder: DEFAULT_FETCH_ORDER,
        parallelFreeEnabled: false,
        allowNonAirGappedWorkers: false,
        maxCallsPerTurn: DEFAULT_MAX_CALLS_PER_TURN,
        requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
        allowDomains: Object.freeze([]),
        blockDomains: Object.freeze([]),
        updatedAt: new Date(0).toISOString(),
      });
    }
    return mapSettingsRow(row);
  }

  async function updateSettings(patch: UpdateWebSettingsPatch): Promise<WebSettingsRecord> {
    return runTx(sql, async (tx) => {
      const curRows = await qSql(tx, "SELECT * FROM web_settings WHERE id = 'default' LIMIT 1");
      const cur = curRows[0] ? mapSettingsRow(curRows[0]) : await getSettings();

      const nextSearchOrder =
        patch.searchOrder !== undefined
          ? normalizeProviderOrder(patch.searchOrder, DEFAULT_SEARCH_ORDER)
          : cur.searchOrder;
      let nextFetchOrder =
        patch.fetchOrder !== undefined
          ? normalizeProviderOrder(patch.fetchOrder, DEFAULT_FETCH_ORDER)
          : cur.fetchOrder;
      if (!nextFetchOrder.includes("direct")) {
        nextFetchOrder = Object.freeze([...nextFetchOrder, "direct"]);
      }
      const nextParallelFree =
        patch.parallelFreeEnabled !== undefined
          ? patch.parallelFreeEnabled
          : cur.parallelFreeEnabled;
      const nextBreakGlass =
        patch.allowNonAirGappedWorkers !== undefined
          ? patch.allowNonAirGappedWorkers
          : cur.allowNonAirGappedWorkers;
      const nextMaxCalls =
        patch.maxCallsPerTurn !== undefined
          ? Math.min(200, Math.max(1, Math.floor(patch.maxCallsPerTurn)))
          : cur.maxCallsPerTurn;
      const nextTimeoutMs =
        patch.requestTimeoutMs !== undefined
          ? Math.min(60_000, Math.max(1_000, Math.floor(patch.requestTimeoutMs)))
          : cur.requestTimeoutMs;
      const nextMaxBodyBytes =
        patch.maxBodyBytes !== undefined
          ? Math.min(MAX_ALLOWED_BODY_BYTES, Math.max(16 * 1024, Math.floor(patch.maxBodyBytes)))
          : cur.maxBodyBytes;
      const nextAllowDomains =
        patch.allowDomains !== undefined
          ? normalizeDomainList(patch.allowDomains)
          : cur.allowDomains;
      const nextBlockDomains =
        patch.blockDomains !== undefined
          ? normalizeDomainList(patch.blockDomains)
          : cur.blockDomains;

      const [updated] = await qSql(
        tx,
        `INSERT INTO web_settings (
           id, search_order, fetch_order, parallel_free_enabled,
           allow_non_air_gapped_workers, max_calls_per_turn, request_timeout_ms, max_body_bytes,
           allow_domains, block_domains, updated_at
         ) VALUES (
           'default', $1::text[], $2::text[], $3,
           $4, $5, $6, $7,
           $8::text[], $9::text[], NOW()
         )
         ON CONFLICT (id) DO UPDATE SET
           search_order = EXCLUDED.search_order,
           fetch_order = EXCLUDED.fetch_order,
           parallel_free_enabled = EXCLUDED.parallel_free_enabled,
           allow_non_air_gapped_workers = EXCLUDED.allow_non_air_gapped_workers,
           max_calls_per_turn = EXCLUDED.max_calls_per_turn,
           request_timeout_ms = EXCLUDED.request_timeout_ms,
           max_body_bytes = EXCLUDED.max_body_bytes,
           allow_domains = EXCLUDED.allow_domains,
           block_domains = EXCLUDED.block_domains,
           updated_at = NOW()
         RETURNING *`,
        [
          [...nextSearchOrder],
          [...nextFetchOrder],
          nextParallelFree,
          nextBreakGlass,
          nextMaxCalls,
          nextTimeoutMs,
          nextMaxBodyBytes,
          [...nextAllowDomains],
          [...nextBlockDomains],
        ],
      );
      if (!updated) throw new ThermiteError("INTERNAL", "Failed to save web_settings.");

      if (patch.parallelFreeEnabled !== undefined) {
        await qSql(
          tx,
          `INSERT INTO web_providers (
             provider_id, enabled, base_url, has_secret, secret_hint,
             options_json, last_health, last_health_detail, updated_at
           ) VALUES (
             'parallel-free', $1, 'https://mcp.parallel.ai/mcp', FALSE, '',
             '{}'::jsonb, 'untested', '', NOW()
           )
           ON CONFLICT (provider_id) DO UPDATE SET
             enabled = EXCLUDED.enabled,
             updated_at = NOW()`,
          [nextParallelFree],
        );
      }

      return mapSettingsRow(updated);
    });
  }

  async function listProviders(): Promise<readonly WebProviderRecord[]> {
    const rows = await qSql(sql, "SELECT * FROM web_providers ORDER BY provider_id ASC");
    const out: WebProviderRecord[] = [];
    for (const row of rows) {
      const mapped = mapProviderRow(row);
      if (mapped) out.push(mapped);
    }
    return Object.freeze(out);
  }

  async function getProvider(providerId: WebProviderId): Promise<WebProviderRecord | null> {
    const rows = await qSql(sql, "SELECT * FROM web_providers WHERE provider_id = $1 LIMIT 1", [
      providerId,
    ]);
    const row = rows[0];
    return row ? mapProviderRow(row) : null;
  }

  async function upsertProvider(input: UpsertWebProviderInput): Promise<WebProviderRecord> {
    return runTx(sql, async (tx) => {
      const existingRows = await qSql(
        tx,
        "SELECT * FROM web_providers WHERE provider_id = $1 LIMIT 1",
        [input.providerId],
      );
      const existing = existingRows[0] ? mapProviderRow(existingRows[0]) : null;
      const enabled =
        input.providerId === "direct"
          ? true
          : input.enabled !== undefined
            ? input.enabled
            : (existing?.enabled ?? false);
      const baseUrl = input.baseUrl !== undefined ? input.baseUrl : (existing?.baseUrl ?? "");
      const hasSecret =
        input.hasSecret !== undefined ? input.hasSecret : (existing?.hasSecret ?? false);
      const secretHint =
        input.secretHint !== undefined ? input.secretHint : (existing?.secretHint ?? "");
      const options = input.options !== undefined ? input.options : (existing?.options ?? {});
      const lastHealth =
        input.lastHealth !== undefined ? input.lastHealth : (existing?.lastHealth ?? "untested");
      const lastHealthDetail =
        input.lastHealthDetail !== undefined
          ? input.lastHealthDetail
          : (existing?.lastHealthDetail ?? "");
      const lastTestedAt =
        input.lastTestedAt !== undefined ? input.lastTestedAt : (existing?.lastTestedAt ?? null);

      const [saved] = await qSql(
        tx,
        `INSERT INTO web_providers (
           provider_id, enabled, base_url, has_secret, secret_hint,
           options_json, last_health, last_health_detail, last_tested_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6::jsonb, $7, $8, $9::timestamptz, NOW()
         )
         ON CONFLICT (provider_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           base_url = EXCLUDED.base_url,
           has_secret = EXCLUDED.has_secret,
           secret_hint = EXCLUDED.secret_hint,
           options_json = EXCLUDED.options_json,
           last_health = EXCLUDED.last_health,
           last_health_detail = EXCLUDED.last_health_detail,
           last_tested_at = EXCLUDED.last_tested_at,
           updated_at = NOW()
         RETURNING *`,
        [
          input.providerId,
          enabled,
          baseUrl,
          hasSecret,
          secretHint,
          JSON.stringify(options),
          lastHealth,
          lastHealthDetail,
          lastTestedAt,
        ],
      );
      const mapped = saved ? mapProviderRow(saved) : null;
      if (!mapped) {
        throw new ThermiteError(
          "INTERNAL",
          `Failed to persist web provider "${input.providerId}".`,
        );
      }
      return mapped;
    });
  }

  async function deleteProvider(providerId: WebProviderId): Promise<boolean> {
    if (providerId === "direct") {
      throw new ThermiteError("VALIDATION_ERROR", 'Built-in "direct" provider cannot be removed.');
    }
    const rows = await qSql(
      sql,
      "DELETE FROM web_providers WHERE provider_id = $1 RETURNING provider_id",
      [providerId],
    );
    return rows.length > 0;
  }

  return {
    init,
    getSettings,
    updateSettings,
    listProviders,
    getProvider,
    upsertProvider,
    deleteProvider,
  };
}
