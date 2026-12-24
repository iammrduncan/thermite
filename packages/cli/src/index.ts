import { spawn } from "node:child_process";
import { THERMITE_VERSION } from "@thermite/core";
import { isThermiteError } from "@thermite/core/errors";
import { bootRunnerDaemon, detectHostHardware, joinMachine } from "@thermite/runner";
import * as E from "./ergonomic.ts";
import * as F from "./format.ts";
import * as G from "./generated.ts";
import * as P from "./plugins.ts";

export const PACKAGE = { name: "@thermite/cli", version: THERMITE_VERSION } as const;
export {
  ERGONOMIC_CLI_COMMANDS,
  ERGONOMIC_COMMANDS,
  type ErgonomicCliCommandDoc,
  type ErgonomicCommand,
} from "./ergonomic.ts";
export * from "./format.ts";
export {
  buildGeneratedCommands,
  canonicalCliCommandPath,
  type GeneratedCommand,
} from "./generated.ts";
export {
  type DynamicPluginCommand,
  fetchDynamicPluginCommands,
  findDynamicPluginCommand,
  parseCatalogPluginCommands,
} from "./plugins.ts";

const DEFAULT_URL = "http://127.0.0.1:8800";
function defaultExec(cmd: F.ExecCommandInput): Promise<F.ExecCommandResult> {
  return new Promise((resolve, reject) => {
    const env = cmd.env ? { ...process.env, ...cmd.env } : process.env;
    const child = spawn(cmd.file, [...cmd.args], { cwd: cmd.cwd, env, stdio: "pipe" });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("error", reject).on("close", (c) => resolve({ exitCode: c ?? 1, stdout, stderr }));
    if (cmd.input !== undefined) child.stdin.write(cmd.input);
    child.stdin.end();
  });
}
const resolveIo = (io?: F.CliIo): F.ResolvedCliIo => ({
  stdout: io?.stdout ?? ((s) => void process.stdout.write(s)),
  stderr: io?.stderr ?? ((s) => void process.stderr.write(s)),
  env: io?.env ?? process.env,
  cwd: io?.cwd ?? process.cwd(),
  fetch: io?.fetch ?? globalThis.fetch,
  execCommand: io?.execCommand ?? defaultExec,
  joinMachine: io?.joinMachine ?? joinMachine,
  bootRunnerDaemon: io?.bootRunnerDaemon ?? bootRunnerDaemon,
  detectHostHardware: io?.detectHostHardware ?? detectHostHardware,
  ...(io?.signal ? { signal: io.signal } : {}),
  ...(io?.isTty !== undefined ? { isTty: io.isTty } : {}),
  ...(io?.readStdin ? { readStdin: io.readStdin } : {}),
  ...(io?.prompt ? { prompt: io.prompt } : {}),
});
function extractGlobals(argv: readonly string[]) {
  let preUrl: string | undefined;
  let [json, help, version, onlyPos] = [false, false, false, false];
  const [cliTokens, postUrls, rest]: [string[], string[], string[]] = [[], [], []];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (onlyPos || a === "--") {
      onlyPos = true;
      rest.push(a);
    } else if (a === "-h" || a === "--help") help = true;
    else if (a === "-v" || a === "--version") version = true;
    else if (a === "--json" || a === "--json=true") json = true;
    else if (a === "--no-json" || a === "--json=false") json = false;
    else if (a.startsWith("--json=")) F.usageErr('Flag "--json" expects true or false.');
    else if (a === "--url" || a.startsWith("--url=")) {
      const v = a === "--url" ? argv[++i] : a.slice(6);
      const val = v || F.usageErr('Flag "--url" requires value.');
      if (rest.length === 0) preUrl = val;
      else if (preUrl !== undefined) {
        rest.push("--url", val);
      } else {
        postUrls.push(val);
      }
    } else if (a === "--token" || a.startsWith("--token=")) {
      const v = a === "--token" ? argv[++i] : a.slice(8);
      cliTokens.push(v || F.usageErr('Flag "--token" requires value.'));
    } else rest.push(a);
  }
  if (rest[0] === "help") {
    help = true;
    rest.shift();
  }
  return { preUrl, postUrls, cliTokens, json, help, version, rest };
}

