import type { ActionDef, DoorExecutor } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import {
  type Capability,
  capabilityMatches,
  isInternalPrincipal,
  type PolicyGrant,
  type PolicyScope,
} from "@thermite/core/policy";
import { z } from "zod";
import {
  assertSafePublicHttpsUrl,
  type SafePublicHttpsUrlOptions,
} from "../../../providers/ssrf.ts";

export const THERMY_AGENT_PRINCIPAL_ID = "agent:thermy" as const;

/**
 * Explicit ceiling of capabilities Thermy's in-process Door tool bridge may ever exercise.
 * Intentionally excludes `*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`,
 * `plugins:manage`, and `terminal:input` so Thermy can never self-approve or escalate.
 */
export const THERMY_BASE_CAPABILITIES: readonly Capability[] = [
  "runs:read",
  "runs:write",
  "runs:close",
  "attempts:rejudge",
  "attempts:invalidate",
  "promotions:approve",
  "needs:resolve",
  "compute:read",
  "compute:manage",
  "kb:read",
  "kb:write",
  "settings:read",
  "dashboards:read",
  "notebooks:read",
  "web:read",
  "web:search",
] as const;

export function createThermyBaseGrant(
  capabilities: readonly Capability[] = THERMY_BASE_CAPABILITIES,
): PolicyGrant {
  const safeCaps = capabilities.filter(
    (c) =>
      c !== "*" &&
      c !== "plugin:*" &&
      !c.startsWith("thermy:") &&
      c !== "tokens:manage" &&
      c !== "settings:write" &&
      c !== "plugins:manage" &&
      c !== "terminal:input",
  );
  return {
    id: "thermy-bridge-base",
    label: "Thermy Door Bridge Ceiling",
    principalKind: "delegated_agent",
    capabilities: safeCaps,
    grantedBy: "system",
  };
}

/**
 * Rejects internal worker/advisor principals AND `agent:thermy` on every `thermy.*` action
 * and route so Thermy can never call its own permission/config/chat endpoints (no self-approval).
 */
export function assertNotThermyOrInternalActor(actor: {
  principalId?: string;
  principalKind?: string;
  callerKind?: string;
}): void {
  if (isInternalPrincipal(actor.callerKind) || isInternalPrincipal(actor.principalKind)) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Run-internal principals (run_worker / run_advisor) are excluded from Thermy.",
    );
  }
  if (actor.principalId === THERMY_AGENT_PRINCIPAL_ID) {
    throw new ThermiteError(
      "FORBIDDEN",
      "agent:thermy is structurally barred from invoking thermy.* actions or routes.",
    );
  }
}

function intersectOptionalIdList(
  a?: readonly string[],
  b?: readonly string[],
): readonly string[] | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) return [...(b ?? [])];
  if (b === undefined) return [...a];
  const bSet = new Set(b);
  return a.filter((id) => bSet.has(id));
}

function intersectScopes(a?: PolicyScope, b?: PolicyScope): PolicyScope | undefined {
  if (!a && !b) return undefined;
  const campaignIds = intersectOptionalIdList(a?.campaignIds, b?.campaignIds);
  const runIds = intersectOptionalIdList(a?.runIds, b?.runIds);
  const collectionIds = intersectOptionalIdList(a?.collectionIds, b?.collectionIds);
  if (campaignIds === undefined && runIds === undefined && collectionIds === undefined) {
    return undefined;
  }
  return {
    ...(campaignIds !== undefined ? { campaignIds } : {}),
    ...(runIds !== undefined ? { runIds } : {}),
    ...(collectionIds !== undefined ? { collectionIds } : {}),
  };
}

function earliestIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ma = Date.parse(a);
  const mb = Date.parse(b);
  if (!Number.isFinite(ma)) return b;
  if (!Number.isFinite(mb)) return a;
  return ma <= mb ? a : b;
}

/**
 * Computes `effectiveGrant = callerGrant ∩ thermyGrant` to eliminate confused-deputy
 * privilege escalation (e.g., an `operator` cannot use Thermy to approve promotions or
 * mutate settings beyond their own grant).
 */
