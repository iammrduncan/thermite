import { readFileSync } from "node:fs";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import * as P from "@thermite/core/policy";
import { z } from "zod";

type S = string;
type Obj = Record<S, unknown>;
type Schema = Api.JsonSchema;
export type CoverageKey = P.PolicyProfileName | P.InternalPrincipalKind;
export type PolicyCoverageMap = Readonly<Record<CoverageKey, boolean>>;
export type CatalogActionEntry = Readonly<{
  name: S;
  group: S;
  summary: S;
  capability: S;
  idempotent: boolean;
  http: { readonly method: S; readonly path: S; readonly pathParams: readonly S[] };
  mcp: {
    readonly exposed: true;
    readonly tool: S;
    readonly readOnly: boolean;
    readonly destructive: boolean;
  };
  cli: { readonly command: S };
  inputSchema: Schema;
  outputSchema: Schema;
  exampleInput: Obj;
  policyCoverage: PolicyCoverageMap;
}>;
export type SpecialEndpointEntry = Readonly<{
  id: S;
  method: S;
  path: S;
  group: "auth" | "system" | "machines";
  summary: S;
  auth: S;
  mcpCovered: false;
  reason: S;
  tryable: boolean;
  exampleInput?: Obj;
  inputSchema?: Schema;
  outputSchema?: Schema;
}>;
export type ApiCatalog = Readonly<{
  version: S;
  actions: readonly CatalogActionEntry[];
  specialEndpoints: readonly SpecialEndpointEntry[];
  summary: Readonly<{
    totalActions: number;
    mcpExposedCount: number;
    nonMcpEndpoints: number;
    byProfile: Readonly<Record<CoverageKey, number>>;
  }>;
}>;

const PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g;
const TAGS =
  "auth system campaigns runs attempts promotions needs machines kb settings tokens plugins terminal".split(
    " ",
  );
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const strip = ({ $schema: _, ...rest }: Schema): Schema => rest;
const pParams = (p: S) => Array.from(p.matchAll(PARAM_RE), (m) => m[1] ?? "").filter(Boolean);
const oaPath = (p: S) => p.replace(PARAM_RE, "{$1}");
const groupOf = (d: Api.ActionDef) => d.name.split(".")[0] || "plugins";
const strObj = (keys: S, req = keys): Schema => {
  const prop = (k: S) => (k === "ok" || k === "valid" ? { type: "boolean" } : { type: "string" });
  return {
    type: "object",
    properties: Object.fromEntries(keys.split(" ").map((k) => [k, prop(k)])),
    required: req.split(" "),
  };
};
const LOGIN_IN = strObj("username password");
const LOGIN_OUT = strObj("ownerId username expiresAt");
const MCP_IN: Schema = {
  type: "object",
  properties: {
    jsonrpc: { const: "2.0" },
    id: { type: "integer" },
    method: { type: "string" },
    params: { type: "object" },
  },
  required: ["jsonrpc", "method"],
};
const sp = (
  spec: `${S}|${S}|${S}|${"auth" | "system" | "machines"}|${S}`,
  summary: S,
  reason: S,
  extra?: Partial<
    Pick<SpecialEndpointEntry, "tryable" | "exampleInput" | "inputSchema" | "outputSchema">
  >,
): SpecialEndpointEntry => {
  const [id, method, path, group, auth] = spec.split("|") as [
    S,
    S,
    S,
    "auth" | "system" | "machines",
    S,
  ];
  return {
    id,
    method,
    path,
    group,
    auth,
    summary,
    reason,
    mcpCovered: false,
    tryable: extra?.tryable ?? true,
    ...extra,
  };
};

