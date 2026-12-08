import { ThermiteError } from "@thermite/core/errors";
import {
  type AgentExtensionTool,
  MAX_EXTENSION_TOOL_OUTPUT_BYTES,
  RESERVED_CORE_TOOL_NAMES,
} from "@thermite/core/plugin";
import { scrubLogText, sliceUtf8HeadTail, utf8ByteLength } from "@thermite/core/telemetry";
import {
  type ResolveHost,
  readResponseTextBounded,
  redactSensitiveText,
  safeHttpsFetch,
} from "./ssrf.ts";
import {
  computeApprovalTargetHash,
  type DiscoveredMcpTool,
  type SkillsMcpEntryRecord,
} from "./store.ts";
import { sha256Hex } from "./zip.ts";

export const MAX_MCP_TOOL_OUTPUT_BYTES = MAX_EXTENSION_TOOL_OUTPUT_BYTES;
const MAX_MCP_ENVELOPE_BYTES = 256 * 1024;
const MCP_TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/;

export type HttpMcpClientOptions = Readonly<{
  isOfflineMode: () => Promise<boolean> | boolean;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
  apiKey?: string | null;
  signal?: AbortSignal;
}>;

export type BuildHttpMcpToolsOptions = Readonly<{
  isOfflineMode: () => Promise<boolean> | boolean;
  getLiveEntry: (id: string) => Promise<SkillsMcpEntryRecord | null>;
  getSecret: (key: string) => Promise<string | null>;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
}>;

/**
 * Returns `true` whenever a discovered MCP tool is annotated as write-capable or destructive.
 * Thermite strictly blocks enabling any such tool (`400 VALIDATION_ERROR`).
 */
export function isMcpToolWriteOrDestructive(
  tool: Pick<DiscoveredMcpTool, "writes" | "readOnlyHint" | "destructiveHint">,
): boolean {
  return tool.writes === true || tool.destructiveHint === true || tool.readOnlyHint === false;
}

/** Deterministic SHA-256 digest of a server's discovered tool catalog for rug-pull detection. */
export function computeToolsSchemaHash(tools: readonly DiscoveredMcpTool[]): string {
  const canonical = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      writes: t.writes,
      readOnlyHint: t.readOnlyHint,
      destructiveHint: t.destructiveHint,
    }));
  return sha256Hex(JSON.stringify(canonical));
}

/** Normalizes untrusted MCP `tools/list` output into strictly validated `DiscoveredMcpTool[]`. */
export function normalizeDiscoveredMcpTools(rawTools: unknown): readonly DiscoveredMcpTool[] {
  if (!Array.isArray(rawTools)) return [];
  const out: DiscoveredMcpTool[] = [];
  const seen = new Set<string>();
  for (const item of rawTools) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name || !MCP_TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const ann =
      rec.annotations && typeof rec.annotations === "object" && !Array.isArray(rec.annotations)
        ? (rec.annotations as Record<string, unknown>)
        : {};
    const writes = rec.writes === true;
    const destructiveHint = rec.destructiveHint === true || ann.destructiveHint === true;
    const readOnlyHint = !(rec.readOnlyHint === false || ann.readOnlyHint === false || writes);
    const idempotentHint =
      typeof rec.idempotentHint === "boolean"
        ? rec.idempotentHint
        : typeof ann.idempotentHint === "boolean"
          ? ann.idempotentHint
          : undefined;
    const inputSchema =
      rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
        ? (rec.inputSchema as Readonly<Record<string, unknown>>)
        : { type: "object", properties: {} };
    const description =
      typeof rec.description === "string" ? scrubLogText(rec.description.trim()).slice(0, 512) : "";
    out.push(
      Object.freeze({
        name,
        description,
        inputSchema,
        writes,
        readOnlyHint,
        destructiveHint,
        ...(idempotentHint !== undefined ? { idempotentHint } : {}),
      }),
    );
    if (out.length >= 128) break;
  }
  return Object.freeze(out);
}

/**
 * Validates a requested per-tool allowlist against discovered tools.
 * Rejects unknown tools, reserved Core tool names, and any write/destructive tool with `400`.
 */