export function intersectPolicyGrants(
  callerGrant: PolicyGrant,
  thermyGrant: PolicyGrant = createThermyBaseGrant(),
  installedPluginPrefixes?: readonly string[],
): PolicyGrant {
  const revoked = Boolean(callerGrant.revoked || thermyGrant.revoked);
  const mOpts = installedPluginPrefixes ? { installedPluginPrefixes } : undefined;

  const intersectedCaps: Capability[] = [];
  for (const cap of thermyGrant.capabilities) {
    if (cap === "*" || cap === "plugin:*" || cap.startsWith("thermy:")) continue;
    const callerAllows = callerGrant.capabilities.some((cc) => capabilityMatches(cc, cap, mOpts));
    if (callerAllows) {
      intersectedCaps.push(cap);
    }
  }

  const scope = intersectScopes(callerGrant.scope, thermyGrant.scope);
  const expiresAt = earliestIso(callerGrant.expiresAt, thermyGrant.expiresAt);

  return {
    id: `thermy:${callerGrant.id}`,
    label: `Thermy effective grant (${callerGrant.label})`,
    principalKind: "delegated_agent",
    capabilities: intersectedCaps,
    grantedBy: callerGrant.grantedBy,
    ...(scope ? { scope } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(revoked ? { revoked: true } : {}),
  };
}

export type ThermyDoorToolSpec = Readonly<{
  name: string;
  actionName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  idempotent: boolean;
  safe: boolean;
  execute: (
    input: unknown,
    call: {
      bot: string;
      session: string;
      label: string | null;
      messageId: string;
      signal: AbortSignal;
    },
  ) => Promise<unknown>;
}>;

export type ThermyDoorBridgeOptions = Readonly<{
  door: DoorExecutor;
  thermyGrant?: PolicyGrant;
  now?: () => number;
  resolveInstalledPluginPrefixes?: () => readonly string[];
}>;

export type ThermyDoorBridge = Readonly<{
  bindSessionGrant(sessionId: string, callerGrant: PolicyGrant): void;
  clearSessionGrant(sessionId: string): void;
  getEffectiveGrant(callerGrant: PolicyGrant): PolicyGrant;
  executeAction(actionName: string, rawInput: unknown, callerGrant: PolicyGrant): Promise<unknown>;
  buildTools(): ThermyDoorToolSpec[];
}>;

function toToolName(actionName: string): string {
  return `thermite_${actionName.replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  try {
    const out = z.toJSONSchema(schema, { unrepresentable: "any" });
    if (out && typeof out === "object" && !Array.isArray(out)) {
      return out as Record<string, unknown>;
    }
  } catch {
    // Fall back to permissive object schema if Zod conversion fails.
  }
  return { type: "object", properties: {} };
}

function isExposedToThermy(action: ActionDef): boolean {
  if (action.name.startsWith("thermy.")) return false;
  if (action.capability.startsWith("thermy:")) return false;
  if (
    action.capability === "tokens:manage" ||
    action.capability === "settings:write" ||
    action.capability === "plugins:manage" ||
    action.capability === "terminal:input"
  ) {
    return false;
  }
  return true;
}

export function createThermyDoorBridge(opts: ThermyDoorBridgeOptions): ThermyDoorBridge {
  const now = opts.now ?? (() => Date.now());
  const baseGrant = opts.thermyGrant ?? createThermyBaseGrant();
  const sessionGrants = new Map<string, PolicyGrant>();

  const getEffectiveGrant = (callerGrant: PolicyGrant): PolicyGrant =>
    intersectPolicyGrants(callerGrant, baseGrant, opts.resolveInstalledPluginPrefixes?.());

  const executeAction = async (
    actionName: string,
    rawInput: unknown,
    callerGrant: PolicyGrant,
  ): Promise<unknown> => {
    if (actionName.startsWith("thermy.")) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Thermy tool bridge cannot invoke self action "${actionName}".`,
      );
    }
    const effectiveGrant = getEffectiveGrant(callerGrant);
    return opts.door.execute(actionName, rawInput ?? {}, {
      principalId: THERMY_AGENT_PRINCIPAL_ID,
      grant: effectiveGrant,
      nowMs: now(),
    });
  };

  return {
    bindSessionGrant(sessionId, callerGrant) {
      sessionGrants.set(sessionId, callerGrant);
    },
    clearSessionGrant(sessionId) {
      sessionGrants.delete(sessionId);
    },
    getEffectiveGrant,
    executeAction,
    buildTools() {
      const actions = opts.door.listActions().filter(isExposedToThermy);
      return actions.map((action) => ({
        name: toToolName(action.name),
        actionName: action.name,
        description: `[${action.name}] ${action.summary}`,
        inputSchema: toJsonSchema(action.input),
        idempotent: action.idempotent === true,
        safe: action.mcp?.readOnly === true,
        execute: async (input, call) => {
          const callerGrant = sessionGrants.get(call.session);
          if (!callerGrant) {
            throw new ThermiteError(
              "FORBIDDEN",
              `No active caller PolicyGrant bound for Thermy session "${call.session}".`,
            );
          }
          return executeAction(action.name, input, callerGrant);
        },
      }));
    },
  };
}

/**
 * Validates any remote HTTP/SSE MCP server URL configured in Thermy against Control's
 * strict public-IP + DNS SSRF blocklist (`packages/control/src/providers/ssrf.ts`).
 */
export async function validateThermyMcpUrl(
  rawUrl: string,
  opts?: SafePublicHttpsUrlOptions,
): Promise<string> {
  return assertSafePublicHttpsUrl(rawUrl, {
    allowLoopback: false,
    ...opts,
  });
}
