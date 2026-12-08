import { randomBytes } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import type { AgentExtensionConfigurableRole, PluginSql } from "@thermite/core/plugin";
import { AGENT_EXTENSION_CONFIGURABLE_ROLES } from "@thermite/core/plugin";
import { type SkillPackageFileWithBytes, sha256Hex } from "./zip.ts";

export const SKILLS_MCP_ENTRY_KINDS = [
  "skill_package",
  "http_mcp",
  "stdio_mcp",
  "web_search",
] as const;
export type SkillsMcpEntryKind = (typeof SKILLS_MCP_ENTRY_KINDS)[number];

export type DiscoveredMcpTool = Readonly<{
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  writes: boolean;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
}>;

export type SkillsMcpEntryRecord = Readonly<{
  id: string;
  kind: SkillsMcpEntryKind;
  name: string;
  description: string;
  source: string;
  enabled: boolean;
  files: readonly SkillPackageFileWithBytes[];
  manifestSha256: string;
  endpointUrl: string;
  command: readonly string[];
  usesSecrets: boolean;
  secretKey: string;
  discoveredTools: readonly DiscoveredMcpTool[];
  enabledTools: readonly string[];
  toolsSchemaHash: string;
  roles: readonly AgentExtensionConfigurableRole[];
  createdAt: string;
  updatedAt: string;
}>;

export type CreateSkillsMcpEntryInput = Readonly<{
  id?: string;
  kind: SkillsMcpEntryKind;
  name: string;
  description?: string;
  source?: string;
  enabled?: boolean;
  files?: readonly SkillPackageFileWithBytes[];
  manifestSha256?: string;
  endpointUrl?: string;
  command?: readonly string[];
  usesSecrets?: boolean;
  secretKey?: string;
  discoveredTools?: readonly DiscoveredMcpTool[];
  enabledTools?: readonly string[];
  toolsSchemaHash?: string;
  roles?: readonly AgentExtensionConfigurableRole[];
}>;

export type UpdateSkillsMcpEntryPatch = Readonly<{
  name?: string;
  description?: string;
  source?: string;
  enabled?: boolean;
  files?: readonly SkillPackageFileWithBytes[];
  manifestSha256?: string;
  endpointUrl?: string;
  command?: readonly string[];
  usesSecrets?: boolean;
  secretKey?: string;
  discoveredTools?: readonly DiscoveredMcpTool[];
  enabledTools?: readonly string[];
  toolsSchemaHash?: string;
  roles?: readonly AgentExtensionConfigurableRole[];
}>;

export type SkillsMcpStore = ReturnType<typeof createSkillsMcpStore>;

type Row = Record<string, unknown>;

const VALID_ROLE_SET: ReadonlySet<string> = new Set(AGENT_EXTENSION_CONFIGURABLE_ROLES);

const INIT_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS skills_mcp_entries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('skill_package', 'http_mcp', 'stdio_mcp', 'web_search')),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    manifest_sha256 TEXT NOT NULL DEFAULT '',
    endpoint_url TEXT NOT NULL DEFAULT '',
    command_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    uses_secrets BOOLEAN NOT NULL DEFAULT FALSE,
    secret_key TEXT NOT NULL DEFAULT '',
    discovered_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled_tools TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    tools_schema_hash TEXT NOT NULL DEFAULT '',
    roles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_skills_mcp_entries_kind ON skills_mcp_entries (kind, enabled)`,
  `CREATE TABLE IF NOT EXISTS skills_mcp_role_defaults (
    entry_id TEXT NOT NULL REFERENCES skills_mcp_entries(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (entry_id, role)
  )`,
  `CREATE TABLE IF NOT EXISTS skills_mcp_catalog_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
];

