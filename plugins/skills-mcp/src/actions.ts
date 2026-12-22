import { definePluginAction, isDirectOwnerSessionAuth } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import { isValidSafeHttpsUrl } from "@thermite/core/net";
import {
  AGENT_EXTENSION_CONFIGURABLE_ROLES,
  CampaignExtensionOverrideSchema,
  type PluginApi,
  type RouteReq,
  verifySkillPackage,
} from "@thermite/core/plugin";
import { z } from "zod";
import {
  fetchRemoteSkillPackage,
  loadBuiltInStarterPacks,
  resolveEffectiveMatrix,
  validateEntryRoles,
} from "./catalog.ts";
import {
  computeToolsSchemaHash,
  discoverHttpMcpTools,
  isMcpToolWriteOrDestructive,
  normalizeDiscoveredMcpTools,
  reconcileEnabledToolsAfterDiscovery,
  validateEnabledToolsSelection,
} from "./mcp-client.ts";
import { assertSafeHttpsUrl, type ResolveHost } from "./ssrf.ts";
import { type StdioMcpRunner, validateStdioCommand } from "./stdio-runner.ts";
import {
  computeApprovalTargetHash,
  makeEntryId,
  SKILLS_MCP_ENTRY_KINDS,
  type SkillsMcpEntryRecord,
  type SkillsMcpStore,
} from "./store.ts";
import { ingestSkillFilesJson, parseSkillZipBase64, sha256Hex } from "./zip.ts";

const LEGACY_WEB_SEARCH_DEPRECATION_MSG =
  "Legacy web_search entries in skills-mcp are deprecated and removed. Configure web search providers in the bundled web plugin (Setup › Web)." as const;

export type RegisterSkillsMcpOptions = Readonly<{
  store: SkillsMcpStore;
  stdioRunner: StdioMcpRunner;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
}>;

const NO_STORE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

const RoleSchema = z.enum(AGENT_EXTENSION_CONFIGURABLE_ROLES);
const KindSchema = z.enum(SKILLS_MCP_ENTRY_KINDS);

const SkillFileOutSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  utf8Bytes: z.number().int().nonnegative(),
  executable: z.literal(false),
  contentUtf8: z.string().optional(),
});

const DiscoveredToolOutSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  writes: z.boolean(),
  readOnlyHint: z.boolean(),
  destructiveHint: z.boolean(),
  idempotentHint: z.boolean().optional(),
});

const EntryOutSchema = z.object({
  id: z.string(),
  kind: KindSchema,
  name: z.string(),
  description: z.string(),
  source: z.string(),
  enabled: z.boolean(),
  files: z.array(SkillFileOutSchema),
  totalBytes: z.number().int().nonnegative(),
  manifestSha256: z.string(),
  endpointUrl: z.string(),
  command: z.array(z.string()),
  usesSecrets: z.boolean(),
  targetHash: z.string(),
  discoveredTools: z.array(DiscoveredToolOutSchema),
  enabledTools: z.array(z.string()),
  toolsSchemaHash: z.string(),
  roles: z.array(RoleSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const LIST_INPUT = z.object({
  kind: KindSchema.optional(),
});

const LIST_OUTPUT = z.object({
  entries: z.array(EntryOutSchema),
  offlineMode: z.boolean(),
  legacyWebSearchIgnored: z.number().int().nonnegative().optional(),
});

const RAW_FILE_IN = z.object({
  path: z.string().min(1).max(256),
  contentUtf8: z.string(),
  isSymlink: z.boolean().optional(),
});

const ADD_INPUT = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  kind: KindSchema,
  name: z.string().trim().min(1).max(128),
  description: z.string().max(1024).optional(),
  source: z.string().max(2048).optional(),
  enabled: z.boolean().optional(),
  files: z.array(RAW_FILE_IN).max(32).optional(),
  zipBase64: z.string().optional(),
  endpointUrl: z.string().trim().max(2048).optional(),
  command: z.array(z.string()).max(32).optional(),
  apiKey: z.string().max(4096).optional(),
  usesSecrets: z.boolean().optional(),
  discoveredTools: z.array(z.record(z.string(), z.unknown())).max(128).optional(),
  roles: z.array(z.string()).max(16).optional(),
  discoverOnAdd: z.boolean().optional(),
});

const ADD_OUTPUT = z.object({
  entry: EntryOutSchema,
});

const TOGGLE_INPUT = z.object({
  id: z.string().trim().min(1).max(128),
  enabled: z.boolean().optional(),
  roles: z.array(z.string()).max(16).optional(),
  enabledTools: z.array(z.string()).max(128).optional(),
});

const TOGGLE_OUTPUT = z.object({
  entry: EntryOutSchema,
});

const REMOVE_INPUT = z.object({
  id: z.string().trim().min(1).max(128),
});

const REMOVE_OUTPUT = z.object({
  id: z.string(),
  removed: z.literal(true),
});

const PATCH_ENTRY_BODY = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    description: z.string().max(1024).optional(),
    enabled: z.boolean().optional(),
    endpointUrl: z.string().trim().max(2048).optional(),
    command: z.array(z.string()).max(32).optional(),
    apiKey: z.string().max(4096).optional(),
    clearSecret: z.boolean().optional(),
  })
  .strict();