function schemaAcceptsUrlFlag(schema: { properties?: unknown }): boolean {
  return F.isObj(schema.properties) && Object.hasOwn(schema.properties, "url");
}
function groupGenerated(commands: readonly G.GeneratedCommand[]) {
  const groups = new Map<string, G.GeneratedCommand[]>();
  for (const c of commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  return groups;
}
function renderRootHelp(
  groups: Map<string, G.GeneratedCommand[]>,
  pluginGroups?: Map<string, P.DynamicPluginCommand[]>,
): string {
  const fE = (c: { path: readonly string[]; summary: string }) =>
    `  ${c.path.join(" ").padEnd(16)} ${c.summary}`;
  const fA = ([g, cs]: [string, readonly { subcommand: string }[]]) =>
    `  ${g.padEnd(16)} ${cs.map((c) => c.subcommand).join(", ")}`;
  const ergRows = [
    ...E.ERGONOMIC_COMMANDS,
    { path: ["plugin"], summary: "Discover and invoke loaded Control plugin actions." },
  ];
  const [erg, api] = [ergRows.map(fE).join("\n"), [...groups].map(fA).join("\n")];
  const plugSec =
    pluginGroups && pluginGroups.size > 0
      ? `\n\nPlugin action groups (loaded on Control):\n${[...pluginGroups].map(fA).join("\n")}`
      : "";
  return `thermite ${THERMITE_VERSION} - Unified CLI for Thermite Control and compute runners\n\nUsage: thermite <command> [args] [flags]\n\nGlobal flags:\n  --url <url>      Control URL ($THERMITE_URL or http://127.0.0.1:8800)\n  --token <token>  Bearer token ($THERMITE_TOKEN) or join token for \`join\`\n  --json           Output pure JSON to stdout\n  -h, --help       Show help | -v, --version  Show Thermite version\n\nCommands:\n${erg}\n\nAPI resource groups (auto-generated from core/api):\n${api}${plugSec}\n\nRun "thermite <group> --help" or "thermite <command> --help" for detailed flags.\n`;
}
function findGenerated(commands: readonly G.GeneratedCommand[], tokens: readonly string[]) {
  let best: { cmd: G.GeneratedCommand; rest: readonly string[]; matchedLength: number } | undefined;
  for (const cmd of commands) {
    for (const a of cmd.aliases) {
      if (tokens.length >= a.length && a.every((seg, i) => tokens[i] === seg)) {
        if (!best || a.length > best.matchedLength) {
          best = { cmd, rest: tokens.slice(a.length), matchedLength: a.length };
        }
      }
    }
  }
  return best;
}
export async function runCli(argv: readonly string[], ioArg?: F.CliIo): Promise<number> {
  const [io, commands] = [resolveIo(ioArg), G.buildGeneratedCommands()];
  const [groups, envToken] = [groupGenerated(commands), io.env.THERMITE_TOKEN || undefined];
  let cliTokens: readonly string[] = [];
  const ok = (text: string) => {
    io.stdout(text);
    return 0;
  };
  try {
    const g = extractGlobals(argv);
    cliTokens = g.cliTokens;
    const envUrl = io.env.THERMITE_URL?.trim() || undefined;
    const fallbackUrl = (g.preUrl ?? g.postUrls.at(-1) ?? envUrl ?? DEFAULT_URL).replace(
      /\/+$/,
      "",
    );
    const defaultControlUrl = (g.preUrl ?? envUrl ?? DEFAULT_URL).replace(/\/+$/, "");
    const makeCtx = (baseUrl: string, explicitUrl: boolean, cliUrls?: readonly string[]) =>
      ({
        baseUrl,
        explicitUrl,
        token: g.cliTokens.at(-1) ?? envToken,
        cliTokens: g.cliTokens,
        ...(cliUrls?.length ? { cliUrls } : {}),
        envToken,
        json: g.json,
        io,
      }) as F.CliContext;
    const ctx = makeCtx(fallbackUrl, g.preUrl !== undefined || g.postUrls.length > 0);
    const resolveDynamicDispatch = async (
      tokens: readonly string[],
      silentFallback: boolean,
    ): Promise<{
      dyn: readonly P.DynamicPluginCommand[];
      hit?: { cmd: P.DynamicPluginCommand; rest: readonly string[] };
      runCtx: F.CliContext;
    }> => {
      if (!g.preUrl && g.postUrls.length > 0 && !g.help) {
        const defaultCtx = makeCtx(defaultControlUrl, Boolean(envUrl), g.postUrls);
        const defaultDyn = await P.fetchDynamicPluginCommands(defaultCtx, {
          timeoutMs: 2_000,
          silent: true,
        });
        const defaultHit = P.findDynamicPluginCommand(defaultDyn, tokens);
        if (defaultHit && schemaAcceptsUrlFlag(defaultHit.cmd.schema)) {
          return { dyn: defaultDyn, hit: defaultHit, runCtx: defaultCtx };
        }
      }
      const dyn = await P.fetchDynamicPluginCommands(
        ctx,
        silentFallback ? { timeoutMs: 2_000, silent: true } : { silent: false },
      );
      return { dyn, hit: P.findDynamicPluginCommand(dyn, tokens), runCtx: ctx };
    };
    const ver = g.json
      ? F.formatOutput({ version: THERMITE_VERSION }, true)
      : `${THERMITE_VERSION}\n`;
    if (g.version && !g.rest.length) return ok(ver);
    if (!g.rest.length) {
      const probeControl = ctx.explicitUrl || Boolean(envUrl);
      const dyn = probeControl
        ? await P.fetchDynamicPluginCommands(ctx, { timeoutMs: 300, silent: true })
        : [];
      return ok(renderRootHelp(groups, dyn.length ? P.groupDynamicPluginCommands(dyn) : undefined));
    }
    if (g.rest[0] === "plugin" || g.rest[0] === "plugin-call") {
      const sub = g.rest.slice(1);
      if (!sub.length || (sub.length === 1 && sub[0] === "list")) {
        const dyn = await P.fetchDynamicPluginCommands(ctx, { silent: g.help || !sub.length });
        if (g.help || !sub.length) return ok(P.renderPluginRootHelp(dyn));
        const listData = {
          actions: dyn.map((c) => ({
            name: c.name,
            command: `thermite ${c.group} ${c.subcommand}`,
            method: c.method,
            path: c.path,
            capability: c.capability,
            summary: c.summary,
          })),
        };
        return ok(F.formatOutput(listData, ctx.json));
      }
      const { dyn, hit, runCtx } = await resolveDynamicDispatch(sub, false);
      if (hit) {
        if (g.help) return ok(P.renderDynamicPluginHelp(hit.cmd));
        return ok(
          F.formatOutput(await P.runDynamicPluginCommand(hit.cmd, hit.rest, runCtx), runCtx.json),
        );
      }
      const dynGroups = P.groupDynamicPluginCommands(dyn);
      const grpCmds = sub.length === 1 ? dynGroups.get(sub[0] ?? "") : undefined;
      if (grpCmds && sub[0]) {
        const text = P.renderPluginGroupHelp(sub[0], grpCmds);
        if (g.help) return ok(text);
        io.stderr(`${text}\nError: Missing subcommand for plugin "${sub[0]}".\n`);
        return 2;
      }
      F.usageErr(
        `Unknown plugin action "${sub.join(" ")}". Run "thermite plugin list" to inspect loaded plugins.`,
      );
    }
    const erg = E.findErgonomicCommand(g.rest);
    const gen = findGenerated(commands, g.rest);
    if (erg && (!gen || erg.cmd.path.length >= gen.matchedLength)) {
      if (g.help) {
        if (erg.cmd.path.length === 1 && erg.cmd.path[0] === "logs") {
          const logCmds = groups.get("logs") ?? [];
          const tailCmd = E.ERGONOMIC_COMMANDS.find(
            (c) => c.path.length === 2 && c.path[0] === "logs" && c.path[1] === "tail",
          );
          const subs = [
            ...logCmds.map((c) => `  ${c.subcommand.padEnd(22)} ${c.def.summary}`),
            ...(tailCmd ? [`  ${"tail".padEnd(22)} ${tailCmd.summary}`] : []),
          ].join("\n");
          return ok(
            `${E.renderErgonomicHelp(erg.cmd)}\nTelemetry subcommands (Control API / SSE):\n${subs}\n`,
          );
        }
        return ok(E.renderErgonomicHelp(erg.cmd));
      }
      const res = await erg.cmd.run(erg.rest, ctx);
      if (res.streamed) return 0;
      return ok(
        ctx.json ? F.formatOutput(res.data, true) : (res.text ?? F.formatOutput(res.data, false)),
      );
    }
    if (gen) {
      if (g.help) return ok(G.renderGeneratedHelp(gen.cmd));
      const genCtx =
        !g.preUrl && g.postUrls.length > 0 && schemaAcceptsUrlFlag(gen.cmd.schema)
          ? makeCtx(defaultControlUrl, Boolean(envUrl), g.postUrls)
          : ctx;
      return ok(
        G.formatGeneratedOutput(
          gen.cmd,
          await G.runGeneratedCommand(gen.cmd, gen.rest, genCtx),
          genCtx.json,
        ),
      );
    }
    const grp = g.rest.length === 1 ? g.rest[0] : undefined;
    const gCmds = grp ? groups.get(grp) : undefined;
    const extraErg = grp
      ? E.ERGONOMIC_COMMANDS.filter((c) => c.path.length === 2 && c.path[0] === grp)
      : [];
    const mTok =
      grp === "machine" ? E.ERGONOMIC_COMMANDS.find((c) => c.path[0] === grp) : undefined;
    if ((gCmds && grp) || extraErg.length > 0 || mTok) {
      const subs = [
        ...(gCmds ?? []).map((c) => `  ${c.subcommand.padEnd(22)} ${c.def.summary}`),
        ...extraErg.map((c) => `  ${(c.path[1] ?? "").padEnd(22)} ${c.summary}`),
      ].join("\n");
      const h = `Usage: thermite ${grp} <subcommand>\n\nSubcommands:\n${subs}\n`;
      const text = mTok ? E.renderErgonomicHelp(mTok) : h;
      if (g.help) return ok(text);
      io.stderr(`${text}\nError: Missing subcommand for "${grp}".\n`);
      return 2;
    }
    const { dyn, hit: dynHit, runCtx: dynRunCtx } = await resolveDynamicDispatch(g.rest, true);
    if (dynHit) {
      if (g.help) return ok(P.renderDynamicPluginHelp(dynHit.cmd));
      return ok(
        F.formatOutput(
          await P.runDynamicPluginCommand(dynHit.cmd, dynHit.rest, dynRunCtx),
          dynRunCtx.json,
        ),
      );
    }
    if (grp) {
      const dynGrp = P.groupDynamicPluginCommands(dyn).get(grp);
      if (dynGrp) {
        const text = P.renderPluginGroupHelp(grp, dynGrp);
        if (g.help) return ok(text);
        io.stderr(`${text}\nError: Missing subcommand for plugin "${grp}".\n`);
        return 2;
      }
    }
    F.usageErr(`Unknown command "${g.rest.join(" ")}". Run "thermite --help" for usage.`);
  } catch (err) {
    const isVal = err instanceof F.CliUsageError;
    const apiVal = isThermiteError(err) && err.code === "VALIDATION_ERROR";
    const raw = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${F.redactAuth(raw, [envToken, ...cliTokens])}\n`);
    return isVal || apiVal ? 2 : 1;
  }
}
