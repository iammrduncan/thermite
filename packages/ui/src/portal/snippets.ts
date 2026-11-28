import {
  type AuthMode,
  apiUrl,
  type CodeTab,
  type InternalRoleKey,
  type PortalItem,
  type RequestSpec,
} from "./types.ts";

export interface SnippetOptions {
  readonly item: PortalItem;
  readonly tab: CodeTab;
  readonly spec: RequestSpec;
  readonly paramVals: Record<string, string>;
  readonly queryVals: Record<string, string>;
  readonly authMode: AuthMode;
  readonly activeToken: string;
  readonly internalRole: "" | InternalRoleKey;
  /**
   * STRICT SECRET MASKING:
   * - `false` (default): ALWAYS used for rendered `<pre>` code blocks — interpolates
   *   `$THERMITE_TOKEN` or `process.env.THERMITE_TOKEN`, NEVER the raw token!
   * - `true`: ONLY used inside the "Copy with active token" clipboard click handler so a
   *   runnable command goes straight to the clipboard without ever entering the DOM.
   */
  readonly includeRawToken?: boolean;
}

function coerceParam(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

function mergeActionInput(
  spec: RequestSpec,
  paramVals: Record<string, string>,
  queryVals: Record<string, string>,
): Record<string, unknown> {
  const combined: Record<string, unknown> = { ...spec.parsedBody };
  for (const [k, v] of Object.entries(paramVals)) combined[k] = v;
  for (const [k, v] of Object.entries(queryVals)) {
    if (v !== "") combined[k] = coerceParam(v);
  }
  return combined;
}

export function buildCodeSnippet(opts: SnippetOptions): string {
  const { item, tab, spec, paramVals, queryVals, authMode, activeToken, internalRole } = opts;
  const rawMode = opts.includeRawToken === true && Boolean(activeToken);
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8800";
  const resolvedUrl =
    typeof window !== "undefined"
      ? new URL(apiUrl(spec.fullRelPath), window.location.href).href
      : `${origin}${spec.fullRelPath}`;
  const mcpUrl =
    typeof window !== "undefined"
      ? new URL(apiUrl("/mcp"), window.location.href).href
      : `${origin}/mcp`;

  const usesBearer = authMode !== "cookie" && authMode !== "unauth";
  const shellToken = rawMode ? activeToken : "$THERMITE_TOKEN";

  if (tab === "curl") {
    const lines = [`curl -X ${spec.method} "${resolvedUrl}"`];
    if (authMode === "cookie") {
      lines.push('  -b "thermite_session=<session>"');
    } else if (usesBearer) {
      lines.push(`  -H "Authorization: Bearer ${shellToken}"`);
    }
    if (internalRole) {
      lines.push(`  -H "x-thermite-internal-role: ${internalRole}"`);
    }
    if (!spec.isQuery && spec.method !== "WS") {
      lines.push('  -H "Content-Type: application/json"');
      lines.push(`  -d '${JSON.stringify(spec.parsedBody)}'`);
    }
    return lines.join(" \\\n");
  }

  if (tab === "sdk") {
    if (item.kind !== "action") {
      return [
        `// ${item.path} is a transport/auth route; invoke directly with fetch() or curl.`,
        `const res = await fetch("${resolvedUrl}", { method: "${spec.method}" });`,
        "console.log(res.status, await res.json());",
      ].join("\n");
    }
    const combined = mergeActionInput(spec, paramVals, queryVals);
    const tokenExpr = rawMode ? JSON.stringify(activeToken) : 'process.env.THERMITE_TOKEN ?? ""';
    return [
      'import { createThermiteClient } from "@thermite/core/client";',
      "",
      "const client = createThermiteClient({",
      `  baseUrl: "${origin}",`,
      `  token: ${tokenExpr},`,
      "});",
      "",
      `const out = await client.call("${item.data.name}", ${JSON.stringify(combined, null, 2)});`,
      "console.log(out);",
    ].join("\n");
  }

  if (tab === "fetch") {
    const headerEntries: string[] = [];
    if (usesBearer) {
      const authExpr = rawMode
        ? JSON.stringify(`Bearer ${activeToken}`)
        : `${"`Bearer $"}{process.env.THERMITE_TOKEN}\``;
      headerEntries.push(`    Authorization: ${authExpr},`);
    }
    if (internalRole) {
      headerEntries.push(`    "x-thermite-internal-role": ${JSON.stringify(internalRole)},`);
    }
    if (!spec.isQuery && spec.method !== "WS") {
      headerEntries.push('    "Content-Type": "application/json",');
    }
    const initLines: string[] = [`  method: ${JSON.stringify(spec.method)},`];
    if (authMode === "cookie") initLines.push('  credentials: "same-origin",');
    if (headerEntries.length > 0) {
      initLines.push("  headers: {", ...headerEntries, "  },");
    }
    if (!spec.isQuery && spec.method !== "WS") {
      initLines.push(`  body: JSON.stringify(${JSON.stringify(spec.parsedBody, null, 2)}),`);
    }
    return [
      `const res = await fetch("${resolvedUrl}", {`,
      ...initLines,
      "});",
      "const data = await res.json();",
      "console.log(res.status, data);",
    ].join("\n");
  }

  // MCP JSON-RPC 2.0
  if (item.kind !== "action") {
    return [
      `// ${item.path} is not exposed as an MCP tool (by design).`,
      `// ${item.data.reason}`,
    ].join("\n");
  }
  const args = mergeActionInput(spec, paramVals, queryVals);
  const rpc = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: item.data.mcp.tool, arguments: args },
  };
  return [
    `POST ${mcpUrl}`,
    `Authorization: Bearer ${shellToken}`,
    "Content-Type: application/json",
    "",
    JSON.stringify(rpc, null, 2),
  ].join("\n");
}