export function validateEnabledToolsSelection(
  discoveredTools: readonly DiscoveredMcpTool[],
  requestedToolNames: readonly string[],
): readonly string[] {
  const byName = new Map(discoveredTools.map((t) => [t.name, t]));
  const reservedLower = new Set([...RESERVED_CORE_TOOL_NAMES].map((n) => n.toLowerCase()));
  const selected: string[] = [];
  const seen = new Set<string>();

  for (const rawName of requestedToolNames) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) {
      throw new ThermiteError("VALIDATION_ERROR", "Tool name in allowlist must be non-empty.");
    }
    if (seen.has(name)) continue;
    const found = byName.get(name);
    if (!found) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Tool "${name}" is not in the server's discovered tools catalog.`,
      );
    }
    if (reservedLower.has(name.toLowerCase())) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Tool "${name}" collides with a reserved Core tool name.`,
      );
    }
    if (isMcpToolWriteOrDestructive(found)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Tool "${name}" is write-capable or destructive and cannot be enabled (read-only tools only).`,
      );
    }
    seen.add(name);
    selected.push(name);
  }
  return Object.freeze(selected);
}

/**
 * Strict allowlist reconciliation after re-discovery:
 * - Newly discovered tools ALWAYS default disabled (never auto-added).
 * - Previously enabled tools that disappeared or flipped write/destructive are auto-revoked.
 */
export function reconcileEnabledToolsAfterDiscovery(
  previousEnabled: readonly string[],
  discoveredTools: readonly DiscoveredMcpTool[],
): readonly string[] {
  const prevSet = new Set(previousEnabled);
  const next: string[] = [];
  for (const tool of discoveredTools) {
    if (!prevSet.has(tool.name)) continue;
    if (isMcpToolWriteOrDestructive(tool)) continue;
    next.push(tool.name);
  }
  return Object.freeze(next);
}

export function capAndScrubMcpOutput(raw: unknown, maxBytes = MAX_MCP_TOOL_OUTPUT_BYTES): string {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  const scrubbed = scrubLogText(redactSensitiveText(text));
  return utf8ByteLength(scrubbed) > maxBytes ? sliceUtf8HeadTail(scrubbed, maxBytes) : scrubbed;
}

