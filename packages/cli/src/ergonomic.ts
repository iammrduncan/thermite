import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type * as Api from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import * as Err from "@thermite/core/errors";
import type { ReasoningEffort } from "@thermite/core/machine";
import { TEMPLATE_ID_RE, TemplatesRegistryV1Schema } from "@thermite/core/registries";
import {
  type ExplorerExportTruncationNotice,
  ExplorerExportTruncationNoticeSchema,
  type ExportFormat,
  type LogEntry,
  LogEntrySchema,
  MAX_EXPORT_ROWS,
} from "@thermite/core/telemetry";
import { detectHostHardware, loadRunnerPluginModule } from "@thermite/runner";
import {
  type CliContext,
  CliUsageError,
  formatKeyValue,
  formatTable,
  isObj,
  redactAuth,
  usageErr,
} from "./format.ts";
import { parseFlags, renderFlagsHelp, type SchemaProp } from "./generated.ts";
import { invokePluginActionByName } from "./plugins.ts";

type S = string;
type V = Record<S, unknown>;
type EC = Err.ThermiteErrorCode;
type Flags = Readonly<Record<S, SchemaProp>>;
type Mode = "hill_climb" | "goal" | "research";
type WallMode = "container" | "host";
type Life = "up" | "down" | "logs" | "update" | "backup" | "restore";
type Fn = (v: V, pos: readonly S[], ctx: CliContext) => Promise<ErgonomicResult>;
export type ErgonomicResult = Readonly<{ data: unknown; text?: S; streamed?: boolean }>;
type EC1 = { path: readonly S[]; usage: S; summary: S; flags: Flags; required?: readonly S[] };
type EC2 = { run: (args: readonly S[], ctx: CliContext) => Promise<ErgonomicResult> };
export type ErgonomicCommand = Readonly<EC1 & EC2>;

const clientFor = (ctx: CliContext, baseUrl = ctx.baseUrl) =>
  createThermiteClient({ baseUrl, token: ctx.token, fetch: ctx.io.fetch });
const dirFor = (e: Readonly<Record<S, S | undefined>>) =>
  e.THERMITE_RUNNER_CONFIG_DIR?.trim() ||
  e.THERMITE_RUNNER_DIR?.trim() ||
  join(homedir(), ".config", "thermite", "runner");
