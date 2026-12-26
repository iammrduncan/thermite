import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as Api from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import {
  type CliContext,
  formatOutput,
  formatTable,
  isObj,
  toKebab,
  toSnake,
  usageErr,
} from "./format.ts";

type S = string;
type R<T> = Readonly<T>;
type SP1 = {
  type?: S;
  enum?: readonly unknown[];
  default?: unknown;
  items?: SchemaProp;
  anyOf?: readonly SchemaProp[];
  oneOf?: readonly SchemaProp[];
};
export type SchemaProp = R<SP1>;
type Props = R<Record<S, SchemaProp>>;
type ParseOut = Promise<R<{ values: Record<S, unknown>; positionals: readonly S[] }>>;
type G1 = { def: Api.CoreActionDef; group: S; subcommand: S; canonicalPath: readonly S[] };
type G2 = { aliases: readonly (readonly S[])[]; schema: Api.JsonSchema; pathParams: readonly S[] };
export type GeneratedCommand = R<G1 & G2>;

const PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g;
const getProps = (s: Api.JsonSchema): Props =>
  (isObj(s.properties) ? s.properties : {}) as Record<S, SchemaProp>;
const getReq = (s: Api.JsonSchema, ps: Props) => {
  const req = Array.isArray(s.required) ? s.required.map(String) : [];
  return new Set(req.filter((k) => ps[k]?.default === undefined));
};
const parseNum = (raw: S, flag: S, int: boolean) => {
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || (int && !Number.isInteger(n)))
    usageErr(`Flag "--${flag}" expects ${int ? "an integer" : "a number"}, got "${raw}".`);
  return n;
};
const parseBool = (raw: S, flag: S) =>
  raw === "true" || raw === "false" ? raw === "true" : usageErr(`Flag "--${flag}" expects bool.`);
