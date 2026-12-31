import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import * as P from "@thermite/core/policy";
import { ExplorerExportRequestSchema } from "@thermite/core/telemetry";
import { z } from "zod";
import { getLoadedPluginCssEntry, PLUGIN_SLUG_STRICT_RE } from "../plugins/loader.ts";
import { ApiShapeSchema, AuthKindSchema } from "../providers/catalog.ts";

type S = string;
type Obj = Record<S, unknown>;
type Schema = Api.JsonSchema;
export type CoverageKey = P.PolicyProfileName | P.InternalPrincipalKind;
export type PolicyCoverageMap = Readonly<Record<CoverageKey, boolean>>;
export type CatalogActionEntry = Readonly<{
  name: S;
  group: S;
  summary: S;
  description?: S;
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
export type SpecialEndpointGroup = "auth" | "system" | "machines" | "runs" | "settings";
export type SpecialEndpointEntry = Readonly<{
  id: S;
  method: S;
  path: S;
  group: SpecialEndpointGroup;
  summary: S;
  auth: S;
  mcpCovered: false;
  reason: S;
  tryable: boolean;
  exampleInput?: Obj;
  inputSchema?: Schema;
  outputSchema?: Schema;
}>;
export type CatalogGroupEntry = Readonly<{
  id: S;
  label: S;
  core: boolean;
}>;
export type ApiCatalog = Readonly<{
  version: S;
  groups: readonly CatalogGroupEntry[];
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
const TAGS: readonly S[] = ["auth", ...Api.API_RESOURCE_GROUPS.map((g) => g.id)];
const formatPluginGroupLabel = (group: S): S =>
  group
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") || group;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sanitizeSchema = (s: Schema): Schema =>
  Api.sanitizeJsonSchema(s, {
    stripDollarSchema: true,
    stripReadOnly: true,
    stripSafeIntBounds: true,
  });
const pParams = (p: S) => Api.extractPathParams(p);
const oaPath = (p: S) => p.replace(PARAM_RE, "{$1}");
const groupOf = (d: Api.ActionDef) => d.name.split(".")[0] || "plugins";
const BOOL_K = new Set([
  "ok",
  "valid",
  "hasOwner",
  "authenticated",
  "noAuthLoopback",
  "removed",
  "cancelled",
  "refreshed",
]);
const strObj = (keys: S, req = keys): Schema => {
  const prop = (k: S) =>
    BOOL_K.has(k)
      ? { type: "boolean" }
      : k === "latencyMs"
        ? { type: "number" }
        : k === "providers" || k === "models"
          ? { type: "array", items: { type: "object" } }
          : k === "provider" || k === "signIn"
            ? { type: "object" }
            : { type: "string" };
  return {
    type: "object",
    properties: Object.fromEntries(keys.split(" ").map((k) => [k, prop(k)])),
    required: req.split(" "),
  };
};
const LOGIN_IN = strObj("username password");
const LOGIN_OUT = strObj("ownerId username expiresAt");
const NULLABLE_STR: Schema = { anyOf: [{ type: "string" }, { type: "null" }] };
const OWNER_PROFILE_IN: Schema = {
  type: "object",
  properties: {
    username: { type: "string" },
    displayName: NULLABLE_STR,
    avatarUrl: NULLABLE_STR,
  },
};
const OWNER_PROFILE_OUT: Schema = {
  type: "object",
  properties: {
    profile: {
      type: "object",
      properties: {
        ownerId: { type: "string" },
        username: { type: "string" },
        displayName: NULLABLE_STR,
        avatarUrl: NULLABLE_STR,
        createdAt: { type: "string" },
        updatedAt: { type: "string" },
      },
      required: ["ownerId", "username", "displayName", "avatarUrl", "createdAt", "updatedAt"],
    },
  },
  required: ["profile"],
};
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
  spec: `${S}|${S}|${S}|${SpecialEndpointGroup}|${S}`,
  summary: S,
  reason: S,
  extra?: Partial<
    Pick<SpecialEndpointEntry, "tryable" | "exampleInput" | "inputSchema" | "outputSchema">
  >,
): SpecialEndpointEntry => {
  const [id, method, path, group, auth] = spec.split("|") as [S, S, S, SpecialEndpointGroup, S];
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

const PROV_EX = { kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" };
export const CONNECT_PROVIDER_SCHEMA = z.object({
  id: z.string().optional(),
  kind: z.string().trim().min(1),
  name: z.string().optional(),
  authKind: AuthKindSchema.optional(),
  apiShape: ApiShapeSchema.optional(),
  baseUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  apiKey: z.string().optional(),
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  accountId: z.string().optional(),
  serviceAccount: z.string().optional(),
  expiresAt: z.number().finite().optional(),
  fields: z.record(z.string(), z.string()).optional(),
  modelIds: z.array(z.string()).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
});
const CONNECT_PROVIDER_IN = sanitizeSchema(
  z.toJSONSchema(CONNECT_PROVIDER_SCHEMA, { io: "input", unrepresentable: "any" }) as Schema,
);
const EXPLORER_EXPORT_IN = sanitizeSchema(
  z.toJSONSchema(ExplorerExportRequestSchema, { io: "input", unrepresentable: "any" }) as Schema,
);
const GIT_CRED_KIND_SCHEMA = z.enum(["https_pat", "ssh_key"]);
const GIT_FORGE_SCHEMA = z.enum(["github", "gitlab", "gitea", "generic"]);
export const CREATE_GIT_CREDENTIAL_SCHEMA = z.object({
  name: z.string().trim().min(1).max(200),
  kind: GIT_CRED_KIND_SCHEMA,
  forge: GIT_FORGE_SCHEMA.nullable().optional(),
  host: z.string().trim().min(1).max(255),
  pathPrefix: z.string().max(512).nullable().optional(),
  username: z.string().max(128).nullable().optional(),
  token: z.string().max(4096).optional(),
  privateKey: z.string().max(65_536).optional(),
  passphrase: z.string().max(4096).optional(),
  generateSshKey: z.boolean().optional(),
  knownHosts: z.string().max(32_768).nullable().optional(),
  apiBase: z.string().max(2048).nullable().optional(),
  isDefault: z.boolean().optional(),
});
export const UPDATE_GIT_CREDENTIAL_SCHEMA = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  forge: GIT_FORGE_SCHEMA.nullable().optional(),
  host: z.string().trim().min(1).max(255).optional(),
  pathPrefix: z.string().max(512).nullable().optional(),
  username: z.string().max(128).nullable().optional(),
  token: z.string().max(4096).optional(),
  privateKey: z.string().max(65_536).optional(),
  passphrase: z.string().max(4096).nullable().optional(),
  knownHosts: z.string().max(32_768).nullable().optional(),
  apiBase: z.string().max(2048).nullable().optional(),
  isDefault: z.boolean().optional(),
});
export const TEST_GIT_CREDENTIAL_SCHEMA = z.object({
  repoUrl: z.string().trim().min(1).max(2048),
  credentialId: z.string().max(128).optional(),
  kind: GIT_CRED_KIND_SCHEMA.optional(),
  forge: GIT_FORGE_SCHEMA.nullable().optional(),
  username: z.string().max(128).nullable().optional(),
  token: z.string().max(4096).optional(),
  privateKey: z.string().max(65_536).optional(),
  passphrase: z.string().max(4096).optional(),
  knownHosts: z.string().max(32_768).nullable().optional(),
});
const CREATE_GIT_CRED_IN = sanitizeSchema(
  z.toJSONSchema(CREATE_GIT_CREDENTIAL_SCHEMA, { io: "input", unrepresentable: "any" }) as Schema,
);
const UPDATE_GIT_CRED_IN = sanitizeSchema(
  z.toJSONSchema(UPDATE_GIT_CREDENTIAL_SCHEMA, { io: "input", unrepresentable: "any" }) as Schema,
);
const TEST_GIT_CRED_IN = sanitizeSchema(
  z.toJSONSchema(TEST_GIT_CREDENTIAL_SCHEMA, { io: "input", unrepresentable: "any" }) as Schema,
);
const GIT_CRED_SUMMARY_OUT: Schema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    kind: { type: "string", enum: ["https_pat", "ssh_key"] },
    forge: NULLABLE_STR,
    host: { type: "string" },
    pathPrefix: NULLABLE_STR,
    username: NULLABLE_STR,
    sshPublicKey: NULLABLE_STR,
    fingerprint: NULLABLE_STR,
    knownHosts: NULLABLE_STR,
    apiBase: NULLABLE_STR,
    hasSecret: { type: "boolean" },
    isDefault: { type: "boolean" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
  required: ["id", "name", "kind", "host", "hasSecret", "isDefault", "createdAt", "updatedAt"],
};
const GIT_CRED_LIST_OUT: Schema = {
  type: "object",
  properties: { credentials: { type: "array", items: GIT_CRED_SUMMARY_OUT } },
  required: ["credentials"],
};
const GIT_CRED_ONE_OUT: Schema = {
  type: "object",
  properties: { credential: GIT_CRED_SUMMARY_OUT },
  required: ["credential"],
};
const GIT_CRED_DEL_OUT: Schema = {
  type: "object",
  properties: { deleted: { type: "boolean" }, id: { type: "string" } },
  required: ["deleted", "id"],
};
const GIT_CRED_TEST_OUT: Schema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    latencyMs: { type: "number" },
    defaultBranch: { type: "string" },
    headCommit: { type: "string" },
    refCount: { type: "integer" },
    error: { type: "string" },
  },
  required: ["ok", "latencyMs"],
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
    "auth.status|GET|/v1/auth/status|auth|none",
    "Check whether an owner exists and whether the current request is authenticated.",
    "Public bootstrap and session probe used by web UIs to resume onboarding or sign-in cleanly.",
    {
      outputSchema: strObj(
        "hasOwner authenticated username displayName avatarUrl principalId noAuthLoopback",
        "hasOwner authenticated noAuthLoopback",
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
    "auth.profile_get|GET|/v1/auth/profile|auth|session_cookie",
    "Read the signed-in owner's profile details.",
    "Owner browser session account route; Bearer tokens cannot read or mutate owner credentials.",
    { outputSchema: OWNER_PROFILE_OUT },
  ),
  sp(
    "auth.profile_update|PATCH|/v1/auth/profile|auth|session_cookie",
    "Update the signed-in owner's username, display name, or avatar.",
    "Owner browser session account route; Bearer tokens cannot read or mutate owner credentials.",
    {
      exampleInput: { displayName: "Thermite Owner" },
      inputSchema: OWNER_PROFILE_IN,
      outputSchema: OWNER_PROFILE_OUT,
    },
  ),
  sp(
    "auth.password_change|POST|/v1/auth/password|auth|session_cookie",
    "Change the signed-in owner's password and invalidate other sessions.",
    "Interactive owner credential rotation requiring the active browser session and current password.",
    {
      exampleInput: {
        currentPassword: "current-password",
        newPassword: "new-strong-password",
      },
      inputSchema: strObj("currentPassword newPassword"),
      outputSchema: strObj("ok"),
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
    "runs.live|GET|/v1/runs/:runId/live|runs|runs:read",
    "Stream live run events over Server-Sent Events (SSE).",
    "Long-lived SSE event stream forwarding NATS live subjects to browsers, not an RPC MCP tool.",
    { tryable: false },
  ),
  sp(
    "logs.live|GET|/v1/logs/live|runs|runs:read",
    "Stream live scrubbed logs, traces, events, and LLM metadata over Server-Sent Events (SSE).",
    "Long-lived unified SSE live tail filtered by PolicyGrant scope, not an RPC MCP tool.",
    { tryable: false },
  ),
  sp(
    "explorer.export|POST|/v1/explorer/export|runs|runs:read",
    "Stream filtered Explorer logs, events, and optional LLM payloads as JSONL or CSV.",
    "Streaming Plane 2 NDJSON/CSV download (up to 1,000 rows in OSS; up to 50,000 rows, 100 MiB, and includePayloads with the Pro distill-sft plugin) with PolicyGrant scoping and Plane 1 Git clone cross-links, not an RPC MCP tool.",
    {
      tryable: false,
      exampleInput: { format: "jsonl", q: "level:error,warn", maxRows: 1000 },
      inputSchema: EXPLORER_EXPORT_IN,
    },
  ),
  sp(
    "git.credentials_list|GET|/v1/git/credentials|settings|session_cookie",
    "List non-secret Git credential summaries configured on Control.",
    "Owner browser session route returning host/prefix metadata and public keys outside MCP; raw secrets are never returned.",
    { outputSchema: GIT_CRED_LIST_OUT },
  ),
  sp(
    "git.credentials_create|POST|/v1/git/credentials|settings|session_cookie",
    "Create a sealed Git HTTPS PAT, pasted SSH key, or generated Ed25519 deploy key.",
    "Owner browser session route sealing Git credentials into Control's encrypted secrets store outside MCP.",
    {
      exampleInput: {
        name: "GitHub Deploy Key",
        kind: "ssh_key",
        forge: "github",
        host: "github.com",
        generateSshKey: true,
      },
      inputSchema: CREATE_GIT_CRED_IN,
      outputSchema: GIT_CRED_ONE_OUT,
    },
  ),
  sp(
    "git.credentials_update|PATCH|/v1/git/credentials/:credentialId|settings|session_cookie",
    "Update Git credential metadata or rotate its sealed secret.",
    "Owner browser session route mutating or rotating sealed Git credentials outside MCP.",
    {
      exampleInput: { name: "GitHub Deploy Key (Rotated)", isDefault: true },
      inputSchema: UPDATE_GIT_CRED_IN,
      outputSchema: GIT_CRED_ONE_OUT,
    },
  ),
  sp(
    "git.credentials_delete|DELETE|/v1/git/credentials/:credentialId|settings|session_cookie",
    "Delete a Git credential and its sealed secret.",
    "Owner browser session route removing sealed Git credentials outside MCP.",
    { outputSchema: GIT_CRED_DEL_OUT },
  ),
  sp(
    "git.credentials_test|POST|/v1/git/credentials/test|settings|session_cookie",
    "Test Git repository connectivity via git ls-remote with host-matched credentials.",
    "Owner browser session SSRF-hardened connectivity probe enforcing strict host matching for stored credentials outside MCP.",
    {
      exampleInput: { repoUrl: "https://github.com/org/repo.git" },
      inputSchema: TEST_GIT_CRED_IN,
      outputSchema: GIT_CRED_TEST_OUT,
    },
  ),
  sp(
    "providers.connect|POST|/v1/providers|settings|session_cookie",
    "Connect or update a model provider and seal its credentials at rest.",
    "Owner browser session route ingesting raw provider credentials into Control's encrypted secrets store outside MCP.",
    {
      exampleInput: { ...PROV_EX, name: "Local Ollama" },
      inputSchema: CONNECT_PROVIDER_IN,
      outputSchema: strObj("provider"),
    },
  ),
  sp(
    "providers.test|POST|/v1/providers/test|settings|session_cookie",
    "Run an SSRF-hardened live connectivity check against a model provider (auto-refreshing OAuth tokens when needed).",
    "Owner browser session outbound connectivity probe for Setup and onboarding outside MCP.",
    {
      exampleInput: PROV_EX,
      inputSchema: strObj("providerId kind baseUrl apiKey accessToken", "kind"),
      outputSchema: strObj("ok latencyMs models error refreshed authStatus", "ok latencyMs"),
    },
  ),
  sp(
    "providers.remove|DELETE|/v1/providers/:providerId|settings|session_cookie",
    "Remove a connected model provider and delete its sealed credentials.",
    "Owner browser session provider removal route outside MCP.",
    { outputSchema: strObj("providerId removed") },
  ),
  sp(
    "providers.endpoint_update|PATCH|/v1/providers/:providerId/endpoint|settings|session_cookie",
    "Update a connected model provider's custom base URL endpoint.",
    "Owner browser session route outside MCP so bearer tokens cannot redirect sealed provider credentials.",
    {
      exampleInput: { baseUrl: "http://127.0.0.1:11434/v1" },
      inputSchema: strObj("baseUrl"),
      outputSchema: strObj("provider"),
    },
  ),
  sp(
    "providers.credentials_update|PATCH|/v1/providers/:providerId/credentials|settings|session_cookie",
    "Rotate sealed API key or service-account credentials for an existing model provider in place.",
    "Owner browser session route rotating sealed provider credentials without changing provider ID, defaults, or active runs outside MCP.",
    {
      exampleInput: { apiKey: "sk-example-replacement" },
      inputSchema: {
        type: "object",
        properties: {
          apiKey: { type: "string" },
          serviceAccount: { type: "string" },
        },
      },
      outputSchema: strObj("provider"),
    },
  ),
  sp(
    "providers.signin_start|POST|/v1/providers/signin/start|settings|session_cookie",
    "Start an OAuth or device-code provider sign-in session (optionally updating an existing providerId in place).",
    "Owner browser session OAuth/device-code start inside Control; OAuth secrets never leave Control.",
    {
      exampleInput: { kind: "openai-chatgpt" },
      inputSchema: strObj("kind providerId way name callbackOrigin", "kind"),
      outputSchema: strObj("signIn"),
    },
  ),
  sp(
    "providers.signin_poll|GET|/v1/providers/signin/:id|settings|session_cookie",
    "Poll an active provider sign-in session once without blocking.",
    "Owner browser session OAuth/device-code status poll without exposing tokens or device secrets.",
    { outputSchema: strObj("status signIn provider error", "status") },
  ),
  sp(
    "providers.signin_finish|POST|/v1/providers/signin/:id/finish|settings|session_cookie",
    "Complete a paste-based provider sign-in with an authorization code or callback URL.",
    "Owner browser session OAuth code exchange sealing credentials directly into Control's secrets store.",
    {
      exampleInput: { code: "auth-code-example" },
      inputSchema: strObj("code"),
      outputSchema: strObj("status provider"),
    },
  ),
  sp(
    "providers.signin_cancel|DELETE|/v1/providers/signin/:id|settings|session_cookie",
    "Cancel and discard an in-progress provider sign-in session.",
    "Owner browser session cleanup discarding in-memory OAuth/device-code secrets outside MCP.",
    { outputSchema: strObj("cancelled") },
  ),
  sp(
    "providers.signin_callback|GET|/v1/providers/signin/callback|settings|none",
    "Browser OAuth redirect callback completing a PKCE sign-in session.",
    "Browser redirect target validated by single-use 192-bit session/state token; returns static CSP-locked HTML.",
    { tryable: false },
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
    "jobs.artifact_upload|PUT|/v1/jobs/:jobId/artifacts/:name|runs|job_token",
    "Upload a bounded judge-captured attempt artifact verified by scoped job token and SHA-256.",
    "Binary runner-to-Control upload transport restricted to judge/clean_room job tokens (<= 2 MiB/file, <= 4 MiB/attempt, <= 16 files).",
    { tryable: false },
  ),
  sp(
    "runs.git|GET/POST|/git/runs/:runId.git/*|runs|runs:read",
    "Read-only PolicyGrant-authenticated Git Smart HTTP fetch for a run repository.",
    "Binary Git Smart HTTP wire transport gated by PolicyGrant runs:read Bearer/Basic tokens (cookies, runner job tokens, internal principals, and git-receive-pack return 403).",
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
export const EXAMPLES: Readonly<Record<S, Obj>> = {
  "campaigns.validate": { yaml: YAML },
  "campaigns.dry_run": { yaml: YAML },
  "campaigns.create": { name: "matmul-cpu-demo", yaml: YAML },
  "logs.query": { runId: "run_demo", limit: 50 },
  "logs.facets": { runId: "run_demo", buckets: 24 },
  "logs.context": { entryId: "ev:1", before: 20, after: 20 },
  "attempts.logs": { runId: "run_demo", attemptId: "att_demo", limit: 100 },
  "attempts.artifacts": { runId: "run_demo", attemptId: "att_demo" },
  "attempts.artifact_get": { runId: "run_demo", attemptId: "att_demo", name: "summary.json" },
  "llm_requests.list": { runId: "run_demo", limit: 25 },
  "llm_requests.get": { requestId: "req_demo" },
  "explorer.views_list": {},
  "explorer.views_save": {
    name: "Errors & warnings",
    description: "Failed and warning log entries across runs",
    querySpec: { q: "level:error,warn", window: "24h" },
  },
  "explorer.views_delete": { viewId: "view_demo" },
  "analytics.query": {
    dataset: "llm_requests",
    measures: [{ agg: "sum", field: "total_tokens", alias: "tokens" }],
    groupBy: ["model"],
    timeRange: "24h",
    limit: 50,
  },
  "runs.start": { campaignId: "cmp_demo", live: true },
  "runs.archive": { runId: "run_demo" },
  "runs.unarchive": { runId: "run_demo" },
  "runs.update_config": { runId: "run_demo", patch: { live: true } },
  "runs.get_campaign": { runId: "run_demo" },
  "runs.update_campaign": {
    runId: "run_demo",
    patch: { editable_paths: ["src/**", "build.zig"] },
    dryRun: true,
    reason: "Allow build.zig edits",
  },
  "runs.directives_mutate": {
    runId: "run_demo",
    action: "add",
    kind: "focus",
    instruction: "Unroll inner loop for cache locality",
  },
  "runs.reset_lane": {
    runId: "run_demo",
    laneId: "lane-1",
    mode: "fresh_session",
    reason: "Reset stalled worker session",
  },
  "runs.confirm_bootstrap": {
    runId: "run_demo",
    yaml: YAML,
    runtime: { image: "docker.io/library/python:3.12-slim" },
  },
  "runs.retry_bootstrap": {
    runId: "run_demo",
    feedback: "Use make bench instead of python3 bench.py",
  },
  "needs.resolve": { needId: "need_demo", resolution: "approve", note: "Verified in portal" },
  "machines.local_host_configure": { devices: null, wall: "container" },
  "machines.prune_runtime_cache": { machineId: "m_demo" },
  "machines.token_create": { label: "workstation-runner", ttlSeconds: 900 },
  "machines.enroll": {
    token: "thm_join_example",
    publicKey: "UXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    name: "workstation-runner",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU", capabilities: ["cpu"] }],
  },
  "machines.delete": { machineId: "m_demo", reason: "Decommissioned runner" },
  "kb.collection_create": { name: "findings", kind: "shared", description: "Shared run notes" },
  "kb.search": { query: "SIMD", include_transcripts: false, limit: 10 },
  "kb.item_write": {
    collectionId: "kbc_demo",
    title: "SIMD note",
    content: "Vectorized loop.",
    kind: "finding",
  },
  "kb.item_get": { itemId: "1" },
  "kb.grants_list": { granteeCollection: "kbc_demo" },
  "kb.grant_create": { granteeCollection: "kbc_demo", targetCollection: "kbc_shared" },
  "kb.grant_revoke": { granteeCollection: "kbc_demo", targetCollection: "kbc_shared" },
  "settings.update": { patch: { theme: { preset: "magnesium" } } },
  "providers.update": { providerId: "prv_demo", defaultModel: "gpt-5", defaultEffort: "high" },
  "tokens.create": { label: "portal-viewer", principalKind: "operator_token", profile: "viewer" },
  "plugins.install": { source: "knowledge-semantic" },
  "plugins.set_enabled": { name: "p2p-webrtc", enabled: false },
  "plugins.update": { name: "p2p-webrtc" },
  "system.updates": {},
  "terminal.input": { runId: "run_demo", laneId: "lane-1", data: "status\n" },
  "templates.get": { templateId: "matmul-cpu" },
};
const HINTS: Readonly<Record<S, S>> = {
  campaignId: "cmp_demo",
  runId: "run_demo",
  laneId: "lane-1",
  attemptId: "att_demo",
  needId: "need_demo",
  machineId: "m_demo",
  providerId: "prv_demo",
  collectionId: "kbc_demo",
  granteeCollection: "kbc_demo",
  targetCollection: "kbc_shared",
  itemId: "1",
  grantId: "gr_demo",
  entryId: "ev:1",
  requestId: "req_demo",
  viewId: "view_demo",
  credentialId: "gcr_demo",
  pluginName: "git-sync",
  templateId: "matmul-cpu",
  name: "p2p-webrtc",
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
      Api.actionInputJsonSchema(def, { stripDollarSchema: true }),
      Api.actionOutputJsonSchema(def, { stripDollarSchema: true }),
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
      ...(def.description ? { description: def.description } : {}),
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
  const extraPluginGroups = [
    ...new Set(entries.map((entry) => entry.group).filter((g) => !Api.isCoreApiResourceGroup(g))),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const groups: CatalogGroupEntry[] = [
    ...Api.API_RESOURCE_GROUPS.map((g) => ({ id: g.id, label: g.label, core: true })),
    ...extraPluginGroups.map((id) => ({ id, label: formatPluginGroupLabel(id), core: false })),
  ];
  return {
    version: THERMITE_VERSION,
    groups,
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
  const inp = Api.actionInputJsonSchema(def, { stripDollarSchema: true });
  const out = Api.actionOutputJsonSchema(def, { stripDollarSchema: true });
  const props = isObj(inp.properties) ? inp.properties : {};
  const req = new Set(Array.isArray(inp.required) ? inp.required.map(String) : []);
  const pp = pParams(def.http.path);
  const pSet = new Set(pp);
  const isQ = def.http.method === "GET" || def.http.method === "DELETE";
  const parameters: Obj[] = pp.map((name) => {
    const propSchema = isObj(props[name]) ? props[name] : { type: "string" };
    return {
      name,
      in: "path",
      required: true,
      ...(typeof propSchema.description === "string" && propSchema.description
        ? { description: propSchema.description }
        : {}),
      schema: propSchema,
    };
  });
  if (isQ) {
    for (const [k, v] of Object.entries(props)) {
      if (pSet.has(k)) continue;
      parameters.push({
        name: k,
        in: "query",
        required: req.has(k),
        ...(isObj(v) && typeof v.description === "string" && v.description
          ? { description: v.description }
          : {}),
        schema: v,
      });
    }
  }
  const bSchema = !isQ
    ? Api.actionInputJsonSchema(def, { stripDollarSchema: true, omitPathParams: true })
    : null;
  const bReq = bSchema && Array.isArray(bSchema.required) ? bSchema.required : [];
  return {
    operationId: def.name,
    summary: def.summary,
    ...(def.description ? { description: def.description } : {}),
    tags: [groupOf(def)],
    ...(parameters.length ? { parameters } : {}),
    ...(bSchema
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
      [String(def.http.status ?? 200)]: {
        description: def.summary,
        content: { "application/json": { schema: out } },
      },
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
    const params = pParams(ep.path).map((name) => ({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    put(oaPath(ep.path), ep.method, {
      operationId: ep.id,
      summary: ep.summary,
      tags: [ep.group],
      ...(params.length ? { parameters: params } : {}),
      ...(ep.auth === "none" || ep.auth === "join_token"
        ? { security: [] }
        : ep.auth === "session_cookie"
          ? { security: [{ sessionCookie: [] }] }
          : {}),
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

export type PrecompressedBuffers = Readonly<{
  br?: Buffer;
  gzip?: Buffer;
}>;

export type SerializedJsonArtifact = Readonly<{
  etag: S;
  raw: Buffer;
  br?: Buffer;
  gzip?: Buffer;
}>;

export type PortalResponse = Readonly<{
  status: number;
  contentType: S;
  cacheControl: S;
  etag?: S;
  body: Buffer | S;
  precompressed?: PrecompressedBuffers;
}>;

const MIN_PORTAL_COMPRESS_BYTES = 1024;
const MAX_METADATA_CACHE_ENTRIES = 8;
const MAX_PORTAL_ASSET_CACHE_ENTRIES = 256;
const MAX_PORTAL_TEMPLATE_CACHE_ENTRIES = 32;
const MAX_PORTAL_FAVICON_CACHE_ENTRIES = 32;
const ACTIVE_THEME_CACHE_TTL_MS = 5_000;

function precompressPortalBuffer(raw: Buffer): PrecompressedBuffers {
  if (raw.byteLength < MIN_PORTAL_COMPRESS_BYTES) return {};
  const br = brotliCompressSync(raw, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  });
  const gzip = gzipSync(raw, { level: 6 });
  return {
    ...(br.byteLength < raw.byteLength ? { br } : {}),
    ...(gzip.byteLength < raw.byteLength ? { gzip } : {}),
  };
}

function serializeJsonArtifact(value: unknown): SerializedJsonArtifact {
  const raw = Buffer.from(JSON.stringify(value), "utf8");
  const etag = `"${createHash("sha256").update(raw).digest("hex").slice(0, 16)}"`;
  const compressed = precompressPortalBuffer(raw);
  return {
    etag,
    raw,
    ...(compressed.br ? { br: compressed.br } : {}),
    ...(compressed.gzip ? { gzip: compressed.gzip } : {}),
  };
}

function sameActionList(a: readonly Api.ActionDef[], b: readonly Api.ActionDef[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type CatalogArtifactCacheEntry = {
  actions: readonly Api.ActionDef[];
  artifact: SerializedJsonArtifact;
};
type OpenApiArtifactCacheEntry = {
  actions: readonly Api.ActionDef[];
  serverUrl: S;
  artifact: SerializedJsonArtifact;
};

const catalogArtifactCache: CatalogArtifactCacheEntry[] = [];
const openApiArtifactCache: OpenApiArtifactCacheEntry[] = [];

export function getCachedApiCatalogArtifact(
  actions: readonly Api.ActionDef[],
): SerializedJsonArtifact {
  for (let i = catalogArtifactCache.length - 1; i >= 0; i -= 1) {
    const entry = catalogArtifactCache[i];
    if (entry && sameActionList(entry.actions, actions)) {
      if (i !== catalogArtifactCache.length - 1) {
        catalogArtifactCache.splice(i, 1);
        catalogArtifactCache.push(entry);
      }
      return entry.artifact;
    }
  }
  const artifact = serializeJsonArtifact(buildApiCatalog(actions));
  catalogArtifactCache.push({ actions: [...actions], artifact });
  while (catalogArtifactCache.length > MAX_METADATA_CACHE_ENTRIES) {
    catalogArtifactCache.shift();
  }
  return artifact;
}

export function getCachedOpenApiArtifact(
  actions: readonly Api.ActionDef[],
  opts?: { readonly serverUrl?: S },
): SerializedJsonArtifact {
  const serverUrl = opts?.serverUrl ?? "/";
  for (let i = openApiArtifactCache.length - 1; i >= 0; i -= 1) {
    const entry = openApiArtifactCache[i];
    if (entry && entry.serverUrl === serverUrl && sameActionList(entry.actions, actions)) {
      if (i !== openApiArtifactCache.length - 1) {
        openApiArtifactCache.splice(i, 1);
        openApiArtifactCache.push(entry);
      }
      return entry.artifact;
    }
  }
  const artifact = serializeJsonArtifact(buildOpenApiSpec(actions, opts));
  openApiArtifactCache.push({ actions: [...actions], serverUrl, artifact });
  while (openApiArtifactCache.length > MAX_METADATA_CACHE_ENTRIES) {
    openApiArtifactCache.shift();
  }
  return artifact;
}

export function invalidatePortalMetadataCache(): void {
  catalogArtifactCache.length = 0;
  openApiArtifactCache.length = 0;
}

export const DEFAULT_PORTAL_DIST_DIR = fileURLToPath(new URL("../../../ui/dist", import.meta.url));
export const DEFAULT_PORTAL_SCREENSHOTS_DIR = fileURLToPath(
  new URL("../../../../docs/assets/screenshots", import.meta.url),
);

const SAFE_ASSET_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_SCREENSHOT_RE = /^[a-z0-9][a-z0-9-]*\.webp$/;
const ASSET_MIMES: Readonly<Record<S, S>> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};
const COMPRESSIBLE_ASSET_EXTS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".map"]);

type CachedFileResponse = Readonly<{
  mtimeMs: number;
  size: number;
  response: PortalResponse;
}>;
type CachedTemplateEntry = Readonly<{
  mtimeMs: number;
  size: number;
  html: S;
}>;

const portalAssetCache = new Map<S, CachedFileResponse>();
const portalFaviconCache = new Map<S, CachedFileResponse>();
const portalTemplateCache = new Map<S, CachedTemplateEntry>();

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function invalidatePortalAssetCache(): void {
  portalAssetCache.clear();
  portalFaviconCache.clear();
  portalTemplateCache.clear();
}

const missingHtml = (title: S, heading: S, bundle: S): S => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
  </head>
  <body style="margin:0;padding:32px;font-family:ui-sans-serif,system-ui,sans-serif;background:#ffffff;color:#0a0a0a;">
    <main style="max-width:560px;margin:40px auto;">
      <h1 style="font-size:18px;margin:0 0 8px;">${heading}</h1>
      <p style="margin:0 0 12px;color:#525252;line-height:1.5;">
        The Magnesium-built bundle (<code>${bundle}</code>) was not found.
        Build the UI workspace and reload this page:
      </p>
      <pre style="margin:0;padding:12px 14px;border:1px solid #e5e5e5;border-radius:6px;background:#fafafa;color:#0a0a0a;font-family:ui-monospace,monospace;font-size:13px;">npm run build:ui</pre>
    </main>
  </body>
</html>`;

const MISSING_PORTAL_HTML = missingHtml(
  "Thermite API &amp; MCP Portal — Build Required",
  "Thermite API &amp; MCP Portal is not built yet",
  "packages/ui/dist/docs.html",
);

const MISSING_APP_HTML = missingHtml(
  "Thermite — Build Required",
  "Thermite Web UI is not built yet",
  "packages/ui/dist/index.html",
);

export type UiSurfaceStyle = "cozy" | "glass" | "crisp";
export type ActiveThemeAvatar = Readonly<Record<S, S>>;

export type ActiveThemeLink = Readonly<{
  name?: S;
  cssEntry?: S;
  surface?: UiSurfaceStyle;
  avatar?: ActiveThemeAvatar;
}>;

const ALLOWED_AVATAR_KEYS = new Set<S>([
  "shape",
  "color",
  "mood",
  "head",
  "face",
  "outfit",
  "tint",
]);
const AVATAR_TOKEN_RE = /^[a-z][a-z0-9_-]{0,31}$/;

type ActiveThemeCacheEntry = Readonly<{
  epoch: number;
  expiresAt: number;
  pluginHostRef: PluginHost | undefined;
  themeRoutesKey: S;
  value: ActiveThemeLink | null;
}>;

const activeThemeCache = new WeakMap<PluginSql, ActiveThemeCacheEntry>();
let activeThemeCacheEpoch = 0;

export function invalidateActiveThemeCache(sql?: PluginSql): void {
  if (sql) {
    activeThemeCache.delete(sql);
    return;
  }
  activeThemeCacheEpoch += 1;
}

function themeRoutesFingerprint(pluginHost: PluginHost | undefined): S {
  if (!pluginHost) return "";
  const parts: S[] = [];
  for (const key of pluginHost.routes.keys()) {
    if (!key.startsWith("GET /v1/plugins/") || !key.endsWith("/theme.css")) continue;
    const slug = key.slice("GET /v1/plugins/".length, -"/theme.css".length);
    const entry = getLoadedPluginCssEntry(pluginHost, slug) ?? "";
    parts.push(`${slug}=${entry}`);
  }
  parts.sort();
  return parts.join("|");
}

function sanitizeThemeAvatar(raw: unknown): ActiveThemeAvatar | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const clean: Record<S, S> = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw as Record<S, unknown>)) {
    if (!ALLOWED_AVATAR_KEYS.has(key)) continue;
    if (typeof val !== "string" || !AVATAR_TOKEN_RE.test(val)) continue;
    clean[key] = val;
    count += 1;
  }
  return count > 0 ? clean : undefined;
}

export async function resolveActiveTheme(
  sql: PluginSql,
  pluginHost?: PluginHost,
): Promise<ActiveThemeLink | null> {
  const now = Date.now();
  const themeRoutesKey = themeRoutesFingerprint(pluginHost);
  const cached = activeThemeCache.get(sql);
  if (
    cached &&
    cached.epoch === activeThemeCacheEpoch &&
    cached.expiresAt > now &&
    cached.pluginHostRef === pluginHost &&
    cached.themeRoutesKey === themeRoutesKey
  ) {
    return cached.value;
  }

  let rows: readonly { value: unknown }[];
  try {
    rows = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'theme'
    `;
  } catch {
    return null;
  }

  let resolved: ActiveThemeLink | null = null;
  const row = rows[0];
  if (row) {
    let parsed: unknown = row.value;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<S, unknown>;
      let name: S | undefined;
      let cssEntry: S | undefined;
      const rawPlugin = obj.plugin;
      if (pluginHost && typeof rawPlugin === "string" && PLUGIN_SLUG_STRICT_RE.test(rawPlugin)) {
        try {
          const found = getLoadedPluginCssEntry(pluginHost, rawPlugin);
          if (found?.startsWith("/v1/plugins/")) {
            name = rawPlugin;
            cssEntry = found;
          }
        } catch {
          // Ignore plugin host lookup error; fall back to surface/avatar only.
        }
      }
      const rawSurface = obj.surface;
      const surface: UiSurfaceStyle | undefined =
        rawSurface === "cozy" || rawSurface === "glass" || rawSurface === "crisp"
          ? rawSurface
          : undefined;
      const avatar = sanitizeThemeAvatar(obj.avatar);
      if (cssEntry || surface || avatar) {
        resolved = {
          ...(name && cssEntry ? { name, cssEntry } : {}),
          ...(surface ? { surface } : {}),
          ...(avatar ? { avatar } : {}),
        };
      }
    }
  }

  activeThemeCache.set(sql, {
    epoch: activeThemeCacheEpoch,
    expiresAt: now + ACTIVE_THEME_CACHE_TTL_MS,
    pluginHostRef: pluginHost,
    themeRoutesKey,
    value: resolved,
  });
  return resolved;
}

const escAttr = (v: S): S =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function safeInlineJson(value: unknown): S {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function injectThemeLink(html: S, activeTheme?: ActiveThemeLink | null): S {
  if (!activeTheme) return html;
  const hasPlugin = Boolean(activeTheme.name && activeTheme.cssEntry);
  const hasSurface = Boolean(activeTheme.surface);
  const hasAvatar = Boolean(activeTheme.avatar && Object.keys(activeTheme.avatar).length > 0);
  if (!hasPlugin && !hasSurface && !hasAvatar) return html;
  const headCloseIdx = html.search(/<\/head>/i);
  if (headCloseIdx === -1) return html;
  const snippets: S[] = [];
  if (hasPlugin && activeTheme.name && activeTheme.cssEntry) {
    snippets.push(
      `<link id="thermite-theme-css" rel="stylesheet" href="${escAttr(activeTheme.cssEntry)}" data-theme-plugin="${escAttr(activeTheme.name)}" />`,
    );
  }
  const bootTheme = {
    surface: activeTheme.surface ?? null,
    plugin: hasPlugin ? (activeTheme.name ?? null) : null,
    cssEntry: hasPlugin ? (activeTheme.cssEntry ?? null) : null,
    avatar: hasAvatar ? (activeTheme.avatar ?? null) : null,
  };
  const bootJson = safeInlineJson(bootTheme);
  const bootScript = `<script id="thermite-boot-theme">(()=>{const b=${bootJson};window.__THERMITE_BOOT_THEME__=b;const r=document.documentElement;if(b.surface){r.dataset.uiStyle=b.surface;try{localStorage.setItem("thermite-theme-surface",b.surface);localStorage.removeItem("thermite-ui-style")}catch{}}if(b.plugin){r.dataset.theme=b.plugin}if(b.avatar){try{localStorage.setItem("thermite-theme-avatar",JSON.stringify(b.avatar))}catch{}}})();</script>`;
  let out = html;
  const headOpenMatch = /<head[^>]*>/i.exec(out);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    out = `${out.slice(0, insertAt)}\n${bootScript}${out.slice(insertAt)}`;
  } else {
    snippets.push(bootScript);
  }
  if (snippets.length === 0) return out;
  const outHeadCloseIdx = out.search(/<\/head>/i);
  if (outHeadCloseIdx === -1) return out;
  return `${out.slice(0, outHeadCloseIdx)}${snippets.join("\n")}\n${out.slice(outHeadCloseIdx)}`;
}

function readCachedTemplate(target: S): S | null {
  const st = statSync(target, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    portalTemplateCache.delete(target);
    return null;
  }
  const cached = portalTemplateCache.get(target);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.html;
  }
  const html = readFileSync(target, "utf8");
  setBoundedMap(
    portalTemplateCache,
    target,
    { mtimeMs: st.mtimeMs, size: st.size, html },
    MAX_PORTAL_TEMPLATE_CACHE_ENTRIES,
  );
  return html;
}

function renderDistHtml(
  distDir: S,
  filename: S,
  fallback: S,
  activeTheme?: ActiveThemeLink | null,
): PortalResponse {
  const target = resolve(distDir, filename);
  const raw = readCachedTemplate(target);
  if (raw === null) {
    return {
      status: 503,
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store",
      body: fallback,
    };
  }
  return {
    status: 200,
    contentType: "text/html; charset=utf-8",
    cacheControl: "no-cache",
    body: injectThemeLink(raw, activeTheme),
  };
}

export function renderAppPage(
  distDir: S = DEFAULT_PORTAL_DIST_DIR,
  activeTheme?: ActiveThemeLink | null,
): PortalResponse {
  return renderDistHtml(distDir, "index.html", MISSING_APP_HTML, activeTheme);
}

export function renderApiPortalPage(
  distDir: S = DEFAULT_PORTAL_DIST_DIR,
  activeTheme?: ActiveThemeLink | null,
): PortalResponse {
  return renderDistHtml(distDir, "docs.html", MISSING_PORTAL_HTML, activeTheme);
}

export function renderApiPortalHtml(distDir: S = DEFAULT_PORTAL_DIST_DIR): S {
  return String(renderApiPortalPage(distDir).body);
}

export function readPortalAsset(
  rawName: S,
  distDir: S = DEFAULT_PORTAL_DIST_DIR,
): PortalResponse | null {
  if (!rawName || /[/\\]|%2f|%5c|%00|\.\./i.test(rawName)) return null;
  let decoded: S;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!SAFE_ASSET_RE.test(decoded) || decoded.startsWith(".") || decoded.includes("..")) {
    return null;
  }
  const ext = extname(decoded).toLowerCase();
  const contentType = ASSET_MIMES[ext];
  if (!contentType) return null;
  const assetsRoot = resolve(distDir, "assets");
  const target = resolve(assetsRoot, decoded);
  if (!target.startsWith(`${assetsRoot}${sep}`)) return null;
  const st = statSync(target, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    portalAssetCache.delete(target);
    return null;
  }
  const cached = portalAssetCache.get(target);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    setBoundedMap(portalAssetCache, target, cached, MAX_PORTAL_ASSET_CACHE_ENTRIES);
    return cached.response;
  }
  const body = readFileSync(target);
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  const precompressed = COMPRESSIBLE_ASSET_EXTS.has(ext)
    ? precompressPortalBuffer(body)
    : undefined;
  const response: PortalResponse = {
    status: 200,
    contentType,
    cacheControl: "public, max-age=31536000, immutable",
    etag,
    body,
    ...(precompressed && (precompressed.br || precompressed.gzip) ? { precompressed } : {}),
  };
  setBoundedMap(
    portalAssetCache,
    target,
    { mtimeMs: st.mtimeMs, size: st.size, response },
    MAX_PORTAL_ASSET_CACHE_ENTRIES,
  );
  return response;
}

export function readPortalScreenshot(
  rawName: S,
  screenshotsDir: S = DEFAULT_PORTAL_SCREENSHOTS_DIR,
): PortalResponse | null {
  if (!rawName || /[/\\]|%2f|%5c|%00|\.\./i.test(rawName)) return null;
  let decoded: S;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!SAFE_SCREENSHOT_RE.test(decoded)) return null;
  const screenshotsRoot = resolve(screenshotsDir);
  const rootStat = lstatSync(screenshotsRoot, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  const target = resolve(screenshotsRoot, decoded);
  if (!target.startsWith(`${screenshotsRoot}${sep}`)) return null;
  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile()) return null;
  const body = readFileSync(target);
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  return {
    status: 200,
    contentType: "image/webp",
    cacheControl: "public, max-age=300",
    etag,
    body,
  };
}

export function readPortalFavicon(distDir: S = DEFAULT_PORTAL_DIST_DIR): PortalResponse | null {
  const target = resolve(distDir, "favicon.svg");
  const st = statSync(target, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    portalFaviconCache.delete(target);
    return null;
  }
  const cached = portalFaviconCache.get(target);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    setBoundedMap(portalFaviconCache, target, cached, MAX_PORTAL_FAVICON_CACHE_ENTRIES);
    return cached.response;
  }
  const body = readFileSync(target);
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  const precompressed = precompressPortalBuffer(body);
  const response: PortalResponse = {
    status: 200,
    contentType: "image/svg+xml",
    cacheControl: "public, max-age=3600",
    etag,
    body,
    ...(precompressed.br || precompressed.gzip ? { precompressed } : {}),
  };
  setBoundedMap(
    portalFaviconCache,
    target,
    { mtimeMs: st.mtimeMs, size: st.size, response },
    MAX_PORTAL_FAVICON_CACHE_ENTRIES,
  );
  return response;
}
