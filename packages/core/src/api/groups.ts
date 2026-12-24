export type ApiResourceGroup = Readonly<{
  id: string;
  label: string;
}>;

/**
 * Canonical order and human-readable labels for all 21 core `CORE_ACTIONS` namespaces.
 * Shared across OpenAPI tags, `/v1/catalog.json`, Control Portal `/docs`,
 * `scripts/generate-api-docs.mjs`, and `scripts/build-website.mjs`.
 */
export const API_RESOURCE_GROUPS = [
  { id: "campaigns", label: "Campaigns" },
  { id: "runs", label: "Runs" },
  { id: "ideas", label: "Ideas" },
  { id: "attempts", label: "Attempts" },
  { id: "promotions", label: "Promotions" },
  { id: "events", label: "Events" },
  { id: "logs", label: "Logs" },
  { id: "llm_requests", label: "LLM Requests" },
  { id: "explorer", label: "Explorer" },
  { id: "analytics", label: "Analytics" },
  { id: "needs", label: "Needs" },
  { id: "machines", label: "Machines" },
  { id: "kb", label: "Knowledge" },
  { id: "settings", label: "Settings" },
  { id: "providers", label: "Providers" },
  { id: "tokens", label: "Tokens" },
  { id: "plugins", label: "Plugins" },
  { id: "terminal", label: "Terminal" },
  { id: "samples", label: "Samples" },
  { id: "templates", label: "Templates" },
  { id: "system", label: "System" },
] as const satisfies readonly ApiResourceGroup[];

export type CoreApiResourceGroupId = (typeof API_RESOURCE_GROUPS)[number]["id"];

export const API_RESOURCE_GROUP_IDS: readonly CoreApiResourceGroupId[] = API_RESOURCE_GROUPS.map(
  (g) => g.id,
);

export const API_RESOURCE_GROUP_MAP: ReadonlyMap<string, ApiResourceGroup> = new Map(
  API_RESOURCE_GROUPS.map((g) => [g.id, g]),
);

export function isCoreApiResourceGroup(id: string): id is CoreApiResourceGroupId {
  return API_RESOURCE_GROUP_MAP.has(id);
}