function jsonOf<T>(text: S, pred: (v: unknown) => v is T, msg: S): T {
  let p: unknown;
  try {
    p = JSON.parse(text);
  } catch {
    usageErr(msg);
  }
  return pred(p) ? p : usageErr(msg);
}
export function canonicalCliCommandPath(def: Api.ActionDef): S {
  const raw = Api.cliCommandPath(def)
    .replace(/^thermite\s+/, "")
    .trim();
  const segs = raw.split(/\s+/).filter(Boolean);
  if (segs.length >= 2) {
    const [group, ...rest] = segs;
    return `thermite ${group} ${rest.join("-").replaceAll("_", "-")}`;
  }
  const parts = def.name.split(".");
  const group = parts[0] ?? "core";
  const sub = (parts.slice(1).join("-") || "run").replaceAll("_", "-");
  return `thermite ${group} ${sub}`;
}
export function buildGeneratedCommands(): readonly GeneratedCommand[] {
  return Api.CORE_ACTIONS.map((def) => {
    const cli = Api.cliCommandPath(def)
      .replace(/^thermite\s+/, "")
      .trim()
      .split(/\s+/);
    const parts = def.name.split(".");
    const group = (parts[0] ?? cli[0] ?? "core").replaceAll("_", "-");
    const subcommand = (parts.slice(1).join("-") || cli.slice(1).join("-")).replaceAll("_", "-");
    const canonicalPath = [group, subcommand];
    const seen = new Set<S>();
    const raw = [canonicalPath, parts, cli.map((s) => s.replaceAll("_", "-")), cli];
    const ok = (p: readonly S[]) =>
      p.length > 0 && !seen.has(p.join("\0")) && !!seen.add(p.join("\0"));
    const aliases = raw.filter(ok);
    const pathParams = [...def.http.path.matchAll(PARAM_RE)].map((m) => m[1] ?? "").filter(Boolean);
    const base = { def, group, subcommand, canonicalPath, aliases };
    return { ...base, schema: Api.actionToJsonSchema(def), pathParams };
  });
}
function resolveProp(p: SchemaProp): R<{ prop: SchemaProp; nullable: boolean }> {
  if (p.type) return { prop: p, nullable: false };
  const branches = p.anyOf ?? p.oneOf;
  if (!Array.isArray(branches) || !branches.length) return { prop: p, nullable: false };
  const nullable = branches.some((b) => b?.type === "null");
  const primary = branches.find((b) => b?.type && b.type !== "null") ?? p;
  return { prop: primary, nullable };
}
async function coerce(raw: S, flag: S, key: S, rawProp: SchemaProp, cwd: S, allow: boolean) {
  const { prop: p, nullable } = resolveProp(rawProp);
  if (nullable && raw.trim() === "null") return null;
  const t = p.type;
  if (t === "integer" || t === "number") return parseNum(raw, flag, t === "integer");
  if (t === "boolean") return parseBool(raw, flag);
  let text = raw;
  if (allow && raw.startsWith("\\@")) {
    text = raw.slice(1);
  } else if (allow && raw[0] === "@" && raw.length > 1) {
    const ref = raw.slice(1);
    if (!/\s/.test(ref) || /^[/.~]/.test(ref)) {
      const f = ref.startsWith("~/") ? join(homedir(), ref.slice(2)) : resolve(cwd, ref);
      if (existsSync(f)) {
        text =
          key === "contentBase64"
            ? (await readFile(f)).toString("base64")
            : await readFile(f, "utf8");
      } else if (key !== "source") usageErr(`Cannot read "${ref}".`);
    }
  }
  if (t === "object") return jsonOf(text, isObj, `Flag "--${flag}" expects JSON object.`);
  if (t === "array") {
    const [tr, it] = [text.trim(), p.items?.type ?? "string"];
    if (tr[0] === "[" && tr.at(-1) === "]")
      return jsonOf(tr, Array.isArray, `Flag "--${flag}" expects JSON array.`);
    if (it === "object") return [jsonOf(tr, isObj, `Flag "--${flag}" expects JSON object/array.`)];
    const xs = (text.includes(",") ? text.split(",") : [text]).map((x) => x.trim()).filter(Boolean);
    if (it === "integer" || it === "number")
      return xs.map((x) => parseNum(x, flag, it === "integer"));
    return it === "boolean" ? xs.map((x) => parseBool(x, flag)) : xs;
  }
  if (Array.isArray(p.enum) && !p.enum.includes(text))
    usageErr(`Invalid value "${text}" for "--${flag}". Allowed: ${p.enum.join(", ")}.`);
  return text;
}
export async function parseFlags(
  args: readonly S[],
  props: Props,
  cwd: S,
  lbl: S,
  fRef = false,
): ParseOut {
  const [flags, negs] = [new Map<S, S>(), new Map<S, S>()];
  for (const [k, rawProp] of Object.entries(props)) {
    const p = resolveProp(rawProp).prop;
    const names = [k, toKebab(k), toSnake(k)];
    for (const n of names) flags.set(n, k);
    if (p.type === "boolean") for (const n of names) negs.set(`no-${n}`, k);
    if (p.type === "array" && k.endsWith("s") && k.length > 2) {
      const s = k.slice(0, -1);
      for (const n of [s, toKebab(s), toSnake(s)]) if (!flags.has(n)) flags.set(n, k);
    }
  }
  const [values, positionals]: [Record<S, unknown>, S[]] = [{}, []];
  let onlyPos = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (onlyPos || arg === "--") {
      if (onlyPos) positionals.push(arg);
      onlyPos = true;
    } else if (!arg.startsWith("--") || arg.length <= 2) {
      if (arg[0] === "-" && arg.length > 1) usageErr(`Unknown flag "${arg}" for "${lbl}".`);
      positionals.push(arg);
    } else {
      const eq = arg.indexOf("=");
      const raw = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inl = eq >= 0 ? arg.slice(eq + 1) : undefined;
      const negKey = negs.get(raw);
      if (negKey) {
        if (inl !== undefined) usageErr(`Negated flag "--${raw}" takes no value.`);
        values[negKey] = false;
      } else {
        const key = flags.get(raw) ?? usageErr(`Unknown flag "--${raw}" for "${lbl}".`);
        const rawProp = props[key] ?? {};
        const prop = resolveProp(rawProp).prop;
        if (prop.type === "boolean") {
          const nxt = args[i + 1];
          if (inl !== undefined) values[key] = parseBool(inl, raw);
          else values[key] = nxt === "true" || nxt === "false" ? args[++i] === "true" : true;
        } else {
          const next = inl !== undefined ? inl : args[++i];
          if (next === undefined) usageErr(`Flag "--${raw}" requires a value.`);
          const val = await coerce(next, raw, key, rawProp, cwd, fRef);
          if (val === null) {
            values[key] = null;
          } else if (prop.type === "array" && Array.isArray(val)) {
            const prev = Array.isArray(values[key]) ? (values[key] as unknown[]) : [];
            values[key] = [...prev, ...val];
          } else {
            values[key] = val;
          }
        }
      }
    }
  }
  return { values, positionals };
}
export async function parseObjectSchemaArgs(
  schema: Api.JsonSchema,
  pathParams: readonly S[],
  label: S,
  args: readonly S[],
  ctx: CliContext,
) {
  const props = getProps(schema);
  const { values, positionals } = await parseFlags(args, props, ctx.io.cwd, label, true);
  if (Object.hasOwn(props, "token") && values.token === undefined && ctx.cliTokens.length)
    values.token = ctx.cliTokens.at(-1);
  if (Object.hasOwn(props, "url") && values.url === undefined && ctx.cliUrls?.length)
    values.url = ctx.cliUrls.at(-1);
  const unbound = pathParams.filter((p) => values[p] === undefined);
  if (positionals.length > unbound.length)
    usageErr(`Unexpected argument "${positionals[unbound.length]}" for "${label}".`);
  for (let i = 0; i < positionals.length; i += 1)
    if (unbound[i]) values[unbound[i] as S] = positionals[i];
  const miss = [...getReq(schema, props)].filter((k) => values[k] === undefined);
  if (miss.length) usageErr(`Missing required: ${miss.map((k) => `--${toKebab(k)}`).join(", ")}.`);
  return values;
}
export async function parseSchemaArgs(cmd: GeneratedCommand, args: readonly S[], ctx: CliContext) {
  return parseObjectSchemaArgs(
    cmd.schema,
    cmd.pathParams,
    `thermite ${cmd.canonicalPath.join(" ")}`,
    args,
    ctx,
  );
}
export function renderFlagsHelp(props: Props, req = new Set<S>(), pos: readonly S[] = []) {
  return Object.entries(props).map(([k, p]) => {
    const a = [...(req.has(k) ? ["required"] : []), ...(pos.includes(k) ? ["positional"] : [])];
    const b = p.default !== undefined ? [`default: ${p.default}`] : [];
    const c = Array.isArray(p.enum) ? [`values: ${p.enum.join("|")}`] : [];
    const m = [...a, ...b, ...c].join(", ");
    const { prop } = resolveProp(p);
    return `  ${`--${toKebab(k)}`.padEnd(22)} <${prop.type === "object" ? "json" : (prop.type ?? "string")}>${m ? ` (${m})` : ""}`;
  });
}
export function renderGeneratedHelp(cmd: GeneratedCommand): S {
  const props = getProps(cmd.schema);
  const pos = cmd.pathParams.map((p) => `[<${toKebab(p)}>]`).join(" ");
  const fl = renderFlagsHelp(props, getReq(cmd.schema, props), cmd.pathParams);
  const u = `Usage: thermite ${cmd.group} ${cmd.subcommand}${pos ? ` ${pos}` : ""} [flags]`;
  const r = `  Route: ${cmd.def.http.method} ${cmd.def.http.path} (${cmd.def.capability})`;
  const tip = "Tips: --camelCase/--kebab-case/--snake_case; strings/json accept @<file>.";
  return `${[u, "", `  ${cmd.def.summary}`, r, ...(fl.length ? ["", "Flags:", ...fl] : []), "", tip].join("\n")}\n`;
}
export function formatGeneratedOutput(cmd: GeneratedCommand, data: unknown, asJson: boolean): S {
  if (asJson) return formatOutput(data, true);
  if (cmd.def.name === "attempts.list" && isObj(data) && Array.isArray(data.attempts)) {
    const items = data.attempts.filter(isObj);
    if (!items.length) return "attempts: (none)\n";
    const hasFrontier = items.some(
      (a) => a.isFrontier === true || typeof a.frontierStage === "string",
    );
    const hasBase = items.some(
      (a) => typeof a.parentId === "string" || typeof a.baseCommitRef === "string",
    );
    const hasError = items.some(
      (a) =>
        (typeof a.abortedReason === "string" && a.abortedReason.trim().length > 0) ||
        (typeof a.jobError === "string" && a.jobError.trim().length > 0),
    );
    const cols = [
      "attemptId",
      "status",
      "outcome",
      ...(hasFrontier ? ["frontier"] : []),
      ...(hasBase ? ["base"] : []),
      "lane",
      "commit",
      ...(hasError ? ["error"] : []),
      "summary",
    ];
    const rows = items.map((a) => {
      const stage = typeof a.frontierStage === "string" ? a.frontierStage : undefined;
      const frontier =
        a.isFrontier === true ? (stage ? `frontier (${stage})` : "frontier") : (stage ?? "-");
      const base =
        typeof a.parentId === "string"
          ? a.parentId
          : typeof a.baseCommitRef === "string"
            ? a.baseCommitRef.slice(0, 8)
            : "-";
      const err =
        typeof a.abortedReason === "string" && a.abortedReason.trim()
          ? a.abortedReason
          : typeof a.jobError === "string" && a.jobError.trim()
            ? a.jobError
            : "-";
      return {
        attemptId: a.attemptId,
        status: a.status,
        outcome: a.verdictOutcome ?? a.jobOutcome ?? "-",
        frontier,
        base,
        lane: a.laneId,
        commit: typeof a.commitRef === "string" ? a.commitRef.slice(0, 8) : "-",
        error: err,
        summary: a.summary,
      };
    });
    return `${formatTable(rows, cols)}\n`;
  }
  if (
    (cmd.def.name === "logs.query" || cmd.def.name === "attempts.logs") &&
    isObj(data) &&
    Array.isArray(data.entries)
  ) {
    const items = data.entries.filter(isObj);
    if (!items.length) return "entries: (none)\n";
    const rows = items.map((e) => {
      const atMs = typeof e.atMs === "number" ? e.atMs : 0;
      const iso = atMs > 0 ? new Date(atMs).toISOString().slice(11, 19) : "-";
      const scope =
        typeof e.modelId === "string" && e.source === "llm_request"
          ? e.modelId
          : typeof e.stepId === "string"
            ? e.stepId
            : typeof e.attemptId === "string"
              ? e.attemptId.slice(0, 8)
              : typeof e.runId === "string"
                ? e.runId
                : "system";
      return {
        time: iso,
        source: String(e.source ?? "-"),
        stream: String(e.stream ?? "-"),
        level: String(e.level ?? "-"),
        scope,
        message: String(e.message ?? ""),
      };
    });
    const cols =
      cmd.def.name === "attempts.logs"
        ? ["time", "stream", "level", "scope", "message"]
        : ["time", "source", "stream", "scope", "message"];
    const truncated =
      (Array.isArray(data.truncatedStreams) && data.truncatedStreams.length > 0) ||
      (Array.isArray(data.streams) &&
        data.streams.some((st) => isObj(st) && st.truncated === true));
    const note = truncated
      ? "\nNote: one or more job log streams were truncated at the per-job byte cap.\n"
      : "\n";
    return `${formatTable(rows, cols)}${note}`;
  }
  if (cmd.def.name === "logs.context" && isObj(data) && Array.isArray(data.lines)) {
    const items = data.lines.filter(isObj);
    if (!items.length) return "lines: (none)\n";
    const lines = items.map((e) => {
      const mark = e.isTarget === true ? ">" : " ";
      const atMs = typeof e.atMs === "number" ? e.atMs : 0;
      const iso = atMs > 0 ? new Date(atMs).toISOString().slice(11, 19) : "-";
      return `${mark} [${iso}] [${String(e.stream ?? "-")}] ${String(e.message ?? "")}`;
    });
    return `${lines.join("\n")}\n`;
  }
  if (cmd.def.name === "llm_requests.list" && isObj(data) && Array.isArray(data.requests)) {
    const items = data.requests.filter(isObj);
    if (!items.length) return "requests: (none)\n";
    const rows = items.map((r) => ({
      requestId: String(r.requestId ?? "-"),
      model: String(r.modelId ?? "-"),
      provider: String(r.providerId ?? "-"),
      status: r.httpStatus === null || r.httpStatus === undefined ? "err" : String(r.httpStatus),
      tokens: `${String(r.tokensIn ?? 0)}/${String(r.tokensOut ?? 0)}`,
      latency: `${String(r.durationMs ?? 0)}ms`,
      cost: typeof r.costUsd === "number" ? `$${r.costUsd.toFixed(4)}` : "-",
    }));
    return `${formatTable(rows, ["requestId", "model", "provider", "status", "tokens", "latency", "cost"])}\n`;
  }
  if (cmd.def.name === "ideas.list" && isObj(data) && Array.isArray(data.ideas)) {
    const items = data.ideas.filter(isObj);
    if (!items.length) return "ideas: (none)\n";
    const hasEndorsements = items.some(
      (i) => typeof i.endorsements === "number" && i.endorsements > 1,
    );
    const cols = [
      "ideaId",
      "priority",
      "status",
      "producer",
      "lane",
      "targets",
      ...(hasEndorsements ? ["endorsements"] : []),
      "title",
    ];
    const rows = items.map((i) => {
      const prov = isObj(i.provenance) ? i.provenance : {};
      const payload = isObj(i.payload) ? i.payload : {};
      const targets = Array.isArray(payload.targetGoalIds)
        ? payload.targetGoalIds.map(String).join(",")
        : typeof payload.questionId === "string"
          ? payload.questionId
          : "-";
      const lane =
        typeof i.claimedByLaneId === "string"
          ? i.claimedByLaneId
          : typeof i.laneId === "string"
            ? i.laneId
            : "-";
      return {
        ideaId: String(i.ideaId ?? "-"),
        priority: String(i.priority ?? "-"),
        status: String(i.status ?? "-"),
        producer: String(prov.producerKind ?? "-"),
        lane,
        targets: targets || "-",
        endorsements: String(i.endorsements ?? 1),
        title: String(i.title ?? ""),
      };
    });
    return `${formatTable(rows, cols)}\n`;
  }
  if (cmd.def.name === "kb.tree" && isObj(data) && Array.isArray(data.entries)) {
    const items = data.entries.filter(isObj);
    if (!items.length) return "entries: (none)\n";
    const rows = items.map((e) => {
      const isDir = e.type === "folder";
      const rawPath = String(e.path ?? e.name ?? "-");
      const displayPath = isDir && !rawPath.endsWith("/") ? `${rawPath}/` : rawPath;
      return {
        type: isDir ? "dir" : "file",
        path: displayPath,
        kind: typeof e.kind === "string" ? e.kind : isDir ? "-" : "doc",
        itemId: typeof e.itemId === "string" ? e.itemId : "-",
        access: e.virtual === true ? "read-only" : "rw",
      };
    });
    return `${formatTable(rows, ["type", "path", "kind", "itemId", "access"])}\n`;
  }
  if (cmd.def.name === "kb.collections_list" && isObj(data) && Array.isArray(data.collections)) {
    const items = data.collections.filter(isObj);
    if (!items.length) return "collections: (none)\n";
    const rows = items.map((c) => ({
      collectionId: String(c.collectionId ?? "-"),
      name: String(c.name ?? "-"),
      kind: String(c.kind ?? "-"),
      autoGrant: c.autoGrantNewCampaigns === true ? "yes" : "-",
      items: String(c.itemCount ?? 0),
    }));
    return `${formatTable(rows, ["collectionId", "name", "kind", "autoGrant", "items"])}\n`;
  }
  return formatOutput(data, false);
}
export async function runGeneratedCommand(cmd: GeneratedCommand, a: readonly S[], ctx: CliContext) {
  const input = await parseSchemaArgs(cmd, a, ctx);
  if (cmd.def.name === "attempts.list" && input.order === undefined) {
    input.order = "desc";
  }
  const enroll = cmd.def.name === "machines.enroll";
  const token = enroll ? (ctx.cliTokens.length >= 2 ? ctx.cliTokens[0] : ctx.envToken) : ctx.token;
  const client = createThermiteClient({ baseUrl: ctx.baseUrl, token, fetch: ctx.io.fetch });
  return client.callAction(cmd.def as Api.AnyActionDef, input);
}
