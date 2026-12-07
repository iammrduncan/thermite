import { THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import { isThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import { stripLegacyRunModelConfigPatch } from "@thermite/core/machine";

export function stripLegacyActionInput(actionName: string, raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const inp = raw as Record<string, unknown>;
  if (
    (actionName === "runs.start" || actionName === "runs.confirm_bootstrap") &&
    inp.models &&
    typeof inp.models === "object"
  ) {
    return {
      ...inp,
      models: stripLegacyRunModelConfigPatch(inp.models as Record<string, unknown>),
    };
  }
  if (
    (actionName === "runs.update_config" || actionName === "runs.update_campaign") &&
    inp.patch &&
    typeof inp.patch === "object" &&
    !Array.isArray(inp.patch)
  ) {
    const patchObj = inp.patch as Record<string, unknown>;
    if (patchObj.models && typeof patchObj.models === "object") {
      return {
        ...inp,
        patch: {
          ...patchObj,
          models: stripLegacyRunModelConfigPatch(patchObj.models as Record<string, unknown>),
        },
      };
    }
  }
  return raw;
}

export type McpHttpResult = Readonly<{ status: number; body: Record<string, unknown> | null }>;
type Exec = Api.DoorExecutor;
type Auth = Api.DoorAuth;
type Opts = Api.CompileMcpOptions;
const C1 = { UNAUTHORIZED: -32001, FORBIDDEN: -32003, NOT_FOUND: -32004, VALIDATION_ERROR: -32602 };
const C2 = {
  CONFLICT: -32009,
  RATE_LIMITED: -32029,
  INTERNAL: -32603,
  SERVICE_UNAVAILABLE: -32053,
};
const CODE: Record<ThermiteErrorCode, number> = { ...C1, ...C2 };
const ok = (id: unknown, result: unknown): McpHttpResult => ({
  status: 200,
  body: { jsonrpc: "2.0", id: id ?? null, result },
});
export function rpcError(id: unknown, code: number, message: string, data?: unknown, status = 200) {
  const error = data !== undefined ? { code, message, data } : { code, message };
  return { status, body: { jsonrpc: "2.0", id: id ?? null, error } } satisfies McpHttpResult;
}
export async function handleMcpRpc(body: unknown, door: Exec, auth: Auth, opts?: Opts) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return rpcError(null, -32600, "Invalid JSON-RPC request.", undefined, 400);
  const { jsonrpc, method, id, params } = body as Record<string, unknown>;
  if (jsonrpc !== "2.0" || typeof method !== "string")
    return rpcError(id, -32600, "Invalid JSON-RPC 2.0 envelope.", undefined, 400);
  if (method === "notifications/initialized" && id === undefined)
    return { status: 204, body: null };
  if (method === "initialize") {
    const serverInfo = { name: "thermite-control", version: THERMITE_VERSION };
    return ok(id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo });
  }
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") {
    const o = { ...opts, ...(auth.callerKind ? { callerKind: auth.callerKind } : {}) };
    return ok(id, { tools: Api.compileMcpTools(door.listActions(), auth.grant, auth.nowMs, o) });
  }
  if (method !== "tools/call") return rpcError(id, -32601, `Method not found: ${method}`);
  const p = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const { name, arguments: args } = p as Record<string, unknown>;
  if (typeof name !== "string" || !name) return rpcError(id, -32602, "Missing tool name.");
  const act = door.listActions().find((d) => Api.mcpToolName(d) === name || d.name === name);
  if (!act) return rpcError(id, -32601, `Unknown tool "${name}".`);
  try {
    const res = await door.execute(act.name, stripLegacyActionInput(act.name, args ?? {}), auth);
    return ok(id, { content: [{ type: "text", text: JSON.stringify(res) }] });
  } catch (err) {
    return isThermiteError(err)
      ? rpcError(id, CODE[err.code], err.message, err.toJSON())
      : rpcError(id, -32603, err instanceof Error ? err.message : "Internal error.");
  }
}
