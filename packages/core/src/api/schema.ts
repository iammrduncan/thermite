import { z } from "zod";
import type * as P from "../policy/index.ts";
import { capabilityMatches, isGrantActive, isInternalPrincipal } from "../policy/index.ts";
import type { ActionDef } from "./types.ts";

export type JsonSchema = Record<string, unknown>;
export type McpToolAnnotations = {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
};
export type McpToolDescriptor = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations: McpToolAnnotations;
};
export type CompileMcpOptions = P.CapabilityMatchOptions & {
  readonly callerKind?: P.PrincipalKind | P.InternalPrincipalKind;
};

export type SanitizeJsonSchemaOptions = Readonly<{
  /** Strip `$schema` meta-URI keys (default `false`). */
  readonly stripDollarSchema?: boolean;
  /** Recursively strip `"readOnly": true` emitted by Zod `.readonly()` (default `true`). */
  readonly stripReadOnly?: boolean;
  /** Recursively strip Zod's `Number.MAX_SAFE_INTEGER` / `Number.MIN_SAFE_INTEGER` bounds (default `true`). */
  readonly stripSafeIntBounds?: boolean;
  /** Top-level property keys to remove from `properties` and `required`. */
  readonly omitProperties?: readonly string[];
}>;

export type ActionInputJsonSchemaOptions = SanitizeJsonSchemaOptions &
  Readonly<{
    /** Strip `:param` tokens from `def.http.path` out of top-level `properties` and `required` (default `false`). */
    readonly omitPathParams?: boolean;
    /** Forwarded to `z.toJSONSchema(..., { unrepresentable })` (default `"any"`). */
    readonly unrepresentable?: "throw" | "any";
  }>;

export type ActionOutputJsonSchemaOptions = SanitizeJsonSchemaOptions &
  Readonly<{
    /** Forwarded to `z.toJSONSchema(..., { unrepresentable })` (default `"any"`). */
    readonly unrepresentable?: "throw" | "any";
  }>;

type ResolvedSanitizeOptions = Readonly<{
  stripDollarSchema: boolean;
  stripReadOnly: boolean;
  stripSafeIntBounds: boolean;
}>;

const PATH_PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g;
const SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties"]);
const LITERAL_DATA_KEYS = new Set(["enum", "required", "const", "default", "examples"]);

/** Extracts unique `:param` names from an HTTP route path in declaration order. */
export function extractPathParams(path: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of path.matchAll(PATH_PARAM_RE)) {
    const name = m[1];
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function cloneLiteral(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneLiteral);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = cloneLiteral(v);
    }
    return out;
  }
  return value;
}

function walkSchemaNode(node: unknown, opts: ResolvedSanitizeOptions): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => walkSchemaNode(item, opts));
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (opts.stripDollarSchema && k === "$schema") continue;
    if (opts.stripReadOnly && k === "readOnly" && v === true) continue;
    if (opts.stripSafeIntBounds) {
      if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) continue;
      if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) continue;
    }
    if (SCHEMA_MAP_KEYS.has(k) && v && typeof v === "object" && !Array.isArray(v)) {
      const mapped: Record<string, unknown> = {};
      for (const [propKey, propSchema] of Object.entries(v as Record<string, unknown>)) {
        mapped[propKey] = walkSchemaNode(propSchema, opts);
      }
      out[k] = mapped;
      continue;
    }
    if (LITERAL_DATA_KEYS.has(k)) {
      out[k] = cloneLiteral(v);
      continue;
    }
    out[k] = walkSchemaNode(v, opts);
  }
  return out;
}

function omitTopLevelProperties(target: JsonSchema, omitSet: ReadonlySet<string>): JsonSchema {
  if (omitSet.size === 0) return target;
  const out: JsonSchema = { ...target };
  if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    const filteredProps: Record<string, unknown> = {};
    for (const [pk, pv] of Object.entries(out.properties as Record<string, unknown>)) {
      if (!omitSet.has(pk)) filteredProps[pk] = pv;
    }
    out.properties = filteredProps;
  }
  if (Array.isArray(out.required)) {
    const filteredReq = out.required.filter(
      (reqKey) => typeof reqKey === "string" && !omitSet.has(reqKey),
    );
    if (filteredReq.length > 0) {
      out.required = filteredReq;
    } else {
      delete out.required;
    }
  }
  return out;
}

