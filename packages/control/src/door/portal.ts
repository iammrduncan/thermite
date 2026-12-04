import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import * as P from "@thermite/core/policy";
import { z } from "zod";
import { getLoadedPluginCssEntry, PLUGIN_SLUG_STRICT_RE } from "../plugins/loader.ts";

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
  "auth system campaigns runs attempts promotions needs machines kb settings providers tokens plugins terminal".split(
    " ",
  );
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const strip = ({ $schema: _, ...rest }: Schema): Schema => rest;
const pParams = (p: S) => Array.from(p.matchAll(PARAM_RE), (m) => m[1] ?? "").filter(Boolean);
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
    "machines.local_host|GET|/v1/machines/local-host|machines|compute:read",
    "Inspect detected local host hardware, enrolled runner status, and device constraints.",
    "Reads host hardware probe metadata from Control's data directory outside MCP.",
    {
      outputSchema: {
        type: "object",
        properties: {
          available: { type: "boolean" },
          canConfigure: { type: "boolean" },
          host: { type: "object" },
          machine: { anyOf: [{ type: "object" }, { type: "null" }] },
          allowedDevices: {
            anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
          },
        },
        required: ["available", "canConfigure", "allowedDevices"],
      },
    },
  ),
  sp(
    "machines.local_host_configure|POST|/v1/machines/local-host/configure|machines|compute:manage",
    "Queue local host runner enrollment or update allowed device constraints.",
    "Writes a host-applied local runner enrollment request with a short-lived join token outside MCP.",
    {
      exampleInput: { devices: null, wall: "host" },
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          devices: {
            anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
          },
          wall: { type: "string", enum: ["host", "container"] },
        },
      },
      outputSchema: {
        type: "object",
        properties: {
          queued: { type: "boolean" },
          requestId: { type: "string" },
          devices: {
            anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
          },
        },
        required: ["queued", "requestId", "devices"],
      },
    },
  ),
  sp(
    "machines.reverify|POST|/v1/machines/:machineId/reverify|machines|compute:manage",
    "Queue an immediate wall self-test reverification probe on an enrolled runner.",
    "Dispatches a fresh JetStream self_test probe outside MCP to re-verify runner isolation.",
    {
      outputSchema: {
        type: "object",
        properties: {
          queued: { type: "boolean" },
          machineId: { type: "string" },
        },
        required: ["queued", "machineId"],
      },
    },
  ),
  sp(
    "runs.live|GET|/v1/runs/:runId/live|runs|runs:read",
    "Stream live run events over Server-Sent Events (SSE).",
    "Long-lived SSE event stream forwarding NATS live subjects to browsers, not an RPC MCP tool.",
    { tryable: false },
  ),
  sp(
    "runs.bootstrap_log|GET|/v1/runs/:runId/bootstrap/log|runs|runs:read",
    "Fetch buffered Teacher bootstrap live log entries for late-joining clients.",
    "Read-only SSE backfill snapshot for Teacher bootstrap streams outside MCP.",
    {
      outputSchema: {
        type: "object",
        properties: {
          runId: { type: "string" },
          entries: { type: "array", items: { type: "object" } },
        },
        required: ["runId", "entries"],
      },
    },
  ),
  sp(
    "campaigns.list|GET|/v1/campaigns|runs|runs:read",
    "List stored campaign manifests ordered by newest first.",
    "Read-only campaign catalog query over thermite_campaigns powering the Campaigns and Explorer screens.",
    {
      outputSchema: {
        type: "object",
        properties: { campaigns: { type: "array", items: { type: "object" } } },
        required: ["campaigns"],
      },
    },
  ),
  sp(
    "events.list|GET|/v1/events|runs|runs:read",
    "Query persisted Control domain events with optional runId, type, sinceSeq, and limit filters.",
    "Read-only event ledger slice powering the Explorer histogram, event log, and live trace backfill.",
    {
      outputSchema: {
        type: "object",
        properties: { events: { type: "array", items: { type: "object" } } },
        required: ["events"],
      },
    },
  ),
  sp(
    "attempts.diff|GET|/v1/runs/:runId/attempts/:attemptId/diff|runs|runs:read",
    "Inspect the unified git diff and changed files for a submitted run attempt.",
    "Read-only bare-mirror git diff extraction powering the Run workbench diff viewer outside MCP.",
    {
      outputSchema: {
        type: "object",
        properties: {
          attemptId: { type: "string" },
          runId: { type: "string" },
          commitRef: { type: "string" },
          parentRef: NULLABLE_STR,
          files: { type: "array", items: { type: "string" } },
          diffText: { type: "string" },
        },
        required: ["attemptId", "runId", "commitRef", "parentRef", "files", "diffText"],
      },
    },
  ),
  sp(
    "runs.directives|POST|/v1/runs/:runId/directives|runs|runs:write",
    "Add or dismiss scoped steering directives on a run.",
    "Interactive owner steering route dispatching strategist directives or dismissing active ones outside MCP.",
    {
      exampleInput: {
        action: "add",
        kind: "focus",
        instruction: "Unroll inner loop for cache locality",
      },
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "remove"] },
          kind: { type: "string", enum: ["avoid", "focus", "constraint"] },
          instruction: { type: "string" },
          laneId: { type: "string" },
          pathPattern: { type: "string" },
          condition: { type: "string" },
          directiveId: { type: "string" },
        },
        required: ["action"],
      },
      outputSchema: {
        type: "object",
        properties: {
          runId: { type: "string" },
          directives: { type: "array", items: { type: "object" } },
        },
        required: ["runId", "directives"],
      },
    },
  ),
  sp(
    "providers.catalog|GET|/v1/providers/catalog|settings|settings:read",
    "List bundled model provider catalog definitions.",
    "Static provider catalog metadata powering onboarding and Setup forms outside MCP.",
    { outputSchema: strObj("providers") },
  ),
  sp(
    "providers.connect|POST|/v1/providers|settings|settings:write",
    "Connect or update a model provider and seal its credentials at rest.",
    "Ingests raw provider credentials directly into Control's encrypted secrets store outside MCP.",
    {
      exampleInput: { ...PROV_EX, name: "Local Ollama" },
      inputSchema: strObj("kind name baseUrl apiKey accessToken", "kind"),
      outputSchema: strObj("provider"),
    },
  ),
  sp(
    "providers.test|POST|/v1/providers/test|settings|settings:write",
    "Run an SSRF-hardened live connectivity check against a model provider.",
    "Credentialed outbound connectivity probe for Setup and onboarding outside MCP.",
    {
      exampleInput: PROV_EX,
      inputSchema: strObj("providerId kind baseUrl apiKey accessToken", "kind"),
      outputSchema: strObj("ok latencyMs models error", "ok latencyMs"),
    },
  ),
  sp(
    "providers.remove|DELETE|/v1/providers/:providerId|settings|settings:write",
    "Remove a connected model provider and delete its sealed credentials.",
    "Credentialed provider removal route managed by Control outside MCP.",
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
    "providers.signin_start|POST|/v1/providers/signin/start|settings|settings:write",
    "Start an OAuth or device-code provider sign-in session.",
    "Initiates interactive browser or device-code sign-in inside Control; OAuth secrets never leave Control.",
    {
      exampleInput: { kind: "openai-chatgpt" },
      inputSchema: strObj("kind way name callbackOrigin", "kind"),
      outputSchema: strObj("signIn"),
    },
  ),
  sp(
    "providers.signin_poll|GET|/v1/providers/signin/:id|settings|settings:write",
    "Poll an active provider sign-in session once without blocking.",
    "Checks interactive OAuth or device-code completion inside Control without exposing tokens or device secrets.",
    { outputSchema: strObj("status signIn provider error", "status") },
  ),
  sp(
    "providers.signin_finish|POST|/v1/providers/signin/:id/finish|settings|settings:write",
    "Complete a paste-based provider sign-in with an authorization code or callback URL.",
    "Exchanges pasted OAuth codes inside Control and seals credentials directly into the secrets store.",
    {
      exampleInput: { code: "auth-code-example" },
      inputSchema: strObj("code"),
      outputSchema: strObj("status provider"),
    },
  ),
  sp(
    "providers.signin_cancel|DELETE|/v1/providers/signin/:id|settings|settings:write",
    "Cancel and discard an in-progress provider sign-in session.",
    "Clears in-memory OAuth/device-code session secrets inside Control outside MCP.",
    { outputSchema: strObj("cancelled") },
  ),
  sp(
    "providers.signin_callback|GET|/v1/providers/signin/callback|settings|none",
    "Browser OAuth redirect callback completing a PKCE sign-in session.",
    "Browser redirect target validated by single-use 192-bit session/state token; returns static CSP-locked HTML.",
    { tryable: false },
  ),
  sp(
    "samples.matmul_cpu|GET|/v1/samples/matmul-cpu|runs|runs:read",
    "Fetch the bundled matmul-cpu starter campaign YAML.",
    "Bundled starter campaign manifest helper for onboarding and quick-start flows.",
    { outputSchema: strObj("name yaml") },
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
  "runs.confirm_bootstrap": { runId: "run_demo", yaml: YAML },
  "runs.retry_bootstrap": {
    runId: "run_demo",
    feedback: "Use make bench instead of python3 bench.py",
  },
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
  "kb.item_get": { itemId: "1" },
  "kb.grants_list": { granteeCollection: "kbc_demo" },
  "kb.grant_create": { granteeCollection: "kbc_demo", targetCollection: "kbc_shared" },
  "kb.grant_revoke": { granteeCollection: "kbc_demo", targetCollection: "kbc_shared" },
  "settings.update": { patch: { theme: { preset: "magnesium" } } },
  "providers.update": { providerId: "prv_demo", defaultModel: "gpt-5", defaultEffort: "high" },
  "tokens.create": { label: "portal-viewer", principalKind: "operator_token", profile: "viewer" },
  "plugins.install": { source: "demo/git-sync" },
  "plugins.set_enabled": { name: "p2p-webrtc", enabled: false },
  "terminal.input": { runId: "run_demo", laneId: "lane-1", data: "status\n" },
};
const HINTS: Readonly<Record<S, S>> = {
  campaignId: "cmp_demo",
  runId: "run_demo",
  attemptId: "att_demo",
  needId: "need_demo",
  machineId: "m_demo",
  providerId: "prv_demo",
  collectionId: "kbc_demo",
  granteeCollection: "kbc_demo",
  targetCollection: "kbc_shared",
  itemId: "1",
  grantId: "gr_demo",
  pluginName: "git-sync",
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

export type PortalResponse = Readonly<{
  status: number;
  contentType: S;
  cacheControl: S;
  body: Buffer | S;
}>;

export const DEFAULT_PORTAL_DIST_DIR = fileURLToPath(new URL("../../../ui/dist", import.meta.url));

const SAFE_ASSET_RE = /^[A-Za-z0-9._-]+$/;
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

export type ActiveThemeLink = Readonly<{
  name: S;
  cssEntry: S;
}>;

export async function resolveActiveTheme(
  sql: PluginSql,
  pluginHost?: PluginHost,
): Promise<ActiveThemeLink | null> {
  if (!pluginHost) return null;
  let rows: readonly { value: unknown }[];
  try {
    rows = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'theme'
    `;
  } catch {
    return null;
  }
  const row = rows[0];
  if (!row) return null;
  let parsed: unknown = row.value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawPlugin = (parsed as Record<S, unknown>).plugin;
  if (typeof rawPlugin !== "string" || !PLUGIN_SLUG_STRICT_RE.test(rawPlugin)) return null;
  let cssEntry: S | undefined;
  try {
    cssEntry = getLoadedPluginCssEntry(pluginHost, rawPlugin);
  } catch {
    return null;
  }
  if (!cssEntry) return null;
  return { name: rawPlugin, cssEntry };
}

const escAttr = (v: S): S =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function injectThemeLink(html: S, activeTheme?: ActiveThemeLink | null): S {
  if (!activeTheme) return html;
  const headCloseIdx = html.search(/<\/head>/i);
  if (headCloseIdx === -1) return html;
  const tag = `<link id="thermite-theme-css" rel="stylesheet" href="${escAttr(activeTheme.cssEntry)}" data-theme-plugin="${escAttr(activeTheme.name)}" />`;
  return `${html.slice(0, headCloseIdx)}${tag}\n${html.slice(headCloseIdx)}`;
}

function renderDistHtml(
  distDir: S,
  filename: S,
  fallback: S,
  activeTheme?: ActiveThemeLink | null,
): PortalResponse {
  const target = join(distDir, filename);
  if (!existsSync(target)) {
    return {
      status: 503,
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store",
      body: fallback,
    };
  }
  const raw = readFileSync(target, "utf8");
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
  const contentType = ASSET_MIMES[extname(decoded).toLowerCase()];
  if (!contentType) return null;
  const assetsRoot = resolve(distDir, "assets");
  const target = resolve(assetsRoot, decoded);
  if (!target.startsWith(`${assetsRoot}${sep}`)) return null;
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  return {
    status: 200,
    contentType,
    cacheControl: "public, max-age=31536000, immutable",
    body: readFileSync(target),
  };
}

export function readPortalFavicon(distDir: S = DEFAULT_PORTAL_DIST_DIR): PortalResponse | null {
  const target = join(distDir, "favicon.svg");
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  return {
    status: 200,
    contentType: "image/svg+xml",
    cacheControl: "public, max-age=3600",
    body: readFileSync(target),
  };
}