const runnerDir = (ctx: CliContext) => dirFor(ctx.io.env);
function resolveWallMode(flagVal: unknown, envVal: S | undefined): WallMode | undefined {
  const raw = typeof flagVal === "string" ? flagVal : envVal?.trim() || undefined;
  if (raw === undefined) return undefined;
  if (raw !== "container" && raw !== "host")
    usageErr(`Invalid wall mode "${raw}" (expected "container" or "host").`);
  return raw;
}
const opt = <K extends S, T>(k: K, v: T | undefined) => (v !== undefined ? { [k]: v } : {});
function spec(raw: S): Flags {
  const out: Record<S, SchemaProp> = {};
  for (const tok of raw.split(/\s+/).filter(Boolean)) {
    const [k = "", t] = tok.split(":");
    if (t === "b") out[k] = { type: "boolean" };
    else if (t === "i") out[k] = { type: "integer" };
    else if (t === "a") out[k] = { type: "array", items: { type: "string" } };
    else out[k] = t?.includes("|") ? { type: "string", enum: t.split("|") } : { type: "string" };
  }
  return out;
}
type DefRow = readonly [S, S, number, Fn, (readonly S[])?];
function defCmd([hdr, flagStr, maxPos, fn, req]: DefRow): ErgonomicCommand {
  const [pStr = "", posUse = "", ...summaryParts] = hdr.split("|");
  const summary = summaryParts.join("|");
  const [path, flags] = [pStr.split(" "), spec(flagStr)];
  const usage = `thermite ${pStr}${posUse ? ` ${posUse}` : ""}${flagStr ? " [flags]" : ""}`;
  const run = async (args: readonly S[], ctx: CliContext) => {
    const { values, positionals } = await parseFlags(args, flags, ctx.io.cwd, `thermite ${pStr}`);
    if (positionals.length > maxPos) usageErr(`Unexpected argument "${positionals[maxPos]}".`);
    return fn(values, positionals, ctx);
  };
  return { path, usage, summary, flags, ...opt("required", req), run };
}
function renderTemplate(mode: Mode, name: S): S {
  const n = /^[A-Za-z0-9._-]+$/.test(name) ? name : JSON.stringify(name);
  const tail = "git: { onChampion: none }\nlimits: { maxAttempts: 20, timeoutMs: 300000 }\n";
  const body: Record<Mode, S> = {
    hill_climb: `name: ${n}\nmode: hill_climb\nrepo: .\ndevice: cpu\nrun: npm run bench -- --out {out}/result.json\ncheck: npm run check -- {out}/result.json\nscore: { metric: time_ms, direction: min }\n${tail}`,
    goal: [
      `name: ${n}`,
      "mode: goal",
      "repo: .",
      "device: cpu",
      'objective: "Pass all correctness checks and performance targets without regressions."',
      "build: npm run build",
      "check: npm test",
      "goals:",
      '  - { id: correctness, run: "npm test", watchPaths: ["src/**", "tests/**"] }',
      '  - { id: latency, run: "npm run bench -- --out {out}/result.json", metric: time_ms, op: "<=", value: 100, watchPaths: ["src/**"] }',
      "git: { onChampion: none }",
      "limits: { timeoutMs: 300000 }",
      "",
    ].join("\n"),
    research: `name: ${n}\nmode: research\nobjective: ${n}\nquestions:\n  - { id: q1, text: "What changes deliver the largest measurable improvement?", targetGrade: thorough }\nseeds:\n  - https://example.com\n`,
  };
  return body[mode];
}
function extractYamlName(yaml: S): S | undefined {
  const raw = /^\s*name\s*:\s*([^\r\n#]+)/m.exec(yaml)?.[1]?.trim();
  if (!raw) return undefined;
  const q = (raw[0] === '"' && raw.at(-1) === '"') || (raw[0] === "'" && raw.at(-1) === "'");
  return (q ? raw.slice(1, -1).trim() : raw) || undefined;
}
function replaceYamlName(yaml: S, name: S): S {
  const rendered = /^[A-Za-z0-9._-]+$/.test(name) ? name : JSON.stringify(name);
  if (/^\s*name\s*:/m.test(yaml)) {
    return yaml.replace(/^(\s*name\s*:).*$/m, `$1 ${rendered}`);
  }
  return `name: ${rendered}\n${yaml}`;
}
function resolveBundledExamplesDir(ctx: CliContext): S | null {
  const candidates = [
    ctx.io.env.THERMITE_EXAMPLES_DIR?.trim()
      ? resolve(ctx.io.cwd, ctx.io.env.THERMITE_EXAMPLES_DIR.trim())
      : "",
    resolve(dirname(fileURLToPath(import.meta.url)), "../../..", "examples"),
    resolve(ctx.io.cwd, "examples"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "registry.json"))) return dir;
  }
  return null;
}
async function loadBundledTemplate(
  templateId: S,
  ctx: CliContext,
): Promise<Readonly<{ yaml: S; mode: Mode; templateId: S; source: "bundled" }>> {
  const examplesDir = resolveBundledExamplesDir(ctx);
  if (!examplesDir) {
    throw new Err.ThermiteError(
      "NOT_FOUND",
      `Control is unreachable and bundled starter templates could not be located.`,
    );
  }
  const rawReg = await readFile(join(examplesDir, "registry.json"), "utf8");
  const parsedReg = TemplatesRegistryV1Schema.safeParse(JSON.parse(rawReg));
  if (!parsedReg.success) {
    throw new Err.ThermiteError("INTERNAL", "Bundled template registry is malformed.");
  }
  const entry = parsedReg.data.templates.find((t) => t.id === templateId);
  if (!entry) {
    const avail = parsedReg.data.templates
      .map((t) => t.id)
      .sort()
      .join(", ");
    throw new Err.ThermiteError(
      "NOT_FOUND",
      `Unknown template "${templateId}". Available templates: ${avail || "(none)"}.`,
    );
  }
  const rootPrefix = `${resolve(examplesDir)}${sep}`;
  let yamlPath: S | null = null;
  for (const cat of entry.categories) {
    if (!TEMPLATE_ID_RE.test(cat) || !TEMPLATE_ID_RE.test(entry.id)) continue;
    const candidate = resolve(examplesDir, cat, entry.id, "thermite.yaml");
    if (candidate.startsWith(rootPrefix) && existsSync(candidate)) {
      yamlPath = candidate;
      break;
    }
  }
  if (!yamlPath) {
    throw new Err.ThermiteError(
      "NOT_FOUND",
      `Bundled YAML for template "${templateId}" was not found.`,
    );
  }
  const yaml = await readFile(yamlPath, "utf8");
  const digest = createHash("sha256").update(yaml, "utf8").digest("hex");
  if (digest !== entry.sha256) {
    throw new Err.ThermiteError(
      "INTERNAL",
      `Integrity check failed for bundled template "${templateId}" (SHA-256 mismatch).`,
    );
  }
  return { yaml, mode: entry.mode, templateId: entry.id, source: "bundled" };
}
async function resolveTemplateYaml(
  templateId: S,
  ctx: CliContext,
): Promise<Readonly<{ yaml: S; mode: Mode; templateId: S; source: Api.TemplateSource }>> {
  const timedFetch: typeof fetch = async (input, init) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3_000);
    timer.unref();
    const upstream = init?.signal;
    const onAbort = () => ac.abort();
    if (upstream?.aborted) ac.abort();
    else upstream?.addEventListener("abort", onAbort, { once: true });
    try {
      return await ctx.io.fetch(input, { ...init, signal: ac.signal });
    } finally {
      clearTimeout(timer);
      upstream?.removeEventListener("abort", onAbort);
    }
  };
  try {
    const client = createThermiteClient({
      baseUrl: ctx.baseUrl,
      token: ctx.token,
      fetch: timedFetch,
    });
    const detail = await client.call("templates.get", { templateId });
    return {
      yaml: detail.yaml,
      mode: detail.mode,
      templateId: detail.id,
      source: detail.source,
    };
  } catch (err) {
    if (Err.isThermiteError(err)) {
      if (err.code === "NOT_FOUND" || err.code === "VALIDATION_ERROR") throw err;
      if ((err.code === "UNAUTHORIZED" || err.code === "FORBIDDEN") && ctx.token) {
        throw err;
      }
    }
    return loadBundledTemplate(templateId, ctx);
  }
}
async function fetchJson(ctx: CliContext, url: S, init: RequestInit, label: S): Promise<V> {
  const res = await ctx.io.fetch(url, init);
  const text = await res.text();
  let body: unknown = {};
  try {
    if (text) body = JSON.parse(text);
  } catch {
    body = { message: text };
  }
  if (!res.ok) {
    const err = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
    const hit = Object.entries(Err.ERROR_HTTP_STATUS).find(([, n]) => n === res.status)?.[0];
    const fb: EC = res.status === 422 ? "VALIDATION_ERROR" : ((hit as EC) ?? "INTERNAL");
    const code = Err.isThermiteErrorCode(err.code) ? err.code : fb;
    const em = typeof err.message === "string" && err.message ? err.message : "";
    throw new Err.ThermiteError(code, em || `HTTP ${res.status} (${label}).`, err.details);
  }
  return isObj(body) ? body : { value: body };
}
const COMPOSE = "composeFile runtime:docker|podman dryRun:b";
const DB = "dbService dbUser dbName";
const LIFE: readonly [Life, S, S][] = [
  ["up", "up||Start Compose stack.", "detach:b"],
  ["down", "down||Stop Compose stack.", "volumes:b"],
  [
    "logs",
    "logs|[service]|Show Compose logs (use `logs query|facets|context|tail` for Control telemetry).",
    "follow:b tail:i service",
  ],
  ["update", "update||Pull and recreate Compose stack.", ""],
  ["backup", "backup||Dump PostgreSQL to SQL.", `out ${DB}`],
  ["restore", "restore|--in <file>|Restore PostgreSQL from SQL.", `in ${DB}`],
];
function makeLifecycle([action, hdr, extra]: readonly [Life, S, S]): ErgonomicCommand {
  const [maxPos, req] = [
    action === "logs" || action === "restore" ? 1 : 0,
    action === "restore" ? ["in"] : undefined,
  ];
  const fn: Fn = async (v, pos, ctx) => {
    const { cwd, env } = ctx.io;
    const rt = String(v.runtime ?? env.THERMITE_RUNTIME ?? "docker");
    if (rt !== "docker" && rt !== "podman") usageErr(`Invalid --runtime "${rt}".`);
    const yml = "deploy/compose.yaml";
    const def = existsSync(resolve(cwd, yml)) ? yml : "deploy/compose.dev.yaml";
    const envFile = env.THERMITE_COMPOSE_FILE?.trim() || undefined;
    const composeFile = String(v.composeFile ?? envFile ?? def);
    const [base, svc] = [["compose", "-f", composeFile], String(v.dbService ?? "db")];
    const [usr, db] = [String(v.dbUser ?? "thermite"), String(v.dbName ?? "thermite")];
    const isBk = action === "backup";
    const outPath = isBk ? resolve(cwd, String(v.out ?? "thermite-backup.sql")) : undefined;
    const inVal = (v.in as S | undefined) ?? pos[0];
    const inP = action === "restore" ? resolve(cwd, inVal ?? usageErr("Missing --in.")) : undefined;
    const tail = v.tail as number | undefined;
    if (action === "logs" && (tail ?? 0) < 0) usageErr('Flag "--tail" must be >= 0.');
    const t = (v.service as S | undefined) ?? pos[0];
    const logFl = v.follow === true ? ["-f"] : [];
    if (tail !== undefined) logFl.push("--tail", `${tail}`);
    const map: Record<Life, S[]> = {
      up: [...base, "up", ...(v.detach === false ? [] : ["-d"])],
      down: [...base, "down", ...(v.volumes === true ? ["-v"] : [])],
      update: [...base, "up", "-d", "--pull", "always"],
      logs: [...base, "logs", ...logFl, ...(t ? [t] : [])],
      backup: [...base, "exec", "-T", svc, "pg_dump", "-U", usr, db],
      restore: [...base, "exec", "-T", svc, "psql", "-v", "ON_ERROR_STOP=1", "-U", usr, "-d", db],
    };
    const args = map[action];
    const m = { action, runtime: rt, composeFile, file: rt, args };
    const meta = {
      ...m,
      command: [rt, ...args].join(" "),
      ...opt("outPath", outPath),
      ...opt("inPath", inP),
    };
    if (v.dryRun === true) return { data: { ...meta, dryRun: true } };
    const input = inP ? await readFile(inP, "utf8") : undefined;
    const res = await ctx.io.execCommand({ file: rt, args, cwd, ...opt("input", input) });
    const errMsg = (res.stderr || res.stdout).trim() || `exit ${res.exitCode}`;
    if (res.exitCode !== 0) throw new Error(`${rt} compose ${action} failed: ${errMsg}`);
    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, res.stdout, "utf8");
    }
    const out = res.stdout.trim() || undefined;
    const ext = outPath ? { bytes: Buffer.byteLength(res.stdout) } : opt("output", out);
    return { data: { ...meta, dryRun: false, exitCode: res.exitCode, ...ext } };
  };
  return defCmd([hdr, `${extra} ${COMPOSE}`, maxPos, fn, req]);
}
const initCmd: Fn = async (v, _p, ctx) => {
  const { cwd } = ctx.io;
  const outPath = resolve(cwd, String(v.out ?? "thermite.yaml"));
  const overwritten = existsSync(outPath);

  if (v.template !== undefined) {
    const rawTpl = String(v.template).trim();
    if (!rawTpl || !TEMPLATE_ID_RE.test(rawTpl)) {
      usageErr(`Invalid --template "${rawTpl}" (expected lowercase slug like "matmul-cpu").`);
    }
    if (v.mode !== undefined) {
      usageErr('Cannot combine "--template" with "--mode".');
    }
    const customName =
      v.name !== undefined
        ? String(v.name).trim() || usageErr("Campaign --name must not be empty.")
        : undefined;
    if (overwritten && v.force !== true) throw new Error(`File exists: ${outPath} (use --force).`);
    const resolved = await resolveTemplateYaml(rawTpl, ctx);
    const finalYaml = customName ? replaceYamlName(resolved.yaml, customName) : resolved.yaml;
    const check = parseCampaignYaml(finalYaml);
    if (!check.valid) {
      throw new Error(
        `Template "${resolved.templateId}" produced invalid campaign YAML: ${check.errors.join("; ")}`,
      );
    }
    const name = customName ?? extractYamlName(finalYaml) ?? resolved.templateId;
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, finalYaml, "utf8");
    return {
      data: {
        path: outPath,
        name,
        mode: resolved.mode,
        template: resolved.templateId,
        source: resolved.source,
        overwritten,
      },
    };
  }

  const mode = (v.mode as Mode | undefined) ?? "hill_climb";
  const def = basename(cwd).replace(/[^A-Za-z0-9._-]/g, "-") || "campaign";
  const name = String(v.name ?? def).trim() || usageErr("Campaign --name must not be empty.");
  if (overwritten && v.force !== true) throw new Error(`File exists: ${outPath} (use --force).`);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, renderTemplate(mode, name), "utf8");
  return { data: { path: outPath, name, mode, overwritten } };
};
const runCmd: Fn = async (v, pos, ctx) => {
  const filePath = resolve(ctx.io.cwd, pos[0] ?? "thermite.yaml");
  const [yaml, c] = [await readFile(filePath, "utf8"), clientFor(ctx)];
  const ids = (v.machineIds as S[] | undefined) ?? [];
  const dInp = { yaml, ...(ids.length ? { machineIds: ids } : {}) };
  if (v.dryRun === true) return { data: await c.call("campaigns.dry_run", dInp) };
  const providerId = typeof v.provider === "string" ? v.provider.trim() : undefined;
  if (v.provider !== undefined && !providerId) usageErr('Flag "--provider" must not be empty.');
  const modelId = typeof v.model === "string" ? v.model.trim() : undefined;
  if (v.model !== undefined && !modelId) usageErr('Flag "--model" must not be empty.');
  const effort = v.effort as ReasoningEffort | undefined;
  const defModel = {
    ...opt("providerId", providerId),
    ...opt("modelId", modelId),
    ...opt("effort", effort),
  };
  const models = Object.keys(defModel).length ? { default: defModel } : undefined;
  const repo = typeof v.repoUrl === "string" ? { repoUrl: v.repoUrl } : {};
  const check = await c.call("campaigns.validate", { yaml, ...repo });
  if (!check.valid) usageErr(`Invalid campaign YAML: ${check.errors.join("; ")}`);
  const fb = basename(filePath, extname(filePath)) || "campaign";
  const name = String(v.name ?? extractYamlName(yaml) ?? fb);
  const campaign = await c.call("campaigns.create", { name, yaml, ...repo });
  const sInp = {
    campaignId: campaign.campaignId,
    live: v.live !== false,
    ...opt("models", models),
  };
  return { data: { campaign, run: await c.call("runs.start", sInp) } };
};
const statusCmd: Fn = async (_v, _p, ctx) => {
  const c = clientFor(ctx);
  const hInit = { method: "GET", headers: { accept: "application/json" } };
  const [health, rRes, nRes, mRes] = await Promise.all([
    fetchJson(ctx, `${ctx.baseUrl}/v1/health`, hInit, "health"),
    c.call("runs.list", {}),
    c.call("needs.list", { status: "open" }),
    c.call("machines.list", {}),
  ]);
  const [runs, openNeeds, machines] = [rRes.runs, nRes.needs, mRes.machines];
  const sec = (t: S, rows: readonly V[], cols: S) =>
    rows.length ? [`\n${t}:\n${formatTable(rows, cols.split(" "))}`] : [];
  const h1 = { control: ctx.baseUrl, healthy: health.ok, version: health.version };
  const h2 = { runs: runs.length, openNeeds: openNeeds.length, machines: machines.length };
  const r = sec("Runs", runs, "runId campaignId mode status progressSummary live");
  const n = sec("Open Needs", openNeeds, "needId runId kind summary");
  const m = sec("Machines", machines, "machineId name status wallPlugin wallPassed");
  const top = formatKeyValue(Object.entries({ ...h1, ...h2 }));
  const text = `${[top, ...r, ...n, ...m].join("\n")}\n`;
  return { data: { health, runs, openNeeds, machines }, text };
};
const LOOP = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const isLoopback = (u: S) => {
  try {
    return LOOP.has(new URL(u).hostname.toLowerCase());
  } catch {
    return false;
  }
};
const GIT_SAFE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
] as const;
const SAFE_GIT_REF_SEG_RE = /^[a-zA-Z0-9._-]+$/;
function validateGitRefSegment(raw: S, label: S): S {
  const v = raw.trim();
  if (
    !v ||
    !SAFE_GIT_REF_SEG_RE.test(v) ||
    v === "." ||
    v.includes("..") ||
    v.startsWith("-") ||
    v.endsWith(".lock")
  ) {
    usageErr(`Invalid ${label} "${raw}".`);
  }
  return v;
}
function buildGitAuthEnv(
  baseEnv: Readonly<Record<S, S | undefined>>,
  token?: S,
): Record<S, S | undefined> {
  const env: Record<S, S | undefined> = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: "0",
  };
  if (token) {
    const existing = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "0", 10);
    const idx = Number.isInteger(existing) && existing > 0 ? existing : 0;
    env.GIT_CONFIG_COUNT = String(idx + 1);
    env[`GIT_CONFIG_KEY_${idx}`] = "http.extraHeader";
    env[`GIT_CONFIG_VALUE_${idx}`] = `Authorization: Bearer ${token}`;
  }
  return env;
}
const pullCmd: Fn = async (v, pos, ctx) => {
  const rawRunId = (v.runId as S | undefined) ?? pos[0] ?? usageErr("Missing required <runId>.");
  const runId = validateGitRefSegment(rawRunId, "runId");
  const frontier = v.frontier === true;
  const rawAttempt = typeof v.attempt === "string" ? v.attempt.trim() : undefined;
  if (v.attempt !== undefined && !rawAttempt) usageErr('Flag "--attempt" must not be empty.');
  const attemptId = rawAttempt ? validateGitRefSegment(rawAttempt, "attempt") : undefined;
  const rawClone = typeof v.clone === "string" ? v.clone.trim() : undefined;
  if (v.clone !== undefined && !rawClone) usageErr('Flag "--clone" must not be empty.');
  const outFlag = typeof v.out === "string" ? v.out : undefined;
  const since = (v.since as S | undefined) ?? (v.sinceCommit as S | undefined);

  if (frontier && attemptId) usageErr('Specify either "--frontier" or "--attempt", not both.');
  if (rawClone && (outFlag !== undefined || since !== undefined)) {
    usageErr('Flag "--clone" cannot be combined with "--out" or "--since".');
  }
  if ((frontier || attemptId) && (outFlag !== undefined || since !== undefined)) {
    usageErr(
      'Flags "--frontier" and "--attempt" fetch over Git Smart HTTP and cannot be combined with "--out" or "--since".',
    );
  }

  // Legacy local bundle export path (preserves --out / --since bundle workflow).
  if (outFlag !== undefined || since !== undefined) {
    const safe = runId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^[-.]+/, "") || "run";
    const outName = `${safe}-${Date.now()}.bundle`;
    const reqBody = { runId, outputPath: outName, ...opt("sinceCommit", since) };
    const res = await invokePluginActionByName(ctx, "git-sync.pull_bundle", reqBody, {
      method: "POST",
      path: "/v1/plugins/git-sync/pull",
    });
    let copiedTo: S | undefined;
    if (outFlag !== undefined) {
      const bp = typeof res.bundlePath === "string" ? res.bundlePath : "";
      if (!isLoopback(ctx.baseUrl))
        throw new Error("Cannot copy bundle to --out from a non-loopback Control URL.");
      if (!bp.toLowerCase().endsWith(".bundle"))
        throw new Error(`Refusing to copy non-.bundle path "${bp || "(missing)"}" to --out.`);
      const st = await lstat(bp).catch(() => undefined);
      if (!st?.isFile())
        throw new Error(`Cannot copy bundle "${bp}" to --out: not a regular local file.`);
      copiedTo = resolve(ctx.io.cwd, outFlag);
      if (resolve(bp) !== copiedTo) {
        await mkdir(dirname(copiedTo), { recursive: true });
        await copyFile(bp, copiedTo);
      }
    }
    return { data: { ...res, ...opt("copiedTo", copiedTo) } };
  }

  // Remote-capable Git Smart HTTP pull/clone over <controlUrl>/git/runs/<runId>.git.
  // Passes API token strictly via GIT_CONFIG_COUNT env (never argv -c http.extraHeader).
  const remoteUrl = `${ctx.baseUrl}/git/runs/${encodeURIComponent(runId)}.git`;
  const gitEnv = buildGitAuthEnv(ctx.io.env, ctx.token);
  const secrets = [ctx.token];
  const runGit = async (args: readonly S[], cwd: S) => {
    const res = await ctx.io.execCommand({
      file: "git",
      args: [...GIT_SAFE_ARGS, ...args],
      cwd,
      env: gitEnv,
    });
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim() || `exit ${res.exitCode}`;
      throw new Error(redactAuth(`git ${args[0] ?? "fetch"} failed: ${detail}`, secrets));
    }
    return res;
  };

  const target = attemptId ? "attempt" : frontier ? "frontier" : "head";
  const refspec = attemptId
    ? `+refs/thermite/runs/${runId}/attempts/${attemptId}:refs/thermite/runs/${runId}/attempts/${attemptId}`
    : frontier
      ? `+refs/thermite/runs/${runId}/frontier/*:refs/thermite/runs/${runId}/frontier/*`
      : `+HEAD:refs/thermite/runs/${runId}/head`;
  const localRef = attemptId
    ? `refs/thermite/runs/${runId}/attempts/${attemptId}`
    : frontier
      ? `refs/thermite/runs/${runId}/frontier/*`
      : `refs/thermite/runs/${runId}/head`;

  if (rawClone) {
    const cloneDir = resolve(ctx.io.cwd, rawClone);
    await mkdir(dirname(cloneDir), { recursive: true });
    await runGit(["clone", "--", remoteUrl, cloneDir], ctx.io.cwd);
    if (frontier || attemptId) {
      await runGit(["fetch", "--", remoteUrl, refspec], cloneDir);
      await runGit(["checkout", "--detach", "FETCH_HEAD"], cloneDir);
    }
    return {
      data: {
        runId,
        remoteUrl,
        mode: "clone",
        target,
        ...opt("attemptId", attemptId),
        ...opt("refspec", frontier || attemptId ? refspec : undefined),
        ...opt("localRef", frontier || attemptId ? localRef : undefined),
        cloneDir,
        authenticated: Boolean(ctx.token),
      },
    };
  }

  await runGit(["fetch", "--", remoteUrl, refspec], ctx.io.cwd);
  return {
    data: {
      runId,
      remoteUrl,
      mode: "fetch",
      target,
      ...opt("attemptId", attemptId),
      refspec,
      localRef,
      authenticated: Boolean(ctx.token),
    },
  };
};
const mtokCmd: Fn = async (v, pos, ctx) => {
  const label = (v.label as S | undefined) ?? pos[0] ?? usageErr("Missing required flag: --label.");
  const ttl = (v.ttl as number | undefined) ?? (v.ttlSeconds as number | undefined);
  const inp = { label, ...opt("ttlSeconds", ttl) };
  const res = await clientFor(ctx).call("machines.token_create", inp);
  const joinCommand = `thermite join ${ctx.baseUrl} --token ${res.token}`;
  return { data: { ...res, controlUrl: ctx.baseUrl, joinCommand } };
};
export type JoinViaMode = "auto" | "direct" | "tailscale" | "wireguard" | "webrtc";
type JF1 = { pair?: S; via: JoinViaMode; signalUrl?: S; turn?: S; tailscaleAuthKeyFile?: S };
type JF2 = {
  controlUrl?: S;
  token?: S;
  name?: S;
  configDir: S;
  wallMode?: WallMode;
  allowedDevices?: readonly S[];
  devicePlugins?: readonly S[];
  artifactPlugins?: readonly S[];
  noArtifactPlugins?: boolean;
};
export type ParsedJoinFlags = Readonly<JF1 & JF2 & { skipService: boolean }>;
export type RunnerPairHandler = (
  o: ParsedJoinFlags &
    Readonly<{
      pair: S;
      devicePluginSlugs?: readonly S[];
      artifactPluginSlugs?: readonly S[];
      noArtifactPlugins?: boolean;
      ctx: CliContext;
      loadPluginModule?: typeof loadRunnerPluginModule;
    }>,
) => Promise<ErgonomicResult>;
type PJO1 = { isPairAlias?: boolean; env?: Readonly<Record<S, S | undefined>>; cwd?: S };
type PJO = Readonly<PJO1 & { explicitUrl?: S; cliToken?: S }>;
const DEV_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ARTIFACT_PLUGIN_SLUG_RE = /^[a-z][a-z0-9-]*$/;
const J_FLG =
  "name configDir wall:container|host devices:a devicePlugin:a artifactPlugin:a noArtifactPlugins:b skipService:b pair via:auto|direct|tailscale|wireguard|webrtc signalUrl turn tailscaleAuthKeyFile";