/**
 * Pure JSON Schema sanitizer shared across MCP tool descriptors, OpenAPI, Portal `/docs`,
 * Website `/api/`, and Thermy. Never mutates its input.
 */
export function sanitizeJsonSchema(
  schema: JsonSchema,
  opts?: SanitizeJsonSchemaOptions,
): JsonSchema {
  const resolved: ResolvedSanitizeOptions = {
    stripDollarSchema: opts?.stripDollarSchema ?? false,
    stripReadOnly: opts?.stripReadOnly ?? true,
    stripSafeIntBounds: opts?.stripSafeIntBounds ?? true,
  };
  const walked = walkSchemaNode(schema, resolved) as JsonSchema;
  if (!opts?.omitProperties || opts.omitProperties.length === 0) {
    return walked;
  }
  const omitSet = new Set(opts.omitProperties);
  const pruned = omitTopLevelProperties(walked, omitSet);
  for (const branchKey of ["anyOf", "oneOf"] as const) {
    const branches = pruned[branchKey];
    if (!pruned.properties && Array.isArray(branches)) {
      pruned[branchKey] = branches.map((b) =>
        b && typeof b === "object" && !Array.isArray(b)
          ? omitTopLevelProperties(b as JsonSchema, omitSet)
          : b,
      );
    }
  }
  return pruned;
}

/** Generates a sanitized JSON Schema for an action's input contract. */
export function actionInputJsonSchema(
  d: ActionDef,
  opts?: ActionInputJsonSchemaOptions,
): JsonSchema {
  const raw = z.toJSONSchema(d.input, {
    io: "input",
    unrepresentable: opts?.unrepresentable ?? "any",
  }) as JsonSchema;
  const omitList = [
    ...(opts?.omitPathParams ? extractPathParams(d.http.path) : []),
    ...(opts?.omitProperties ?? []),
  ];
  return sanitizeJsonSchema(raw, {
    stripDollarSchema: opts?.stripDollarSchema ?? false,
    stripReadOnly: opts?.stripReadOnly ?? true,
    stripSafeIntBounds: opts?.stripSafeIntBounds ?? true,
    ...(omitList.length > 0 ? { omitProperties: omitList } : {}),
  });
}

/** Generates a sanitized JSON Schema for an action's output contract. */
export function actionOutputJsonSchema(
  d: ActionDef,
  opts?: ActionOutputJsonSchemaOptions,
): JsonSchema {
  const raw = z.toJSONSchema(d.output, {
    unrepresentable: opts?.unrepresentable ?? "any",
  }) as JsonSchema;
  return sanitizeJsonSchema(raw, {
    stripDollarSchema: opts?.stripDollarSchema ?? false,
    stripReadOnly: opts?.stripReadOnly ?? false,
    stripSafeIntBounds: opts?.stripSafeIntBounds ?? true,
    ...(opts?.omitProperties ? { omitProperties: opts.omitProperties } : {}),
  });
}

export const actionToJsonSchema = (d: ActionDef, opts?: ActionInputJsonSchemaOptions): JsonSchema =>
  actionInputJsonSchema(d, opts);

export const mcpToolName = (d: ActionDef) => d.mcp?.tool ?? d.name.replaceAll(".", "_");
export const cliCommandPath = (d: ActionDef) =>
  d.cli?.path ?? `thermite ${d.name.replaceAll(".", " ").replaceAll("_", "-")}`;

export function compileMcpTools(
  actions: readonly ActionDef[],
  grant: P.PolicyGrant | null | undefined,
  nowMs: number,
  opts?: CompileMcpOptions,
): McpToolDescriptor[] {
  if (isInternalPrincipal(opts?.callerKind) || isInternalPrincipal(grant?.principalKind)) return [];
  const active = isGrantActive(grant, nowMs);
  if (!active.ok) return [];
  return actions
    .filter((d) => active.grant.capabilities.some((c) => capabilityMatches(c, d.capability, opts)))
    .map((d) => ({
      name: mcpToolName(d),
      description: d.description ? `${d.summary} ${d.description}` : d.summary,
      inputSchema: actionInputJsonSchema(d),
      annotations: {
        ...(d.mcp?.readOnly !== undefined ? { readOnlyHint: d.mcp.readOnly } : {}),
        ...(d.mcp?.destructive !== undefined ? { destructiveHint: d.mcp.destructive } : {}),
        ...(d.idempotent !== undefined ? { idempotentHint: d.idempotent } : {}),
      },
    }));
}
