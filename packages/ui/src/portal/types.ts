export type JsonSchema = Record<string, unknown>;

export type PolicyProfileKey = "viewer" | "operator" | "autonomous_delegate" | "owner";
export type InternalRoleKey = "run_worker" | "run_advisor";
export type CoverageKey = PolicyProfileKey | InternalRoleKey;

export type PolicyCoverageMap = Readonly<Record<CoverageKey, boolean>>;

export interface CatalogActionEntry {
  readonly name: string;
  readonly group: string;
  readonly summary: string;
  readonly capability: string;
  readonly idempotent: boolean;
  readonly http: {
    readonly method: string;
    readonly path: string;
    readonly pathParams: readonly string[];
  };
  readonly mcp: {
    readonly exposed: true;
    readonly tool: string;
    readonly readOnly: boolean;
    readonly destructive: boolean;
  };
  readonly cli: { readonly command: string };
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly exampleInput: Record<string, unknown>;
  readonly policyCoverage: PolicyCoverageMap;
}

export interface SpecialEndpointEntry {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly group: "auth" | "system" | "machines";
  readonly summary: string;
  readonly auth: string;
  readonly mcpCovered: false;
  readonly reason: string;
  readonly tryable: boolean;
  readonly exampleInput?: Record<string, unknown>;
  readonly inputSchema?: JsonSchema;
  readonly outputSchema?: JsonSchema;
}

export interface ApiCatalog {
  readonly version: string;
  readonly actions: readonly CatalogActionEntry[];
  readonly specialEndpoints: readonly SpecialEndpointEntry[];
  readonly summary: {
    readonly totalActions: number;
    readonly mcpExposedCount: number;
    readonly nonMcpEndpoints: number;
    readonly byProfile: Readonly<Record<CoverageKey, number>>;
  };
}

export interface DevDemoPayload {
  readonly tokens?: Partial<Record<PolicyProfileKey, string>>;
  readonly ownerLogin?: { readonly username: string; readonly password: string };
  readonly seedIds?: Record<string, string>;
}

export type AuthMode = PolicyProfileKey | "cookie" | "custom" | "unauth";
export type PortalView = "docs" | "api" | "mcp";
export type CodeTab = "curl" | "sdk" | "fetch" | "mcp";

export type PortalItem =
  | {
      readonly key: string;
      readonly kind: "action";
      readonly data: CatalogActionEntry;
      readonly method: string;
      readonly path: string;
      readonly label: string;
      readonly summary: string;
      readonly group: string;
      readonly mcpTool: string;
      readonly capability: string;
    }
  | {
      readonly key: string;
      readonly kind: "special";
      readonly data: SpecialEndpointEntry;
      readonly method: string;
      readonly path: string;
      readonly label: string;
      readonly summary: string;
      readonly group: string;
      readonly mcpTool: null;
      readonly capability: string;
    };

export interface TryResponse {
  readonly status: number;
  readonly statusText: string;
  readonly ms: number;
  readonly headersText: string;
  readonly bodyText: string;
}

export interface IdentityState {
  readonly state: "idle" | "checking" | "ok" | "error";
  readonly label?: string;
  readonly summary: string;
}

export interface RequestSpec {
  readonly method: string;
  readonly path: string;
  readonly fullRelPath: string;
  readonly isQuery: boolean;
  readonly parsedBody: Record<string, unknown>;
  readonly jsonError: string | null;
}

export const PROFILES: readonly { readonly key: PolicyProfileKey; readonly label: string }[] = [
  { key: "owner", label: "Owner" },
  { key: "autonomous_delegate", label: "Autonomous Delegate" },
  { key: "operator", label: "Operator" },
  { key: "viewer", label: "Viewer" },
];

export const COVERAGE_KEYS: readonly CoverageKey[] = [
  "viewer",
  "operator",
  "autonomous_delegate",
  "owner",
  "run_worker",
  "run_advisor",
];

export const COVERAGE_SHORT_LABELS: Readonly<Record<CoverageKey, string>> = {
  viewer: "Viewer",
  operator: "Operator",
  autonomous_delegate: "Delegate",
  owner: "Owner",
  run_worker: "Worker",
  run_advisor: "Advisor",
};