const JOIN_FLAGS = spec(J_FLG);

export async function parseJoinFlags(args: readonly S[], o: PJO = {}): Promise<ParsedJoinFlags> {
  const isPair = o.isPairAlias ?? args[0] === "pair";
  const a =
    o.isPairAlias === undefined && (args[0] === "pair" || args[0] === "join")
      ? args.slice(1)
      : args;
  const [cwd, env] = [o.cwd ?? process.cwd(), o.env ?? {}];
  const lbl = `thermite ${isPair ? "pair" : "join"}`;
  const { values: v, positionals: pos } = await parseFlags(a, JOIN_FLAGS, cwd, lbl);
  if (pos.length > 1 || (isPair && v.pair !== undefined && pos.length > 0))
    usageErr(`Unexpected argument "${pos[pos.length > 1 ? 1 : 0]}".`);
  const rawPair = typeof v.pair === "string" ? v.pair.trim() : undefined;
  if (v.pair !== undefined && !rawPair) usageErr('Flag "--pair" must not be empty.');
  const controlUrl = isPair ? undefined : (pos[0] ?? o.explicitUrl);
  const envPair = env.THERMITE_PAIR_TOKEN?.trim() || undefined;
  const pair =
    rawPair ??
    (isPair ? pos[0]?.trim() || envPair : !controlUrl && !o.cliToken ? envPair : undefined);
  if (isPair && !pair) usageErr("Missing required pairing token (--pair or THERMITE_PAIR_TOKEN).");
  const rawDevs = Array.isArray(v.devices) ? (v.devices as S[]) : [];
  const allowedDevices: S[] = [];
  const seenDevs = new Set<S>();
  for (const raw of rawDevs) {
    const id = String(raw).trim();
    if (!id) continue;
    if (!DEV_ID_RE.test(id)) usageErr(`Invalid device id "${id}" in --devices.`);
    if (!seenDevs.has(id)) {
      seenDevs.add(id);
      allowedDevices.push(id);
    }
  }
  const rawPlugins = Array.isArray(v.devicePlugin) ? (v.devicePlugin as S[]) : [];
  const devicePlugins: S[] = [];
  const seenPlugins = new Set<S>();
  for (const raw of rawPlugins) {
    const slug = String(raw).trim();
    if (!slug) continue;
    if (!PLUGIN_SLUG_RE.test(slug)) usageErr(`Invalid device plugin "${slug}" in --device-plugin.`);
    if (!seenPlugins.has(slug)) {
      seenPlugins.add(slug);
      devicePlugins.push(slug);
    }
  }
  const rawArtPlugins = Array.isArray(v.artifactPlugin) ? (v.artifactPlugin as S[]) : [];
  const artifactPlugins: S[] = [];
  const seenArtPlugins = new Set<S>();
  for (const raw of rawArtPlugins) {
    const slug = String(raw).trim();
    if (!slug) continue;
    if (!ARTIFACT_PLUGIN_SLUG_RE.test(slug)) {
      usageErr(`Invalid artifact plugin "${slug}" in --artifact-plugin.`);
    }
    if (!seenArtPlugins.has(slug)) {
      seenArtPlugins.add(slug);
      artifactPlugins.push(slug);
    }
  }
  const noArtifactPlugins = v.noArtifactPlugins === true;
  if (noArtifactPlugins && artifactPlugins.length > 0) {
    usageErr("Cannot combine --artifact-plugin with --no-artifact-plugins.");
  }
  const s = (x: unknown) => (typeof x === "string" ? x : undefined);
  return {
    via: (v.via as JoinViaMode | undefined) ?? "auto",
    configDir: resolve(cwd, String(v.configDir ?? dirFor(env))),
    skipService: v.skipService === true,
    ...opt("pair", pair),
    ...opt("signalUrl", s(v.signalUrl)),
    ...opt("turn", s(v.turn)),
    ...opt("tailscaleAuthKeyFile", s(v.tailscaleAuthKeyFile)),
    ...opt("controlUrl", controlUrl),
    ...opt("token", o.cliToken ?? (env.THERMITE_JOIN_TOKEN?.trim() || undefined)),
    ...opt("name", s(v.name)),
    ...opt("wallMode", resolveWallMode(v.wall, env.THERMITE_RUNNER_WALL)),
    ...opt("allowedDevices", allowedDevices.length ? allowedDevices : undefined),
    ...opt("devicePlugins", devicePlugins.length ? devicePlugins : undefined),
    ...opt("artifactPlugins", artifactPlugins.length ? artifactPlugins : undefined),
    ...(noArtifactPlugins ? { noArtifactPlugins: true } : {}),
  };
}
export async function runJoinCommand(
  args: readonly S[],
  ctx: CliContext,
  opts?: Readonly<{ isPairAlias?: boolean; pairHandler?: RunnerPairHandler }>,
): Promise<ErgonomicResult> {
  const p = await parseJoinFlags(args, {
    ...opt("isPairAlias", opts?.isPairAlias),
    env: ctx.io.env,
    cwd: ctx.io.cwd,
    ...opt("explicitUrl", ctx.explicitUrl ? ctx.baseUrl : undefined),
    ...opt("cliToken", ctx.cliTokens.at(-1)),
  });
  const turnSecrets = (u?: S): S[] => {
    if (!u) return [];
    const m = /^turns?:(?:\/\/)?([^/\s@]+)@/i.exec(u);
    const cred = m?.[1];
    const colon = cred ? cred.indexOf(":") : -1;
    const pass = colon >= 0 ? cred?.slice(colon + 1) : undefined;
    let decPass: S | undefined;
    if (pass) {
      try {
        decPass = decodeURIComponent(pass);
      } catch {}
    }
    return [u, cred, pass, decPass].filter((x): x is S => Boolean(x));
  };
  const secrets = [p.pair, p.token, ...turnSecrets(p.turn)];
  if (!p.pair && !p.controlUrl) usageErr("Missing <controlUrl>.");
  if (!p.pair && !p.token) usageErr("Missing required flag: --token (or THERMITE_JOIN_TOKEN).");
  try {
    if (p.pair) {
      const mod = opts?.pairHandler
        ? undefined
        : await loadRunnerPluginModule("p2p-webrtc", ctx.io.env);
      const fn = opts?.pairHandler ?? mod?.pairRunner ?? mod?.joinWithPairToken ?? mod?.default;
      if (typeof fn !== "function")
        throw new Error(
          'P2P pairing requires the "p2p-webrtc" plugin (not installed). Use: thermite join <url> --token <tok>',
        );
      return await (fn as RunnerPairHandler)({
        ...p,
        pair: p.pair,
        ...opt("devicePluginSlugs", p.devicePlugins),
        ...opt("artifactPluginSlugs", p.artifactPlugins),
        ...(p.noArtifactPlugins ? { noArtifactPlugins: true } : {}),
        ctx,
        loadPluginModule: loadRunnerPluginModule,
      });
    }
    const { config, service, ...rest } = await ctx.io.joinMachine({
      controlUrl: p.controlUrl as S,
      token: p.token as S,
      configDir: p.configDir,
      skipService: p.skipService,
      ...opt("name", p.name),
      ...opt("wallMode", p.wallMode),
      ...opt("allowedDevices", p.allowedDevices),
      ...opt("devicePluginSlugs", p.devicePlugins),
      ...opt("artifactPluginSlugs", p.artifactPlugins),
      ...(p.noArtifactPlugins ? { noArtifactPlugins: true } : {}),
      pluginEnv: ctx.io.env,
      fetchImpl: ctx.io.fetch,
    });
    const net = { controlUrl: config.controlUrl, natsUrl: config.natsUrl };
    return { data: { ...rest, ...net, ...opt("servicePath", service?.path) } };
  } catch (err) {
    if (err instanceof CliUsageError) usageErr(redactAuth(err.message, secrets));
    if (Err.isThermiteError(err))
      throw new Err.ThermiteError(err.code, redactAuth(err.message, secrets), err.details);
    throw new Error(redactAuth(err instanceof Error ? err.message : String(err), secrets));
  }
}
const leaveCmd: Fn = async (v, _p, ctx) => {
  const configDir = resolve(ctx.io.cwd, String(v.configDir ?? runnerDir(ctx)));
  const files = [join(configDir, "runner.json"), join(configDir, "runner.nk")] as const;
  const raw = existsSync(files[0]) ? await readFile(files[0], "utf8") : "";
  const cfg = raw ? (JSON.parse(raw) as { machineId?: S; controlUrl?: S }) : undefined;
  const machineId = (v.machineId as S | undefined) ?? cfg?.machineId;
  const retire = v.retire === true;
  if (retire) {
    if (!machineId) usageErr("Cannot retire without --machine-id or runner.json.");
    const url = ctx.explicitUrl ? ctx.baseUrl : (cfg?.controlUrl ?? ctx.baseUrl);
    await clientFor(ctx, url).call("machines.retire", { machineId });
  }
  const removed = files.filter((f) => existsSync(f));
  await Promise.all(removed.map((f) => rm(f, { force: true })));
  return { data: { machineId: machineId ?? null, configDir, retired: retire, removed } };
};
const runnerCmd: Fn = async (v, _p, ctx) => {
  const rawCfg = typeof v.configDir === "string" ? v.configDir.trim() : undefined;
  if (v.configDir !== undefined && !rawCfg) usageErr('Flag "--config-dir" must not be empty.');
  const configDir = resolve(ctx.io.cwd, rawCfg ?? runnerDir(ctx));
  const rawWork =
    typeof v.workDir === "string"
      ? v.workDir.trim()
      : ctx.io.env.THERMITE_RUNNER_WORK_DIR?.trim() || undefined;
  if (v.workDir !== undefined && !rawWork) usageErr('Flag "--work-dir" must not be empty.');
  const workRoot = rawWork ? resolve(ctx.io.cwd, rawWork) : undefined;
  const wallMode = resolveWallMode(v.wall, ctx.io.env.THERMITE_RUNNER_WALL);
  let heartbeatIntervalMs = v.heartbeatMs as number | undefined;
  if (heartbeatIntervalMs === undefined) {
    const rawHb = ctx.io.env.THERMITE_RUNNER_HEARTBEAT_MS?.trim();
    if (rawHb) {
      const n = Number(rawHb);
      if (!Number.isInteger(n) || n <= 0)
        usageErr(`Invalid THERMITE_RUNNER_HEARTBEAT_MS "${rawHb}" (expected positive integer).`);
      heartbeatIntervalMs = n;
    }
  }
  if (heartbeatIntervalMs !== undefined && heartbeatIntervalMs <= 0)
    usageErr('Flag "--heartbeat-ms" must be > 0.');
  const ac = new AbortController();
  const abort = () => {
    if (!ac.signal.aborted) ac.abort();
  };
  const extSig = ctx.io.signal;
  if (extSig?.aborted) ac.abort();
  else extSig?.addEventListener("abort", abort, { once: true });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let readyInfo: { machineId: S; wallProofDigest: S; devicesCount: number } | undefined;
  let handle: Awaited<ReturnType<typeof ctx.io.bootRunnerDaemon>> | undefined;
  try {
    const h = await ctx.io.bootRunnerDaemon({
      configDir,
      ...opt("workRoot", workRoot),
      ...opt("wallMode", wallMode),
      ...opt("heartbeatIntervalMs", heartbeatIntervalMs),
      signal: ac.signal,
      onReady: (info) => {
        readyInfo = info;
        if (!ctx.json) {
          ctx.io.stdout(
            `thermite runner ready: machineId=${info.machineId} wallProof=${info.wallProofDigest} devices=${info.devicesCount}\n`,
          );
        }
      },
    });
    handle = h;
    if (!ac.signal.aborted) {
      await new Promise<void>((res) => {
        ac.signal.addEventListener("abort", () => res(), { once: true });
      });
    }
    return {
      data: {
        machineId: h.machineId,
        wallProofDigest: h.wallProofDigest,
        configDir,
        ...opt("workRoot", workRoot),
        ...opt("wallMode", wallMode),
        ...opt("heartbeatIntervalMs", heartbeatIntervalMs),
        ...opt("devicesCount", readyInfo?.devicesCount),
        stopped: true,
      },
    };
  } finally {
    extSig?.removeEventListener("abort", abort);
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    if (handle) await handle.stop();
  }
};
const fmtBytes = (bytes?: number): S => {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "-";
  const gib = bytes / 1024 ** 3;
  return gib >= 1
    ? `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`
    : `${Math.round(bytes / 1024 ** 2)} MiB`;
};
const detectDevicesCmd: Fn = async (_v, _p, ctx) => {
  const hw = await (ctx.io.detectHostHardware ?? detectHostHardware)();
  const header = formatKeyValue([
    ["hostname", hw.hostname],
    ["platform", `${hw.platform}/${hw.arch}`],
    ["wallMode", hw.wallMode],
    ["devices", hw.devices.length],
  ]);
  const rows = hw.devices.map((d) => ({
    id: d.id,
    kind: d.kind,
    name: d.name,
    memory: fmtBytes(d.memoryBytes),
    capabilities: d.capabilities?.join(", ") ?? "-",
  }));
  const table = rows.length
    ? `\n\nDevices:\n${formatTable(rows, ["id", "kind", "name", "memory", "capabilities"])}`
    : "";
  return { data: hw, text: `${header}${table}\n` };
};
const M_HDR = "machine token|--label <l>|Mint runner join token.";
const R_FLG = "configDir workDir wall:container|host heartbeatMs:i";
const EDIT_FLG =
  "yaml editablePaths:a image applyMode:next_attempt|apply_now confirmComparabilityBreak:b calibrateAA:b resume:b resolveBlockingNeeds:b dryRun:b reason";
