import * as Api from "@thermite/core/api";
import * as Err from "@thermite/core/errors";
import { type CliContext, formatTable, isObj, toKebab } from "./format.ts";
import { parseObjectSchemaArgs, renderFlagsHelp, type SchemaProp } from "./generated.ts";

type S = string;
type R<T> = Readonly<T>;
type EC = Err.ThermiteErrorCode;

export type DynamicPluginCommand = R<{
  name: S;
  group: S;
  subcommand: S;
  canonicalPath: readonly S[];
  aliases: readonly (readonly S[])[];
  summary: S;
  capability: S;
  method: S;
  path: S;
  pathParams: readonly S[];
  schema: Api.JsonSchema;
}>;

const PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g;
const CORE_ACTION_NAMES = new Set<S>(Api.CORE_ACTIONS.map((d) => d.name));

const getProps = (s: Api.JsonSchema): R<Record<S, SchemaProp>> =>
  (isObj(s.properties) ? s.properties : {}) as Record<S, SchemaProp>;

const getReq = (s: Api.JsonSchema, ps: R<Record<S, SchemaProp>>) => {
  const req = Array.isArray(s.required) ? s.required.map(String) : [];
  return new Set(req.filter((k) => ps[k]?.default === undefined));
};

function buildQuery(rem: Record<S, unknown>): S {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(rem)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (x !== undefined)
        qs.append(k, typeof x === "object" && x !== null ? JSON.stringify(x) : String(x));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

function mapHttpError(status: number, action: S, body: unknown): Err.ThermiteError {
  const root = isObj(body) ? body : {};
  const err = isObj(root.error) ? root.error : root;
  const hit = Object.entries(Err.ERROR_HTTP_STATUS).find(([, n]) => n === status)?.[0];
  const fallback: EC =
    status === 422 ? "VALIDATION_ERROR" : ((hit as EC | undefined) ?? "INTERNAL");
  const code = Err.isThermiteErrorCode(err.code) ? err.code : fallback;
  const msg = typeof err.message === "string" && err.message ? err.message : "";
  return new Err.ThermiteError(code, msg || `HTTP ${status} (${action}).`, err.details);
}

export function parseCatalogPluginCommands(payload: unknown): readonly DynamicPluginCommand[] {
  if (!isObj(payload) || !Array.isArray(payload.actions)) return [];
  const out: DynamicPluginCommand[] = [];
  for (const raw of payload.actions) {
    if (!isObj(raw)) continue;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name || CORE_ACTION_NAMES.has(name)) continue;
    const http = isObj(raw.http) ? raw.http : null;
    const method = typeof http?.method === "string" ? http.method.toUpperCase() : "";
    const path = typeof http?.path === "string" ? http.path : "";
    if (!method || !path) continue;
    const parts = name.split(".").filter(Boolean);
    const group = parts[0] ?? (typeof raw.group === "string" && raw.group ? raw.group : "plugin");
    const subcommand = (parts.slice(1).join("-") || "run").replaceAll("_", "-");
    const canonicalPath = [group, subcommand] as const;
    const cliCmd = isObj(raw.cli) && typeof raw.cli.command === "string" ? raw.cli.command : "";
    const cliTokens = cliCmd
      .replace(/^thermite\s+(?:(?:plugin|plugin-call)\s+)?/, "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const seen = new Set<S>();
    const rawAliases: (readonly S[])[] = [
      canonicalPath,
      parts,
      cliTokens.map((seg) => seg.replaceAll("_", "-")),
      cliTokens,
      [name.replaceAll("_", "-")],
      [name],
    ];
    const aliases = rawAliases.filter((a) => {
      if (!a.length) return false;
      const k = a.join("\0");
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const pathParams = Array.isArray(http?.pathParams)
      ? http.pathParams.map(String).filter(Boolean)
      : [...path.matchAll(PARAM_RE)].map((m) => m[1] ?? "").filter(Boolean);
    const schema = (
      isObj(raw.inputSchema) ? raw.inputSchema : { type: "object" }
    ) as Api.JsonSchema;
    out.push({
      name,
      group,
      subcommand,
      canonicalPath,
      aliases,
      summary: typeof raw.summary === "string" ? raw.summary : `Run plugin action ${name}.`,
      capability: typeof raw.capability === "string" ? raw.capability : `${group}:use`,
      method,
      path,
      pathParams,
      schema,
    });
  }
  return out;
}

export async function fetchDynamicPluginCommands(
  ctx: CliContext,
  opts?: R<{ timeoutMs?: number; silent?: boolean }>,
): Promise<readonly DynamicPluginCommand[]> {
  const url = `${ctx.baseUrl}/v1/catalog.json`;
  const headers: Record<S, S> = { accept: "application/json" };
  if (ctx.token) headers.authorization = `Bearer ${ctx.token}`;
  const signal = opts?.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : ctx.io.signal;
  try {
    const res = await ctx.io.fetch(url, {
      method: "GET",
      headers,
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      if (opts?.silent) return [];
      throw mapHttpError(res.status, "catalog", await res.json().catch(() => ({})));
    }
    return parseCatalogPluginCommands(await res.json());
  } catch (err) {
    if (opts?.silent) return [];
    throw err;
  }
}

export function findDynamicPluginCommand(
  commands: readonly DynamicPluginCommand[],
  tokens: readonly S[],
): R<{ cmd: DynamicPluginCommand; rest: readonly S[] }> | undefined {
  let best: { cmd: DynamicPluginCommand; rest: readonly S[]; len: number } | undefined;
  for (const cmd of commands) {
    for (const a of cmd.aliases) {
      if (tokens.length >= a.length && a.every((seg, i) => tokens[i] === seg)) {
        if (!best || a.length > best.len) {
          best = { cmd, rest: tokens.slice(a.length), len: a.length };
        }
      }
    }
  }
  return best ? { cmd: best.cmd, rest: best.rest } : undefined;
}

export function groupDynamicPluginCommands(commands: readonly DynamicPluginCommand[]) {
  const groups = new Map<S, DynamicPluginCommand[]>();
  for (const c of commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  return groups;
}

export function renderDynamicPluginHelp(cmd: DynamicPluginCommand): S {
  const props = getProps(cmd.schema);
  const pos = cmd.pathParams.map((p) => `[<${toKebab(p)}>]`).join(" ");
  const fl = renderFlagsHelp(props, getReq(cmd.schema, props), cmd.pathParams);
  const u = `Usage: thermite ${cmd.group} ${cmd.subcommand}${pos ? ` ${pos}` : ""} [flags]`;
  const alt = `   or: thermite plugin ${cmd.name}${pos ? ` ${pos}` : ""} [flags]`;
  const r = `  Route: ${cmd.method} ${cmd.path} (${cmd.capability})`;
  const tip = "Tips: --camelCase/--kebab-case/--snake_case; strings/json accept @<file>.";
  return `${[u, alt, "", `  ${cmd.summary}`, r, ...(fl.length ? ["", "Flags:", ...fl] : []), "", tip].join("\n")}\n`;
}

export function renderPluginGroupHelp(group: S, cmds: readonly DynamicPluginCommand[]): S {
  const subs = cmds.map((c) => `  ${c.subcommand.padEnd(22)} ${c.summary}`).join("\n");
  return `Usage: thermite ${group} <subcommand> [args] [flags]\n\nPlugin subcommands:\n${subs}\n`;
}

export function renderPluginRootHelp(commands: readonly DynamicPluginCommand[]): S {
  const header = [
    "Usage: thermite plugin list [--json]",
    "   or: thermite plugin <action|group subcommand> [args] [flags]",
    "",
    "  Discover and invoke actions registered by loaded Control plugins.",
    '  Plugin actions can also be invoked directly as "thermite <group> <subcommand>".',
  ];
  if (!commands.length) {
    return `${[...header, "", "No plugin actions currently reported by Control."].join("\n")}\n`;
  }
  const rows = commands.map((c) => ({
    action: c.name,
    command: `thermite ${c.group} ${c.subcommand}`,
    capability: c.capability,
    summary: c.summary,
  }));
  return `${[...header, "", "Loaded plugin actions:", formatTable(rows, ["action", "command", "capability", "summary"])].join("\n")}\n`;
}

export async function invokeDynamicPluginAction(
  target: R<{ name: S; method: S; path: S }>,
  input: Record<S, unknown>,
  ctx: CliContext,
): Promise<unknown> {
  const used = new Set<S>();
  const resolvedPath = target.path.replace(PARAM_RE, (_m, k: S) => {
    if (input[k] === undefined || input[k] === null) {
      throw new Err.ThermiteError("VALIDATION_ERROR", `Missing required path param "${k}".`);
    }
    used.add(k);
    return encodeURIComponent(String(input[k]));
  });
  const rem = Object.fromEntries(
    Object.entries(input).filter(([k, v]) => !used.has(k) && v !== undefined),
  );
  const isQuery = target.method === "GET" || target.method === "DELETE";
  const headers: Record<S, S> = {
    accept: "application/json",
    ...(ctx.token ? { authorization: `Bearer ${ctx.token}` } : {}),
    ...(!isQuery ? { "content-type": "application/json" } : {}),
  };
  const res = await ctx.io.fetch(`${ctx.baseUrl}${resolvedPath}${isQuery ? buildQuery(rem) : ""}`, {
    method: target.method,
    headers,
    ...(!isQuery ? { body: JSON.stringify(rem) } : {}),
    ...(ctx.io.signal ? { signal: ctx.io.signal } : {}),
  });
  const text = await res.text();
  let payload: unknown = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  }
  if (!res.ok) throw mapHttpError(res.status, target.name, payload);
  return payload;
}

export async function runDynamicPluginCommand(
  cmd: DynamicPluginCommand,
  args: readonly S[],
  ctx: CliContext,
): Promise<unknown> {
  const label = `thermite ${cmd.canonicalPath.join(" ")}`;
  const input = await parseObjectSchemaArgs(cmd.schema, cmd.pathParams, label, args, ctx);
  return invokeDynamicPluginAction(cmd, input, ctx);
}

export async function invokePluginActionByName(
  ctx: CliContext,
  name: S,
  input: Record<S, unknown>,
  fallback?: R<{ method: S; path: S }>,
): Promise<Record<S, unknown>> {
  const commands = await fetchDynamicPluginCommands(ctx, { silent: true });
  const hit = commands.find((c) => c.name === name);
  const target = hit
    ? { name: hit.name, method: hit.method, path: hit.path }
    : fallback
      ? { name, method: fallback.method, path: fallback.path }
      : undefined;
  if (!target) {
    throw new Err.ThermiteError(
      "NOT_FOUND",
      `Plugin action "${name}" is not loaded on Control (${ctx.baseUrl}).`,
    );
  }
  const out = await invokeDynamicPluginAction(target, input, ctx);
  return isObj(out) ? out : { value: out };
}