export const GROUP_META: readonly {
  readonly id: string;
  readonly label: string;
  readonly groups: readonly string[];
}[] = [
  { id: "auth_system", label: "Auth & System", groups: ["auth", "system"] },
  { id: "campaigns", label: "Campaigns", groups: ["campaigns"] },
  { id: "runs", label: "Runs", groups: ["runs"] },
  {
    id: "attempts_promotions",
    label: "Attempts & Promotions",
    groups: ["attempts", "promotions"],
  },
  { id: "events", label: "Events", groups: ["events"] },
  { id: "needs", label: "Needs", groups: ["needs"] },
  { id: "machines", label: "Machines", groups: ["machines"] },
  { id: "kb", label: "Knowledge", groups: ["kb"] },
  { id: "providers", label: "Providers", groups: ["providers"] },
  { id: "settings", label: "Settings", groups: ["settings"] },
  { id: "tokens", label: "Tokens", groups: ["tokens"] },
  { id: "plugins", label: "Plugins", groups: ["plugins"] },
  { id: "terminal", label: "Terminal", groups: ["terminal"] },
  { id: "samples", label: "Samples", groups: ["samples"] },
];

export function isCoverageKey(mode: string): mode is CoverageKey {
  return (COVERAGE_KEYS as readonly string[]).includes(mode);
}

/**
 * Builds a relative API URL for `fetch()` and asset anchors so requests resolve identically under
 * `/docs`, `/docs/`, or a reverse-proxy prefix. Visible UI labels should display `spec.fullRelPath`
 * directly rather than leaking `./` prefixes.
 */
export function apiUrl(path: string): string {
  const base =
    typeof window !== "undefined" && window.location.pathname.endsWith("/docs/") ? ".." : ".";
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

export function resolveActiveToken(
  authMode: AuthMode,
  customToken: string,
  devDemo: DevDemoPayload | null,
): string {
  if (authMode === "custom") return customToken.trim();
  if (authMode === "cookie" || authMode === "unauth") return "";
  return devDemo?.tokens?.[authMode] ?? "";
}

export function buildAuthHeaders(
  authMode: AuthMode,
  activeToken: string,
  internalRole: "" | InternalRoleKey,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (activeToken && authMode !== "cookie" && authMode !== "unauth") {
    headers.authorization = `Bearer ${activeToken}`;
  }
  if (internalRole) {
    headers["x-thermite-internal-role"] = internalRole;
  }
  return headers;
}

export function authCallerLabel(authMode: AuthMode, activeToken: string): string {
  if (authMode === "cookie") return "Owner Cookie";
  if (authMode === "unauth") return "Unauthenticated";
  if (authMode === "custom") return activeToken ? "Custom bearer" : "Custom bearer (empty)";
  const profile = PROFILES.find((p) => p.key === authMode);
  return profile ? profile.label : "Unauthenticated";
}

/** Formats human-readable MCP tool traits without raw `key=boolean` debug noise. */
export function mcpTraitsLabel(
  mcp: { readonly readOnly: boolean; readonly destructive: boolean },
  idempotent: boolean,
): string {
  const parts: string[] = [];
  if (mcp.readOnly) {
    parts.push("Read-only");
  } else if (mcp.destructive) {
    parts.push("Destructive");
  } else {
    parts.push("Mutating");
  }
  if (idempotent) {
    parts.push("Idempotent");
  }
  return parts.join(" · ");
}

export function allCatalogItems(catalog: ApiCatalog | null): PortalItem[] {
  if (!catalog) return [];
  const specials: PortalItem[] = catalog.specialEndpoints.map((sp) => ({
    key: `special:${sp.id}`,
    kind: "special",
    data: sp,
    method: sp.method,
    path: sp.path,
    label: sp.path,
    summary: sp.summary,
    group: sp.group,
    mcpTool: null,
    capability: sp.auth,
  }));
  const actions: PortalItem[] = catalog.actions.map((act) => ({
    key: `action:${act.name}`,
    kind: "action",
    data: act,
    method: act.http.method,
    path: act.http.path,
    label: act.name,
    summary: act.summary,
    group: act.group,
    mcpTool: act.mcp.tool,
    capability: act.capability,
  }));
  return [...specials, ...actions];
}

export function applySeedIds<T>(value: T, liveIds: Record<string, string>): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => applySeedIds(item, liveIds)) as unknown as T;
  }
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of Object.keys(out)) {
    const seed = liveIds[key];
    if (seed && typeof out[key] === "string") {
      out[key] = seed;
    }
  }
  return out as T;
}