const SPECIAL: readonly SpecialEndpointEntry[] = [
  sp(
    "system.health|GET|/v1/health|system|none",
    "Liveness probe returning version, NATS URL, WS fallback, and bus CA.",
    "Unauthenticated HTTP probe for load balancers, containers, and runner bootstrap.",
    {
      outputSchema: strObj(
        "ok version natsUrl wsFallbackUrl busCaPem",
        "ok version natsUrl wsFallbackUrl",
      ),
    },
  ),
  sp(
    "auth.bootstrap|POST|/v1/auth/bootstrap|auth|none",
    "One-time owner account creation issuing an HttpOnly session cookie.",
    "First-run credential bootstrap sets browser cookie before any PolicyGrant token exists.",
    {
      exampleInput: { username: "owner", password: "thermite-dev-password" },
      inputSchema: LOGIN_IN,
      outputSchema: LOGIN_OUT,
    },
  ),
  sp(
    "auth.login|POST|/v1/auth/login|auth|none",
    "Authenticate owner credentials and issue an HttpOnly session cookie.",
    "Interactive browser cookie login; MCP callers authenticate with Bearer PolicyGrant tokens.",
    {
      exampleInput: { username: "owner", password: "thermite-dev" },
      inputSchema: LOGIN_IN,
      outputSchema: LOGIN_OUT,
    },
  ),
  sp(
    "auth.logout|POST|/v1/auth/logout|auth|session_cookie",
    "Invalidate the current browser session and clear its cookie.",
    "Browser cookie lifecycle route; stateless MCP tokens are revoked via tokens.revoke.",
    { exampleInput: {}, outputSchema: strObj("ok") },
  ),
  sp(
    "auth.me|GET|/v1/auth/me|auth|bearer_or_session",
    "Inspect the authenticated principal and active PolicyGrant.",
    "HTTP auth introspection helper used by web UIs and diagnostics to verify credentials.",
    {
      outputSchema: {
        type: "object",
        properties: { principalId: { type: "string" }, grant: { type: "object" } },
        required: ["principalId", "grant"],
      },
    },
  ),
  sp(
    "machines.preflight|POST|/v1/machines/preflight|machines|join_token",
    "Non-destructively check a runner join token before enrollment.",
    "Pre-enrollment runner bootstrap check using a one-time join token before any PolicyGrant exists.",
    {
      exampleInput: { token: "thm_join_example" },
      inputSchema: strObj("token"),
      outputSchema: strObj("valid label expiresAt"),
    },
  ),
  sp(
    "system.mcp|POST|/mcp|system|bearer_or_session",
    "Streamable HTTP JSON-RPC 2.0 endpoint for policy-filtered MCP tools.",
    "This endpoint is the MCP protocol transport itself, not a tool invoked inside MCP.",
    { exampleInput: { jsonrpc: "2.0", id: 1, method: "tools/list" }, inputSchema: MCP_IN },
  ),
  sp(
    "system.git|GET/POST|/git/:repoId.git/*|system|job_token",
    "Read-only Git Smart HTTP fetch gated by short-lived job tokens.",
    "Binary Git Smart HTTP wire transport for runner clones; pushes (git-receive-pack) are disabled.",
    { tryable: false },
  ),
  sp(
    "system.nats|WS|/nats|system|nats_nkey",
    "WebSocket fallback tunnel proxying runner NATS/JetStream frames.",
    "Full-duplex binary WebSocket framing for runner bus connectivity, not a Control RPC action.",
    { tryable: false },
  ),
];

const YAML = "name: matmul-cpu-demo\nmode: hill_climb\n";
const EXAMPLES: Readonly<Record<S, Obj>> = {
  "campaigns.validate": { yaml: YAML },
  "campaigns.dry_run": { yaml: YAML },
  "campaigns.create": { name: "matmul-cpu-demo", yaml: YAML },
  "runs.start": { campaignId: "cmp_demo", live: true },
  "runs.update_config": { runId: "run_demo", patch: { live: true } },
  "needs.resolve": { needId: "need_demo", resolution: "approve", note: "Verified in portal" },
  "machines.token_create": { label: "workstation-runner", ttlSeconds: 900 },
  "machines.enroll": {
    token: "thm_join_example",
    publicKey: "UXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    name: "workstation-runner",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU", capabilities: ["cpu"] }],
  },
  "kb.collection_create": { name: "findings", kind: "shared", description: "Shared run notes" },
  "kb.search": { query: "SIMD", include_transcripts: false, limit: 10 },
  "kb.item_write": {
    collectionId: "kbc_demo",
    title: "SIMD note",
    content: "Vectorized loop.",
    kind: "finding",
  },
  "settings.update": { patch: { theme: { preset: "magnesium" } } },
  "tokens.create": { label: "portal-viewer", principalKind: "operator_token", profile: "viewer" },
  "plugins.install": { source: "demo/git-sync" },
  "terminal.input": { runId: "run_demo", laneId: "lane-1", data: "status\n" },
};
const HINTS: Readonly<Record<S, S>> = {
  campaignId: "cmp_demo",
  runId: "run_demo",
  attemptId: "att_demo",
  needId: "need_demo",
  machineId: "m_demo",
  collectionId: "kbc_demo",
  grantId: "gr_demo",
  pluginName: "git-sync",
  reason: "portal check",
  note: "approved",
  yaml: YAML,
  query: "SIMD",
  label: "demo",
};