function qSql<T extends Row = Row>(
  sql: PluginSql,
  query: string,
  params?: readonly unknown[],
): Promise<T[]> {
  if (!sql.unsafe) {
    throw new ThermiteError("INTERNAL", "PluginSql requires unsafe() for plugin_skills_mcp.");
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

function normalizeRoles(raw: readonly string[]): AgentExtensionConfigurableRole[] {
  const seen = new Set<AgentExtensionConfigurableRole>();
  for (const r of raw) {
    if (VALID_ROLE_SET.has(r)) {
      seen.add(r as AgentExtensionConfigurableRole);
    }
  }
  return [...seen];
}

function mapEntryRow(row: Row): SkillsMcpEntryRecord {
  const kindRaw = String(row.kind ?? "skill_package");
  const kind: SkillsMcpEntryKind = (SKILLS_MCP_ENTRY_KINDS as readonly string[]).includes(kindRaw)
    ? (kindRaw as SkillsMcpEntryKind)
    : "skill_package";
  const rawFiles = parseJsonVal<unknown[]>(row.files_json, []);
  const files: SkillPackageFileWithBytes[] = Array.isArray(rawFiles)
    ? rawFiles
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
        .map((f) => {
          const contentUtf8 = String(f.contentUtf8 ?? "");
          return Object.freeze({
            path: String(f.path ?? ""),
            contentUtf8,
            sha256: String(f.sha256 ?? ""),
            utf8Bytes:
              typeof f.utf8Bytes === "number" && Number.isFinite(f.utf8Bytes)
                ? f.utf8Bytes
                : Buffer.byteLength(contentUtf8, "utf8"),
            executable: false as const,
          });
        })
    : [];
  const rawCmd = parseJsonVal<unknown[]>(row.command_json, []);
  const command = Array.isArray(rawCmd)
    ? rawCmd.filter((v): v is string => typeof v === "string")
    : [];
  const rawDiscovered = parseJsonVal<unknown[]>(row.discovered_tools, []);
  const discoveredTools: DiscoveredMcpTool[] = Array.isArray(rawDiscovered)
    ? rawDiscovered
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
        .map((t) => ({
          name: String(t.name ?? ""),
          description: String(t.description ?? ""),
          inputSchema:
            t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
              ? (t.inputSchema as Readonly<Record<string, unknown>>)
              : { type: "object", properties: {} },
          writes: t.writes === true,
          readOnlyHint: t.readOnlyHint !== false,
          destructiveHint: t.destructiveHint === true,
          ...(typeof t.idempotentHint === "boolean" ? { idempotentHint: t.idempotentHint } : {}),
        }))
        .filter((t) => t.name.length > 0)
    : [];

  return Object.freeze({
    id: String(row.id ?? ""),
    kind,
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    source: String(row.source ?? ""),
    enabled: Boolean(row.enabled),
    files: Object.freeze(files),
    manifestSha256: String(row.manifest_sha256 ?? ""),
    endpointUrl: String(row.endpoint_url ?? ""),
    command: Object.freeze(command),
    usesSecrets: Boolean(row.uses_secrets),
    secretKey: String(row.secret_key ?? ""),
    discoveredTools: Object.freeze(discoveredTools),
    enabledTools: Object.freeze(parseTextArray(row.enabled_tools)),
    toolsSchemaHash: String(row.tools_schema_hash ?? ""),
    roles: Object.freeze(normalizeRoles(parseTextArray(row.roles))),
    createdAt: isoStr(row.created_at),
    updatedAt: isoStr(row.updated_at),
  });
}

/**
 * Deterministic 64-char SHA-256 binding hash matched against Core-owned
 * `thermite_settings.agent_extension_approvals[].targetHash`.
 */
export function computeApprovalTargetHash(
  entry: Pick<SkillsMcpEntryRecord, "kind" | "endpointUrl" | "command" | "usesSecrets">,
): string {
  if (entry.kind === "stdio_mcp") {
    return sha256Hex(`stdio_mcp\0${JSON.stringify(entry.command)}`);
  }
  return sha256Hex(
    `${entry.kind}\0${entry.endpointUrl.trim()}\0${entry.usesSecrets ? "secret" : "public"}`,
  );
}

export function makeEntryId(kind: SkillsMcpEntryKind, name: string): string {
  const prefix = kind === "skill_package" ? "skill" : kind === "web_search" ? "search" : "mcp";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const rand = randomBytes(4).toString("hex");
  return `${prefix}-${slug || "entry"}-${rand}`;
}

export function createSkillsMcpStore(sql: PluginSql) {
  async function syncRoleDefaults(
    tx: PluginSql,
    entryId: string,
    roles: readonly AgentExtensionConfigurableRole[],
  ): Promise<void> {
    await qSql(tx, "DELETE FROM skills_mcp_role_defaults WHERE entry_id = $1", [entryId]);
    for (const role of roles) {
      await qSql(
        tx,
        `INSERT INTO skills_mcp_role_defaults (entry_id, role, enabled, updated_at)
         VALUES ($1, $2, TRUE, NOW())
         ON CONFLICT (entry_id, role) DO UPDATE SET enabled = TRUE, updated_at = NOW()`,
        [entryId, role],
      );
    }
  }

  async function init(): Promise<void> {
    for (const stmt of INIT_STATEMENTS) {
      await qSql(sql, stmt);
    }
  }

  async function listEntries(kind?: SkillsMcpEntryKind): Promise<readonly SkillsMcpEntryRecord[]> {
    const rows = kind
      ? await qSql(
          sql,
          "SELECT * FROM skills_mcp_entries WHERE kind = $1 ORDER BY created_at ASC, id ASC",
          [kind],
        )
      : await qSql(sql, "SELECT * FROM skills_mcp_entries ORDER BY created_at ASC, id ASC");
    return rows.map(mapEntryRow);
  }

  async function getEntry(id: string): Promise<SkillsMcpEntryRecord | null> {
    const rows = await qSql(sql, "SELECT * FROM skills_mcp_entries WHERE id = $1 LIMIT 1", [id]);
    const row = rows[0];
    return row ? mapEntryRow(row) : null;
  }

  async function createEntry(input: CreateSkillsMcpEntryInput): Promise<SkillsMcpEntryRecord> {
    const id = input.id?.trim() || makeEntryId(input.kind, input.name);
    const roles = normalizeRoles(input.roles ?? []);
    const enabledTools = [...new Set(input.enabledTools ?? [])];

    const run = async (tx: PluginSql): Promise<SkillsMcpEntryRecord> => {
      const existing = await qSql(tx, "SELECT id FROM skills_mcp_entries WHERE id = $1 LIMIT 1", [
        id,
      ]);
      if (existing.length > 0) {
        throw new ThermiteError("CONFLICT", `Entry "${id}" already exists.`);
      }
      const rows = await qSql(
        tx,
        `INSERT INTO skills_mcp_entries (
           id, kind, name, description, source, enabled,
           files_json, manifest_sha256, endpoint_url, command_json,
           uses_secrets, secret_key, discovered_tools, enabled_tools,
           tools_schema_hash, roles, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::jsonb, $8, $9, $10::jsonb,
           $11, $12, $13::jsonb, $14::text[],
           $15, $16::text[], NOW(), NOW()
         ) RETURNING *`,
        [
          id,
          input.kind,
          input.name,
          input.description ?? "",
          input.source ?? "",
          input.enabled ?? true,
          JSON.stringify(input.files ?? []),
          input.manifestSha256 ?? "",
          input.endpointUrl ?? "",
          JSON.stringify(input.command ?? []),
          Boolean(input.usesSecrets),
          input.secretKey ?? "",
          JSON.stringify(input.discoveredTools ?? []),
          enabledTools,
          input.toolsSchemaHash ?? "",
          roles,
        ],
      );
      await syncRoleDefaults(tx, id, roles);
      const row = rows[0];
      if (!row) throw new ThermiteError("INTERNAL", "Failed to create skills_mcp_entries row.");
      return mapEntryRow(row);
    };

    return sql.begin ? sql.begin(run) : run(sql);
  }

  async function updateEntry(
    id: string,
    patch: UpdateSkillsMcpEntryPatch,
  ): Promise<SkillsMcpEntryRecord> {
    const run = async (tx: PluginSql): Promise<SkillsMcpEntryRecord> => {
      const curRows = await qSql(tx, "SELECT * FROM skills_mcp_entries WHERE id = $1 LIMIT 1", [
        id,
      ]);
      const curRow = curRows[0];
      if (!curRow) {
        throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
      }
      const cur = mapEntryRow(curRow);
      const nextRoles = patch.roles !== undefined ? normalizeRoles(patch.roles) : [...cur.roles];
      const nextEnabledTools =
        patch.enabledTools !== undefined ? [...new Set(patch.enabledTools)] : [...cur.enabledTools];

      const rows = await qSql(
        tx,
        `UPDATE skills_mcp_entries
         SET name = $2,
             description = $3,
             source = $4,
             enabled = $5,
             files_json = $6::jsonb,
             manifest_sha256 = $7,
             endpoint_url = $8,
             command_json = $9::jsonb,
             uses_secrets = $10,
             secret_key = $11,
             discovered_tools = $12::jsonb,
             enabled_tools = $13::text[],
             tools_schema_hash = $14,
             roles = $15::text[],
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          patch.name ?? cur.name,
          patch.description ?? cur.description,
          patch.source ?? cur.source,
          patch.enabled ?? cur.enabled,
          JSON.stringify(patch.files ?? cur.files),
          patch.manifestSha256 ?? cur.manifestSha256,
          patch.endpointUrl ?? cur.endpointUrl,
          JSON.stringify(patch.command ?? cur.command),
          patch.usesSecrets ?? cur.usesSecrets,
          patch.secretKey ?? cur.secretKey,
          JSON.stringify(patch.discoveredTools ?? cur.discoveredTools),
          nextEnabledTools,
          patch.toolsSchemaHash ?? cur.toolsSchemaHash,
          nextRoles,
        ],
      );
      if (patch.roles !== undefined) {
        await syncRoleDefaults(tx, id, nextRoles);
      }
      const updated = rows[0];
      if (!updated) throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
      return mapEntryRow(updated);
    };

    return sql.begin ? sql.begin(run) : run(sql);
  }

  async function deleteEntry(id: string): Promise<SkillsMcpEntryRecord> {
    const rows = await qSql(sql, "DELETE FROM skills_mcp_entries WHERE id = $1 RETURNING *", [id]);
    const deleted = rows[0];
    if (!deleted) {
      throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
    }
    return mapEntryRow(deleted);
  }

  async function getCache(
    cacheKey: string,
  ): Promise<{ payload: Record<string, unknown>; fetchedAt: string } | null> {
    const rows = await qSql(
      sql,
      "SELECT payload_json, fetched_at FROM skills_mcp_catalog_cache WHERE cache_key = $1 LIMIT 1",
      [cacheKey],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      payload: parseJsonVal<Record<string, unknown>>(row.payload_json, {}),
      fetchedAt: isoStr(row.fetched_at),
    };
  }

  async function setCache(cacheKey: string, payload: Record<string, unknown>): Promise<void> {
    await qSql(
      sql,
      `INSERT INTO skills_mcp_catalog_cache (cache_key, payload_json, fetched_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (cache_key) DO UPDATE SET payload_json = EXCLUDED.payload_json, fetched_at = NOW()`,
      [cacheKey, JSON.stringify(payload)],
    );
  }

  return {
    init,
    listEntries,
    getEntry,
    createEntry,
    updateEntry,
    deleteEntry,
    getCache,
    setCache,
  };
}