type EditIn = Api.InputOf<"runs.update_campaign">;
type EditOut = Api.OutputOf<"runs.update_campaign">;
async function launchEditor(raw: S, filePath: S, ctx: CliContext): Promise<void> {
  const s = raw.trim();
  const toks = s.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^(['"])(.*)\1$/, "$2"));
  const [file = "vi", ...args] = !s ? ["vi"] : existsSync(s) ? [s] : (toks ?? ["vi"]);
  const stdio = process.stdin.isTTY && process.stdout.isTTY ? "inherit" : "pipe";
  const env = { ...process.env, ...ctx.io.env };
  await new Promise<void>((res, rej) => {
    const ch = spawn(file, [...args, filePath], { cwd: ctx.io.cwd, env, stdio });
    let err = "";
    ch.stderr?.on("data", (d) => (err += String(d)));
    ch.on("error", rej).on("close", (c) => {
      if (c === 0) res();
      else rej(new Error(`Editor "${file}" exited ${c ?? 1}: ${err.trim() || "failed"}.`));
    });
  });
}
function formatEditResult(r: EditOut): S {
  if (!r.changed && !r.resumed && !r.resolvedNeedIds.length)
    return r.dryRun ? "No changes (dry run).\n" : "No changes.\n";
  const rev =
    r.revision === r.previousRevision ? r.revision : `${r.previousRevision}->${r.revision}`;
  const ep = r.epochBumped ? `${r.previousJudgeEpoch}->${r.judgeEpoch} (new epoch)` : r.judgeEpoch;
  const rs = r.resolvedNeedIds.length ? `, resolved: ${r.resolvedNeedIds.join(", ")}` : "";
  const syncLines = (r.artifactSyncPreview ?? []).map((p) => {
    const label = p.machineName || p.machineId;
    const parts = [
      p.cachedCount > 0 ? `${p.cachedCount} cached` : "",
      p.downloadCount > 0
        ? `${p.downloadCount} will download${p.downloadBytes ? ` (${fmtBytes(p.downloadBytes)})` : ""}`
        : "",
      p.missingArtifacts.length > 0 ? `${p.missingArtifacts.length} missing` : "",
    ].filter(Boolean);
    return `${label}: ${parts.join(", ") || "no mounts"}`;
  });
  const head = formatKeyValue([
    ["runId", r.runId],
    ["revision", `${rev} (${r.dryRun ? "dry-run" : "applied"}, tier: ${r.appliedTier})`],
    ["judgeEpoch", `${ep}${r.requiresRebaseline ? " (re-baseline required)" : ""}`],
    ["status", `${r.status}${r.resumed ? " (resumed)" : ""}${rs}`],
    ["changedFields", r.changedFields.join(", ") || "(none)"],
    ["artifactSync", syncLines.length ? syncLines.join("; ") : undefined],
    ["warnings", r.warnings.join("; ") || undefined],
  ]);
  return `${head}${r.unifiedDiff.trimEnd() ? `\n\n${r.unifiedDiff.trimEnd()}` : ""}\n`;
}
async function submitEdit(c: ReturnType<typeof clientFor>, inp: EditIn): Promise<EditOut> {
  try {
    return await c.call("runs.update_campaign", inp);
  } catch (err) {
    if (!Err.isThermiteError(err)) throw err;
    const m = err.message;
    const h =
      !inp.confirmComparabilityBreak && /comparability/i.test(m) && !m.includes("--confirm")
        ? " Re-run with --confirm-comparability-break."
        : err.code === "CONFLICT" && /revision/i.test(m) && !/reload/i.test(m)
          ? ` Re-run \`thermite edit ${inp.runId}\` to reload.`
          : "";
    throw h ? new Err.ThermiteError(err.code, `${m}${h}`, err.details) : err;
  }
}
const editCmd: Fn = async (v, pos, ctx) => {
  const runId = pos[0]?.trim() || usageErr("Missing required <runId>.");
  const [hasYaml, hasPaths, hasImage] = [
    v.yaml !== undefined,
    v.editablePaths !== undefined,
    v.image !== undefined,
  ];
  if (hasYaml && (hasPaths || hasImage))
    usageErr('Specify "--yaml" OR patch flags ("--editable-paths" / "--image"), not both.');
  const rawYaml = hasYaml ? String(v.yaml).trim() : "";
  const paths = hasPaths ? (v.editablePaths as S[]).map((x) => x.trim()).filter(Boolean) : [];
  const rawImage = hasImage ? String(v.image).trim() : "";
  if ((hasYaml && !rawYaml) || (hasPaths && !paths.length) || (hasImage && !rawImage))
    usageErr(
      `Flag "--${hasYaml ? "yaml" : hasPaths ? "editable-paths" : "image"}" must not be empty.`,
    );
  const tty = ctx.io.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!hasYaml && !hasPaths && !hasImage && !tty)
    usageErr(
      'Interactive mode requires a TTY; pass "--yaml <file|->", "--editable-paths", or "--image".',
    );
  const c = clientFor(ctx);
  const cur = await c.call("runs.get_campaign", { runId, includeHistory: false });
  const opts: V = { expectedRevision: cur.revision };
  for (const k of "applyMode confirmComparabilityBreak calibrateAA resume resolveBlockingNeeds".split(
    " ",
  ))
    if (v[k] !== undefined) opts[k] = v[k];
  if (typeof v.reason === "string" && v.reason.trim()) opts.reason = v.reason.trim();
  if (hasYaml || hasPaths || hasImage) {
    let yaml = "";
    if (hasYaml) {
      if (rawYaml !== "-") yaml = await readFile(resolve(ctx.io.cwd, rawYaml), "utf8");
      else if (ctx.io.readStdin) yaml = await ctx.io.readStdin();
      else for await (const ch of process.stdin) yaml += Buffer.from(ch as Buffer).toString("utf8");
      if (!yaml.trim()) usageErr("Campaign YAML must not be empty.");
    }
    const patch: V = {
      ...(hasPaths ? { editable_paths: paths } : {}),
      ...(hasImage ? { runtime: rawImage === "none" ? null : { image: rawImage } } : {}),
    };
    const src = hasYaml ? { yaml } : { patch };
    const dry = opt("dryRun", v.dryRun === true ? true : undefined);
    const res = await submitEdit(c, { runId, ...src, ...opts, ...dry } as EditIn);
    return { data: res, text: formatEditResult(res) };
  }
  const blk = cur.mutability.blockedReason || `Run "${runId}" cannot be edited (${cur.status}).`;
  if (!cur.mutability.canEdit) throw new Err.ThermiteError("CONFLICT", blk);
  const tmpDir = await mkdtemp(join(tmpdir(), "thermite-edit-"));
  const tmpFile = join(tmpDir, `${runId.replace(/[^a-zA-Z0-9._-]/g, "_") || "run"}.yaml`);
  try {
    await writeFile(tmpFile, cur.yaml, "utf8");
    const ed = ctx.io.env.VISUAL?.trim() || ctx.io.env.EDITOR?.trim() || "vi";
    await launchEditor(ed, tmpFile, ctx);
    const edited = await readFile(tmpFile, "utf8");
    if (edited === cur.yaml)
      return { data: { runId, changed: false, revision: cur.revision }, text: "No changes.\n" };
    const prev = await submitEdit(c, { runId, yaml: edited, ...opts, dryRun: true } as EditIn);
    if (!prev.changed && v.resume !== true && v.resolveBlockingNeeds !== true)
      return { data: prev, text: "No changes.\n" };
    if (v.dryRun === true) return { data: prev, text: formatEditResult(prev) };
    (ctx.json ? ctx.io.stderr : ctx.io.stdout)(formatEditResult(prev));
    const t3 =
      prev.appliedTier === "judge" &&
      (prev.epochBumped || cur.mutability.requiresJudgeConfirmation);
    const q = t3
      ? `Tier 3 edit starts Epoch ${prev.judgeEpoch} and re-baselines. Confirm break? [y/N] `
      : `Apply ${prev.appliedTier} changes to ${runId}? [y/N] `;
    let ans = "";
    if (ctx.io.prompt) ans = await ctx.io.prompt(q);
    else {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        ans = await rl.question(q);
      } finally {
        rl.close();
      }
    }
    if (!/^(y|yes)$/i.test(ans.trim())) {
      const data = { runId, cancelled: true, changed: false, revision: cur.revision };
      return { data, text: "Cancelled.\n" };
    }
    const brk = t3 ? { confirmComparabilityBreak: true } : {};
    const done = await submitEdit(c, { runId, yaml: edited, ...opts, ...brk } as EditIn);
    return { data: done, text: formatEditResult(done) };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
};
const joinCmdSpec = (isPair: boolean): ErgonomicCommand => ({
  path: [isPair ? "pair" : "join"],
  usage: isPair
    ? "thermite pair [<pairToken>] [flags]"
    : "thermite join [<url> --token <tok> | --pair <tok>] [flags]",
  summary: isPair ? "Pair compute runner via P2P." : "Enroll compute runner.",
  flags: JOIN_FLAGS,
  run: (args, ctx) => runJoinCommand(args, ctx, { isPairAlias: isPair }),
});
function extractTailEntries(raw: S): LogEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as V).entries)
      ? ((parsed as V).entries as unknown[])
      : isObj((parsed as V).entry)
        ? [(parsed as V).entry]
        : [parsed];
  const out: LogEntry[] = [];
  for (const item of items) {
    const res = LogEntrySchema.safeParse(item);
    if (res.success) out.push(res.data);
  }
  return out;
}

