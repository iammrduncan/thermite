import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type JoinOptions,
  type JoinResult,
  joinMachine,
  validateExplicitWsFallbackUrl,
} from "./join.ts";
import { bootRunnerDaemon, type RunnerDaemonHandle, type RunnerDaemonOptions } from "./runtime.ts";

export type RunnerBinArgs = Readonly<{
  configDir: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  heartbeatIntervalMs?: number;
  autoJoin: boolean;
  controlUrl?: string;
  runnerName?: string;
  wsFallbackUrl?: string;
}>;

export type BootstrapRunnerOptions = Readonly<{
  args: RunnerBinArgs;
  env?: Record<string, string | undefined>;
  existsSyncImpl?: (path: string) => boolean;
  joinImpl?: (opts: JoinOptions) => Promise<JoinResult>;
  bootImpl?: (opts: RunnerDaemonOptions) => Promise<RunnerDaemonHandle>;
  onJoined?: (result: JoinResult) => void;
  onReady?: RunnerDaemonOptions["onReady"];
}>;

export function redactJoinToken(text: string, token: string): string {
  const secret = token.trim();
  if (!secret) return text;
  let out = text.replaceAll(secret, "[redacted]");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) out = out.replaceAll(encoded, "[redacted]");
  return out;
}

export function parseRunnerBinArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): RunnerBinArgs {
  let configDir =
    env.THERMITE_RUNNER_CONFIG_DIR?.trim() ||
    env.THERMITE_RUNNER_DIR?.trim() ||
    join(homedir(), ".config", "thermite", "runner");
  let workRoot = env.THERMITE_RUNNER_WORK_DIR?.trim() || undefined;
  let wallRaw = env.THERMITE_RUNNER_WALL?.trim() || undefined;
  let hbRaw = env.THERMITE_RUNNER_HEARTBEAT_MS?.trim() || undefined;
  let autoJoin = false;
  const controlUrl = env.THERMITE_CONTROL_URL?.trim() || undefined;
  const runnerName = env.THERMITE_RUNNER_NAME?.trim() || undefined;
  const rawWs = env.THERMITE_WS_FALLBACK_URL;
  const wsRaw = rawWs?.trim() ? rawWs : undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    const next = () => argv[++i] ?? "";
    if (a === "--config-dir") configDir = next();
    else if (a.startsWith("--config-dir=")) configDir = a.slice("--config-dir=".length);
    else if (a === "--work-dir") workRoot = next();
    else if (a.startsWith("--work-dir=")) workRoot = a.slice("--work-dir=".length);
    else if (a === "--wall") wallRaw = next();
    else if (a.startsWith("--wall=")) wallRaw = a.slice("--wall=".length);
    else if (a === "--heartbeat-ms") hbRaw = next();
    else if (a.startsWith("--heartbeat-ms=")) hbRaw = a.slice("--heartbeat-ms=".length);
    else if (a === "--auto-join") autoJoin = true;
  }

  let wallMode: "container" | "host" | undefined;
  if (wallRaw) {
    if (wallRaw !== "container" && wallRaw !== "host") {
      throw new Error(`Invalid --wall value "${wallRaw}" (expected "container" or "host").`);
    }
    wallMode = wallRaw;
  }

  let heartbeatIntervalMs: number | undefined;
  if (hbRaw) {
    const n = Number(hbRaw);
    if (!Number.isFinite(n) || n < 100) {
      throw new Error(`Invalid --heartbeat-ms value "${hbRaw}" (expected >= 100).`);
    }
    heartbeatIntervalMs = Math.round(n);
  }

  const wsFallbackUrl = wsRaw ? validateExplicitWsFallbackUrl(wsRaw) : undefined;

  return {
    configDir,
    ...(workRoot ? { workRoot } : {}),
    ...(wallMode ? { wallMode } : {}),
    ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
    autoJoin,
    ...(controlUrl ? { controlUrl } : {}),
    ...(runnerName ? { runnerName } : {}),
    ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
  };
}

function scrubAndRedactedError(err: unknown, joinToken: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  return new Error(redactJoinToken(raw, joinToken));
}

export async function bootstrapAndStartRunner(
  opts: BootstrapRunnerOptions,
): Promise<RunnerDaemonHandle> {
  const env = opts.env ?? process.env;
  const exists = opts.existsSyncImpl ?? existsSync;
  const joinFn = opts.joinImpl ?? joinMachine;
  const bootFn = opts.bootImpl ?? bootRunnerDaemon;
  const { args } = opts;

  // Capture and immediately scrub THERMITE_JOIN_TOKEN before any subprocess (wall self-test,
  // device probes, or workload execution) can observe it in the environment.
  const joinToken = env.THERMITE_JOIN_TOKEN?.trim() || "";
  delete env.THERMITE_JOIN_TOKEN;

  const hasCredentials =
    exists(join(args.configDir, "runner.json")) && exists(join(args.configDir, "runner.nk"));

  if (!hasCredentials) {
    const shouldAutoJoin = args.autoJoin || Boolean(joinToken && args.controlUrl);
    if (shouldAutoJoin) {
      if (!args.controlUrl || !joinToken) {
        throw new Error(
          `Auto-join requires THERMITE_CONTROL_URL and THERMITE_JOIN_TOKEN (or existing runner credentials in ${args.configDir}).`,
        );
      }
      try {
        const joined = await joinFn({
          controlUrl: args.controlUrl,
          token: joinToken,
          configDir: args.configDir,
          ...(args.runnerName ? { name: args.runnerName } : {}),
          ...(args.wallMode ? { wallMode: args.wallMode } : {}),
          ...(args.wsFallbackUrl ? { wsFallbackUrl: args.wsFallbackUrl } : {}),
          skipService: true,
        });
        opts.onJoined?.(joined);
      } catch (err) {
        throw scrubAndRedactedError(err, joinToken);
      }
    } else if (joinToken) {
      throw new Error(
        'THERMITE_JOIN_TOKEN is set without THERMITE_CONTROL_URL; set both to auto-join or run "thermite join" first.',
      );
    }
  }

  try {
    return await bootFn({
      configDir: args.configDir,
      ...(args.workRoot ? { workRoot: args.workRoot } : {}),
      ...(args.wallMode ? { wallMode: args.wallMode } : {}),
      ...(args.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: args.heartbeatIntervalMs }
        : {}),
      ...(args.wsFallbackUrl ? { wsFallbackUrl: args.wsFallbackUrl } : {}),
      ...(opts.onReady ? { onReady: opts.onReady } : {}),
    });
  } catch (err) {
    throw scrubAndRedactedError(err, joinToken);
  }
}