const PATCH_TOOLS_BODY = z
  .object({
    enabledTools: z.array(z.string()).max(128).optional(),
    action: z.enum(["enable_all", "disable_all"]).optional(),
  })
  .strict()
  .refine(
    (v) => v.enabledTools !== undefined || v.action !== undefined,
    "Must specify enabledTools or action.",
  );

const PATCH_ROLES_BODY = z
  .object({
    roles: z.array(z.string()).max(16),
  })
  .strict();

const UPLOAD_SKILL_BODY = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(128),
    description: z.string().max(1024).optional(),
    source: z.string().max(2048).optional(),
    roles: z.array(z.string()).max(16).optional(),
    files: z.array(RAW_FILE_IN).max(32).optional(),
    zipBase64: z.string().optional(),
  })
  .strict()
  .refine(
    (v) => v.files !== undefined || v.zipBase64 !== undefined,
    "Must provide either files[] or zipBase64.",
  );

const RESOLVE_EFFECTIVE_BODY = z
  .object({
    override: CampaignExtensionOverrideSchema.optional(),
  })
  .strict();

const ENTRY_PATH_RE = /^\/v1\/plugins\/skills-mcp\/entries\/([^/]+)(?:\/(tools|roles|test))?$/;

function extractEntryId(path: string): string {
  const match = ENTRY_PATH_RE.exec(path);
  if (!match?.[1]) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid entry route path "${path}".`);
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Malformed percent-encoding in entry id.");
  }
}

function assertNotWebPairingRoute(req: RouteReq): void {
  if (req.auth?.viaWebPairing === true) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Direct interactive owner session required (Web-Pairing sessions are blocked).",
    );
  }
}

export function serializeEntry(
  entry: SkillsMcpEntryRecord,
  includeFileContent = false,
): z.output<typeof EntryOutSchema> {
  const totalBytes = entry.files.reduce((sum, f) => sum + f.utf8Bytes, 0);
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    description: entry.description,
    source: entry.source,
    enabled: entry.enabled,
    files: entry.files.map((f) => ({
      path: f.path,
      sha256: f.sha256,
      utf8Bytes: f.utf8Bytes,
      executable: false as const,
      ...(includeFileContent ? { contentUtf8: f.contentUtf8 } : {}),
    })),
    totalBytes,
    manifestSha256: entry.manifestSha256,
    endpointUrl: entry.endpointUrl,
    command: [...entry.command],
    usesSecrets: entry.usesSecrets,
    targetHash:
      entry.kind === "skill_package" ? entry.manifestSha256 : computeApprovalTargetHash(entry),
    discoveredTools: entry.discoveredTools.map((tool) => ({
      ...tool,
      inputSchema: { ...tool.inputSchema },
    })),
    enabledTools: [...entry.enabledTools],
    toolsSchemaHash: entry.toolsSchemaHash,
    roles: [...entry.roles],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export function registerSkillsMcpActionsAndRoutes(
  t: PluginApi,
  opts: RegisterSkillsMcpOptions,
): void {
  const { store, stdioRunner, baseFetch, resolveHost, timeoutMs } = opts;

  async function addEntryInternal(
    input: z.output<typeof ADD_INPUT>,
    signal?: AbortSignal,
  ): Promise<SkillsMcpEntryRecord> {
    if (input.kind === "web_search") {
      throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
    }
    const apiKey = input.apiKey?.trim() ?? "";
    const usesSecrets =
      input.kind === "skill_package"
        ? false
        : input.kind === "stdio_mcp"
          ? false
          : apiKey.length > 0 || input.usesSecrets === true;

    const defaultRoles =
      input.roles !== undefined
        ? validateEntryRoles(input.kind, usesSecrets, input.roles)
        : input.kind === "skill_package"
          ? (["worker_code", "teacher"] as const)
          : input.kind === "stdio_mcp" || usesSecrets
            ? ([] as const)
            : (["worker_research", "teacher"] as const);

    const entryId = input.id?.trim() || makeEntryId(input.kind, input.name);
    const secretKey = usesSecrets ? `entry_${entryId}` : "";

    if (input.kind === "skill_package") {
      const parsed = input.zipBase64
        ? parseSkillZipBase64(input.zipBase64)
        : input.files
          ? ingestSkillFilesJson(input.files)
          : input.source?.trim()
            ? (
                await fetchRemoteSkillPackage(input.source.trim(), {
                  isOfflineMode: () => t.isOfflineMode(),
                  baseFetch,
                  resolveHost,
                  timeoutMs,
                  signal,
                })
              ).parsed
            : null;
      if (!parsed) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "skill_package requires files[], zipBase64, or a remote HTTPS / skills.sh source.",
        );
      }
      return store.createEntry({
        id: entryId,
        kind: "skill_package",
        name: input.name,
        description: input.description ?? "",
        source:
          input.source?.trim() || (input.zipBase64 ? "Uploaded package (.zip)" : "Local package"),
        enabled: input.enabled ?? true,
        files: parsed.files,
        manifestSha256: parsed.manifestSha256,
        roles: defaultRoles,
      });
    }

    if (input.kind === "stdio_mcp") {
      const command = validateStdioCommand(input.command);
      const discovered = input.discoveredTools
        ? normalizeDiscoveredMcpTools(input.discoveredTools)
        : [];
      const toolsSchemaHash = discovered.length > 0 ? computeToolsSchemaHash(discovered) : "";
      return store.createEntry({
        id: entryId,
        kind: "stdio_mcp",
        name: input.name,
        description: input.description ?? "",
        source: input.source?.trim() || command.join(" "),
        enabled: input.enabled ?? true,
        command,
        usesSecrets: false,
        secretKey: "",
        discoveredTools: discovered,
        enabledTools: [], // Strict allowlist: newly discovered tools ALWAYS default disabled!
        toolsSchemaHash,
        roles: defaultRoles,
      });
    }

    // http_mcp
    const endpointUrl = input.endpointUrl?.trim() ?? "";
    if (!endpointUrl) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `${input.kind} requires a public HTTPS endpointUrl.`,
      );
    }
    const offline = await t.isOfflineMode();
    if (offline) {
      if (!isValidSafeHttpsUrl(endpointUrl)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Blocked unsafe or non-public HTTPS URL: "${endpointUrl}".`,
        );
      }
    } else {
      await assertSafeHttpsUrl(endpointUrl, { resolveHost });
    }

    let discovered = input.discoveredTools
      ? normalizeDiscoveredMcpTools(input.discoveredTools)
      : [];
    let toolsSchemaHash = discovered.length > 0 ? computeToolsSchemaHash(discovered) : "";

    if (input.kind === "http_mcp" && input.discoverOnAdd === true) {
      const probe = await discoverHttpMcpTools(endpointUrl, {
        isOfflineMode: () => t.isOfflineMode(),
        baseFetch,
        resolveHost,
        timeoutMs,
        apiKey: apiKey || null,
        signal,
      });
      discovered = [...probe.tools];
      toolsSchemaHash = probe.toolsSchemaHash;
    }

    if (apiKey && secretKey) {
      await t.secrets.set(secretKey, apiKey);
    }

    try {
      return await store.createEntry({
        id: entryId,
        kind: input.kind,
        name: input.name,
        description: input.description ?? "",
        source: input.source?.trim() || endpointUrl,
        enabled: input.enabled ?? true,
        endpointUrl,
        usesSecrets,
        secretKey,
        discoveredTools: discovered,
        enabledTools: [], // Strict allowlist: newly discovered tools default disabled!
        toolsSchemaHash,
        roles: defaultRoles,
      });
    } catch (err) {
      if (apiKey && secretKey) {
        await t.secrets.set(secretKey, null).catch(() => undefined);
      }
      throw err;
    }
  }

  async function testEntryInternal(
    id: string,
    signal?: AbortSignal,
  ): Promise<Readonly<{ ok: true; entry: SkillsMcpEntryRecord; summary: string }>> {
    const entry = await store.getEntry(id);
    if (!entry) {
      throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
    }

    if (entry.kind === "skill_package") {
      const verified = verifySkillPackage(
        {
          id: entry.id,
          name: entry.name,
          manifestSha256: entry.manifestSha256,
          files: entry.files,
        },
        sha256Hex,
      );
      if (!verified.ok) {
        throw new ThermiteError("VALIDATION_ERROR", `Skill verification failed: ${verified.error}`);
      }
      return {
        ok: true,
        entry,
        summary: `Verified ${verified.skill.files.length} static UTF-8 file(s) · sha256:${verified.skill.manifestSha256.slice(0, 12)}`,
      };
    }

    if (entry.kind === "http_mcp") {
      const apiKey =
        entry.usesSecrets && entry.secretKey ? await t.secrets.get(entry.secretKey) : null;
      const { tools, toolsSchemaHash } = await discoverHttpMcpTools(entry.endpointUrl, {
        isOfflineMode: () => t.isOfflineMode(),
        baseFetch,
        resolveHost,
        timeoutMs,
        apiKey,
        signal,
      });
      const nextEnabled = reconcileEnabledToolsAfterDiscovery(entry.enabledTools, tools);
      const updated = await store.updateEntry(entry.id, {
        discoveredTools: tools,
        enabledTools: nextEnabled,
        toolsSchemaHash,
      });
      return {
        ok: true,
        entry: updated,
        summary: `Connected · ${tools.length} tool(s) discovered (${nextEnabled.length} enabled)`,
      };
    }

    if (entry.kind === "stdio_mcp") {
      const { tools, toolsSchemaHash } = await stdioRunner.listTools(
        entry.id,
        entry.command,
        signal,
      );
      const nextEnabled = reconcileEnabledToolsAfterDiscovery(entry.enabledTools, tools);
      const updated = await store.updateEntry(entry.id, {
        discoveredTools: tools,
        enabledTools: nextEnabled,
        toolsSchemaHash,
      });
      return {
        ok: true,
        entry: updated,
        summary: `Connected (stdio) · ${tools.length} tool(s) discovered (${nextEnabled.length} enabled)`,
      };
    }

    // Legacy web_search entries are deprecated and no longer executed
    throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
  }

  // ---------------------------------------------------------------------------
  // 1. Register 4 Plugin Actions (`skills-mcp.{list,add,toggle,remove}`)
  // ---------------------------------------------------------------------------
  t.registerActions([
    definePluginAction(
      {
        name: "skills-mcp.list",
        summary: "List installed static skill packages and read-only MCP servers.",
        capability: "skills-mcp:read",
        idempotent: true,
        mcp: { readOnly: true },
        http: { method: "GET", path: "/v1/plugins/skills-mcp/actions/list" },
        input: LIST_INPUT,
        output: LIST_OUTPUT,
      },
      async (input) => {
        const [allEntries, offlineMode] = await Promise.all([
          store.listEntries(input.kind),
          t.isOfflineMode(),
        ]);
        const activeEntries = allEntries.filter((e) => e.kind !== "web_search");
        const legacyWebSearchIgnored = allEntries.length - activeEntries.length;
        return {
          entries: activeEntries.map((e) => serializeEntry(e, false)),
          offlineMode,
          ...(legacyWebSearchIgnored > 0 ? { legacyWebSearchIgnored } : {}),
        };
      },
    ),

    definePluginAction(
      {
        name: "skills-mcp.add",
        summary: "Install a static skill package or read-only MCP server.",
        capability: "skills-mcp:write",
        http: { method: "POST", path: "/v1/plugins/skills-mcp/actions/add", status: 201 },
        input: ADD_INPUT,
        output: ADD_OUTPUT,
      },
      async (input, ctx) => {
        const sensitive =
          input.kind === "stdio_mcp" || Boolean(input.apiKey?.trim()) || input.usesSecrets === true;
        if (sensitive && !isDirectOwnerSessionAuth(ctx.auth)) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Interactive owner session required to add stdio_mcp or secret-bearing entries.",
          );
        }
        const entry = await addEntryInternal(input);
        return { entry: serializeEntry(entry, false) };
      },
    ),

    definePluginAction(
      {
        name: "skills-mcp.toggle",
        summary:
          "Enable/disable a Skills & MCP entry, update its role bindings, or update its per-tool read-only allowlist.",
        capability: "skills-mcp:write",
        idempotent: true,
        http: { method: "POST", path: "/v1/plugins/skills-mcp/actions/toggle" },
        input: TOGGLE_INPUT,
        output: TOGGLE_OUTPUT,
      },
      async (input, ctx) => {
        const existing = await store.getEntry(input.id);
        if (!existing) {
          throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${input.id}" not found.`);
        }
        if (existing.kind === "web_search") {
          throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
        }
        const isSensitive = existing.kind === "stdio_mcp" || existing.usesSecrets;
        const enablesSensitive =
          isSensitive &&
          (input.enabled === true ||
            Boolean(input.roles?.includes("teacher")) ||
            (input.enabledTools?.length ?? 0) > 0);
        if (enablesSensitive && !isDirectOwnerSessionAuth(ctx.auth)) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Interactive owner session required to enable or bind stdio_mcp or secret-bearing entries.",
          );
        }
        const nextRoles =
          input.roles !== undefined
            ? validateEntryRoles(existing.kind, existing.usesSecrets, input.roles)
            : undefined;
        const nextTools =
          input.enabledTools !== undefined
            ? validateEnabledToolsSelection(existing.discoveredTools, input.enabledTools)
            : undefined;
        const updated = await store.updateEntry(existing.id, {
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(nextRoles !== undefined ? { roles: nextRoles } : {}),
          ...(nextTools !== undefined ? { enabledTools: nextTools } : {}),
        });
        return { entry: serializeEntry(updated, false) };
      },
    ),

    definePluginAction(
      {
        name: "skills-mcp.remove",
        summary: "Remove an installed skill package or MCP server.",
        capability: "skills-mcp:write",
        mcp: { destructive: true },
        http: { method: "DELETE", path: "/v1/plugins/skills-mcp/actions/remove/:id" },
        input: REMOVE_INPUT,
        output: REMOVE_OUTPUT,
      },
      async (input, ctx) => {
        const existing = await store.getEntry(input.id);
        if (!existing) {
          throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${input.id}" not found.`);
        }
        if (
          (existing.kind === "stdio_mcp" || existing.usesSecrets) &&
          !isDirectOwnerSessionAuth(ctx.auth)
        ) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Interactive owner session required to remove stdio_mcp or secret-bearing entries.",
          );
        }
        const removed = await store.deleteEntry(existing.id);
        if (removed.secretKey) {
          await t.secrets.set(removed.secretKey, null);
        }
        return { id: removed.id, removed: true as const };
      },
    ),
  ]);

  // ---------------------------------------------------------------------------
  // 2. Register Owner-Session UI Management Routes (`auth: "owner"` everywhere)
  // ---------------------------------------------------------------------------
  t.route(
    "GET",
    "/entries",
    async (req) => {
      assertNotWebPairingRoute(req);
      const [allEntries, offlineMode] = await Promise.all([store.listEntries(), t.isOfflineMode()]);
      const activeEntries = allEntries.filter((e) => e.kind !== "web_search");
      const legacyWebSearchIgnored = allEntries.length - activeEntries.length;
      const starterPacks = loadBuiltInStarterPacks().map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        source: p.source,
        fileCount: p.parsed.files.length,
        totalBytes: p.parsed.totalBytes,
        manifestSha256: p.parsed.manifestSha256,
      }));
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          entries: activeEntries.map((e) => serializeEntry(e, true)),
          offlineMode,
          starterPacks,
          ...(legacyWebSearchIgnored > 0 ? { legacyWebSearchIgnored } : {}),
        },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "POST",
    "/entries",
    async (req) => {
      assertNotWebPairingRoute(req);
      const parsed = ADD_INPUT.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid Skills/MCP entry payload.", {
          issues: parsed.error.issues,
        });
      }
      const entry = await addEntryInternal(parsed.data, req.signal);
      return {
        status: 201,
        headers: NO_STORE_HEADERS,
        body: { entry: serializeEntry(entry, true) },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "PATCH",
    "/entries/:id",
    async (req) => {
      assertNotWebPairingRoute(req);
      const id = extractEntryId(req.path);
      const parsed = PATCH_ENTRY_BODY.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid entry patch payload.", {
          issues: parsed.error.issues,
        });
      }
      const existing = await store.getEntry(id);
      if (!existing) {
        throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
      }
      if (existing.kind === "web_search") {
        throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
      }
      const patch = parsed.data;
      let nextEndpointUrl = existing.endpointUrl;
      let nextCommand: readonly string[] = existing.command;
      let targetChanged = false;

      if (patch.endpointUrl !== undefined && existing.kind === "http_mcp") {
        const offline = await t.isOfflineMode();
        if (offline) {
          if (!isValidSafeHttpsUrl(patch.endpointUrl)) {
            throw new ThermiteError(
              "FORBIDDEN",
              `Blocked unsafe or non-public HTTPS URL: "${patch.endpointUrl}".`,
            );
          }
        } else {
          await assertSafeHttpsUrl(patch.endpointUrl, { resolveHost });
        }
        if (patch.endpointUrl !== existing.endpointUrl) {
          nextEndpointUrl = patch.endpointUrl;
          targetChanged = true;
        }
      }

      if (patch.command !== undefined && existing.kind === "stdio_mcp") {
        const validated = validateStdioCommand(patch.command);
        if (JSON.stringify(validated) !== JSON.stringify(existing.command)) {
          nextCommand = validated;
          targetChanged = true;
        }
      }

      let nextUsesSecrets = existing.usesSecrets;
      let nextSecretKey = existing.secretKey;
      if (patch.clearSecret && existing.secretKey) {
        await t.secrets.set(existing.secretKey, null);
        nextUsesSecrets = false;
        nextSecretKey = "";
      } else if (
        patch.apiKey?.trim() &&
        existing.kind !== "skill_package" &&
        existing.kind !== "stdio_mcp"
      ) {
        nextSecretKey = existing.secretKey || `entry_${existing.id}`;
        await t.secrets.set(nextSecretKey, patch.apiKey.trim());
        nextUsesSecrets = true;
      }

      // If entry became secret-bearing, strip `worker_research` automatically to preserve Trust-Wall.
      const nextRoles =
        nextUsesSecrets && !existing.usesSecrets
          ? existing.roles.filter((r) => r === "teacher")
          : existing.roles;

      const updated = await store.updateEntry(existing.id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        endpointUrl: nextEndpointUrl,
        command: nextCommand,
        usesSecrets: nextUsesSecrets,
        secretKey: nextSecretKey,
        roles: nextRoles,
        // Changing server endpoint/command resets enabledTools fail-closed until re-discovered.
        ...(targetChanged ? { enabledTools: [] } : {}),
      });
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { entry: serializeEntry(updated, true) },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "DELETE",
    "/entries/:id",
    async (req) => {
      assertNotWebPairingRoute(req);
      const id = extractEntryId(req.path);
      const removed = await store.deleteEntry(id);
      if (removed.secretKey) {
        await t.secrets.set(removed.secretKey, null);
      }
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { id: removed.id, removed: true },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "PATCH",
    "/entries/:id/tools",
    async (req) => {
      assertNotWebPairingRoute(req);
      const id = extractEntryId(req.path);
      const parsed = PATCH_TOOLS_BODY.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid tool allowlist payload.", {
          issues: parsed.error.issues,
        });
      }
      const existing = await store.getEntry(id);
      if (!existing) {
        throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
      }
      if (existing.kind === "skill_package") {
        throw new ThermiteError("VALIDATION_ERROR", "Skill packages do not expose MCP tools.");
      }
      if (existing.kind === "web_search") {
        throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
      }

      let nextEnabledTools: readonly string[];
      if (parsed.data.action === "disable_all") {
        nextEnabledTools = [];
      } else if (parsed.data.action === "enable_all") {
        const readOnlyNames = existing.discoveredTools
          .filter((tool) => !isMcpToolWriteOrDestructive(tool))
          .map((tool) => tool.name);
        nextEnabledTools = validateEnabledToolsSelection(existing.discoveredTools, readOnlyNames);
      } else {
        nextEnabledTools = validateEnabledToolsSelection(
          existing.discoveredTools,
          parsed.data.enabledTools ?? [],
        );
      }

      const updated = await store.updateEntry(existing.id, {
        enabledTools: nextEnabledTools,
      });
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { entry: serializeEntry(updated, true) },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "PATCH",
    "/entries/:id/roles",
    async (req) => {
      assertNotWebPairingRoute(req);
      const id = extractEntryId(req.path);
      const parsed = PATCH_ROLES_BODY.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid roles payload.", {
          issues: parsed.error.issues,
        });
      }
      const existing = await store.getEntry(id);
      if (!existing) {
        throw new ThermiteError("NOT_FOUND", `Skills/MCP entry "${id}" not found.`);
      }
      if (existing.kind === "web_search") {
        throw new ThermiteError("VALIDATION_ERROR", LEGACY_WEB_SEARCH_DEPRECATION_MSG);
      }
      const validatedRoles = validateEntryRoles(
        existing.kind,
        existing.usesSecrets,
        parsed.data.roles,
      );
      const updated = await store.updateEntry(existing.id, { roles: validatedRoles });
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { entry: serializeEntry(updated, true) },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "POST",
    "/entries/:id/test",
    async (req) => {
      assertNotWebPairingRoute(req);
      const id = extractEntryId(req.path);
      const res = await testEntryInternal(id, req.signal);
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          ok: res.ok,
          summary: res.summary,
          entry: serializeEntry(res.entry, true),
        },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "POST",
    "/skills/upload",
    async (req) => {
      assertNotWebPairingRoute(req);
      const parsed = UPLOAD_SKILL_BODY.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid skill upload payload.", {
          issues: parsed.error.issues,
        });
      }
      const data = parsed.data;
      const pkg = data.zipBase64
        ? parseSkillZipBase64(data.zipBase64)
        : ingestSkillFilesJson(data.files ?? []);
      const roles =
        data.roles !== undefined
          ? validateEntryRoles("skill_package", false, data.roles)
          : (["worker_code", "teacher"] as const);
      const id = data.id?.trim() || makeEntryId("skill_package", data.name);
      const entry = await store.createEntry({
        id,
        kind: "skill_package",
        name: data.name,
        description: data.description ?? "",
        source:
          data.source?.trim() || (data.zipBase64 ? "Uploaded package (.zip)" : "Uploaded files"),
        enabled: true,
        files: pkg.files,
        manifestSha256: pkg.manifestSha256,
        roles,
      });
      return {
        status: 201,
        headers: NO_STORE_HEADERS,
        body: { entry: serializeEntry(entry, true) },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "GET",
    "/catalog",
    async (req) => {
      assertNotWebPairingRoute(req);
      const offlineMode = await t.isOfflineMode();
      const starterPacks = loadBuiltInStarterPacks().map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        source: p.source,
        fileCount: p.parsed.files.length,
        totalBytes: p.parsed.totalBytes,
        manifestSha256: p.parsed.manifestSha256,
        defaultRoles: [...p.defaultRoles],
      }));
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { offlineMode, starterPacks },
      };
    },
    { auth: "owner" },
  );

  t.route(
    "POST",
    "/resolve-effective",
    async (req) => {
      assertNotWebPairingRoute(req);
      const parsed = RESOLVE_EFFECTIVE_BODY.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid resolve-effective payload.", {
          issues: parsed.error.issues,
        });
      }
      const entries = await store.listEntries();
      const effectiveByRole = resolveEffectiveMatrix(entries, parsed.data.override);
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { effectiveByRole },
      };
    },
    { auth: "owner" },
  );
}