function formatTailLine(entry: LogEntry): S {
  const iso = entry.atMs > 0 ? new Date(entry.atMs).toISOString().slice(11, 19) : "--:--:--";
  const scope =
    entry.source === "llm_request" && entry.modelId
      ? entry.modelId
      : entry.stepId
        ? entry.stepId
        : entry.attemptId
          ? entry.attemptId.slice(0, 8)
          : (entry.runId ?? "system");
  return `[${iso}] ${entry.source}/${entry.stream} ${scope} ${entry.message}\n`;
}

const LOGS_TAIL_FLG =
  "sources:a streams:a levels:a runId campaignId attemptId jobId stepId machineId laneId modelId providerId outcome exclude:a q limit:i";

const logsTailCmd: Fn = async (v, _pos, ctx) => {
  const limit = v.limit as number | undefined;
  if (limit !== undefined && limit < 1) usageErr('Flag "--limit" must be >= 1.');
  const qs = new URLSearchParams();
  for (const src of (v.sources as S[] | undefined) ?? []) qs.append("source", src);
  for (const st of (v.streams as S[] | undefined) ?? []) qs.append("stream", st);
  for (const lv of (v.levels as S[] | undefined) ?? []) qs.append("level", lv);
  for (const ex of (v.exclude as S[] | undefined) ?? []) qs.append("exclude", ex);
  for (const k of [
    "runId",
    "campaignId",
    "attemptId",
    "jobId",
    "stepId",
    "machineId",
    "laneId",
    "modelId",
    "providerId",
    "outcome",
    "q",
  ] as const) {
    const val = typeof v[k] === "string" ? v[k].trim() : "";
    if (val) qs.set(k, val);
  }
  const query = qs.toString();
  const url = `${ctx.baseUrl}/v1/logs/live${query ? `?${query}` : ""}`;
  const headers: Record<S, S> = { accept: "text/event-stream" };
  if (ctx.token) headers.authorization = `Bearer ${ctx.token}`;

  const ac = new AbortController();
  const abort = () => {
    if (!ac.signal.aborted) ac.abort();
  };
  const extSig = ctx.io.signal;
  if (extSig?.aborted) ac.abort();
  else extSig?.addEventListener("abort", abort, { once: true });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  let count = 0;
  try {
    const res = await ctx.io.fetch(url, { method: "GET", headers, signal: ac.signal });
    if (!res.ok) {
      const text = await res.text();
      let body: unknown = {};
      try {
        if (text) body = JSON.parse(text);
      } catch {
        body = { message: text };
      }
      const err = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
      const hit = Object.entries(Err.ERROR_HTTP_STATUS).find(([, n]) => n === res.status)?.[0];
      const fb: EC = res.status === 422 ? "VALIDATION_ERROR" : ((hit as EC) ?? "INTERNAL");
      const code = Err.isThermiteErrorCode(err.code) ? err.code : fb;
      const em = typeof err.message === "string" && err.message ? err.message : "";
      throw new Err.ThermiteError(code, em || `HTTP ${res.status} (logs.tail).`, err.details);
    }

    const reader = res.body?.getReader();
    if (!reader) return { data: { count: 0 }, streamed: true };

    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let eventName = "";
    let dataLines: S[] = [];
    const flushFrame = (): boolean => {
      if (dataLines.length === 0) {
        eventName = "";
        return false;
      }
      const ev = eventName.trim().toLowerCase();
      const raw = dataLines.join("\n").trim();
      eventName = "";
      dataLines = [];
      if (!raw || ev === "connected" || ev === "ping") return false;
      for (const entry of extractTailEntries(raw)) {
        ctx.io.stdout(ctx.json ? `${JSON.stringify(entry)}\n` : formatTailLine(entry));
        count += 1;
        if (limit !== undefined && count >= limit) {
          abort();
          return true;
        }
      }
      return false;
    };

    try {
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          buf += decoder.decode();
          break;
        }
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line === "") {
            if (flushFrame()) break;
          } else if (line.startsWith(":")) {
            // SSE comment / keepalive
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
          nl = buf.indexOf("\n");
        }
        if (ac.signal.aborted) break;
      }
      if (buf.trim()) {
        const tailLine = buf.replace(/\r$/, "");
        if (tailLine.startsWith("data:")) dataLines.push(tailLine.slice(5).trimStart());
      }
      flushFrame();
    } catch (err) {
      if (!ac.signal.aborted) throw err;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return { data: { count }, streamed: true };
  } catch (err) {
    if (ac.signal.aborted) return { data: { count }, streamed: true };
    throw err;
  } finally {
    extSig?.removeEventListener("abort", abort);
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
};

