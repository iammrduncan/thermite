#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { bootRunnerDaemon, type RunnerDaemonHandle } from "./runtime.ts";
import { RUNNER_VERSION } from "./version.ts";

type ParsedArgs = {
  configDir: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  heartbeatIntervalMs?: number;
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  let configDir =
    process.env.THERMITE_RUNNER_CONFIG_DIR?.trim() ||
    process.env.THERMITE_RUNNER_DIR?.trim() ||
    join(homedir(), ".config", "thermite", "runner");
  let workRoot = process.env.THERMITE_RUNNER_WORK_DIR?.trim() || undefined;
  let wallRaw = process.env.THERMITE_RUNNER_WALL?.trim() || undefined;
  let hbRaw = process.env.THERMITE_RUNNER_HEARTBEAT_MS?.trim() || undefined;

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

  return { configDir, workRoot, wallMode, heartbeatIntervalMs };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let handle: RunnerDaemonHandle | null = null;
  let exiting = false;

  const shutdown = (sig: string) => {
    if (exiting) return;
    exiting = true;
    process.stdout.write(`thermite-runner received ${sig}, shutting down...\n`);
    void (handle ? handle.stop() : Promise.resolve())
      .then(() => process.exit(0))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`thermite-runner shutdown error: ${msg}\n`);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  handle = await bootRunnerDaemon({
    configDir: args.configDir,
    workRoot: args.workRoot,
    wallMode: args.wallMode,
    heartbeatIntervalMs: args.heartbeatIntervalMs,
    onReady: ({ machineId, runnerVersion, wallProofDigest, devicesCount }) => {
      process.stdout.write(
        `thermite-runner v${runnerVersion || RUNNER_VERSION} ready (machineId=${machineId}, wallProof=${wallProofDigest.slice(0, 16)}, devices=${devicesCount})\n`,
      );
    },
  });
}

void main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`thermite-runner failed to start: ${msg}\n`);
  process.exit(1);
});