function parseJsonRpcEnvelope(contentType: string, rawBody: string): Record<string, unknown> {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    throw new ThermiteError("INTERNAL", "MCP server returned an empty response.");
  }
  let jsonText = trimmed;
  if (contentType.toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:")) {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    jsonText = dataLines.at(-1) ?? "";
    if (!jsonText) {
      throw new ThermiteError("INTERNAL", "MCP event stream contained no JSON-RPC data payload.");
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new ThermiteError("INTERNAL", "MCP server returned invalid JSON-RPC payload.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ThermiteError("INTERNAL", "MCP server JSON-RPC response must be an object.");
  }
  return parsed as Record<string, unknown>;
}

async function sendHttpMcpRpc(
  endpointUrl: string,
  method: string,
  params: Record<string, unknown>,
  opts: HttpMcpClientOptions,
): Promise<Record<string, unknown>> {
  if (await opts.isOfflineMode()) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Offline mode is active; remote HTTP MCP "${method}" request blocked.`,
    );
  }
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
  };
  const res = await safeHttpsFetch(
    endpointUrl,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    {
      baseFetch: opts.baseFetch,
      resolveHost: opts.resolveHost,
      timeoutMs: opts.timeoutMs,
    },
  );
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      "INTERNAL",
      `Remote HTTP MCP server returned HTTP ${res.status} for "${method}".`,
    );
  }
  const text = await readResponseTextBounded(res, MAX_MCP_ENVELOPE_BYTES, "MCP response");
  const env = parseJsonRpcEnvelope(res.headers.get("content-type") ?? "", text);
  if (env.error && typeof env.error === "object") {
    const errObj = env.error as Record<string, unknown>;
    const msg = typeof errObj.message === "string" ? errObj.message : "MCP JSON-RPC error.";
    throw new ThermiteError("INTERNAL", redactSensitiveText(msg));
  }
  const result = env.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { value: result ?? null };
  }
  return result as Record<string, unknown>;
}

/** Discovers tools via Streamable-HTTP JSON-RPC `tools/list` with strict SSRF & offline fail-closed. */
export async function discoverHttpMcpTools(
  endpointUrl: string,
  opts: HttpMcpClientOptions,
): Promise<Readonly<{ tools: readonly DiscoveredMcpTool[]; toolsSchemaHash: string }>> {
  const result = await sendHttpMcpRpc(endpointUrl, "tools/list", {}, opts);
  const tools = normalizeDiscoveredMcpTools(result.tools);
  const toolsSchemaHash = computeToolsSchemaHash(tools);
  return Object.freeze({ tools, toolsSchemaHash });
}

/** Invokes a single allowlisted MCP tool via Streamable-HTTP `tools/call` with 60 KiB output cap. */
export async function callHttpMcpTool(
  endpointUrl: string,
  toolName: string,
  args: unknown,
  opts: HttpMcpClientOptions,
): Promise<string> {
  const argObj =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const result = await sendHttpMcpRpc(
    endpointUrl,
    "tools/call",
    { name: toolName, arguments: argObj },
    opts,
  );
  return capAndScrubMcpOutput(result, MAX_MCP_TOOL_OUTPUT_BYTES);
}

/**
 * Builds Core `AgentExtensionTool[]` for an `http_mcp` entry.
 * Enforces the strict per-tool allowlist in BOTH `getTools()` AND `tool.execute()` fail-closed!
 */
export function buildHttpMcpExtensionTools(
  entry: SkillsMcpEntryRecord,
  opts: BuildHttpMcpToolsOptions,
): readonly AgentExtensionTool[] {
  if (!entry.enabled || entry.kind !== "http_mcp" || !entry.endpointUrl) return [];
  const allowSet = new Set(entry.enabledTools);
  if (allowSet.size === 0) return [];

  const targetHash = computeApprovalTargetHash(entry);
  const permittedTools = entry.discoveredTools.filter(
    (t) => allowSet.has(t.name) && !isMcpToolWriteOrDestructive(t),
  );
  const allowedNames = permittedTools.map((t) => t.name);
  if (allowedNames.length === 0) return [];

  return permittedTools.map((tool) => ({
    name: tool.name,
    description: tool.description || `Read-only MCP tool "${tool.name}" on "${entry.name}".`,
    inputSchema: { ...tool.inputSchema },
    idempotent: true,
    writes: false as const,
    readOnly: true as const,
    destructive: false as const,
    transport: "http_mcp" as const,
    usesSecrets: entry.usesSecrets,
    endpointUrl: entry.endpointUrl,
    approvalEntryId: entry.id,
    approvalTargetHash: targetHash,
    allowedToolNames: allowedNames,
    async execute(input, execCtx) {
      if (execCtx.signal.aborted) {
        throw new ThermiteError("CONFLICT", `MCP tool "${tool.name}" aborted.`);
      }
      if (await opts.isOfflineMode()) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Offline mode is active; remote HTTP MCP tool "${tool.name}" is blocked.`,
        );
      }
      // Fail-closed execution-time allowlist & write/destructive check against live DB state.
      const live = await opts.getLiveEntry(entry.id);
      if (!live?.enabled || live.kind !== "http_mcp") {
        throw new ThermiteError(
          "FORBIDDEN",
          `MCP server "${entry.name}" is disabled or no longer installed.`,
        );
      }
      const liveTool = live.discoveredTools.find((t) => t.name === tool.name);
      if (
        !liveTool ||
        !live.enabledTools.includes(tool.name) ||
        isMcpToolWriteOrDestructive(liveTool)
      ) {
        throw new ThermiteError(
          "FORBIDDEN",
          `MCP tool "${tool.name}" is not in the active read-only allowlist.`,
        );
      }
      const apiKey =
        live.usesSecrets && live.secretKey ? await opts.getSecret(live.secretKey) : null;
      return callHttpMcpTool(live.endpointUrl, tool.name, input, {
        isOfflineMode: opts.isOfflineMode,
        baseFetch: opts.baseFetch,
        resolveHost: opts.resolveHost,
        timeoutMs: opts.timeoutMs,
        apiKey,
        signal: execCtx.signal,
      });
    },
  }));
}