const RELATIVE_TIME_RE = /^(\d+)(s|m|h|d)$/i;

function parseCliTimestampMs(raw: S, flagName: S, nowMs: number): number {
  const trimmed = raw.trim();
  if (!trimmed) usageErr(`Flag "--${flagName}" must not be empty.`);
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < 0) {
      usageErr(`Invalid epoch timestamp "${raw}" for "--${flagName}".`);
    }
    return num;
  }
  const rel = RELATIVE_TIME_RE.exec(trimmed);
  if (rel?.[1] && rel[2]) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return Math.max(0, Math.floor(nowMs - amount * mult));
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    usageErr(
      `Invalid timestamp "${raw}" for "--${flagName}" (use epoch ms, ISO-8601 date, or relative duration like 1h/24h/7d).`,
    );
  }
  return Math.floor(parsed);
}

function detectTruncationNotice(tailText: S): ExplorerExportTruncationNotice | undefined {
  const lines = tailText.trimEnd().split(/\r?\n/);
  const last = lines.at(-1)?.trim();
  if (!last?.includes("_thermiteExportNotice")) return undefined;
  try {
    const parsed = ExplorerExportTruncationNoticeSchema.safeParse(JSON.parse(last));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const EXPLORER_EXPORT_FLG =
  "format:jsonl|csv query q run runId campaign campaignId savedViewId since until order:desc|asc maxRows:i includePayloads:b out";

const explorerExportCmd: Fn = async (v, _pos, ctx) => {
  const format = ((v.format as ExportFormat | undefined) ?? "jsonl") as ExportFormat;
  const query =
    typeof v.query === "string" ? v.query.trim() : typeof v.q === "string" ? v.q.trim() : undefined;
  const runId =
    typeof v.run === "string"
      ? v.run.trim()
      : typeof v.runId === "string"
        ? v.runId.trim()
        : undefined;
  const campaignId =
    typeof v.campaign === "string"
      ? v.campaign.trim()
      : typeof v.campaignId === "string"
        ? v.campaignId.trim()
        : undefined;
  const savedViewId = typeof v.savedViewId === "string" ? v.savedViewId.trim() : undefined;
  const nowMs = Date.now();
  const sinceMs =
    typeof v.since === "string" ? parseCliTimestampMs(v.since, "since", nowMs) : undefined;
  const untilMs =
    typeof v.until === "string" ? parseCliTimestampMs(v.until, "until", nowMs) : undefined;
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    usageErr('Flag "--until" must be greater than or equal to "--since".');
  }
  const maxRows = v.maxRows as number | undefined;
  if (maxRows !== undefined && (maxRows < 1 || maxRows > MAX_EXPORT_ROWS)) {
    usageErr(`Flag "--max-rows" must be between 1 and ${MAX_EXPORT_ROWS}.`);
  }
  const order = (v.order as "desc" | "asc" | undefined) ?? "desc";
  const includePayloads = v.includePayloads === true;
  const rawOut = typeof v.out === "string" ? v.out.trim() : undefined;
  if (v.out !== undefined && !rawOut) usageErr('Flag "--out" must not be empty.');
  const outPath = rawOut ? resolve(ctx.io.cwd, rawOut) : undefined;

  const payload: Record<S, unknown> = {
    format,
    order,
    includePayloads,
    ...(query ? { query } : {}),
    ...(runId ? { runId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(savedViewId ? { savedViewId } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(maxRows !== undefined ? { maxRows } : {}),
  };

  const url = `${ctx.baseUrl}/v1/explorer/export`;
  const headers: Record<S, S> = {
    accept: format === "csv" ? "text/csv" : "application/x-ndjson",
    "content-type": "application/json",
  };
  if (ctx.token) headers.authorization = `Bearer ${ctx.token}`;

  const ac = new AbortController();
  const abort = () => {
    if (!ac.signal.aborted) ac.abort();
  };
  const extSig = ctx.io.signal;
  if (extSig?.aborted) ac.abort();
  else extSig?.addEventListener("abort", abort, { once: true });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  let bytesWritten = 0;
  let tailUtf8 = "";
  const appendTail = (chunkText: S) => {
    tailUtf8 = (tailUtf8 + chunkText).slice(-1024);
  };

  try {
    const res = await ctx.io.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let body: unknown = {};
      try {
        if (text) body = JSON.parse(text);
      } catch {
        body = { message: text };
      }
      const err = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : {};
      const hit = Object.entries(Err.ERROR_HTTP_STATUS).find(([, n]) => n === res.status)?.[0];
      const fb: EC = res.status === 422 ? "VALIDATION_ERROR" : ((hit as EC) ?? "INTERNAL");
      const code = Err.isThermiteErrorCode(err.code) ? err.code : fb;
      const em = typeof err.message === "string" && err.message ? err.message : "";
      throw new Err.ThermiteError(code, em || `HTTP ${res.status} (explorer.export).`, err.details);
    }

    const reader = res.body?.getReader();
    const decoder = new TextDecoder("utf-8");

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      const ws = createWriteStream(outPath);
      try {
        if (reader) {
          while (!ac.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            bytesWritten += value.byteLength;
            if (format === "jsonl") appendTail(decoder.decode(value, { stream: true }));
            if (!ws.write(value)) await once(ws, "drain");
          }
          if (format === "jsonl") appendTail(decoder.decode());
        } else {
          const text = await res.text();
          bytesWritten = Buffer.byteLength(text, "utf8");
          if (format === "jsonl") appendTail(text);
          if (text && !ws.write(text, "utf8")) await once(ws, "drain");
        }
        ws.end();
        await once(ws, "finish");
      } catch (err) {
        ws.destroy();
        await reader?.cancel().catch(() => undefined);
        throw err;
      }
      const notice = format === "jsonl" ? detectTruncationNotice(tailUtf8) : undefined;
      const truncated = Boolean(notice);
      const data = {
        outPath,
        format,
        bytesWritten,
        includePayloads,
        truncated,
        ...(notice ? { notice } : {}),
      };
      const text = truncated
        ? `Exported ${format.toUpperCase()} to ${outPath} (${bytesWritten} bytes; truncated: ${notice?.reason}).\n`
        : `Exported ${format.toUpperCase()} to ${outPath} (${bytesWritten} bytes).\n`;
      return { data, text };
    }

    if (reader) {
      try {
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            const rest = decoder.decode();
            if (rest) {
              ctx.io.stdout(rest);
              if (format === "jsonl") appendTail(rest);
            }
            break;
          }
          if (!value || value.byteLength === 0) continue;
          bytesWritten += value.byteLength;
          const chunkStr = decoder.decode(value, { stream: true });
          if (chunkStr) {
            ctx.io.stdout(chunkStr);
            if (format === "jsonl") appendTail(chunkStr);
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } else {
      const text = await res.text();
      bytesWritten = Buffer.byteLength(text, "utf8");
      if (text) {
        ctx.io.stdout(text);
        if (format === "jsonl") appendTail(text);
      }
    }
    const notice = format === "jsonl" ? detectTruncationNotice(tailUtf8) : undefined;
    return {
      data: {
        format,
        bytesWritten,
        includePayloads,
        truncated: Boolean(notice),
        ...(notice ? { notice } : {}),
      },
      streamed: true,
    };
  } finally {
    extSig?.removeEventListener("abort", abort);
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
};

const ROWS: readonly DefRow[] = [
  [
    "init||Scaffold thermite.yaml.",
    "mode:hill_climb|goal|research template name out force:b",
    0,
    initCmd,
  ],
  [
    "run|[file]|Dry-run or start campaign.",
    "name repoUrl dryRun:b live:b machineIds:a provider model effort:default|off|low|medium|high|xhigh",
    1,
    runCmd,
  ],
  ["edit|<runId>|Edit a run's campaign manifest in place.", EDIT_FLG, 1, editCmd],
  ["status||Show health, runs, needs, machines.", "", 0, statusCmd],
  [
    "pull|<runId>|Fetch or clone run commits over Control Git Smart HTTP.",
    "runId frontier:b attempt clone out since sinceCommit",
    1,
    pullCmd,
  ],
  [
    "logs tail||Stream live unified logs, traces, LLM metadata, and events over SSE.",
    LOGS_TAIL_FLG,
    0,
    logsTailCmd,
  ],
  [
    "explorer export||Stream scrubbed Explorer logs, LLM metadata, and events as JSONL or CSV (up to 1,000 rows in OSS; up to 50,000 rows / 100 MiB and --include-payloads with Pro distill-sft).",
    EXPLORER_EXPORT_FLG,
    0,
    explorerExportCmd,
  ],
  [M_HDR, "label ttl:i ttlSeconds:i", 1, mtokCmd, ["label"]],
  ["detect-devices||Probe local host hardware devices.", "", 0, detectDevicesCmd],
  ["leave||Remove runner files / retire.", "configDir machineId retire:b", 0, leaveCmd],
  ["runner||Run compute runner daemon.", R_FLG, 0, runnerCmd],
];
export const ERGONOMIC_COMMANDS: readonly ErgonomicCommand[] = [
  ...ROWS.map(defCmd),
  joinCmdSpec(false),
  joinCmdSpec(true),
  ...LIFE.map(makeLifecycle),
];
export type ErgonomicCliCommandDoc = Readonly<{
  command: S;
  usage: S;
  summary: S;
}>;
export const ERGONOMIC_CLI_COMMANDS: readonly ErgonomicCliCommandDoc[] = [
  ...ERGONOMIC_COMMANDS.map((c) => ({
    command: c.path.join(" "),
    usage: c.usage,
    summary: c.summary,
  })),
  {
    command: "plugin",
    usage: "thermite plugin [list | <action> [args] [flags]]",
    summary: "Discover and invoke actions registered by loaded Control plugins.",
  },
];
export const findErgonomicCommand = (tokens: readonly S[]) => {
  let best: ErgonomicCommand | undefined;
  for (const c of ERGONOMIC_COMMANDS) {
    if (tokens.length >= c.path.length && c.path.every((s, i) => tokens[i] === s)) {
      if (!best || c.path.length > best.path.length) best = c;
    }
  }
  return best ? { cmd: best, rest: tokens.slice(best.path.length) } : undefined;
};
export function renderErgonomicHelp(cmd: ErgonomicCommand): S {
  const fl = renderFlagsHelp(cmd.flags, new Set(cmd.required ?? []));
  const f = fl.length ? `\n\nFlags:\n${fl.join("\n")}` : "";
  return `Usage: ${cmd.usage}\n\n  ${cmd.summary}${f}\n`;
}
