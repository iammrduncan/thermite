import { createHash } from "node:crypto";
import type { ActionDef, DoorExecutor } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import {
  type Capability,
  capabilityMatches,
  checkPolicyAccess,
  isGrantActive,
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

const TOOL_PREFIX = "thermite_";
const MAX_FX_TOOL_NAME_LEN = 64;
const MAX_FX_TOOL_SUFFIX_LEN = MAX_FX_TOOL_NAME_LEN - TOOL_PREFIX.length;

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
 * mutate settings beyond their own grant). Respects and merges `excludedCapabilities`
 * from both grants so an explicitly excluded capability is never restored.
 */
export function intersectPolicyGrants(
  callerGrant: PolicyGrant,
  thermyGrant: PolicyGrant = createThermyBaseGrant(),
  installedPluginPrefixes?: readonly string[],
): PolicyGrant {
  const revoked = Boolean(callerGrant.revoked || thermyGrant.revoked);
  const mOpts = installedPluginPrefixes ? { installedPluginPrefixes } : undefined;

  const mergedExcluded: Capability[] = [];
  for (const ex of [
    ...(callerGrant.excludedCapabilities ?? []),
    ...(thermyGrant.excludedCapabilities ?? []),
  ]) {
    if (!mergedExcluded.includes(ex)) {
      mergedExcluded.push(ex);
    }
  }

  const intersectedCaps: Capability[] = [];
  for (const cap of thermyGrant.capabilities) {
    if (cap === "*" || cap === "plugin:*" || cap.startsWith("thermy:")) continue;
    if (mergedExcluded.some((ex) => capabilityMatches(ex, cap, mOpts))) continue;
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
    ...(mergedExcluded.length ? { excludedCapabilities: mergedExcluded } : {}),
    grantedBy: callerGrant.grantedBy,
    ...(scope ? { scope } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(revoked ? { revoked: true } : {}),
  };
}

export type ThermyToolCallContext = Readonly<{
  sessionId?: string;
  messageId?: string;
  botId?: string;
}>;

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

export type ThermyScreenSnapshot = Readonly<{
  path: string;
  label?: string;
  surface?: "corner" | "workbench" | "home" | "inbox";
  runId?: string;
  campaignId?: string;
  campaignName?: string;
  machineId?: string;
  activeTab?: string;
  screenSummary?: string;
  capturedAt: string;
}>;

export type ThermyDoorBridge = Readonly<{
  bindSessionGrant(sessionId: string, callerGrant: PolicyGrant): void;
  clearSessionGrant(sessionId: string): void;
  bindTurnGrant(ctx: ThermyToolCallContext, callerGrant: PolicyGrant): void;
  clearTurnGrant(ctx: ThermyToolCallContext): void;
  clearAllGrants(): void;
  setScreenContext(
    ctx: ThermyToolCallContext,
    snapshot: Omit<ThermyScreenSnapshot, "capturedAt">,
  ): void;
  getScreenContext(ctx: ThermyToolCallContext): ThermyScreenSnapshot | null;
  hasWebTools(): boolean;
  getEffectiveGrant(callerGrant: PolicyGrant): PolicyGrant;
  getActionForTool(toolName: string): ActionDef | null;
  assertCanApproveTool(toolName: string, callerGrant: PolicyGrant, nowMs?: number): void;
  executeAction(
    actionName: string,
    rawInput: unknown,
    callerGrantOrCall: PolicyGrant | ThermyToolCallContext,
  ): Promise<unknown>;
  buildTools(): ThermyDoorToolSpec[];
}>;

export function toThermyToolSuffix(actionName: string): string {
  const normalized = actionName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  const base = normalized || "action";
  if (base.length <= MAX_FX_TOOL_SUFFIX_LEN) return base;
  const hash = createHash("sha256").update(actionName).digest("hex").slice(0, 6);
  return `${base.slice(0, MAX_FX_TOOL_SUFFIX_LEN - 7)}_${hash}`;
}

export function toThermyToolName(actionName: string): string {
  return `${TOOL_PREFIX}${toThermyToolSuffix(actionName)}`;
}

function isPolicyGrant(value: PolicyGrant | ThermyToolCallContext): value is PolicyGrant {
  return Array.isArray((value as PolicyGrant).capabilities);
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
  const messageGrants = new Map<string, PolicyGrant>();
  const botGrants = new Map<string, PolicyGrant>();
  const sessionScreens = new Map<string, ThermyScreenSnapshot>();
  const messageScreens = new Map<string, ThermyScreenSnapshot>();
  const botScreens = new Map<string, ThermyScreenSnapshot>();
  const activeTurnsBySession = new Map<string, Set<string>>();
  const activeTurnsByBot = new Map<string, Set<string>>();

  const getEffectiveGrant = (callerGrant: PolicyGrant): PolicyGrant =>
    intersectPolicyGrants(callerGrant, baseGrant, opts.resolveInstalledPluginPrefixes?.());

  const resolveBoundGrant = (ctx: ThermyToolCallContext): PolicyGrant | undefined => {
    if (ctx.messageId) {
      const byMsg = messageGrants.get(ctx.messageId);
      if (byMsg) return byMsg;
    }
    if (ctx.sessionId) {
      const bySession = sessionGrants.get(ctx.sessionId);
      if (bySession) return bySession;
    }
    if (ctx.botId) {
      const byBot = botGrants.get(ctx.botId);
      if (byBot) return byBot;
    }
    return undefined;
  };

  const getActionForTool = (toolName: string): ActionDef | null => {
    const trimmed = toolName.trim();
    if (!trimmed) return null;
    const stripped = trimmed.startsWith(TOOL_PREFIX) ? trimmed.slice(TOOL_PREFIX.length) : trimmed;
    for (const action of opts.door.listActions()) {
      if (
        action.name === trimmed ||
        toThermyToolName(action.name) === trimmed ||
        toThermyToolSuffix(action.name) === stripped
      ) {
        return action;
      }
    }
    return null;
  };

  const assertCanApproveTool = (
    toolName: string,
    callerGrant: PolicyGrant,
    nowMs: number = now(),
  ): void => {
    const installedPluginPrefixes = opts.resolveInstalledPluginPrefixes?.();
    const mOpts = installedPluginPrefixes ? { installedPluginPrefixes } : undefined;
    const effectiveGrant = getEffectiveGrant(callerGrant);
    const active = isGrantActive(effectiveGrant, nowMs);
    if (!active.ok) {
      throw new ThermiteError("FORBIDDEN", active.reason);
    }
    const action = getActionForTool(toolName);
    if (action) {
      if (!isExposedToThermy(action)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Tool "${toolName}" maps to non-delegable action "${action.name}".`,
        );
      }
      const decision = checkPolicyAccess(effectiveGrant, action.capability, nowMs, mOpts);
      if (!decision.ok) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Caller grant cannot approve tool "${toolName}" (${action.capability}): ${decision.reason}`,
        );
      }
      return;
    }
    if (toolName.trim().startsWith(TOOL_PREFIX)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Unknown Thermite bridge tool "${toolName}" cannot be approved.`,
      );
    }
  };

  const executeAction = async (
    actionName: string,
    rawInput: unknown,
    callerGrantOrCall: PolicyGrant | ThermyToolCallContext,
  ): Promise<unknown> => {
    if (actionName.startsWith("thermy.")) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Thermy tool bridge cannot invoke self action "${actionName}".`,
      );
    }
    const callerGrant = isPolicyGrant(callerGrantOrCall)
      ? callerGrantOrCall
      : resolveBoundGrant(callerGrantOrCall);
    if (!callerGrant) {
      const label = isPolicyGrant(callerGrantOrCall)
        ? ""
        : (callerGrantOrCall.sessionId ??
          callerGrantOrCall.messageId ??
          callerGrantOrCall.botId ??
          "");
      throw new ThermiteError(
        "FORBIDDEN",
        `No active caller PolicyGrant bound for Thermy call "${label}".`,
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
      if (!sessionId) return;
      sessionGrants.set(sessionId, callerGrant);
    },
    clearSessionGrant(sessionId) {
      if (!sessionId) return;
      sessionGrants.delete(sessionId);
      activeTurnsBySession.delete(sessionId);
    },
    bindTurnGrant(ctx, callerGrant) {
      if (ctx.messageId) {
        messageGrants.set(ctx.messageId, callerGrant);
      }
      if (ctx.sessionId) {
        sessionGrants.set(ctx.sessionId, callerGrant);
        if (ctx.messageId) {
          let set = activeTurnsBySession.get(ctx.sessionId);
          if (!set) {
            set = new Set();
            activeTurnsBySession.set(ctx.sessionId, set);
          }
          set.add(ctx.messageId);
        }
      }
      if (ctx.botId) {
        botGrants.set(ctx.botId, callerGrant);
        if (ctx.messageId) {
          let set = activeTurnsByBot.get(ctx.botId);
          if (!set) {
            set = new Set();
            activeTurnsByBot.set(ctx.botId, set);
          }
          set.add(ctx.messageId);
        }
      }
    },
    clearTurnGrant(ctx) {
      if (ctx.messageId) {
        messageGrants.delete(ctx.messageId);
      }
      if (ctx.sessionId) {
        const set = activeTurnsBySession.get(ctx.sessionId);
        if (set && ctx.messageId) {
          set.delete(ctx.messageId);
        }
        if (!set || set.size === 0) {
          activeTurnsBySession.delete(ctx.sessionId);
          sessionGrants.delete(ctx.sessionId);
        }
      } else if (ctx.messageId) {
        for (const [sid, set] of activeTurnsBySession.entries()) {
          if (set.delete(ctx.messageId) && set.size === 0) {
            activeTurnsBySession.delete(sid);
            sessionGrants.delete(sid);
          }
        }
      }
      if (ctx.botId) {
        const set = activeTurnsByBot.get(ctx.botId);
        if (set && ctx.messageId) {
          set.delete(ctx.messageId);
        }
        if (!set || set.size === 0) {
          activeTurnsByBot.delete(ctx.botId);
          botGrants.delete(ctx.botId);
        }
      } else if (ctx.messageId) {
        for (const [bid, set] of activeTurnsByBot.entries()) {
          if (set.delete(ctx.messageId) && set.size === 0) {
            activeTurnsByBot.delete(bid);
            botGrants.delete(bid);
          }
        }
      }
    },
    clearAllGrants() {
      sessionGrants.clear();
      messageGrants.clear();
      botGrants.clear();
      sessionScreens.clear();
      messageScreens.clear();
      botScreens.clear();
      activeTurnsBySession.clear();
      activeTurnsByBot.clear();
    },
    setScreenContext(ctx, snapshot) {
      const stored: ThermyScreenSnapshot = {
        ...snapshot,
        capturedAt: new Date(now()).toISOString(),
      };
      if (ctx.messageId) messageScreens.set(ctx.messageId, stored);
      if (ctx.sessionId) sessionScreens.set(ctx.sessionId, stored);
      if (ctx.botId) botScreens.set(ctx.botId, stored);
    },
    getScreenContext(ctx) {
      if (ctx.messageId) {
        const byMsg = messageScreens.get(ctx.messageId);
        if (byMsg) return byMsg;
      }
      if (ctx.sessionId) {
        const bySession = sessionScreens.get(ctx.sessionId);
        if (bySession) return bySession;
      }
      if (ctx.botId) {
        const byBot = botScreens.get(ctx.botId);
        if (byBot) return byBot;
      }
      return null;
    },
    hasWebTools() {
      return opts.door
        .listActions()
        .some(
          (a) => a.name === "web.search" || a.name === "web.fetch" || a.name === "web.research",
        );
    },
    getEffectiveGrant,
    getActionForTool,
    assertCanApproveTool,
    executeAction,
    buildTools() {
      const actions = opts.door.listActions().filter(isExposedToThermy);
      return actions.map((action) => ({
        name: toThermyToolName(action.name),
        actionName: action.name,
        description: `[${action.name}] ${action.summary}`,
        inputSchema: toJsonSchema(action.input),
        idempotent: action.idempotent === true,
        safe: action.mcp?.readOnly === true,
        execute: async (input, call) =>
          executeAction(action.name, input, {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          }),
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