const HARVEST_KEYS = [
  "campaignId",
  "runId",
  "attemptId",
  "needId",
  "machineId",
  "collectionId",
  "grantId",
] as const;

export function harvestIds(data: unknown, prev: Record<string, string>): Record<string, string> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return prev;
  const record = data as Record<string, unknown>;
  let next: Record<string, string> | null = null;
  for (const key of HARVEST_KEYS) {
    const val = record[key];
    if (typeof val === "string" && val && prev[key] !== val) {
      next ??= { ...prev };
      next[key] = val;
    }
  }
  const grant = record.grant;
  if (grant && typeof grant === "object" && !Array.isArray(grant)) {
    const gid = (grant as Record<string, unknown>).id;
    if (typeof gid === "string" && gid && prev.grantId !== gid) {
      next ??= { ...prev };
      next.grantId = gid;
    }
  }
  return next ?? prev;
}

export function initialTryInputs(
  item: PortalItem | null,
  liveIds: Record<string, string>,
): {
  paramVals: Record<string, string>;
  queryVals: Record<string, string>;
  bodyText: string;
} {
  const paramVals: Record<string, string> = {};
  const queryVals: Record<string, string> = {};
  if (!item) return { paramVals, queryVals, bodyText: "{}" };

  if (item.kind === "action") {
    const act = item.data;
    const example = applySeedIds(structuredClone(act.exampleInput ?? {}), liveIds);
    for (const p of act.http.pathParams) {
      paramVals[p] = String(liveIds[p] ?? example[p] ?? `${p}_demo`);
    }
    const pathSet = new Set(act.http.pathParams);
    const isQuery = act.http.method === "GET" || act.http.method === "DELETE";
    if (isQuery) {
      const props = (act.inputSchema.properties ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(props)) {
        if (pathSet.has(key)) continue;
        if (example[key] !== undefined) queryVals[key] = String(example[key]);
      }
      return { paramVals, queryVals, bodyText: "{}" };
    }
    const bodyObj: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(example)) {
      if (!pathSet.has(key)) bodyObj[key] = val;
    }
    return { paramVals, queryVals, bodyText: JSON.stringify(bodyObj, null, 2) };
  }

  const sp = item.data;
  const bodyText = sp.exampleInput
    ? JSON.stringify(applySeedIds(structuredClone(sp.exampleInput), liveIds), null, 2)
    : "{}";
  return { paramVals, queryVals, bodyText };
}

export function buildRequestSpec(
  item: PortalItem,
  paramVals: Record<string, string>,
  queryVals: Record<string, string>,
  bodyText: string,
): RequestSpec {
  let path = item.path;
  const pathParams = item.kind === "action" ? item.data.http.pathParams : [];
  for (const p of pathParams) {
    path = path.replace(`:${p}`, encodeURIComponent(paramVals[p] ?? ""));
  }
  const isQuery = item.method === "GET" || item.method === "DELETE";
  let queryStr = "";
  if (isQuery) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(queryVals)) {
      if (v !== "") sp.set(k, v);
    }
    const rendered = sp.toString();
    if (rendered) queryStr = `?${rendered}`;
  }

  let parsedBody: Record<string, unknown> = {};
  let jsonError: string | null = null;
  if (!isQuery && item.method !== "WS") {
    try {
      const parsed = bodyText.trim() ? JSON.parse(bodyText) : {};
      parsedBody =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch (err) {
      jsonError = err instanceof Error ? err.message : "Invalid JSON body.";
    }
  }
  return {
    method: item.method,
    path,
    fullRelPath: path + queryStr,
    isQuery,
    parsedBody,
    jsonError,
  };
}

/** Calm monospace semantic text classes for HTTP verbs without loud pill clutter. */
export function methodToneClass(method: string): string {
  switch (method) {
    case "GET":
      return "text-good";
    case "POST":
      return "text-brand-accent";
    case "PATCH":
    case "PUT":
      return "text-working";
    case "DELETE":
      return "text-wrong";
    default:
      return "text-quiet";
  }
}
