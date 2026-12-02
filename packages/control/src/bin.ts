#!/usr/bin/env node
import { THERMITE_VERSION } from "@thermite/core";
import {
  bootControlRuntime,
  type ControlRuntimeHandle,
  initNatsAuthConfig,
  mintLocalJoinToken,
} from "./runtime.ts";

async function main(): Promise<void> {
  if (process.argv.includes("--init-nats-config")) {
    const res = await initNatsAuthConfig();
    process.stdout.write(
      `thermite-control v${THERMITE_VERSION} NATS auth config ready (usersConf=${res.usersConfigPath}, controlKey=${res.controlPubKey.slice(0, 12)}..., systemKey=${res.systemPubKey.slice(0, 12)}...)\n`,
    );
    return;
  }

  if (process.argv.includes("--mint-local-join-token")) {
    const res = await mintLocalJoinToken();
    process.stdout.write(`${res.token}\n`);
    return;
  }

  let runtime: ControlRuntimeHandle | null = null;
  let exiting = false;

  const shutdown = (sig: string) => {
    if (exiting) return;
    exiting = true;
    process.stdout.write(`thermite-control received ${sig}, shutting down...\n`);
    void (runtime ? runtime.close() : Promise.resolve())
      .then(() => process.exit(0))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`thermite-control shutdown error: ${msg}\n`);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  runtime = await bootControlRuntime({
    onLog: (msg) => process.stdout.write(`thermite-control: ${msg}\n`),
  });

  process.stdout.write(
    `thermite-control v${THERMITE_VERSION} listening on ${runtime.url} (wall=${runtime.wallId}, dataDir=${runtime.dataDir})\n`,
  );
}

void main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`thermite-control failed to start: ${msg}\n`);
  process.exit(1);
});