function sample(schema: Obj, key?: S, depth = 0): unknown {
  if (depth > 4) return {};
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const br = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(br)) {
    const first = br.find((b) => isObj(b) && b.type !== "null");
    if (isObj(first)) return sample(first, key, depth + 1);
  }
  if (schema.type === "boolean") return key === "live";
  if (schema.type === "integer" || schema.type === "number")
    return typeof schema.minimum === "number" ? schema.minimum : 10;
  if (schema.type === "array") {
    return typeof schema.minItems === "number" && schema.minItems > 0 && isObj(schema.items)
      ? [sample(schema.items, key, depth + 1)]
      : [];
  }
  if (schema.type === "object" && isObj(schema.properties)) {
    const req = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
    return Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([k, v]) => req.has(k) && isObj(v))
        .map(([k, v]) => [k, sample(v as Obj, k, depth + 1)]),
    );
  }
  return schema.type === "object" ? {} : (key && HINTS[key]) || "example";
}

function evalCoverage(capability: Api.ActionDef["capability"]): PolicyCoverageMap {
  const now = Date.now();
  const mk = (profile: P.PolicyProfileName) =>
    P.createGrantFromProfile({ id: `p:${profile}`, label: profile, profile, grantedBy: "portal" });
  const out = {} as Record<CoverageKey, boolean>;
  for (const p of P.POLICY_PROFILE_NAMES)
    out[p] = P.evaluatePolicy(mk(p), { capability, principalId: `p:${p}` }, now).ok;
  const owner = mk("owner");
  for (const r of P.INTERNAL_PRINCIPAL_KINDS)
    out[r] = P.evaluatePolicy(owner, { capability, principalId: `p:${r}`, callerKind: r }, now).ok;
  return out;
}

export function buildApiCatalog(actions: readonly Api.ActionDef[]): ApiCatalog {
  const byProfile = Object.fromEntries(
    [...P.POLICY_PROFILE_NAMES, ...P.INTERNAL_PRINCIPAL_KINDS].map((k) => [k, 0]),
  ) as Record<CoverageKey, number>;
  const entries: CatalogActionEntry[] = actions.map((def) => {
    const [inputSchema, outputSchema] = [
      strip(Api.actionToJsonSchema(def)),
      strip(z.toJSONSchema(def.output) as Schema),
    ];
    const policyCoverage = evalCoverage(def.capability);
    for (const k of Object.keys(byProfile) as CoverageKey[])
      if (policyCoverage[k]) byProfile[k] += 1;
    const preset = EXAMPLES[def.name];
    const ex = preset ? structuredClone(preset) : sample(inputSchema);
    return {
      name: def.name,
      group: groupOf(def),
      summary: def.summary,
      capability: def.capability,
      idempotent: def.idempotent === true,
      http: { method: def.http.method, path: def.http.path, pathParams: pParams(def.http.path) },
      mcp: {
        exposed: true,
        tool: Api.mcpToolName(def),
        readOnly: def.mcp?.readOnly === true,
        destructive: def.mcp?.destructive === true,
      },
      cli: { command: Api.cliCommandPath(def) },
      inputSchema,
      outputSchema,
      exampleInput: isObj(ex) ? ex : {},
      policyCoverage,
    };
  });
  return {
    version: THERMITE_VERSION,
    actions: entries,
    specialEndpoints: SPECIAL,
    summary: {
      totalActions: entries.length,
      mcpExposedCount: entries.length,
      nonMcpEndpoints: SPECIAL.length,
      byProfile,
    },
  };
}

