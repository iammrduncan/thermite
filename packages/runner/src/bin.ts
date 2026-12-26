#!/usr/bin/env node
import { bootstrapAndStartRunner, parseRunnerBinArgs, redactJoinToken } from "./bootstrap.ts";
import type { RunnerDaemonHandle } from "./runtime.ts";
import { RUNNER_VERSION } from "./version.ts";

const initialJoinToken = process.env.THERMITE_JOIN_TOKEN?.trim() || "";

async function main(): Promise<void> {
  const args = parseRunnerBinArgs(process.argv.slice(2), process.env);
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

  handle = await bootstrapAndStartRunner({
    args,
    env: process.env,
    onJoined: ({ machineId, config }) => {
      process.stdout.write(
        `thermite-runner enrolled as ${machineId} (wall=${config.wallPlugin})\n`,
      );
    },
    onReady: ({ machineId, runnerVersion, wallProofDigest, devicesCount }) => {
      process.stdout.write(
        `thermite-runner v${runnerVersion || RUNNER_VERSION} ready (machineId=${machineId}, wallProof=${wallProofDigest.slice(0, 16)}, devices=${devicesCount})\n`,
      );
    },
  });
}

void main().catch((err) => {
  delete process.env.THERMITE_JOIN_TOKEN;
  const raw = err instanceof Error ? err.message : String(err);
  const msg = redactJoinToken(raw, initialJoinToken);
  process.stderr.write(`thermite-runner failed to start: ${msg}\n`);
  process.exit(1);
});