function buildOp(def: Api.ActionDef): Obj {
  const [inp, out] = [
    strip(Api.actionToJsonSchema(def)),
    strip(z.toJSONSchema(def.output) as Schema),
  ];
  const props = isObj(inp.properties) ? inp.properties : {};
  const req = new Set(Array.isArray(inp.required) ? inp.required.map(String) : []);
  const pp = pParams(def.http.path);
  const pSet = new Set(pp);
  const isQ = def.http.method === "GET" || def.http.method === "DELETE";
  const parameters: Obj[] = pp.map((name) => ({
    name,
    in: "path",
    required: true,
    schema: isObj(props[name]) ? props[name] : { type: "string" },
  }));
  const bProps: Obj = {};
  const bReq: S[] = [];
  for (const [k, v] of Object.entries(props)) {
    if (pSet.has(k)) continue;
    if (isQ) parameters.push({ name: k, in: "query", required: req.has(k), schema: v });
    else {
      bProps[k] = v;
      if (req.has(k)) bReq.push(k);
    }
  }
  const bSchema: Schema = {
    type: "object",
    properties: bProps,
    ...(bReq.length ? { required: bReq } : {}),
  };
  return {
    operationId: def.name,
    summary: def.summary,
    tags: [groupOf(def)],
    ...(parameters.length ? { parameters } : {}),
    ...(!isQ
      ? {
          requestBody: {
            required: bReq.length > 0,
            content: { "application/json": { schema: bSchema } },
          },
        }
      : {}),
    ...(def.name === "machines.enroll"
      ? { security: [{ bearerAuth: [] }, { sessionCookie: [] }, {}] }
      : {}),
    responses: {
      "200": { description: def.summary, content: { "application/json": { schema: out } } },
      "400": { description: "Validation error" },
      "401": { description: "Authentication required" },
      "403": { description: "Forbidden by policy" },
    },
    "x-thermite-capability": def.capability,
    "x-thermite-mcp-tool": Api.mcpToolName(def),
    "x-thermite-cli": Api.cliCommandPath(def),
  };
}

export function buildOpenApiSpec(
  actions: readonly Api.ActionDef[],
  opts?: { readonly serverUrl?: S },
): Obj {
  const paths: Record<S, Obj> = {};
  const put = (path: S, method: S, op: Obj) => {
    paths[path] = { ...(paths[path] ?? {}), [method.toLowerCase()]: op };
  };
  for (const ep of SPECIAL) {
    if (!ep.tryable) continue;
    put(oaPath(ep.path), ep.method, {
      operationId: ep.id,
      summary: ep.summary,
      tags: [ep.group],
      ...(ep.auth === "none" || ep.auth === "join_token" ? { security: [] } : {}),
      ...(ep.inputSchema
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: ep.inputSchema } },
            },
          }
        : {}),
      responses: {
        "200": {
          description: ep.summary,
          ...(ep.outputSchema
            ? { content: { "application/json": { schema: ep.outputSchema } } }
            : {}),
        },
      },
    });
  }
  const tags = new Set<S>(TAGS);
  for (const def of actions) {
    tags.add(groupOf(def));
    put(oaPath(def.http.path), def.http.method, buildOp(def));
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Thermite Control API",
      version: THERMITE_VERSION,
      description: "Single-door Control API powering REST, MCP, CLI, and typed SDK.",
    },
    servers: [{ url: opts?.serverUrl ?? "/" }],
    security: [{ bearerAuth: [] }, { sessionCookie: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "PolicyGrant" },
        sessionCookie: { type: "apiKey", in: "cookie", name: "thermite_session" },
      },
    },
    tags: [...tags].map((name) => ({ name })),
    paths,
  };
}

let cachedHtml: S | null = null;
export function renderApiPortalHtml(): S {
  cachedHtml ??= readFileSync(new URL("./portal.html", import.meta.url), "utf8");
  return cachedHtml;
}
