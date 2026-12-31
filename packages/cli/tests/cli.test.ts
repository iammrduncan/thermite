import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { CORE_ACTIONS, cliCommandPath } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { createPluginHost } from "@thermite/core/plugin";
import {
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  type JoinOptions,
  type JoinResult,
  joinMachine,
  type RunnerDaemonOptions,
} from "@thermite/runner";
import {
  createControlServer,
  createGitSyncPlugin,
  createMatmulSampleBareRepo,
} from "../../control/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../control/tests/helpers/pg-test.ts";
import { parseJoinFlags } from "../src/ergonomic.ts";
import {
  buildGeneratedCommands,
  type CliIo,
  canonicalCliCommandPath,
  ERGONOMIC_CLI_COMMANDS,
  type ExecCommandInput,
  PACKAGE,
  redactAuth,
  runCli,
} from "../src/index.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: assert zero ANSI escape codes in CLI text output
const ANSI_RE = /\x1b\[/;

async function invokeCli(
  argv: readonly string[],
  io?: CliIo,
): Promise<{ code: number; stdout: string; stderr: string; json: unknown }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    ...io,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  let json: unknown;
  if (stdout.trim().startsWith("{") || stdout.trim().startsWith("[")) {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
  }
  return { code, stdout, stderr, json };
}

test("@thermite/cli resolves workspace @thermite/core version and covers all CORE_ACTIONS", async () => {
  assert.equal(PACKAGE.name, "@thermite/cli");
  assert.equal(PACKAGE.version, THERMITE_VERSION);

  const generated = buildGeneratedCommands();
  assert.equal(generated.length, CORE_ACTIONS.length);
  assert.ok(generated.length >= 45);
  const names = new Set(generated.map((c) => c.def.name));
  for (const def of CORE_ACTIONS) {
    assert.equal(names.has(def.name), true, `missing generated command for ${def.name}`);
    const canon = canonicalCliCommandPath(def);
    assert.equal(canon.includes("_"), false, `canonical CLI path must use hyphens: ${canon}`);
  }

  // Every generated command renders per-command --help cleanly with exit code 0.
  for (const cmd of generated) {
    const res = await invokeCli([...cmd.canonicalPath, "--help"]);
    assert.equal(res.code, 0, `--help failed for ${cmd.def.name}: ${res.stderr}`);
    assert.ok(res.stdout.includes(cmd.def.summary), `summary missing for ${cmd.def.name}`);
    assert.equal(ANSI_RE.test(res.stdout), false);
  }

  // HIGH-10: machines.undrain CLI parity dispatches POST /v1/machines/:machineId/undrain
  let undrainReq: { url: string; method: string; body: string } | null = null;
  const udRes = await invokeCli(
    ["machines", "undrain", "--machine-id", "m-9", "--reason", "maint_done", "--json"],
    {
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: async (input, init) => {
        undrainReq = {
          url: String(input),
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : "",
        };
        return new Response(JSON.stringify({ machineId: "m-9", status: "online" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );
  assert.equal(udRes.code, 0, `machines undrain failed: ${udRes.stderr}`);
  assert.deepEqual(udRes.json, { machineId: "m-9", status: "online" });
  assert.ok(undrainReq);
  assert.equal((undrainReq as { method: string }).method, "POST");
  assert.ok((undrainReq as { url: string }).url.endsWith("/v1/machines/m-9/undrain"));
});

test("CLI help, version, validation errors (exit 2), and secret redaction", async () => {
  const ver = await invokeCli(["--version"]);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), THERMITE_VERSION);

  const verShort = await invokeCli(["-v", "--json"]);
  assert.equal(verShort.code, 0);
  assert.deepEqual(verShort.json, { version: THERMITE_VERSION });

  const rootHelp = await invokeCli(["--help"]);
  assert.equal(rootHelp.code, 0);
  assert.ok(rootHelp.stdout.includes("Commands:"));
  assert.ok(rootHelp.stdout.includes("API resource groups"));
  assert.ok(rootHelp.stdout.includes("init"));
  assert.ok(rootHelp.stdout.includes("machine token"));
  assert.ok(rootHelp.stdout.includes("detect-devices"));
  assert.ok(rootHelp.stdout.includes("runner"));
  assert.ok(rootHelp.stdout.includes("campaigns"));
  assert.ok(rootHelp.stdout.includes("kb"));

  const grpHelp = await invokeCli(["runs", "--help"]);
  assert.equal(grpHelp.code, 0);
  assert.ok(grpHelp.stdout.includes("list") && grpHelp.stdout.includes("pause"));

  const cmdHelp = await invokeCli(["kb", "search", "-h"]);
  assert.equal(cmdHelp.code, 0);
  assert.ok(cmdHelp.stdout.includes("--query") && cmdHelp.stdout.includes("--include-transcripts"));

  const initHelp = await invokeCli(["init", "--help"]);
  assert.equal(initHelp.code, 0);
  assert.ok(
    initHelp.stdout.includes("--mode") &&
      initHelp.stdout.includes("hill_climb|goal|research") &&
      initHelp.stdout.includes("--template"),
  );

  const joinHelp = await invokeCli(["join", "--help"]);
  assert.equal(joinHelp.code, 0);
  assert.ok(joinHelp.stdout.includes("--wall") && joinHelp.stdout.includes("container|host"));
  assert.ok(joinHelp.stdout.includes("--devices"));

  const runnerHelp = await invokeCli(["runner", "--help"]);
  assert.equal(runnerHelp.code, 0);
  assert.ok(
    runnerHelp.stdout.includes("--config-dir") &&
      runnerHelp.stdout.includes("--work-dir") &&
      runnerHelp.stdout.includes("--wall") &&
      runnerHelp.stdout.includes("container|host") &&
      runnerHelp.stdout.includes("--heartbeat-ms"),
  );

  // Exit code 2 for validation / usage errors.
  assert.equal((await invokeCli(["unknown-cmd"])).code, 2);
  assert.equal((await invokeCli(["runs"])).code, 2);
  assert.equal((await invokeCli(["runs", "list", "--limit", "not-a-num"])).code, 2);
  assert.equal((await invokeCli(["runs", "list", "--unknown-flag"])).code, 2);
  assert.equal((await invokeCli(["runs", "get"])).code, 2);
  assert.equal((await invokeCli(["init", "--mode", "invalid_mode"])).code, 2);
  assert.equal((await invokeCli(["pull"])).code, 2);
  assert.equal((await invokeCli(["machine", "token"])).code, 2);
  assert.equal((await invokeCli(["join", "http://127.0.0.1:8800"])).code, 2);
  assert.equal(
    (await invokeCli(["join", "http://127.0.0.1:8800", "--token", "tok", "--wall", "bogus"])).code,
    2,
  );
  assert.equal(
    (
      await invokeCli(["join", "http://127.0.0.1:8800", "--token", "tok"], {
        env: { THERMITE_RUNNER_WALL: "bogus" },
      })
    ).code,
    2,
  );
  assert.equal((await invokeCli(["runner", "--wall", "bogus"])).code, 2);
  assert.equal((await invokeCli(["runner"], { env: { THERMITE_RUNNER_WALL: "bogus" } })).code, 2);
  assert.equal((await invokeCli(["runner", "--heartbeat-ms", "0"])).code, 2);
  assert.equal((await invokeCli(["runner", "--heartbeat-ms", "-10"])).code, 2);
  assert.equal(
    (await invokeCli(["runner"], { env: { THERMITE_RUNNER_HEARTBEAT_MS: "abc" } })).code,
    2,
  );
  assert.equal(
    (await invokeCli(["runner"], { env: { THERMITE_RUNNER_HEARTBEAT_MS: "0" } })).code,
    2,
  );
  assert.equal(
    (await invokeCli(["runner"], { env: { THERMITE_RUNNER_HEARTBEAT_MS: "12.5" } })).code,
    2,
  );
  assert.equal((await invokeCli(["runner", "--config-dir", ""])).code, 2);
  assert.equal((await invokeCli(["runner", "unexpected-arg"])).code, 2);
  assert.equal((await invokeCli(["restore", "--dry-run"])).code, 2);
  assert.equal(
    (await invokeCli(["runs", "update-config", "run_1", "--patch", "not-json"])).code,
    2,
  );

  // Auth token and embedded URL credentials are redacted if echoed back in an error message.
  const secretTok = "thm_tok_secret_never_print_me_12345";
  const leakRes = await invokeCli(["runs", "list"], {
    env: { THERMITE_URL: "http://127.0.0.1:8800", THERMITE_TOKEN: secretTok },
    fetch: async () => {
      throw new Error(`request failed with Authorization: Bearer ${secretTok}`);
    },
  });
  assert.equal(leakRes.code, 1);
  assert.equal(leakRes.stderr.includes(secretTok), false);
  assert.ok(leakRes.stderr.includes("[redacted]"));

  const urlCredLeak = await invokeCli(
    ["--url", "http://alice:topsecret@127.0.0.1:8800", "runs", "list"],
    {
      env: {},
      fetch: async (u) => {
        throw new Error(`connect ECONNREFUSED ${String(u)}`);
      },
    },
  );
  assert.equal(urlCredLeak.code, 1);
  assert.equal(urlCredLeak.stderr.includes("topsecret"), false);
  assert.equal(urlCredLeak.stderr.includes("alice:topsecret"), false);
  assert.ok(urlCredLeak.stderr.includes("http://[redacted]@127.0.0.1:8800"));

  assert.equal(
    redactAuth("https://example.com/@alice/repo ssh://git@github.com/o/r postgres://u:pw@db/x"),
    "https://example.com/@alice/repo ssh://git@github.com/o/r postgres://[redacted]@db/x",
  );
  assert.equal(redactAuth("http://:onlypass@host/v1"), "http://[redacted]@host/v1");
});

test("CLI regressions: pull --out copy hardening and @file escaping/whitespace handling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-reg-"));
  try {
    const secretFile = join(dir, "local-secret.txt");
    const validBundle = join(dir, "real.bundle");
    const symlinkBundle = join(dir, "link.bundle");
    await writeFile(secretFile, "TOP_SECRET_DATA", "utf8");
    await writeFile(validBundle, "BUNDLE_BYTES", "utf8");
    await symlink(secretFile, symlinkBundle);

    const mockPullFetch =
      (bundlePath: string): typeof fetch =>
      async () =>
        new Response(JSON.stringify({ bundlePath, commit: "abc123", bytes: 12 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

    // 1. Rejects non-.bundle path even from loopback Control.
    const outBadExt = join(dir, "stolen-1.bundle");
    const badExt = await invokeCli(["pull", "run_1", "--out", outBadExt], {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: mockPullFetch(secretFile),
    });
    assert.equal(badExt.code, 1);
    assert.match(badExt.stderr, /non-\.bundle/i);
    assert.equal(existsSync(outBadExt), false);

    // 2. Rejects symlink .bundle pointing to arbitrary file.
    const outSym = join(dir, "stolen-2.bundle");
    const symRes = await invokeCli(["pull", "run_1", "--out", outSym], {
      cwd: dir,
      env: { THERMITE_URL: "http://localhost:8800" },
      fetch: mockPullFetch(symlinkBundle),
    });
    assert.equal(symRes.code, 1);
    assert.match(symRes.stderr, /regular local file/i);
    assert.equal(existsSync(outSym), false);

    // 3. Rejects missing .bundle file instead of silently succeeding with exit 0.
    const outMissing = join(dir, "missing.bundle");
    const missRes = await invokeCli(["pull", "run_1", "--out", outMissing], {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: mockPullFetch(join(dir, "does-not-exist.bundle")),
    });
    assert.equal(missRes.code, 1);
    assert.equal(existsSync(outMissing), false);

    // 4. Rejects --out against non-loopback Control URL, while allowing legacy bundle pull with --since.
    const outRemote = join(dir, "remote.bundle");
    const remoteOut = await invokeCli(["pull", "run_1", "--out", outRemote], {
      cwd: dir,
      env: { THERMITE_URL: "https://control.example.com" },
      fetch: mockPullFetch(validBundle),
    });
    assert.equal(remoteOut.code, 1);
    assert.match(remoteOut.stderr, /non-loopback/i);
    assert.equal(existsSync(outRemote), false);

    const remoteSince = await invokeCli(["pull", "run_1", "--since", "abc123", "--json"], {
      cwd: dir,
      env: { THERMITE_URL: "https://control.example.com" },
      fetch: mockPullFetch("/srv/bundles/run_1.bundle"),
    });
    assert.equal(remoteSince.code, 0, remoteSince.stderr);

    // 5. Copies valid regular .bundle file on loopback ([::1]) cleanly.
    const outOk = join(dir, "ok.bundle");
    const okRes = await invokeCli(["pull", "run_1", "--out", outOk, "--json"], {
      cwd: dir,
      env: { THERMITE_URL: "http://[::1]:8800" },
      fetch: mockPullFetch(validBundle),
    });
    assert.equal(okRes.code, 0, okRes.stderr);
    assert.equal(await readFile(outOk, "utf8"), "BUNDLE_BYTES");

    // 6. @file escaping (\@) and whitespace strings ("@alice review") vs real @./path with space.
    const spacedFile = join(dir, "my note.txt");
    await writeFile(spacedFile, "FROM_SPACED_FILE", "utf8");
    const seenReasons: string[] = [];
    const capturePauseFetch: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reason?: string };
      seenReasons.push(body.reason ?? "");
      return new Response(JSON.stringify({ runId: "run_1", status: "paused" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const pauseIo: CliIo = {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: capturePauseFetch,
    };

    const rSpace = await invokeCli(
      ["runs", "pause", "run_1", "--reason", "@alice review"],
      pauseIo,
    );
    assert.equal(rSpace.code, 0, rSpace.stderr);
    const rEsc = await invokeCli(
      ["runs", "pause", "run_1", "--reason", "\\@local-secret.txt"],
      pauseIo,
    );
    assert.equal(rEsc.code, 0, rEsc.stderr);
    const rAtDot = await invokeCli(
      ["runs", "pause", "run_1", "--reason", "@./my note.txt"],
      pauseIo,
    );
    assert.equal(rAtDot.code, 0, rAtDot.stderr);
    const rAtAbs = await invokeCli(
      ["runs", "pause", "run_1", "--reason", `@${spacedFile}`],
      pauseIo,
    );
    assert.equal(rAtAbs.code, 0, rAtAbs.stderr);
    assert.deepEqual(seenReasons, [
      "@alice review",
      "@local-secret.txt",
      "FROM_SPACED_FILE",
      "FROM_SPACED_FILE",
    ]);

    // Unreadable @missing.txt (no whitespace) still exits 2.
    const rMissing = await invokeCli(
      ["runs", "pause", "run_1", "--reason", "@missing.txt"],
      pauseIo,
    );
    assert.equal(rMissing.code, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI compose lifecycle commands: up, down, logs, update, backup, restore (dry-run & exec)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-life-"));
  const recorded: ExecCommandInput[] = [];
  const io: CliIo = {
    cwd: dir,
    env: {},
    execCommand: async (cmd) => {
      recorded.push(cmd);
      if (cmd.args.includes("pg_dump")) {
        return { exitCode: 0, stdout: "-- sql dump\nSELECT 1;\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  };

  try {
    const up = await invokeCli(["up", "--dry-run", "--runtime", "podman", "--json"], io);
    assert.equal(up.code, 0);
    const upObj = up.json as { dryRun: boolean; file: string; composeFile: string; args: string[] };
    assert.equal(upObj.dryRun, true);
    assert.equal(upObj.file, "podman");
    assert.equal(upObj.composeFile, "deploy/compose.dev.yaml");
    assert.deepEqual(upObj.args.slice(-2), ["up", "-d"]);

    // Compose file precedence: --compose-file > THERMITE_COMPOSE_FILE > deploy/compose.yaml > deploy/compose.dev.yaml.
    await mkdir(join(dir, "deploy"), { recursive: true });
    await writeFile(join(dir, "deploy", "compose.yaml"), "services: {}\n", "utf8");
    const upProd = await invokeCli(["up", "--dry-run", "--json"], io);
    assert.equal(upProd.code, 0);
    assert.equal((upProd.json as { composeFile: string }).composeFile, "deploy/compose.yaml");

    const upEnv = await invokeCli(["up", "--dry-run", "--json"], {
      ...io,
      env: { THERMITE_COMPOSE_FILE: "env-compose.yaml" },
    });
    assert.equal(upEnv.code, 0);
    assert.equal((upEnv.json as { composeFile: string }).composeFile, "env-compose.yaml");

    const upFlagOverEnv = await invokeCli(
      ["up", "--compose-file", "flag-compose.yaml", "--dry-run", "--json"],
      { ...io, env: { THERMITE_COMPOSE_FILE: "env-compose.yaml" } },
    );
    assert.equal(upFlagOverEnv.code, 0);
    assert.equal((upFlagOverEnv.json as { composeFile: string }).composeFile, "flag-compose.yaml");

    const down = await invokeCli(["down", "--volumes", "--dry-run", "--json"], io);
    assert.equal(down.code, 0);
    assert.deepEqual((down.json as { args: string[] }).args.slice(-2), ["down", "-v"]);

    const logs = await invokeCli(
      ["logs", "control", "--follow", "--tail", "50", "--dry-run", "--json"],
      io,
    );
    assert.equal(logs.code, 0);
    assert.deepEqual((logs.json as { args: string[] }).args.slice(-5), [
      "logs",
      "-f",
      "--tail",
      "50",
      "control",
    ]);

    const upd = await invokeCli(
      ["update", "--compose-file", "custom.yaml", "--dry-run", "--json"],
      io,
    );
    assert.equal(upd.code, 0);
    assert.deepEqual((upd.json as { args: string[] }).args, [
      "compose",
      "-f",
      "custom.yaml",
      "up",
      "-d",
      "--pull",
      "always",
    ]);

    const bDry = await invokeCli(["backup", "--out", "db.sql", "--dry-run", "--json"], io);
    assert.equal(bDry.code, 0);
    assert.ok((bDry.json as { command: string }).command.includes("pg_dump"));

    const rDry = await invokeCli(["restore", "--in", "db.sql", "--dry-run", "--json"], io);
    assert.equal(rDry.code, 0);
    assert.ok((rDry.json as { command: string }).command.includes("psql"));
    assert.equal(recorded.length, 0);

    // Real execution through injected execCommand: backup writes SQL file, restore feeds it via stdin.
    const bExec = await invokeCli(["backup", "--out", "snap.sql", "--json"], io);
    assert.equal(bExec.code, 0);
    const dumpPath = join(dir, "snap.sql");
    assert.equal(await readFile(dumpPath, "utf8"), "-- sql dump\nSELECT 1;\n");

    const rExec = await invokeCli(["restore", "--in", "snap.sql", "--json"], io);
    assert.equal(rExec.code, 0);
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1]?.input, "-- sql dump\nSELECT 1;\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI runner subcommand: configDir precedence, flags, JSON output, and clean shutdown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-runner-"));
  try {
    const calls: RunnerDaemonOptions[] = [];
    let stops = 0;

    const makeMockBoot = (): NonNullable<CliIo["bootRunnerDaemon"]> => async (opts) => {
      calls.push(opts);
      opts.onReady?.({
        machineId: "m_test1",
        bootId: "boot_test1",
        wallProofDigest: "sha256_proof",
        devicesCount: 2,
        runnerVersion: "1.0.0-alpha.0",
      });
      return {
        machineId: "m_test1",
        bootId: "boot_test1",
        wallProofDigest: "sha256_proof",
        runnerVersion: "1.0.0-alpha.0",
        async stop() {
          stops += 1;
        },
      };
    };

    // 1. Default configDir resolves to ~/.config/thermite/runner when no flag/env is set.
    const rDef = await invokeCli(["runner", "--json"], {
      cwd: dir,
      env: {},
      signal: AbortSignal.abort(),
      bootRunnerDaemon: makeMockBoot(),
    });
    assert.equal(rDef.code, 0, rDef.stderr);
    assert.equal(calls.at(-1)?.configDir, join(homedir(), ".config", "thermite", "runner"));
    assert.equal(stops, 1);

    // 2. THERMITE_RUNNER_DIR fallback -> THERMITE_RUNNER_CONFIG_DIR precedence -> --config-dir precedence.
    const legacyDir = join(dir, "legacy-cfg");
    const envCfgDir = join(dir, "env-cfg");
    const flagCfgDir = join(dir, "flag-cfg");

    const rLegacy = await invokeCli(["runner", "--json"], {
      cwd: dir,
      env: { THERMITE_RUNNER_DIR: legacyDir },
      signal: AbortSignal.abort(),
      bootRunnerDaemon: makeMockBoot(),
    });
    assert.equal(rLegacy.code, 0, rLegacy.stderr);
    assert.equal(calls.at(-1)?.configDir, legacyDir);

    const rEnvCfg = await invokeCli(["runner", "--json"], {
      cwd: dir,
      env: { THERMITE_RUNNER_CONFIG_DIR: envCfgDir, THERMITE_RUNNER_DIR: legacyDir },
      signal: AbortSignal.abort(),
      bootRunnerDaemon: makeMockBoot(),
    });
    assert.equal(rEnvCfg.code, 0, rEnvCfg.stderr);
    assert.equal(calls.at(-1)?.configDir, envCfgDir);

    // 3. Live wait until AbortController abort + async stop() + full flags + pure JSON output.
    const ac = new AbortController();
    const liveSigintBefore = process.listenerCount("SIGINT");
    const liveSigtermBefore = process.listenerCount("SIGTERM");
    let stopResolved = false;
    let bootCompleted = false;
    const workDir = join(dir, "work-root");
    const runPromise = invokeCli(
      [
        "runner",
        "--config-dir",
        flagCfgDir,
        "--work-dir",
        workDir,
        "--wall",
        "host",
        "--heartbeat-ms",
        "2500",
        "--json",
      ],
      {
        cwd: dir,
        env: { THERMITE_RUNNER_CONFIG_DIR: envCfgDir },
        signal: ac.signal,
        bootRunnerDaemon: async (opts) => {
          calls.push(opts);
          opts.onReady?.({
            machineId: "m_live",
            bootId: "boot_live",
            wallProofDigest: "digest_live",
            devicesCount: 3,
            runnerVersion: "1.0.0-alpha.0",
          });
          bootCompleted = true;
          return {
            machineId: "m_live",
            bootId: "boot_live",
            wallProofDigest: "digest_live",
            runnerVersion: "1.0.0-alpha.0",
            async stop() {
              await new Promise((r) => setTimeout(r, 10));
              stops += 1;
              stopResolved = true;
            },
          };
        },
      },
    );

    // Verify daemon stays running and holds SIGINT/SIGTERM hooks until signal aborts.
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(bootCompleted, true);
    assert.equal(stopResolved, false);
    assert.equal(process.listenerCount("SIGINT"), liveSigintBefore + 1);
    assert.equal(process.listenerCount("SIGTERM"), liveSigtermBefore + 1);
    ac.abort();

    const rLive = await runPromise;
    assert.equal(rLive.code, 0, rLive.stderr);
    assert.equal(stopResolved, true);
    assert.equal(process.listenerCount("SIGINT"), liveSigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), liveSigtermBefore);
    const liveCall = calls.at(-1);
    assert.equal(liveCall?.configDir, flagCfgDir);
    assert.equal(liveCall?.workRoot, workDir);
    assert.equal(liveCall?.wallMode, "host");
    assert.equal(liveCall?.heartbeatIntervalMs, 2500);
    assert.equal(liveCall?.signal?.aborted, true);
    assert.deepEqual(rLive.json, {
      machineId: "m_live",
      wallProofDigest: "digest_live",
      configDir: flagCfgDir,
      workRoot: workDir,
      wallMode: "host",
      heartbeatIntervalMs: 2500,
      devicesCount: 3,
      stopped: true,
    });

    // 4. Plain-text output emits ASCII ready line without ANSI codes.
    const rText = await invokeCli(["runner", "--config-dir", flagCfgDir], {
      cwd: dir,
      env: {},
      signal: AbortSignal.abort(),
      bootRunnerDaemon: makeMockBoot(),
    });
    assert.equal(rText.code, 0, rText.stderr);
    assert.ok(rText.stdout.includes("thermite runner ready: machineId=m_test1"));
    assert.equal(ANSI_RE.test(rText.stdout), false);

    // 5. Boot failure exits 1 and cleans up process signal listeners cleanly.
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const rFail = await invokeCli(["runner", "--config-dir", flagCfgDir], {
      cwd: dir,
      env: {},
      bootRunnerDaemon: async () => {
        throw new Error("missing runner.json");
      },
    });
    assert.equal(rFail.code, 1);
    assert.match(rFail.stderr, /missing runner\.json/);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);

    // 6. Default (unmocked) bootRunnerDaemon from @thermite/runner fails closed on missing config.
    const rUnmocked = await invokeCli(["runner", "--config-dir", join(dir, "missing-cfg")], {
      cwd: dir,
      env: {},
    });
    assert.equal(rUnmocked.code, 1);
    assert.match(rUnmocked.stderr, /runner\.json/i);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);

    // 7. Runner env fallbacks: THERMITE_RUNNER_WALL, THERMITE_RUNNER_WORK_DIR, THERMITE_RUNNER_HEARTBEAT_MS.
    const rEnvFallbacks = await invokeCli(["runner", "--json"], {
      cwd: dir,
      env: {
        THERMITE_RUNNER_CONFIG_DIR: envCfgDir,
        THERMITE_RUNNER_WALL: "host",
        THERMITE_RUNNER_WORK_DIR: "rel-work",
        THERMITE_RUNNER_HEARTBEAT_MS: "3500",
      },
      signal: AbortSignal.abort(),
      bootRunnerDaemon: makeMockBoot(),
    });
    assert.equal(rEnvFallbacks.code, 0, rEnvFallbacks.stderr);
    const envFbCall = calls.at(-1);
    assert.equal(envFbCall?.configDir, envCfgDir);
    assert.equal(envFbCall?.wallMode, "host");
    assert.equal(envFbCall?.workRoot, join(dir, "rel-work"));
    assert.equal(envFbCall?.heartbeatIntervalMs, 3500);

    // CLI flags override runner env vars cleanly.
    const rFlagOverrides = await invokeCli(
      [
        "runner",
        "--wall",
        "container",
        "--work-dir",
        "cli-work",
        "--heartbeat-ms",
        "1500",
        "--json",
      ],
      {
        cwd: dir,
        env: {
          THERMITE_RUNNER_WALL: "host",
          THERMITE_RUNNER_WORK_DIR: "rel-work",
          THERMITE_RUNNER_HEARTBEAT_MS: "3500",
        },
        signal: AbortSignal.abort(),
        bootRunnerDaemon: makeMockBoot(),
      },
    );
    assert.equal(rFlagOverrides.code, 0, rFlagOverrides.stderr);
    const flagOvCall = calls.at(-1);
    assert.equal(flagOvCall?.wallMode, "container");
    assert.equal(flagOvCall?.workRoot, join(dir, "cli-work"));
    assert.equal(flagOvCall?.heartbeatIntervalMs, 1500);

    // 8. thermite join --wall and THERMITE_RUNNER_WALL forwarding into joinMachine.
    const joinCalls: JoinOptions[] = [];
    const mockJoin = async (opts: JoinOptions): Promise<JoinResult> => {
      joinCalls.push(opts);
      const wallPlugin = opts.wallMode === "host" ? "wall-host" : "wall-container";
      return {
        machineId: "m_join1",
        publicKey: "UDUMMY",
        nkeyPath: join(opts.configDir, "runner.nk"),
        configPath: join(opts.configDir, "runner.json"),
        config: {
          machineId: "m_join1",
          controlUrl: opts.controlUrl,
          natsUrl: "nats://127.0.0.1:4222",
          wallPlugin,
          wallVersion: "1.0.0",
        },
        devices: [],
        wallProof: {
          passed: true,
          proofDigest: "digest_join",
          detail: "ok",
          report: {
            wallId: wallPlugin,
            boundary: opts.wallMode === "host" ? "app" : "container",
            ok: true,
            probes: {},
            skipped: [],
          },
        },
      };
    };

    const jDefault = await invokeCli(
      ["join", "http://127.0.0.1:8800", "--token", "thm_join_1", "--skip-service", "--json"],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jDefault.code, 0, jDefault.stderr);
    assert.equal(Object.hasOwn(joinCalls.at(-1) ?? {}, "wallMode"), false);

    const jEnvWall = await invokeCli(
      ["join", "http://127.0.0.1:8800", "--token", "thm_join_2", "--skip-service", "--json"],
      { cwd: dir, env: { THERMITE_RUNNER_WALL: "host" }, joinMachine: mockJoin },
    );
    assert.equal(jEnvWall.code, 0, jEnvWall.stderr);
    assert.equal(joinCalls.at(-1)?.wallMode, "host");

    const jFlagWall = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_join_3",
        "--wall",
        "container",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: { THERMITE_RUNNER_WALL: "host" }, joinMachine: mockJoin },
    );
    assert.equal(jFlagWall.code, 0, jFlagWall.stderr);
    assert.equal(joinCalls.at(-1)?.wallMode, "container");

    const jFlagHost = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_join_4",
        "--wall",
        "host",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jFlagHost.code, 0, jFlagHost.stderr);
    assert.equal(joinCalls.at(-1)?.wallMode, "host");
    assert.equal(Object.hasOwn(joinCalls.at(-1) ?? {}, "allowedDevices"), false);

    // 8b. thermite join --devices forwarding (unconstrained when omitted/empty, constrained when provided, exit 2 on invalid id).
    const jDevices = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_join_devs_1",
        "--devices",
        "cpu-0,cuda-1",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jDevices.code, 0, jDevices.stderr);
    assert.deepEqual(joinCalls.at(-1)?.allowedDevices, ["cpu-0", "cuda-1"]);

    const jDevicesEmpty = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_join_devs_empty",
        "--devices",
        "",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jDevicesEmpty.code, 0, jDevicesEmpty.stderr);
    assert.equal(Object.hasOwn(joinCalls.at(-1) ?? {}, "allowedDevices"), false);

    const jDevicesBad = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_join_devs_bad",
        "--devices",
        "cpu-0;rm -rf /",
        "--skip-service",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jDevicesBad.code, 2);
    assert.match(jDevicesBad.stderr, /Invalid device id/i);

    // 9. thermite join falls back to THERMITE_JOIN_TOKEN env when --token is omitted,
    //    CLI --token overrides env, blank env fails usage, and errors redact THERMITE_JOIN_TOKEN.
    const jEnvToken = await invokeCli(
      ["join", "http://127.0.0.1:8800", "--skip-service", "--json"],
      {
        cwd: dir,
        env: { THERMITE_JOIN_TOKEN: "thm_env_join_secret_99" },
        joinMachine: mockJoin,
      },
    );
    assert.equal(jEnvToken.code, 0, jEnvToken.stderr);
    assert.equal(joinCalls.at(-1)?.token, "thm_env_join_secret_99");

    const jCliOverEnv = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_cli_override_77",
        "--skip-service",
        "--json",
      ],
      {
        cwd: dir,
        env: { THERMITE_JOIN_TOKEN: "thm_env_join_secret_99" },
        joinMachine: mockJoin,
      },
    );
    assert.equal(jCliOverEnv.code, 0, jCliOverEnv.stderr);
    assert.equal(joinCalls.at(-1)?.token, "thm_cli_override_77");

    const jBlankEnv = await invokeCli(["join", "http://127.0.0.1:8800", "--skip-service"], {
      cwd: dir,
      env: { THERMITE_JOIN_TOKEN: "   " },
      joinMachine: mockJoin,
    });
    assert.equal(jBlankEnv.code, 2);

    const jEnvErr = await invokeCli(["join", "http://127.0.0.1:8800", "--skip-service"], {
      cwd: dir,
      env: { THERMITE_JOIN_TOKEN: "thm_env_leak_guard_88" },
      joinMachine: async () => {
        throw new Error("join failed for thm_env_leak_guard_88");
      },
    });
    assert.equal(jEnvErr.code, 1);
    assert.equal(jEnvErr.stderr.includes("thm_env_leak_guard_88"), false);
    assert.ok(jEnvErr.stderr.includes("[redacted]"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI real-server E2E workflow: init -> run -> status -> pause/resume -> token -> kb -> tokens -> close -> pull -> join/leave", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-e2e-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const reposDir = join(dir, "repos");
  const bundlesDir = join(dir, "bundles");
  const sampleRepo = await createMatmulSampleBareRepo(reposDir, "cli-demo");

  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(name, input, {
        principalId: "plugin:git-sync",
        grant,
        nowMs: Date.now(),
      });
    },
    registerPluginActions: (p, b) => doorRef?.registerPluginActions(p, b),
    unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  });

  const ctl = await createControlServer({
    sql,
    bus,
    pluginHost,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    natsUrl: "nats://127.0.0.1:4222",
    noAuthLoopback: false,
  });
  doorRef = ctl.door;

  const gitSync = createGitSyncPlugin({
    getRun: (id) => ctl.record.getState().runs[id],
    getAttempt: (id) => ctl.record.getState().attempts[id],
    getBareRepoPath: () => sampleRepo.bareRepoPath,
    bundlesDir,
    dispatchEvent: (ev) => ctl.record.dispatch(ev),
  });
  await pluginHost.load({ manifest: gitSync.manifest, setup: gitSync.setup });

  try {
    // Bootstrap owner + mint owner token for CLI.
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerTok = await createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie },
    }).call("tokens.create", {
      label: "cli-owner",
      principalKind: "owner_session",
      profile: "owner",
    });

    const baseIo: CliIo = {
      cwd: dir,
      env: { THERMITE_URL: ctl.url, THERMITE_TOKEN: ownerTok.token },
      joinMachine: (opts) =>
        joinMachine({
          ...opts,
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins(),
        }),
    };

    // 1. thermite init (all modes + no-overwrite guard + --force)
    const yamlPath = join(dir, "thermite.yaml");
    const initRes = await invokeCli(
      ["init", "--mode", "hill_climb", "--name", "cli-demo", "--out", yamlPath, "--json"],
      baseIo,
    );
    assert.equal(initRes.code, 0, initRes.stderr);
    assert.equal((initRes.json as { name: string; mode: string }).name, "cli-demo");
    assert.equal((initRes.json as { mode: string }).mode, "hill_climb");
    assert.equal((await invokeCli(["init", "--out", yamlPath], baseIo)).code, 1);
    assert.equal(
      (
        await invokeCli(
          ["init", "--mode", "goal", "--out", join(dir, "goal.yaml"), "--json"],
          baseIo,
        )
      ).code,
      0,
    );
    assert.equal(
      (
        await invokeCli(
          ["init", "--mode", "research", "--out", join(dir, "research.yaml"), "--json"],
          baseIo,
        )
      ).code,
      0,
    );

    // Verify @filepath loading on generated campaigns.validate for all 3 generated templates.
    for (const f of ["thermite.yaml", "goal.yaml", "research.yaml"]) {
      const val = await invokeCli(["campaigns", "validate", "--yaml", `@${f}`, "--json"], baseIo);
      assert.equal(val.code, 0, val.stderr);
      assert.equal((val.json as { valid: boolean; errors: string[] }).valid, true);
    }

    // 2. thermite run --dry-run --json
    const dryRes = await invokeCli(["run", yamlPath, "--dry-run", "--json"], baseIo);
    assert.equal(dryRes.code, 0, dryRes.stderr);
    const dryObj = dryRes.json as { valid: boolean; mode: string; planSummary: string };
    assert.equal(dryObj.valid, true);
    assert.equal(dryObj.mode, "hill_climb");
    assert.ok(dryObj.planSummary.includes("hill_climb"));

    // 3. thermite run (creates campaign + starts live run)
    const runRes = await invokeCli(["run", yamlPath, "--json"], baseIo);
    assert.equal(runRes.code, 0, runRes.stderr);
    const created = runRes.json as {
      campaign: { campaignId: string; name: string };
      run: { runId: string; status: string };
    };
    assert.equal(created.campaign.name, "cli-demo");
    assert.equal(created.run.status, "running");
    const runId = created.run.runId;

    // 4. thermite status (JSON and human ASCII text without token leakage)
    const stJson = await invokeCli(["status", "--json"], baseIo);
    assert.equal(stJson.code, 0, stJson.stderr);
    const st = stJson.json as { health: { ok: boolean }; runs: Array<{ runId: string }> };
    assert.equal(st.health.ok, true);
    assert.ok(st.runs.some((r) => r.runId === runId));

    const stText = await invokeCli(["status"], baseIo);
    assert.equal(stText.code, 0);
    assert.ok(stText.stdout.includes(runId));
    assert.ok(stText.stdout.includes("PROGRESSSUMMARY"));
    assert.equal(ANSI_RE.test(stText.stdout), false);
    assert.equal(stText.stdout.includes(ownerTok.token), false);

    // 5. runs get (positional ID), pause, resume, update-config (--patch JSON)
    const getRes = await invokeCli(["runs", "get", runId, "--json"], baseIo);
    assert.equal(getRes.code, 0, getRes.stderr);
    assert.equal((getRes.json as { runId: string; live: boolean }).live, true);

    const pauseRes = await invokeCli(
      ["runs", "pause", runId, "--reason", "check", "--json"],
      baseIo,
    );
    assert.equal(pauseRes.code, 0, pauseRes.stderr);
    assert.equal((pauseRes.json as { status: string }).status, "paused");

    const resumeRes = await invokeCli(["runs", "resume", runId, "--json"], baseIo);
    assert.equal(resumeRes.code, 0, resumeRes.stderr);
    assert.equal((resumeRes.json as { status: string }).status, "running");

    const patchRes = await invokeCli(
      ["runs", "update-config", runId, "--patch", '{"live":false}', "--json"],
      baseIo,
    );
    assert.equal(patchRes.code, 0, patchRes.stderr);
    assert.equal((patchRes.json as { config: { live: boolean } }).config.live, false);

    // 6. thermite machine token --label gpu-box --ttl 600 --json (+ generated alias machines token-create)
    const mtRes = await invokeCli(
      ["machine", "token", "--label", "gpu-box", "--ttl", "600", "--json"],
      baseIo,
    );
    assert.equal(mtRes.code, 0, mtRes.stderr);
    const mt = mtRes.json as { token: string; expiresAt: string; joinCommand: string };
    assert.ok(mt.token.startsWith("thm_join_"));
    assert.equal(mt.joinCommand, `thermite join ${ctl.url} --token ${mt.token}`);

    const mtGen = await invokeCli(
      ["machines", "token-create", "--label", "alt-box", "--ttlSeconds", "300", "--json"],
      baseIo,
    );
    assert.equal(mtGen.code, 0, mtGen.stderr);
    assert.ok((mtGen.json as { token: string }).token.startsWith("thm_join_"));

    // 7. KB: collection-create, item-write (finding + transcript), search (transcript exclusion toggle!)
    const colRes = await invokeCli(
      ["kb", "collection-create", "--name", "cli-notes", "--kind", "shared", "--json"],
      baseIo,
    );
    assert.equal(colRes.code, 0, colRes.stderr);
    const colId = (colRes.json as { collectionId: string }).collectionId;

    const wFind = await invokeCli(
      [
        "kb",
        "item-write",
        colId,
        "--title",
        "Cache tiling win",
        "--content",
        "Blocking inner loop with AVX2 improves matmul throughput",
        "--kind",
        "finding",
        "--tags",
        "simd,avx2",
        "--json",
      ],
      baseIo,
    );
    assert.equal(wFind.code, 0, wFind.stderr);

    const wTrans = await invokeCli(
      [
        "kb",
        "item-write",
        colId,
        "--title",
        "Session log",
        "--content",
        "Compaction transcript mentioning zyxwvut_transcript_only_needle",
        "--kind",
        "transcript",
        "--json",
      ],
      baseIo,
    );
    assert.equal(wTrans.code, 0, wTrans.stderr);

    const searchDefault = await invokeCli(
      ["kb", "search", "--query", "zyxwvut_transcript_only_needle", "--json"],
      baseIo,
    );
    assert.equal(searchDefault.code, 0, searchDefault.stderr);
    assert.equal((searchDefault.json as { hits: unknown[] }).hits.length, 0);

    const searchWithTx = await invokeCli(
      [
        "kb",
        "search",
        "--query",
        "zyxwvut_transcript_only_needle",
        "--include-transcripts",
        "--json",
      ],
      baseIo,
    );
    assert.equal(searchWithTx.code, 0, searchWithTx.stderr);
    assert.equal((searchWithTx.json as { hits: Array<{ kind: string }> }).hits.length, 1);
    assert.equal(
      (searchWithTx.json as { hits: Array<{ kind: string }> }).hits[0]?.kind,
      "transcript",
    );

    // Verify --snake_case flag style also works identically on kb search.
    const searchSnake = await invokeCli(
      [
        "kb",
        "search",
        "--query",
        "zyxwvut_transcript_only_needle",
        "--include_transcripts",
        "--json",
      ],
      baseIo,
    );
    assert.equal(searchSnake.code, 0, searchSnake.stderr);
    assert.equal((searchSnake.json as { hits: Array<{ kind: string }> }).hits.length, 1);

    // Verify --camelCase + integer coercion on runs list.
    const listRuns = await invokeCli(
      ["runs", "list", "--campaignId", created.campaign.campaignId, "--limit", "5", "--json"],
      baseIo,
    );
    assert.equal(listRuns.code, 0, listRuns.stderr);
    assert.equal((listRuns.json as { runs: unknown[] }).runs.length, 1);

    const searchFind = await invokeCli(
      ["kb", "search", "--query", "AVX2", "--no-include-transcripts", "--json"],
      baseIo,
    );
    assert.equal(searchFind.code, 0, searchFind.stderr);
    assert.equal((searchFind.json as { hits: Array<{ kind: string }> }).hits.length, 1);

    // 8. Policy tokens: create -> list -> revoke (positional grantId)
    const tokCreate = await invokeCli(
      [
        "tokens",
        "create",
        "--label",
        "ci-bot",
        "--principal-kind",
        "operator_token",
        "--profile",
        "viewer",
        "--json",
      ],
      baseIo,
    );
    assert.equal(tokCreate.code, 0, tokCreate.stderr);
    const grantId = (tokCreate.json as { grant: { id: string } }).grant.id;

    const tokList = await invokeCli(["tokens", "list", "--json"], baseIo);
    assert.equal(tokList.code, 0, tokList.stderr);
    assert.ok(
      (tokList.json as { grants: Array<{ id: string }> }).grants.some((g) => g.id === grantId),
    );

    const tokRev = await invokeCli(["tokens", "revoke", grantId, "--json"], baseIo);
    assert.equal(tokRev.code, 0, tokRev.stderr);
    assert.equal((tokRev.json as { revoked: boolean }).revoked, true);

    // 9. runs close (positional runId)
    const closeRes = await invokeCli(["runs", "close", runId, "--json"], baseIo);
    assert.equal(closeRes.code, 0, closeRes.stderr);
    assert.equal((closeRes.json as { status: string }).status, "closed");

    // 10. thermite pull <runId> (real git-sync bundle creation + local --out copy!)
    const copiedBundle = join(dir, "out", "run.bundle");
    const pullRes = await invokeCli(["pull", runId, "--out", copiedBundle, "--json"], baseIo);
    assert.equal(pullRes.code, 0, pullRes.stderr);
    const pulled = pullRes.json as {
      bundlePath: string;
      commit: string;
      incremental: boolean;
      bytes: number;
      copiedTo: string;
    };
    assert.equal(pulled.commit, sampleRepo.initialCommit);
    assert.ok(pulled.bytes > 0);
    assert.equal(pulled.copiedTo, copiedBundle);
    assert.equal(existsSync(copiedBundle), true);

    // 11. thermite join (real enrollment via joinMachine!) -> thermite leave --retire
    const runnerDir = join(dir, "runner-cfg");
    const joinRes = await invokeCli(
      [
        "join",
        ctl.url,
        "--token",
        mt.token,
        "--name",
        "gpu-box",
        "--config-dir",
        runnerDir,
        "--skip-service",
        "--json",
      ],
      baseIo,
    );
    assert.equal(joinRes.code, 0, joinRes.stderr);
    const joined = joinRes.json as {
      machineId: string;
      configPath: string;
      nkeyPath: string;
      wallProof: { passed: boolean; proofDigest: string };
    };
    assert.ok(joined.machineId.startsWith("m_"));
    assert.equal(joined.wallProof.passed, true);
    assert.ok(joined.wallProof.proofDigest.length > 0);
    assert.equal(existsSync(joined.configPath), true);
    assert.equal(existsSync(joined.nkeyPath), true);

    const leaveRes = await invokeCli(
      ["leave", "--config-dir", runnerDir, "--retire", "--json"],
      baseIo,
    );
    assert.equal(leaveRes.code, 0, leaveRes.stderr);
    const left = leaveRes.json as { machineId: string; retired: boolean; removed: string[] };
    assert.equal(left.machineId, joined.machineId);
    assert.equal(left.retired, true);
    assert.equal(left.removed.length, 2);
    assert.equal(existsSync(joined.configPath), false);
    assert.equal(existsSync(joined.nkeyPath), false);

    const machGet = await invokeCli(["machines", "get", joined.machineId, "--json"], baseIo);
    assert.equal(machGet.code, 0, machGet.stderr);
    assert.equal((machGet.json as { status: string }).status, "retired");

    // 11b. Real unmocked joinMachine with --wall host (no wall override needed).
    const hostRunnerDir = join(dir, "host-runner-cfg");
    const hostJoinRes = await invokeCli(
      [
        "join",
        ctl.url,
        "--token",
        (mtGen.json as { token: string }).token,
        "--name",
        "mac-box",
        "--wall",
        "host",
        "--config-dir",
        hostRunnerDir,
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: { THERMITE_URL: ctl.url, THERMITE_TOKEN: ownerTok.token } },
    );
    assert.equal(hostJoinRes.code, 0, hostJoinRes.stderr);
    const hostJoined = hostJoinRes.json as { machineId: string; configPath: string };
    const hostCfg = JSON.parse(await readFile(hostJoined.configPath, "utf8")) as {
      wallPlugin: string;
    };
    assert.equal(hostCfg.wallPlugin, "wall-host");
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI detect-devices prints pure JSON with --json and concise ASCII summary without --json", async () => {
  const realJson = await invokeCli(["detect-devices", "--json"]);
  assert.equal(realJson.code, 0, realJson.stderr);
  const hw = realJson.json as {
    hostname: string;
    platform: string;
    arch: string;
    detectedAt: string;
    wallMode: string;
    containerEngine: "docker" | "podman" | null;
    devices: Array<{ id: string; kind: string; name: string }>;
  };
  assert.ok(hw && typeof hw.hostname === "string" && hw.hostname.length > 0);
  assert.equal(hw.platform, process.platform);
  assert.equal(hw.arch, process.arch);
  assert.ok(
    hw.containerEngine === null ||
      hw.containerEngine === "docker" ||
      hw.containerEngine === "podman",
  );
  assert.equal(
    hw.wallMode,
    process.platform === "linux" && hw.containerEngine !== null ? "container" : "host",
  );
  assert.ok(!Number.isNaN(Date.parse(hw.detectedAt)));
  assert.ok(hw.devices.some((d) => d.id === "cpu-0" && d.kind === "cpu"));

  const mockedText = await invokeCli(["detect-devices"], {
    detectHostHardware: async () => ({
      hostname: "lab-gpu-box",
      platform: "linux",
      arch: "x64",
      detectedAt: "2026-12-02T00:00:00.000Z",
      wallMode: "host",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "EPYC 9654 (16 cores)",
          memoryBytes: 64 * 1024 ** 3,
          capabilities: ["cpu", "x64"],
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "NVIDIA RTX 4090",
          memoryBytes: 24 * 1024 ** 3,
          capabilities: ["cuda", "gpu"],
        },
      ],
    }),
  });
  assert.equal(mockedText.code, 0, mockedText.stderr);
  assert.equal(ANSI_RE.test(mockedText.stdout), false);
  assert.ok(mockedText.stdout.includes("lab-gpu-box"));
  assert.ok(mockedText.stdout.includes("host"));
  assert.ok(mockedText.stdout.includes("cpu-0"));
  assert.ok(mockedText.stdout.includes("cuda-0"));
  assert.ok(mockedText.stdout.includes("NVIDIA RTX 4090"));
  assert.ok(mockedText.stdout.includes("64 GiB"));
});

test("CLI model selection: thermite run --provider/--model/--effort and generated providers/update-config commands", async () => {
  const runHelp = await invokeCli(["run", "--help"]);
  assert.equal(runHelp.code, 0, runHelp.stderr);
  assert.ok(runHelp.stdout.includes("--provider"));
  assert.ok(runHelp.stdout.includes("--model"));
  assert.ok(runHelp.stdout.includes("--effort"));
  assert.ok(runHelp.stdout.includes("default|off|low|medium|high|xhigh"));

  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-models-"));
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: true,
  });
  try {
    const yamlPath = join(dir, "thermite.yaml");
    await writeFile(yamlPath, "name: model-cli\nmode: hill_climb\nrun: ./bench\n", "utf8");
    const io: CliIo = { cwd: dir, env: { THERMITE_URL: ctl.url } };

    // Validation errors exit 2
    assert.equal((await invokeCli(["run", yamlPath, "--effort", "turbo"], io)).code, 2);
    assert.equal((await invokeCli(["run", yamlPath, "--provider", "  "], io)).code, 2);
    assert.equal((await invokeCli(["run", yamlPath, "--model", ""], io)).code, 2);

    // Connect a provider (typed catalog or static) and exercise generated CLI commands + thermite run flags
    assert.ok(ctl.providerStore);
    await ctl.providerStore.connectProvider({
      id: "prv_ant",
      kind: "anthropic",
      name: "Anthropic CLI",
      apiKey: "ant-cli-secret-1234",
    });

    const pList = await invokeCli(["providers", "list", "--json"], io);
    assert.equal(pList.code, 0, pList.stderr);
    const listed = pList.json as { providers: Array<{ id: string; isDefault: boolean }> };
    assert.equal(listed.providers[0]?.id, "prv_ant");
    assert.equal(listed.providers[0]?.isDefault, true);
    assert.equal(pList.stdout.includes("ant-cli-secret-1234"), false);

    const pUpd = await invokeCli(
      [
        "providers",
        "update",
        "prv_ant",
        "--default-model",
        "claude-sonnet-4-5",
        "--default-effort",
        "medium",
        "--set-as-workspace-default",
        "--json",
      ],
      io,
    );
    assert.equal(pUpd.code, 0, pUpd.stderr);
    assert.equal(
      (pUpd.json as { provider: { defaultModel: string } }).provider.defaultModel,
      "claude-sonnet-4-5",
    );

    const runRes = await invokeCli(
      [
        "run",
        yamlPath,
        "--provider",
        "prv_ant",
        "--model",
        "claude-opus-4-1",
        "--effort",
        "high",
        "--json",
      ],
      io,
    );
    assert.equal(runRes.code, 0, runRes.stderr);
    const runId = (runRes.json as { run: { runId: string } }).run.runId;

    const getRes = await invokeCli(["runs", "get", runId, "--json"], io);
    assert.equal(getRes.code, 0, getRes.stderr);
    const runObj = getRes.json as {
      models?: { default?: { providerId?: string; modelId?: string; effort?: string } };
    };
    assert.deepEqual(runObj.models?.default, {
      providerId: "prv_ant",
      providerKind: "anthropic",
      modelId: "claude-opus-4-1",
      effort: "high",
    });

    const swRes = await invokeCli(
      [
        "runs",
        "update-config",
        runId,
        "--patch",
        '{"models":{"default":{"modelId":"claude-sonnet-4-5","effort":"low"}}}',
        "--apply-mode",
        "apply_now",
        "--json",
      ],
      io,
    );
    assert.equal(swRes.code, 0, swRes.stderr);
    const swCfg = (
      swRes.json as { config: { models?: { default?: { modelId?: string; effort?: string } } } }
    ).config;
    assert.equal(swCfg.models?.default?.modelId, "claude-sonnet-4-5");
    assert.equal(swCfg.models?.default?.effort, "low");
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI dynamic plugin action discovery, direct & `plugin` dispatch, ERGONOMIC_CLI_COMMANDS, and canonical hyphenated paths", async () => {
  // 1. ERGONOMIC_CLI_COMMANDS includes pair, detect-devices, and plugin
  const ergNames = new Set(ERGONOMIC_CLI_COMMANDS.map((c) => c.command));
  assert.equal(ergNames.has("pair"), true, "ERGONOMIC_CLI_COMMANDS must include pair");
  assert.equal(
    ergNames.has("detect-devices"),
    true,
    "ERGONOMIC_CLI_COMMANDS must include detect-devices",
  );
  assert.equal(ergNames.has("plugin"), true, "ERGONOMIC_CLI_COMMANDS must include plugin");

  // 2. Canonical CLI command paths match core cliCommandPath (hyphenated, dispatchable via aliases)
  for (const cmd of buildGeneratedCommands()) {
    const cliPath = cliCommandPath(cmd.def);
    assert.equal(canonicalCliCommandPath(cmd.def), cliPath);
    assert.equal(
      cliPath.includes("_"),
      false,
      `${cmd.def.name} CLI path must use hyphens: ${cliPath}`,
    );
    const tokens = cliPath.replace(/^thermite\s+/, "").split(/\s+/);
    assert.equal(
      cmd.aliases.some((a) => a.join(" ") === tokens.join(" ")),
      true,
      `${cmd.def.name} aliases must include cliCommandPath (${cliPath})`,
    );
    if (!cmd.def.cli?.path) {
      assert.equal(cliPath, `thermite ${cmd.canonicalPath.join(" ")}`);
    }
  }

  // 3. Dynamic plugin catalog discovery & invocation (GET path+query params + POST body + --help)
  const requests: Array<{ method: string; url: string; body?: string; auth?: string }> = [];
  const catalogPayload = {
    version: THERMITE_VERSION,
    actions: [
      {
        name: "demo-ext.items_get",
        group: "demo-ext",
        summary: "Fetch demo plugin item.",
        capability: "demo-ext:read",
        http: { method: "GET", path: "/v1/plugins/demo-ext/items/:itemId", pathParams: ["itemId"] },
        cli: { command: "thermite demo-ext items-get" },
        inputSchema: {
          type: "object",
          required: ["itemId"],
          properties: {
            itemId: { type: "string" },
            limit: { type: "integer" },
          },
        },
      },
      {
        name: "demo-ext.trigger_sync",
        group: "demo-ext",
        summary: "Trigger demo plugin sync.",
        capability: "demo-ext:write",
        http: { method: "POST", path: "/v1/plugins/demo-ext/sync", pathParams: [] },
        cli: { command: "thermite demo-ext trigger-sync" },
        inputSchema: {
          type: "object",
          required: ["target"],
          properties: {
            target: { type: "string" },
            force: { type: "boolean" },
          },
        },
      },
    ],
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrs = new Headers(init?.headers);
    requests.push({
      method,
      url,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      ...(hdrs.get("authorization") ? { auth: hdrs.get("authorization") ?? undefined } : {}),
    });
    if (url.endsWith("/v1/catalog.json")) {
      return new Response(JSON.stringify(catalogPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/plugins/demo-ext/items/item_42")) {
      return new Response(JSON.stringify({ id: "item_42", count: 5 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/plugins/demo-ext/sync")) {
      return new Response(JSON.stringify({ synced: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "missing" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const io: CliIo = {
    env: { THERMITE_URL: "http://127.0.0.1:8899", THERMITE_TOKEN: "thm_tok_plugin_demo" },
    fetch: mockFetch,
  };

  // Root --help connected to Control surfaces live plugin action groups
  const rootHelp = await invokeCli(["--help"], io);
  assert.equal(rootHelp.code, 0, rootHelp.stderr);
  assert.ok(rootHelp.stdout.includes("Plugin action groups (loaded on Control):"));
  assert.ok(rootHelp.stdout.includes("demo-ext"));
  assert.ok(rootHelp.stdout.includes("items-get"));

  // `thermite plugin list --json` returns loaded plugin actions
  const listRes = await invokeCli(["plugin", "list", "--json"], io);
  assert.equal(listRes.code, 0, listRes.stderr);
  const listed = (listRes.json as { actions: Array<{ name: string; command: string }> }).actions;
  assert.deepEqual(
    listed.map((a) => [a.name, a.command]),
    [
      ["demo-ext.items_get", "thermite demo-ext items-get"],
      ["demo-ext.trigger_sync", "thermite demo-ext trigger-sync"],
    ],
  );

  // `thermite demo-ext --help` & `thermite plugin demo-ext.items_get --help`
  const grpHelp = await invokeCli(["demo-ext", "--help"], io);
  assert.equal(grpHelp.code, 0, grpHelp.stderr);
  assert.ok(grpHelp.stdout.includes("items-get") && grpHelp.stdout.includes("trigger-sync"));

  const actHelp = await invokeCli(["plugin", "demo-ext.items_get", "--help"], io);
  assert.equal(actHelp.code, 0, actHelp.stderr);
  assert.ok(actHelp.stdout.includes("--item-id") && actHelp.stdout.includes("--limit"));

  // Direct auto-dispatch with positional path param + query flag
  const getRes = await invokeCli(
    ["demo-ext", "items-get", "item_42", "--limit", "5", "--json"],
    io,
  );
  assert.equal(getRes.code, 0, getRes.stderr);
  assert.deepEqual(getRes.json, { id: "item_42", count: 5 });
  const getReq = requests.find((r) => r.url.includes("/v1/plugins/demo-ext/items/"));
  assert.equal(getReq?.method, "GET");
  assert.equal(getReq?.url, "http://127.0.0.1:8899/v1/plugins/demo-ext/items/item_42?limit=5");
  assert.equal(getReq?.auth, "Bearer thm_tok_plugin_demo");

  // Explicit `thermite plugin <dot-name>` POST dispatch
  const postRes = await invokeCli(
    ["plugin", "demo-ext.trigger_sync", "--target", "main", "--force", "--json"],
    io,
  );
  assert.equal(postRes.code, 0, postRes.stderr);
  assert.deepEqual(postRes.json, { synced: true });
  const postReq = requests.find((r) => r.url.endsWith("/v1/plugins/demo-ext/sync"));
  assert.equal(postReq?.method, "POST");
  assert.deepEqual(JSON.parse(postReq?.body ?? "{}"), { target: "main", force: true });

  // Real Control server E2E: loaded bundled `git-sync` plugin discovered via /v1/catalog.json
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-plugin-e2e-"));
  const sql = await createTestPgSql();
  let ctl: Awaited<ReturnType<typeof createControlServer>> | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: THERMITE_VERSION.replace(/-.+$/, ""),
    callAction: () => Promise.reject(new Error("unused")),
    registerPluginActions: (p, b) => ctl?.door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => ctl?.door.unregisterPluginActions(p),
  });
  const server = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: true,
    pluginHost,
    reposDir: join(dir, "repos"),
  });
  ctl = server;
  try {
    const syncPlugin = createGitSyncPlugin({
      getRun: () => undefined,
      getAttempt: () => undefined,
      getBareRepoPath: () => null,
      dispatchEvent: async () => ({ state: server.record.getState(), effects: [] }),
      bundlesDir: join(dir, "bundles"),
    });
    await pluginHost.load(syncPlugin);

    const liveList = await invokeCli(["plugin", "list", "--url", server.url, "--json"]);
    assert.equal(liveList.code, 0, liveList.stderr);
    const liveNames = (liveList.json as { actions: Array<{ name: string }> }).actions.map(
      (a) => a.name,
    );
    assert.ok(liveNames.includes("git-sync.pull_bundle"));
    assert.ok(liveNames.includes("git-sync.sync_now"));

    const liveHelp = await invokeCli(["git-sync", "pull-bundle", "--url", server.url, "--help"]);
    assert.equal(liveHelp.code, 0, liveHelp.stderr);
    assert.ok(liveHelp.stdout.includes("--run-id"));
  } finally {
    await server.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI edit command & generated runs get-campaign / update-campaign: flags, dry-run, Tier 3, errors, and interactive $EDITOR", async () => {
  // 1. ERGONOMIC_CLI_COMMANDS includes `edit`, `logs tail`, and `explorer export` (20 CLI entries)
  //    and generated commands include `runs get-campaign` / `runs update-campaign`.
  const ergNames = new Set(ERGONOMIC_CLI_COMMANDS.map((c) => c.command));
  assert.equal(ergNames.has("edit"), true, "ERGONOMIC_CLI_COMMANDS must include edit");
  assert.equal(ergNames.has("logs tail"), true, "ERGONOMIC_CLI_COMMANDS must include logs tail");
  assert.equal(
    ergNames.has("explorer export"),
    true,
    "ERGONOMIC_CLI_COMMANDS must include explorer export",
  );
  assert.equal(ERGONOMIC_CLI_COMMANDS.length, 20);

  const generated = buildGeneratedCommands();
  const genPaths = new Set(generated.map((c) => c.canonicalPath.join(" ")));
  assert.equal(genPaths.has("runs get-campaign"), true);
  assert.equal(genPaths.has("runs update-campaign"), true);

  const editHelp = await invokeCli(["edit", "--help"]);
  assert.equal(editHelp.code, 0, editHelp.stderr);
  assert.equal(ANSI_RE.test(editHelp.stdout), false);
  for (const flag of [
    "--yaml",
    "--editable-paths",
    "--apply-mode",
    "--confirm-comparability-break",
    "--calibrate-aa",
    "--resume",
    "--resolve-blocking-needs",
    "--dry-run",
    "--reason",
  ]) {
    assert.ok(editHelp.stdout.includes(flag), `edit --help missing ${flag}`);
  }

  const rootHelp = await invokeCli(["--help"]);
  assert.equal(rootHelp.code, 0, rootHelp.stderr);
  assert.ok(rootHelp.stdout.includes("edit"));

  // 2. Usage / validation errors exit 2.
  assert.equal((await invokeCli(["edit"])).code, 2);
  assert.equal(
    (await invokeCli(["edit", "run_1", "--yaml", "a.yaml", "--editable-paths", "src/**"])).code,
    2,
  );
  assert.equal((await invokeCli(["edit", "run_1", "--yaml", "   "])).code, 2);
  assert.equal((await invokeCli(["edit", "run_1", "--editable-paths", ","])).code, 2);
  assert.equal(
    (await invokeCli(["edit", "run_1", "--editable-paths", "src/**", "--apply-mode", "bogus"]))
      .code,
    2,
  );
  assert.equal((await invokeCli(["edit", "run_1"], { isTty: false })).code, 2);

  // 3. Mock Control server enforcing exact runs.get_campaign & runs.update_campaign wire contracts.
  const baseYaml = [
    "name: zig-kernel",
    "mode: hill_climb",
    "repo: .",
    "device: cpu",
    "editable_paths: [src/**]",
    "run: ./bench --out {out}/result.json",
    "score: { metric: time_ms, direction: min }",
    "",
  ].join("\n");
  const tier3Yaml = baseYaml.replace("./bench --out", "./bench-v2 --out");

  type ReqLog = { method: string; url: string; body?: Record<string, unknown> };
  const requests: ReqLog[] = [];
  let serverRevision = 2;
  let serverStatus: "running" | "paused" | "closed" = "paused";
  const requiresJudgeConfirmation = true;
  let forceConflictMode: "none" | "stale_revision" | "tier3_unconfirmed" = "none";

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({ method, url, ...(body ? { body } : {}) });

    if (method === "GET" && url.includes("/v1/runs/run_edit/campaign")) {
      const canEdit = serverStatus !== "closed";
      return new Response(
        JSON.stringify({
          runId: "run_edit",
          campaignId: "cmp_1",
          campaignName: "zig-kernel",
          mode: "hill_climb",
          status: serverStatus,
          repoUrl: ".",
          revision: serverRevision,
          judgeEpoch: 1,
          judgeContractDigest: "sha256:abc123",
          source: "run_snapshot",
          yaml: baseYaml,
          yamlSha256: "sha256:yaml0",
          manifest: { name: "zig-kernel", mode: "hill_climb", editable_paths: ["src/**"] },
          mutability: {
            canEdit,
            canEditScope: canEdit,
            canEditJudge: canEdit,
            ...(canEdit ? {} : { blockedReason: "Closed runs are immutable; clone as a new run." }),
            hasCurrentEpochAttempts: requiresJudgeConfirmation,
            requiresJudgeConfirmation,
            runtimeFields: ["models", "limits"],
            scopeFields: ["editable_paths"],
            judgeFields: ["run", "build", "check", "score.metric", "score.direction"],
            immutableFields: ["mode", "repo"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (method === "PATCH" && url.includes("/v1/runs/run_edit/campaign")) {
      if (forceConflictMode === "stale_revision") {
        return new Response(
          JSON.stringify({
            error: {
              code: "CONFLICT",
              message: "Campaign revision mismatch: expected 2, current is 3.",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      const isDry = body?.dryRun === true;
      const isTier3 = typeof body?.yaml === "string" && body.yaml.includes("bench-v2");
      if (
        (forceConflictMode === "tier3_unconfirmed" ||
          (isTier3 && !isDry && requiresJudgeConfirmation)) &&
        body?.confirmComparabilityBreak !== true
      ) {
        return new Response(
          JSON.stringify({
            error: {
              code: "CONFLICT",
              message: "Tier 3 judge edit breaks comparability and requires confirmation.",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      const prevRev = serverRevision;
      const nextRev = isDry ? prevRev + 1 : ++serverRevision;
      const nextStatus = !isDry && body?.resume === true ? "running" : serverStatus;
      if (!isDry && body?.resume === true) serverStatus = "running";
      const resolvedNeedIds =
        !isDry && body?.resolveBlockingNeeds === true ? ["need_trial_err_1"] : [];
      const appliedTier = isTier3 ? "judge" : "scope";
      const changedFields = isTier3 ? ["run"] : ["editable_paths"];
      const unifiedDiff = isTier3
        ? "--- a/campaign.yaml\n+++ b/campaign.yaml\n@@ -6,1 +6,1 @@\n-run: ./bench --out {out}/result.json\n+run: ./bench-v2 --out {out}/result.json"
        : "--- a/campaign.yaml\n+++ b/campaign.yaml\n@@ -5,1 +5,1 @@\n-editable_paths: [src/**]\n+editable_paths: [zig/**, build.zig]";
      return new Response(
        JSON.stringify({
          runId: "run_edit",
          dryRun: isDry,
          changed: true,
          revision: nextRev,
          previousRevision: prevRev,
          judgeEpoch: isTier3 ? 2 : 1,
          previousJudgeEpoch: 1,
          epochBumped: isTier3,
          requiresRebaseline: isTier3,
          appliedTier,
          changedFields,
          diff: [
            {
              field: changedFields[0],
              tier: appliedTier,
              reason: isTier3 ? "Judge command changed" : "Worker editable scope changed",
            },
          ],
          unifiedDiff,
          yaml: typeof body?.yaml === "string" ? body.yaml : baseYaml,
          yamlSha256: "sha256:yaml1",
          judgeContractDigest: isTier3 ? "sha256:def456" : "sha256:abc123",
          status: nextStatus,
          resumed: !isDry && body?.resume === true,
          resolvedNeedIds,
          warnings: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-edit-"));
  const baseIo: CliIo = {
    cwd: dir,
    env: { THERMITE_URL: "http://127.0.0.1:8800", THERMITE_TOKEN: "thm_tok_edit_test" },
    fetch: mockFetch,
  };

  try {
    // 3a. Generated commands: runs get-campaign and runs update-campaign
    const genGet = await invokeCli(["runs", "get-campaign", "run_edit", "--json"], baseIo);
    assert.equal(genGet.code, 0, genGet.stderr);
    assert.equal((genGet.json as { revision: number }).revision, 2);

    const genUpd = await invokeCli(
      [
        "runs",
        "update-campaign",
        "run_edit",
        "--patch",
        '{"editable_paths":["**"]}',
        "--dry-run",
        "--json",
      ],
      baseIo,
    );
    assert.equal(genUpd.code, 0, genUpd.stderr);
    assert.equal((genUpd.json as { dryRun: boolean }).dryRun, true);
    assert.deepEqual(requests.at(-1)?.body, { patch: { editable_paths: ["**"] }, dryRun: true });

    // 3b. thermite edit <runId> --editable-paths "zig/**,build.zig" --resume --resolve-blocking-needs --json
    requests.length = 0;
    const epRes = await invokeCli(
      [
        "edit",
        "run_edit",
        "--editable-paths",
        "zig/**,build.zig",
        "--apply-mode",
        "apply_now",
        "--resume",
        "--resolve-blocking-needs",
        "--reason",
        "Unblock Zig build file",
        "--json",
      ],
      baseIo,
    );
    assert.equal(epRes.code, 0, epRes.stderr);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.method, "GET");
    assert.equal(requests[1]?.method, "PATCH");
    assert.deepEqual(requests[1]?.body, {
      patch: { editable_paths: ["zig/**", "build.zig"] },
      expectedRevision: 2,
      applyMode: "apply_now",
      resume: true,
      resolveBlockingNeeds: true,
      reason: "Unblock Zig build file",
    });
    const epJson = epRes.json as {
      revision: number;
      resumed: boolean;
      resolvedNeedIds: string[];
    };
    assert.equal(epJson.revision, 3);
    assert.equal(epJson.resumed, true);
    assert.deepEqual(epJson.resolvedNeedIds, ["need_trial_err_1"]);

    // 3c. thermite edit <runId> --yaml <file> --dry-run (human output includes unifiedDiff & tier)
    const yamlFile = join(dir, "edited.yaml");
    await writeFile(yamlFile, baseYaml.replace("src/**", "zig/**"), "utf8");
    const dryRes = await invokeCli(["edit", "run_edit", "--yaml", yamlFile, "--dry-run"], baseIo);
    assert.equal(dryRes.code, 0, dryRes.stderr);
    assert.equal(ANSI_RE.test(dryRes.stdout), false);
    assert.ok(dryRes.stdout.includes("dry-run"));
    assert.ok(dryRes.stdout.includes("tier: scope"));
    assert.ok(dryRes.stdout.includes("--- a/campaign.yaml"));
    assert.equal(requests.at(-1)?.body?.dryRun, true);
    assert.equal(requests.at(-1)?.body?.expectedRevision, 3);

    // 3d. thermite edit <runId> --yaml - (stdin) + empty stdin error
    const stdinRes = await invokeCli(["edit", "run_edit", "--yaml", "-", "--dry-run", "--json"], {
      ...baseIo,
      readStdin: async () => baseYaml.replace("src/**", "lib/**"),
    });
    assert.equal(stdinRes.code, 0, stdinRes.stderr);
    assert.equal(
      String(requests.at(-1)?.body?.yaml).includes("lib/**"),
      true,
      "stdin YAML should be forwarded",
    );

    const emptyStdin = await invokeCli(["edit", "run_edit", "--yaml", "-"], {
      ...baseIo,
      readStdin: async () => "   \n",
    });
    assert.equal(emptyStdin.code, 2);

    // 3e. thermite edit <runId> --yaml <file> --confirm-comparability-break --calibrate-aa (Tier 3)
    const tier3File = join(dir, "tier3.yaml");
    await writeFile(tier3File, tier3Yaml, "utf8");
    const t3Res = await invokeCli(
      [
        "edit",
        "run_edit",
        "--yaml",
        tier3File,
        "--confirm-comparability-break",
        "--calibrate-aa",
        "--json",
      ],
      baseIo,
    );
    assert.equal(t3Res.code, 0, t3Res.stderr);
    assert.equal(requests.at(-1)?.body?.confirmComparabilityBreak, true);
    assert.equal(requests.at(-1)?.body?.calibrateAA, true);
    const t3Json = t3Res.json as { epochBumped: boolean; judgeEpoch: number; appliedTier: string };
    assert.equal(t3Json.epochBumped, true);
    assert.equal(t3Json.judgeEpoch, 2);
    assert.equal(t3Json.appliedTier, "judge");

    // 3f. Clear error hints for Tier 3 missing --confirm-comparability-break and 409 stale revision
    const t3Fail = await invokeCli(["edit", "run_edit", "--yaml", tier3File], baseIo);
    assert.equal(t3Fail.code, 1);
    assert.match(t3Fail.stderr, /--confirm-comparability-break/);

    forceConflictMode = "stale_revision";
    const staleFail = await invokeCli(["edit", "run_edit", "--editable-paths", "**"], baseIo);
    assert.equal(staleFail.code, 1);
    assert.match(staleFail.stderr, /revision mismatch/i);
    assert.match(staleFail.stderr, /thermite edit run_edit/);
    forceConflictMode = "none";

    // 4. Interactive $EDITOR flow using deterministic Node editor scripts (zero TTY hang in CI).
    const noopEditor = join(dir, "ed-noop.mjs");
    const scopeEditor = join(dir, "ed-scope.mjs");
    const tier3Editor = join(dir, "ed-tier3.mjs");
    const failEditor = join(dir, "ed-fail.mjs");
    const editedFileRecord = join(dir, "last-tmp-path.txt");

    await writeFile(
      noopEditor,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(editedFileRecord)}, process.argv[2]);\n`,
      "utf8",
    );
    await writeFile(
      scopeEditor,
      `import { readFileSync, writeFileSync } from "node:fs";
const p = process.argv[2];
writeFileSync(${JSON.stringify(editedFileRecord)}, p);
writeFileSync(p, readFileSync(p, "utf8").replace("src/**", "zig/**"));\n`,
      "utf8",
    );
    await writeFile(
      tier3Editor,
      `import { readFileSync, writeFileSync } from "node:fs";
const p = process.argv[2];
writeFileSync(${JSON.stringify(editedFileRecord)}, p);
writeFileSync(p, readFileSync(p, "utf8").replace("./bench --out", "./bench-v2 --out"));\n`,
      "utf8",
    );
    await writeFile(
      failEditor,
      `process.stderr.write("editor boom\\n"); process.exit(3);\n`,
      "utf8",
    );

    // 4a. Unchanged YAML exits cleanly ("No changes."), zero PATCH, temp file removed.
    requests.length = 0;
    const noopRes = await invokeCli(["edit", "run_edit"], {
      ...baseIo,
      isTty: true,
      env: { ...baseIo.env, EDITOR: `"${process.execPath}" "${noopEditor}"` },
    });
    assert.equal(noopRes.code, 0, noopRes.stderr);
    assert.equal(noopRes.stdout.trim(), "No changes.");
    assert.equal(requests.length, 1); // GET only
    assert.equal(existsSync((await readFile(editedFileRecord, "utf8")).trim()), false);

    // 4b. Scope edit declined at prompt -> "Cancelled.", dry-run PATCH only, no commit.
    requests.length = 0;
    const seenPrompts: string[] = [];
    const cancelRes = await invokeCli(["edit", "run_edit"], {
      ...baseIo,
      isTty: true,
      env: { ...baseIo.env, EDITOR: `"${process.execPath}" "${scopeEditor}"` },
      prompt: async (q) => {
        seenPrompts.push(q);
        return "n";
      },
    });
    assert.equal(cancelRes.code, 0, cancelRes.stderr);
    assert.ok(cancelRes.stdout.includes("--- a/campaign.yaml"));
    assert.ok(cancelRes.stdout.includes("Cancelled."));
    assert.equal(requests.length, 2); // GET + dryRun PATCH
    assert.equal(requests.at(1)?.body?.dryRun, true);
    assert.match(seenPrompts[0] ?? "", /Apply scope changes/);

    // 4c. Tier 3 edit confirmed at prompt -> explicit comparability break prompt + commit with confirmComparabilityBreak: true.
    requests.length = 0;
    seenPrompts.length = 0;
    const confirmT3 = await invokeCli(["edit", "run_edit"], {
      ...baseIo,
      isTty: true,
      env: { ...baseIo.env, VISUAL: `"${process.execPath}" "${tier3Editor}"` },
      prompt: async (q) => {
        seenPrompts.push(q);
        return "yes";
      },
    });
    assert.equal(confirmT3.code, 0, confirmT3.stderr);
    assert.equal(ANSI_RE.test(confirmT3.stdout), false);
    assert.equal(requests.length, 3); // GET + dryRun PATCH + commit PATCH
    assert.equal(requests.at(1)?.body?.dryRun, true);
    assert.equal(requests.at(2)?.body?.dryRun, undefined);
    assert.equal(requests.at(2)?.body?.confirmComparabilityBreak, true);
    assert.match(seenPrompts[0] ?? "", /Tier 3 edit starts Epoch 2/i);
    assert.ok(confirmT3.stdout.includes("1->2 (new epoch)"));
    assert.equal(existsSync((await readFile(editedFileRecord, "utf8")).trim()), false);

    // 4d. Non-zero editor exit fails cleanly and still removes temp file.
    const edFail = await invokeCli(["edit", "run_edit"], {
      ...baseIo,
      isTty: true,
      env: { ...baseIo.env, EDITOR: `"${process.execPath}" "${failEditor}"` },
    });
    assert.equal(edFail.code, 1);
    assert.match(edFail.stderr, /exited 3.*editor boom/);

    // 4e. Closed run fails immediately before launching $EDITOR.
    serverStatus = "closed";
    const closedRes = await invokeCli(["edit", "run_edit"], {
      ...baseIo,
      isTty: true,
      env: { ...baseIo.env, EDITOR: `"${process.execPath}" "${failEditor}"` },
    });
    assert.equal(closedRes.code, 1);
    assert.match(closedRes.stderr, /immutable|clone/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI runtime parity: machines prune-cache, campaigns dry-run, runs confirm-bootstrap (--runtime JSON/null), and edit --image", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-runtime-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const ctl = await createControlServer({ sql, bus, port: 0, noAuthLoopback: true });
  try {
    await sql`
      INSERT INTO thermite_machines (machine_id, name, public_key, status, wall_plugin, wall_version, wall_passed, devices)
      VALUES ('m_cli_rt', 'cli-node', 'UKEY_CLI_RT', 'online', 'wall-container', '1.0.0', TRUE, '[{"id":"cpu-0","kind":"cpu","name":"CPU (8 cores)"}]'::jsonb)
    `;
    await ctl.record.dispatch({
      type: "machine.enrolled",
      machineId: "m_cli_rt",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      runtimeCapabilities: { containerEngine: "podman", allowDockerfileBuild: true },
    });
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId: "m_cli_rt",
      passed: true,
      proofDigest: "a".repeat(64),
    });

    const io: CliIo = { cwd: dir, env: { THERMITE_URL: ctl.url } };

    // 1. `thermite machines prune-cache <machineId>` (generated alias from CORE_ACTIONS, including --scope)
    const pruneRes = await invokeCli(
      [
        "machines",
        "prune-cache",
        "m_cli_rt",
        "--all",
        "--max-cache-gb",
        "15",
        "--scope",
        "artifacts",
        "--json",
      ],
      io,
    );
    assert.equal(pruneRes.code, 0, pruneRes.stderr);
    const pruneJson = pruneRes.json as { queued: boolean; machineId: string; jobId?: string };
    assert.equal(pruneJson.queued, true);
    assert.equal(pruneJson.machineId, "m_cli_rt");
    assert.ok(pruneJson.jobId?.startsWith("prune_cache:m_cli_rt:"));

    // 1b. `thermite machines set-artifact-storage <machineId> --artifact-storage runner_host --json`
    const storageRes = await invokeCli(
      [
        "machines",
        "set-artifact-storage",
        "m_cli_rt",
        "--artifact-storage",
        "runner_host",
        "--json",
      ],
      io,
    );
    assert.equal(storageRes.code, 0, storageRes.stderr);
    const storageJson = storageRes.json as {
      machineId: string;
      artifactStorage: string;
      updatedAt: string;
    };
    assert.equal(storageJson.machineId, "m_cli_rt");
    assert.equal(storageJson.artifactStorage, "runner_host");
    assert.ok(storageJson.updatedAt);

    // 2. `thermite campaigns dry-run --yaml @file --json` surfaces modeRequirements & runtimeWarnings
    const yamlFile = join(dir, "camp.yaml");
    await writeFile(
      yamlFile,
      [
        "name: cli-rt-camp",
        "mode: goal",
        "device: cpu",
        "runtime:",
        "  image: docker.io/library/python:3.12-slim",
        "goals:",
        '  - { id: test, run: "python3 -V" }',
      ].join("\n"),
      "utf8",
    );
    const dryRes = await invokeCli(
      ["campaigns", "dry-run", "--yaml", `@${yamlFile}`, "--json"],
      io,
    );
    assert.equal(dryRes.code, 0, dryRes.stderr);
    const dryJson = dryRes.json as {
      valid: boolean;
      modeRequirements?: { supportsRuntimeConfig: boolean };
      runtimeWarnings?: string[];
    };
    assert.equal(dryJson.valid, true);
    assert.equal(dryJson.modeRequirements?.supportsRuntimeConfig, true);
    assert.ok(dryJson.runtimeWarnings?.some((w) => /not pinned by @sha256/i.test(w)));

    // 3. `thermite runs confirm-bootstrap <runId> --runtime '{"dockerfile_inline":"..."}' --json`
    const client = createThermiteClient({ baseUrl: ctl.url });
    const bootYaml = [
      "name: cli-boot",
      "mode: goal",
      "device: cpu",
      "objective: Verify python script",
      "runtime:",
      "  bootstrap: true",
    ].join("\n");
    const cmp = await client.call("campaigns.create", { name: "cli-boot", yaml: bootYaml });
    const r1 = await client.call("runs.start", { campaignId: cmp.campaignId });
    await ctl.record.dispatch({
      type: "run.bootstrap_proposed",
      runId: r1.runId,
      proposal: {
        yaml: 'name: cli-boot\nmode: goal\ndevice: cpu\ngoals:\n  - { id: ok, run: "true" }\n',
        summary: "ok",
        goals: [{ id: "ok", run: "true" }],
      },
    });
    const confirmRes = await invokeCli(
      [
        "runs",
        "confirm-bootstrap",
        r1.runId,
        "--runtime",
        JSON.stringify({ dockerfile_inline: "FROM alpine:3.20\nRUN echo cli\n" }),
        "--json",
      ],
      io,
    );
    assert.equal(confirmRes.code, 0, confirmRes.stderr);
    const confirmJson = confirmRes.json as { status: string; yaml?: string };
    assert.equal(confirmJson.status, "running");
    assert.match(confirmJson.yaml ?? "", /RUN echo cli/);

    // 3b. `thermite runs confirm-bootstrap <runId> --runtime null --json` clears runtime to Default
    const r2 = await client.call("runs.start", { campaignId: cmp.campaignId });
    await ctl.record.dispatch({
      type: "run.bootstrap_proposed",
      runId: r2.runId,
      proposal: {
        yaml: 'name: cli-boot\nmode: goal\ndevice: cpu\nruntime:\n  image: alpine:3.20\ngoals:\n  - { id: ok, run: "true" }\n',
        summary: "ok",
        goals: [{ id: "ok", run: "true" }],
      },
    });
    const clearRes = await invokeCli(
      ["runs", "confirm-bootstrap", r2.runId, "--runtime", "null", "--json"],
      io,
    );
    assert.equal(clearRes.code, 0, clearRes.stderr);
    const r2Camp = await client.call("runs.get_campaign", { runId: r2.runId });
    assert.equal(r2Camp.runtime, undefined);

    // 4. `thermite edit <runId> --image <ref> --dry-run --json` -> Tier 3 judge diff
    const editRes = await invokeCli(
      [
        "edit",
        r1.runId,
        "--image",
        `docker.io/library/python@sha256:${"a".repeat(64)}`,
        "--dry-run",
        "--json",
      ],
      io,
    );
    assert.equal(editRes.code, 0, editRes.stderr);
    const editJson = editRes.json as { appliedTier: string; changedFields: string[] };
    assert.equal(editJson.appliedTier, "judge");
    assert.ok(editJson.changedFields.includes("runtime"));
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI attempts list defaults to order=desc, supports --order asc, and formats aborted/frontier/jobError cleanly (GOAL-14 / Gate 5 Q9)", async () => {
  const seenUrls: string[] = [];
  const sampleAttempts = [
    {
      attemptId: "att_3",
      runId: "run_1",
      laneId: "lane-1",
      commitRef: "abcdef1234567890",
      parentId: "att_2",
      baseCommitRef: "2222222233333333",
      summary: "infra interrupted",
      status: "aborted",
      promoted: false,
      jobOutcome: "crash_infra",
      abortedReason: "crash_infra: wall self-test failed",
    },
    {
      attemptId: "att_2",
      runId: "run_1",
      laneId: "lane-1",
      commitRef: "2222222233333333",
      parentId: "att_1",
      baseCommitRef: "1111111100000000",
      summary: "build failed on sm70",
      status: "judged",
      promoted: false,
      verdictOutcome: "invalid",
      jobError: "nvcc error: undefined __hmma",
      stepResults: [
        {
          id: "build",
          kind: "build",
          outcome: "invalid",
          exitCode: 2,
          durationMs: 4200,
          error: "nvcc error: undefined __hmma",
        },
      ],
    },
    {
      attemptId: "att_1",
      runId: "run_1",
      laneId: "lane-1",
      commitRef: "1111111100000000",
      baseCommitRef: "00000000aaaaaaaa",
      summary: "partial goal pass",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
    },
  ];

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("/attempts/att_2/diff")) {
      return new Response(
        JSON.stringify({
          attemptId: "att_2",
          runId: "run_1",
          commitRef: "2222222233333333",
          parentRef: "att_1",
          parentCommitRef: "00000000aaaaaaaa",
          files: ["src/kernel.cu"],
          diffText: "+// fix\n",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ attempts: sampleAttempts }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  // 1. Default `thermite attempts list run_1` passes order=desc and formats table cleanly
  const textRes = await invokeCli(["attempts", "list", "run_1"], {
    env: { THERMITE_URL: "http://127.0.0.1:8800" },
    fetch: mockFetch,
  });
  assert.equal(textRes.code, 0, textRes.stderr);
  assert.equal(ANSI_RE.test(textRes.stdout), false);
  assert.ok(seenUrls[0]?.includes("order=desc"), `expected order=desc, got ${seenUrls[0]}`);
  assert.match(textRes.stdout, /FRONTIER/);
  assert.match(textRes.stdout, /frontier \(check_ok_partial_goals\)/);
  assert.match(textRes.stdout, /aborted/);
  assert.match(textRes.stdout, /crash_infra: wall self-test failed/);
  assert.match(textRes.stdout, /nvcc error: undefined __hmma/);
  assert.match(textRes.stdout, /att_2/);

  // 2. Explicit `--order asc --json` overrides default and preserves full raw JSON
  const ascJsonRes = await invokeCli(["attempts", "list", "run_1", "--order", "asc", "--json"], {
    env: { THERMITE_URL: "http://127.0.0.1:8800" },
    fetch: mockFetch,
  });
  assert.equal(ascJsonRes.code, 0, ascJsonRes.stderr);
  assert.ok(seenUrls[1]?.includes("order=asc"), `expected order=asc, got ${seenUrls[1]}`);
  const parsed = ascJsonRes.json as {
    attempts: Array<{ attemptId: string; isFrontier?: boolean }>;
  };
  assert.equal(parsed.attempts.length, 3);
  assert.equal(parsed.attempts[2]?.isFrontier, true);

  // 3. `thermite attempts diff run_1 att_2 --compare-to epoch_base --json`
  const diffRes = await invokeCli(
    ["attempts", "diff", "run_1", "att_2", "--compare-to", "epoch_base", "--json"],
    {
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: mockFetch,
    },
  );
  assert.equal(diffRes.code, 0, diffRes.stderr);
  assert.ok(
    seenUrls[2]?.includes("compareTo=epoch_base"),
    `expected compareTo=epoch_base, got ${seenUrls[2]}`,
  );
  assert.equal((diffRes.json as { parentCommitRef?: string }).parentCommitRef, "00000000aaaaaaaa");
});

test("CLI telemetry namespace resolution: logs query|facets|context|tail vs Compose logs, attempts logs, and llm-requests list|get (REQ-088)", async () => {
  const seen: Array<{ method: string; url: string; auth?: string }> = [];
  const sampleEntry = {
    id: "chunk:10:4",
    atMs: 1_733_558_400_000,
    seq: 42,
    source: "attempt_log",
    stream: "stderr",
    level: "error",
    runId: "run_1",
    campaignId: "cmp_1",
    attemptId: "189575d6aabb",
    jobId: "job_189575d6_eval",
    stepId: "goal_2",
    machineId: "m_gpu_1",
    laneId: "lane-0",
    modelId: null,
    providerId: null,
    requestId: null,
    outcome: "fail",
    message: "RuntimeError: CUDA illegal memory access (exit 134)",
  };
  const sampleLlmSummary = {
    requestId: "req_llm_1",
    runId: "run_1",
    campaignId: "cmp_1",
    attemptId: "189575d6aabb",
    laneId: "lane-0",
    role: "worker",
    sessionId: "sess_1",
    turnId: "turn_3",
    providerId: "anthropic",
    modelId: "claude-sonnet-4",
    apiShape: "anthropic_messages",
    purpose: "worker_turn",
    retryAttempt: 0,
    httpStatus: 200,
    startedAtMs: 1_733_558_390_000,
    ttftMs: 420,
    durationMs: 1850,
    tokensIn: 3200,
    tokensOut: 640,
    totalTokens: 3840,
    cacheReadTokens: 1200,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0.0142,
    stopReason: "tool_use",
    errorMessage: null,
    payloadMode: "truncated",
    requestBytes: 12_400,
    responseBytes: 2_400,
    requestTruncated: false,
    responseTruncated: false,
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const hdrs = new Headers(init?.headers);
    seen.push({
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      ...(hdrs.get("authorization") ? { auth: hdrs.get("authorization") ?? undefined } : {}),
    });

    if (url.includes("/v1/logs/live")) {
      const sseBody = [
        'event: connected\ndata: {"ok":true}\n\n',
        ": keepalive\n\n",
        `event: log\ndata: ${JSON.stringify(sampleEntry)}\n\n`,
        `data: ${JSON.stringify({ entry: { ...sampleEntry, id: "chunk:10:5", seq: 43, message: "exit code 134" } })}\n\n`,
        `event: log\ndata: ${JSON.stringify({ ...sampleEntry, id: "chunk:10:6", seq: 44, message: "should be cut by limit" })}\n\n`,
      ].join("");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes("/v1/logs/facets")) {
      return new Response(
        JSON.stringify({
          totalMatched: 12,
          facets: {
            source: [{ value: "attempt_log", count: 12 }],
            stream: [{ value: "stderr", count: 4 }],
            level: [{ value: "error", count: 4 }],
            runId: [{ value: "run_1", count: 12 }],
            attemptId: [{ value: "189575d6aabb", count: 12 }],
            modelId: [],
            providerId: [],
            stepId: [{ value: "goal_2", count: 4 }],
            machineId: [{ value: "m_gpu_1", count: 12 }],
            outcome: [{ value: "fail", count: 4 }],
          },
          histogram: [
            {
              startMs: 1_733_558_000_000,
              endMs: 1_733_558_600_000,
              total: 12,
              normal: 8,
              warn: 0,
              error: 4,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/logs/chunk%3A10%3A4/context")) {
      return new Response(
        JSON.stringify({
          targetId: "chunk:10:4",
          streamId: "stream_1",
          truncated: false,
          droppedBytes: 0,
          retainedUntilMs: 1_734_768_000_000,
          lines: [
            {
              ...sampleEntry,
              id: "chunk:10:3",
              seq: 41,
              stream: "stdout",
              level: "info",
              message: "running goal_2",
              isTarget: false,
            },
            { ...sampleEntry, isTarget: true },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/logs?") || url.endsWith("/v1/logs")) {
      return new Response(
        JSON.stringify({
          entries: [sampleEntry],
          nextCursor: null,
          totalMatched: 1,
          retentionDays: 14,
          maxJobLogBytes: 2_097_152,
          backend: "pg",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/runs/run_1/attempts/189575d6aabb/logs")) {
      return new Response(
        JSON.stringify({
          runId: "run_1",
          attemptId: "189575d6aabb",
          streams: [
            {
              streamId: "stream_1",
              jobId: "job_189575d6_eval",
              source: "attempt_log",
              machineId: "m_gpu_1",
              outcome: "fail",
              lineCount: 1,
              totalBytes: 128,
              keptBytes: 128,
              droppedBytes: 0,
              truncated: false,
              retainedUntilMs: 1_734_768_000_000,
            },
          ],
          entries: [sampleEntry],
          nextCursor: null,
          retentionDays: 14,
          maxJobLogBytes: 2_097_152,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/llm-requests/req_llm_1")) {
      return new Response(
        JSON.stringify({
          ...sampleLlmSummary,
          requestBody: {
            system: "Optimize kernel",
            messages: [{ role: "user", content: "Fix goal_2" }],
          },
          responseBody: { text: "Patching bounds check", toolCalls: [] },
          retainedUntilMs: 1_734_768_000_000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/llm-requests")) {
      return new Response(
        JSON.stringify({
          requests: [sampleLlmSummary],
          nextCursor: null,
          captureLlmPayloads: "truncated",
          maxLlmPayloadBytes: 65_536,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: url } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const io: CliIo = {
    env: { THERMITE_URL: "http://127.0.0.1:8800", THERMITE_TOKEN: "thm_tok_logs_test" },
    fetch: mockFetch,
  };

  // 1. `thermite logs query --exclude stream:stdout` hits `logs.query` (NOT Compose `logs`)
  const qRes = await invokeCli(
    [
      "logs",
      "query",
      "--run-id",
      "run_1",
      "--source",
      "attempt_log",
      "--exclude",
      "stream:stdout",
      "--json",
    ],
    io,
  );
  assert.equal(qRes.code, 0, qRes.stderr);
  assert.equal((qRes.json as { entries: Array<{ id: string }> }).entries[0]?.id, "chunk:10:4");
  const qUrl = new URL(seen[0]?.url ?? "");
  assert.equal(qUrl.pathname, "/v1/logs");
  assert.equal(qUrl.searchParams.get("runId"), "run_1");
  assert.deepEqual(qUrl.searchParams.getAll("sources"), ["attempt_log"]);
  assert.deepEqual(qUrl.searchParams.getAll("exclude"), ["stream:stdout"]);

  // 2. `thermite logs facets` & `thermite logs context`
  const fRes = await invokeCli(["logs", "facets", "--run-id", "run_1", "--json"], io);
  assert.equal(fRes.code, 0, fRes.stderr);
  assert.equal((fRes.json as { totalMatched: number }).totalMatched, 12);

  const cRes = await invokeCli(
    ["logs", "context", "chunk:10:4", "--before", "20", "--after", "20"],
    io,
  );
  assert.equal(cRes.code, 0, cRes.stderr);
  assert.equal(ANSI_RE.test(cRes.stdout), false);
  assert.match(cRes.stdout, /> \[.*\] \[stderr\] RuntimeError: CUDA illegal memory access/);

  // 3. `thermite logs tail --limit 2 --json` streams pure NDJSON from `GET /v1/logs/live`
  const tRes = await invokeCli(
    ["logs", "tail", "--run-id", "run_1", "--source", "attempt_log", "--limit", "2", "--json"],
    io,
  );
  assert.equal(tRes.code, 0, tRes.stderr);
  const ndjsonLines = tRes.stdout.trim().split("\n");
  assert.equal(ndjsonLines.length, 2, `expected exactly 2 NDJSON lines, got:\n${tRes.stdout}`);
  assert.equal((JSON.parse(ndjsonLines[0] ?? "{}") as { id: string }).id, "chunk:10:4");
  assert.equal((JSON.parse(ndjsonLines[1] ?? "{}") as { id: string }).id, "chunk:10:5");
  const tailReq = seen.find((r) => r.url.includes("/v1/logs/live"));
  assert.ok(tailReq, "expected GET /v1/logs/live request");
  assert.equal(tailReq.auth, "Bearer thm_tok_logs_test");
  assert.equal(new URL(tailReq.url).searchParams.get("source"), "attempt_log");

  // 4. Compose `thermite logs control --dry-run` and `thermite logs --help` are 100% preserved
  const composeLogs = await invokeCli(
    ["logs", "control", "--follow", "--tail", "25", "--dry-run", "--json"],
    io,
  );
  assert.equal(composeLogs.code, 0, composeLogs.stderr);
  assert.deepEqual((composeLogs.json as { args: string[] }).args.slice(-5), [
    "logs",
    "-f",
    "--tail",
    "25",
    "control",
  ]);
  const logsHelp = await invokeCli(["logs", "--help"], io);
  assert.equal(logsHelp.code, 0, logsHelp.stderr);
  assert.match(logsHelp.stdout, /Compose logs/);
  assert.match(logsHelp.stdout, /Telemetry subcommands/);
  assert.match(logsHelp.stdout, /\bquery\b/);
  assert.match(logsHelp.stdout, /\bfacets\b/);
  assert.match(logsHelp.stdout, /\bcontext\b/);
  assert.match(logsHelp.stdout, /\btail\b/);

  // 5. `thermite attempts logs` dispatches cleanly
  const attLogs = await invokeCli(
    [
      "attempts",
      "logs",
      "run_1",
      "189575d6aabb",
      "--step-id",
      "goal_2",
      "--stream",
      "stderr",
      "--json",
    ],
    io,
  );
  assert.equal(attLogs.code, 0, attLogs.stderr);
  assert.equal((attLogs.json as { attemptId: string }).attemptId, "189575d6aabb");

  // 6. `thermite llm-requests list|get` and group `--help` dispatch cleanly
  const llmHelp = await invokeCli(["llm-requests", "--help"], io);
  assert.equal(llmHelp.code, 0, llmHelp.stderr);
  assert.match(llmHelp.stdout, /\blist\b/);
  assert.match(llmHelp.stdout, /\bget\b/);

  const llmList = await invokeCli(["llm-requests", "list", "--run-id", "run_1"], io);
  assert.equal(llmList.code, 0, llmList.stderr);
  assert.equal(ANSI_RE.test(llmList.stdout), false);
  assert.match(llmList.stdout, /req_llm_1/);
  assert.match(llmList.stdout, /claude-sonnet-4/);

  const llmGet = await invokeCli(["llm-requests", "get", "req_llm_1", "--json"], io);
  assert.equal(llmGet.code, 0, llmGet.stderr);
  assert.equal((llmGet.json as { requestId: string }).requestId, "req_llm_1");
  assert.equal(
    (llmGet.json as { responseBody?: { text?: string } }).responseBody?.text,
    "Patching bounds check",
  );
});

test("CLI P1 actions: runs set-frontier, ideas CRUD, hierarchical KB commands, binary upload, and token collectionIds (REQ-094..096)", async () => {
  // 1. Verify exact generated command paths for all 10 new P1 actions and zero planner/strategist CLI commands
  const cmds = buildGeneratedCommands();
  const byName = new Map(cmds.map((c) => [c.def.name, c]));
  const expectedP1 = [
    ["runs.set_frontier", "runs", "set-frontier"],
    ["ideas.list", "ideas", "list"],
    ["ideas.enqueue", "ideas", "enqueue"],
    ["ideas.update", "ideas", "update"],
    ["ideas.dismiss", "ideas", "dismiss"],
    ["kb.collection_update", "kb", "collection-update"],
    ["kb.tree", "kb", "tree"],
    ["kb.item_update", "kb", "item-update"],
    ["kb.item_delete", "kb", "item-delete"],
    ["kb.item_upload", "kb", "item-upload"],
  ] as const;
  for (const [name, group, sub] of expectedP1) {
    const cmd = byName.get(name);
    assert.ok(cmd, `missing generated CLI command for ${name}`);
    assert.equal(cmd.group, group);
    assert.equal(cmd.subcommand, sub);
    assert.equal(canonicalCliCommandPath(cmd.def), `thermite ${group} ${sub}`);
  }
  for (const cmd of cmds) {
    assert.doesNotMatch(
      `${cmd.def.name} ${cmd.group} ${cmd.subcommand}`,
      /\b(planner|strategist)\b/i,
      `dead planner/strategist CLI command must not exist: ${cmd.def.name}`,
    );
  }

  const seen: Array<{ method: string; url: string; body?: unknown }> = [];
  const sampleIdea = {
    ideaId: "idea:run_1:12",
    runId: "run_1",
    title: "Fuse shared-memory transpose kernel",
    body: "Avoid bank conflicts with 33-col padding",
    priority: "urgent",
    score: 950,
    status: "queued",
    laneId: "lane-0",
    payload: {
      mode: "goal",
      targetGoalIds: ["goal-fp16", "goal-perf"],
      filesHint: ["src/transpose.cu"],
    },
    provenance: { producerKind: "teacher", producerId: "teacher:1", novel: true },
    dedupeKey: "goal:fuse-shared-memory-transpose-kernel",
    endorsements: 2,
    endorsedBy: ["teacher:1", "owner:alice"],
    enqueuedAt: 1_733_558_000_000,
    updatedAt: 1_733_558_010_000,
    releaseRetries: 0,
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method, url, body });

    if (url.endsWith("/v1/runs/run_1/frontier") && method === "POST") {
      const req = (body ?? {}) as { attemptId?: string | null; laneId?: string };
      return new Response(
        JSON.stringify({
          runId: "run_1",
          pinnedBaseAttemptId: req.attemptId ?? null,
          frontierAttemptId: req.attemptId ?? "att_2",
          frontierGeneration: 4,
          ...(req.laneId ? { laneId: req.laneId } : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/runs/run_1/ideas") && method === "GET") {
      return new Response(JSON.stringify({ runId: "run_1", ideas: [sampleIdea], total: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/runs/run_1/ideas") && method === "POST") {
      return new Response(JSON.stringify({ idea: sampleIdea, deduplicated: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/runs/run_1/ideas/") && url.endsWith("/dismiss") && method === "POST") {
      return new Response(
        JSON.stringify({
          idea: { ...sampleIdea, status: "dismissed", dismissedReason: "obsolete" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/runs/run_1/ideas/") && method === "PATCH") {
      return new Response(JSON.stringify({ idea: { ...sampleIdea, priority: "high" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/kb/collections/col_shared") && method === "PATCH") {
      return new Response(
        JSON.stringify({
          collectionId: "col_shared",
          name: "cuda-handbook",
          kind: "shared",
          autoGrantNewCampaigns: true,
          itemCount: 14,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/kb/collections/col_1/upload") && method === "POST") {
      return new Response(
        JSON.stringify({
          itemId: "99",
          versionId: "v_99",
          collectionId: "col_1",
          path: "uploads/notes.pdf",
          filename: "notes.pdf",
          mime: "application/pdf",
          rawSha256: "a".repeat(64),
          sizeBytes: 9,
          extractedChars: 42,
          pages: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/kb/collections") && method === "GET") {
      return new Response(
        JSON.stringify({
          collections: [
            {
              collectionId: "col_priv",
              name: "thermy-memory",
              kind: "private",
              autoGrantNewCampaigns: false,
              itemCount: 7,
            },
            {
              collectionId: "col_shared",
              name: "cuda-handbook",
              kind: "shared",
              autoGrantNewCampaigns: true,
              itemCount: 14,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/v1/kb/tree") && method === "GET") {
      return new Response(
        JSON.stringify({
          collectionId: "col_1",
          prefix: "",
          entries: [
            { path: "attempt-log", name: "attempt-log", type: "folder", virtual: true },
            {
              path: "lessons/sm70-shared-mem.md",
              name: "sm70-shared-mem.md",
              type: "file",
              itemId: "42",
              kind: "lesson",
              title: "SM70 Shared Memory Bank Conflicts",
              virtual: false,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/kb/items/42") && method === "PATCH") {
      return new Response(
        JSON.stringify({
          item: {
            itemId: "42",
            collectionId: "col_1",
            slot: "owner",
            kind: "lesson",
            path: "lessons/cuda.md",
            version: 3,
            title: "Updated CUDA lesson",
            content: "Pad shared memory rows by +1.",
            authority: 90,
            updatedAt: "2026-12-07T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/kb/items/42") && method === "DELETE") {
      return new Response(JSON.stringify({ itemId: "42", collectionId: "col_1", deleted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/tokens") && method === "POST") {
      return new Response(
        JSON.stringify({
          grant: {
            id: "grant_thermy",
            label: "thermy-ops",
            principalKind: "delegated_agent",
            capabilities: ["runs:read", "kb:read", "kb:write"],
            scope: { collectionIds: ["col_priv"] },
            grantedBy: "owner",
          },
          token: "demo-token-placeholder",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: url } }), {
      status: 404,
    });
  };

  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-p1-"));
  try {
    const io = {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: mockFetch,
    };

    // 2. `thermite runs set-frontier` (pin & unpin via null)
    const pinRes = await invokeCli(
      ["runs", "set-frontier", "run_1", "--attempt-id", "att_5", "--reason", "good base", "--json"],
      io,
    );
    assert.equal(pinRes.code, 0, pinRes.stderr);
    assert.equal(
      (pinRes.json as { pinnedBaseAttemptId: string | null }).pinnedBaseAttemptId,
      "att_5",
    );

    const unpinRes = await invokeCli(
      ["runs", "set-frontier", "run_1", "--attempt-id", "null", "--json"],
      io,
    );
    assert.equal(unpinRes.code, 0, unpinRes.stderr);
    assert.equal(
      (unpinRes.json as { pinnedBaseAttemptId: string | null }).pinnedBaseAttemptId,
      null,
    );
    assert.deepEqual(seen.at(-1)?.body, { attemptId: null });

    // 3. `thermite ideas list|enqueue|update|dismiss` + table output
    const ideasListText = await invokeCli(["ideas", "list", "run_1"], io);
    assert.equal(ideasListText.code, 0, ideasListText.stderr);
    assert.equal(ANSI_RE.test(ideasListText.stdout), false);
    assert.match(ideasListText.stdout, /idea:run_1:12/);
    assert.match(ideasListText.stdout, /urgent/);
    assert.match(ideasListText.stdout, /teacher/);
    assert.match(ideasListText.stdout, /goal-fp16,goal-perf/);
    assert.match(ideasListText.stdout, /Fuse shared-memory transpose kernel/);

    const enqueueRes = await invokeCli(
      [
        "ideas",
        "enqueue",
        "run_1",
        "--title",
        "Fuse shared-memory transpose kernel",
        "--priority",
        "high",
        "--target-goal-ids",
        "goal-fp16,goal-perf",
        "--files-hint",
        "src/transpose.cu",
        "--json",
      ],
      io,
    );
    assert.equal(enqueueRes.code, 0, enqueueRes.stderr);
    assert.deepEqual(seen.at(-1)?.body, {
      title: "Fuse shared-memory transpose kernel",
      priority: "high",
      targetGoalIds: ["goal-fp16", "goal-perf"],
      filesHint: ["src/transpose.cu"],
    });

    const updateRes = await invokeCli(
      [
        "ideas",
        "update",
        "run_1",
        "idea:run_1:12",
        "--priority",
        "high",
        "--lane-id",
        "null",
        "--json",
      ],
      io,
    );
    assert.equal(updateRes.code, 0, updateRes.stderr);
    assert.deepEqual(seen.at(-1)?.body, { priority: "high", laneId: null });

    const dismissRes = await invokeCli(
      ["ideas", "dismiss", "run_1", "idea:run_1:12", "--reason", "obsolete", "--json"],
      io,
    );
    assert.equal(dismissRes.code, 0, dismissRes.stderr);
    assert.equal((dismissRes.json as { idea: { status: string } }).idea.status, "dismissed");

    // 4. `thermite kb collections-list|collection-update|tree|item-update|item-delete|item-upload`
    const colsText = await invokeCli(["kb", "collections-list"], io);
    assert.equal(colsText.code, 0, colsText.stderr);
    assert.equal(ANSI_RE.test(colsText.stdout), false);
    assert.match(colsText.stdout, /thermy-memory/);
    assert.match(colsText.stdout, /private/);
    assert.match(colsText.stdout, /cuda-handbook/);
    assert.match(colsText.stdout, /\byes\b/);

    const colUpd = await invokeCli(
      ["kb", "collection-update", "col_shared", "--auto-grant-new-campaigns", "true", "--json"],
      io,
    );
    assert.equal(colUpd.code, 0, colUpd.stderr);
    assert.deepEqual(seen.at(-1)?.body, { autoGrantNewCampaigns: true });

    const treeText = await invokeCli(
      ["kb", "tree", "--collection-id", "col_1", "--prefix", "lessons/", "--depth", "2"],
      io,
    );
    assert.equal(treeText.code, 0, treeText.stderr);
    assert.equal(ANSI_RE.test(treeText.stdout), false);
    assert.ok(seen.at(-1)?.url.includes("collectionId=col_1"));
    assert.ok(seen.at(-1)?.url.includes("prefix=lessons%2F"));
    assert.match(treeText.stdout, /attempt-log\//);
    assert.match(treeText.stdout, /read-only/);
    assert.match(treeText.stdout, /lessons\/sm70-shared-mem\.md/);

    const itemUpd = await invokeCli(
      [
        "kb",
        "item-update",
        "42",
        "--path",
        "lessons/cuda.md",
        "--kind",
        "lesson",
        "--expected-version",
        "2",
        "--json",
      ],
      io,
    );
    assert.equal(itemUpd.code, 0, itemUpd.stderr);
    assert.deepEqual(seen.at(-1)?.body, {
      path: "lessons/cuda.md",
      kind: "lesson",
      expectedVersion: 2,
    });

    const itemDel = await invokeCli(["kb", "item-delete", "42", "--json"], io);
    assert.equal(itemDel.code, 0, itemDel.stderr);
    assert.equal((itemDel.json as { deleted: boolean }).deleted, true);

    const binPath = join(dir, "notes.pdf");
    const rawBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
    await writeFile(binPath, rawBytes);
    const itemUp = await invokeCli(
      [
        "kb",
        "item-upload",
        "col_1",
        "--filename",
        "notes.pdf",
        "--mime",
        "application/pdf",
        "--kind",
        "doc",
        "--content-base64",
        `@${binPath}`,
        "--json",
      ],
      io,
    );
    assert.equal(itemUp.code, 0, itemUp.stderr);
    assert.deepEqual(seen.at(-1)?.body, {
      filename: "notes.pdf",
      mime: "application/pdf",
      kind: "doc",
      contentBase64: rawBytes.toString("base64"),
    });

    // 5. `thermite tokens create` with `PolicyScope.collectionIds`
    const tokRes = await invokeCli(
      [
        "tokens",
        "create",
        "--label",
        "thermy-ops",
        "--principal-kind",
        "delegated_agent",
        "--profile",
        "autonomous_delegate",
        "--scope",
        JSON.stringify({ collectionIds: ["col_priv"] }),
        "--json",
      ],
      io,
    );
    assert.equal(tokRes.code, 0, tokRes.stderr);
    assert.deepEqual((seen.at(-1)?.body as { scope?: unknown })?.scope, {
      collectionIds: ["col_priv"],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI P2: init --mode goal multi-goal scaffold and remote Smart-HTTP pull (--frontier, --attempt, --clone, GIT_CONFIG_COUNT) (REQ-098, REQ-100, GOAL-22)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-p2-"));
  try {
    // 1. `thermite init --mode goal` scaffolds realistic build + check + multi-goal skeleton with zero score: leak
    const goalYamlPath = join(dir, "goal.yaml");
    const initGoal = await invokeCli(
      ["init", "--mode", "goal", "--name", "cuda-port", "--out", goalYamlPath, "--json"],
      { cwd: dir },
    );
    assert.equal(initGoal.code, 0, initGoal.stderr);
    const goalYaml = await readFile(goalYamlPath, "utf8");
    assert.match(goalYaml, /^mode: goal$/m);
    assert.match(goalYaml, /^build: /m);
    assert.match(goalYaml, /^check: /m);
    assert.match(goalYaml, /^goals:$/m);
    assert.match(goalYaml, /watchPaths:/);
    assert.match(goalYaml, /metric:\s*time_ms,\s*op:\s*"<=",\s*value:\s*100/);
    assert.doesNotMatch(goalYaml, /^score:/m);
    const parsedGoal = parseCampaignYaml(goalYaml, { strict: true });
    assert.equal(parsedGoal.valid, true, parsedGoal.errors.join("; "));
    assert.equal(parsedGoal.manifest?.scoreExplicit, undefined);
    assert.ok((parsedGoal.manifest?.goals?.length ?? 0) >= 2);
    assert.ok(parsedGoal.manifest?.goals?.every((g) => (g.watchPaths?.length ?? 0) > 0));

    // Research init scaffolds objective + structured question with targetGrade cleanly
    const resYamlPath = join(dir, "research.yaml");
    const initRes = await invokeCli(
      ["init", "--mode", "research", "--name", "attn-survey", "--out", resYamlPath, "--json"],
      { cwd: dir },
    );
    assert.equal(initRes.code, 0, initRes.stderr);
    const resYaml = await readFile(resYamlPath, "utf8");
    assert.match(resYaml, /^objective: /m);
    const parsedRes = parseCampaignYaml(resYaml, { strict: true });
    assert.equal(parsedRes.valid, true, parsedRes.errors.join("; "));

    // 2. Remote `thermite pull <runId>` over non-loopback HTTPS with GIT_CONFIG_COUNT env (never argv)
    const calls: ExecCommandInput[] = [];
    const mockGitExec = async (cmd: ExecCommandInput) => {
      calls.push(cmd);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const fakeToken = "test-cli-pull-token-123456";
    const remoteBaseIo: CliIo = {
      cwd: dir,
      env: {
        THERMITE_URL: "https://control.example.com",
        THERMITE_TOKEN: fakeToken,
      },
      execCommand: mockGitExec,
    };

    // 2a. Default fetch against remote HTTPS URL (no loopback restriction)
    const defPull = await invokeCli(["pull", "run_42", "--json"], remoteBaseIo);
    assert.equal(defPull.code, 0, defPull.stderr);
    assert.deepEqual(defPull.json, {
      runId: "run_42",
      remoteUrl: "https://control.example.com/git/runs/run_42.git",
      mode: "fetch",
      target: "head",
      refspec: "+HEAD:refs/thermite/runs/run_42/head",
      localRef: "refs/thermite/runs/run_42/head",
      authenticated: true,
    });
    assert.equal(calls.length, 1);
    const c0 = calls[0];
    assert.ok(c0);
    assert.equal(c0.file, "git");
    assert.ok(c0.args.includes("core.hooksPath=/dev/null"));
    assert.ok(c0.args.includes("protocol.ext.allow=never"));
    assert.ok(c0.args.includes("https://control.example.com/git/runs/run_42.git"));
    assert.ok(c0.args.includes("+HEAD:refs/thermite/runs/run_42/head"));
    // Token MUST NEVER appear in argv
    assert.equal(
      c0.args.some((a) => a.includes(fakeToken) || a.toLowerCase().includes("extraheader")),
      false,
      "API token or http.extraHeader must never be passed in git argv",
    );
    // Token MUST be passed strictly via GIT_CONFIG_COUNT env
    assert.equal(c0.env?.GIT_TERMINAL_PROMPT, "0");
    assert.equal(c0.env?.GIT_CONFIG_COUNT, "1");
    assert.equal(c0.env?.GIT_CONFIG_KEY_0, "http.extraHeader");
    assert.equal(c0.env?.GIT_CONFIG_VALUE_0, `Authorization: Bearer ${fakeToken}`);

    // 2b. `--frontier` appends cleanly after pre-existing GIT_CONFIG_COUNT entries
    calls.length = 0;
    const frontPull = await invokeCli(["pull", "run_42", "--frontier", "--json"], {
      ...remoteBaseIo,
      env: {
        ...remoteBaseIo.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.sslVerify",
        GIT_CONFIG_VALUE_0: "true",
      },
    });
    assert.equal(frontPull.code, 0, frontPull.stderr);
    assert.equal((frontPull.json as { target: string }).target, "frontier");
    assert.equal(calls.length, 1);
    assert.ok(
      calls[0]?.args.includes(
        "+refs/thermite/runs/run_42/frontier/*:refs/thermite/runs/run_42/frontier/*",
      ),
    );
    assert.equal(calls[0]?.env?.GIT_CONFIG_COUNT, "2");
    assert.equal(calls[0]?.env?.GIT_CONFIG_KEY_1, "http.extraHeader");
    assert.equal(calls[0]?.env?.GIT_CONFIG_VALUE_1, `Authorization: Bearer ${fakeToken}`);

    // 2c. `--attempt <id>` fetches pinned attempt ref
    calls.length = 0;
    const attPull = await invokeCli(
      ["pull", "run_42", "--attempt", "att_9", "--json"],
      remoteBaseIo,
    );
    assert.equal(attPull.code, 0, attPull.stderr);
    assert.equal((attPull.json as { target: string; attemptId: string }).target, "attempt");
    assert.equal((attPull.json as { attemptId: string }).attemptId, "att_9");
    assert.ok(
      calls[0]?.args.includes(
        "+refs/thermite/runs/run_42/attempts/att_9:refs/thermite/runs/run_42/attempts/att_9",
      ),
    );

    // 2d. `--clone <dir>` and `--clone <dir> --frontier`
    calls.length = 0;
    const cloneDir = join(dir, "cloned-run");
    const clonePull = await invokeCli(
      ["pull", "run_42", "--clone", cloneDir, "--json"],
      remoteBaseIo,
    );
    assert.equal(clonePull.code, 0, clonePull.stderr);
    assert.equal((clonePull.json as { mode: string; cloneDir: string }).mode, "clone");
    assert.equal((clonePull.json as { cloneDir: string }).cloneDir, cloneDir);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.args.includes("clone"));
    assert.ok(calls[0]?.args.includes(cloneDir));

    calls.length = 0;
    const cloneFrontDir = join(dir, "cloned-frontier");
    const cloneFront = await invokeCli(
      ["pull", "run_42", "--clone", cloneFrontDir, "--frontier", "--json"],
      remoteBaseIo,
    );
    assert.equal(cloneFront.code, 0, cloneFront.stderr);
    assert.equal(calls.length, 3);
    assert.ok(calls[0]?.args.includes("clone"));
    assert.ok(calls[1]?.args.includes("fetch"));
    assert.equal(calls[1]?.cwd, cloneFrontDir);
    assert.ok(calls[2]?.args.includes("checkout"));
    assert.ok(calls[2]?.args.includes("FETCH_HEAD"));
    assert.equal(calls[2]?.cwd, cloneFrontDir);

    // 2e. Validation guards and token redaction on git error
    assert.equal(
      (await invokeCli(["pull", "run_42", "--frontier", "--attempt", "att_1"], remoteBaseIo)).code,
      2,
    );
    assert.equal(
      (await invokeCli(["pull", "run_42", "--clone", cloneDir, "--out", "x.bundle"], remoteBaseIo))
        .code,
      2,
    );
    assert.equal((await invokeCli(["pull", "../escape"], remoteBaseIo)).code, 2);

    const failPull = await invokeCli(["pull", "run_42"], {
      ...remoteBaseIo,
      execCommand: async () => ({
        exitCode: 128,
        stdout: "",
        stderr: `fatal: auth failed for Authorization: Bearer ${fakeToken}`,
      }),
    });
    assert.equal(failPull.code, 1);
    assert.doesNotMatch(failPull.stderr, new RegExp(fakeToken));
    assert.match(failPull.stderr, /\[redacted\]/);

    // 3. Compose `thermite logs control --dry-run` remains cleanly separated
    const composeLogs = await invokeCli(["logs", "control", "--dry-run", "--json"], { cwd: dir });
    assert.equal(composeLogs.code, 0, composeLogs.stderr);
    assert.equal((composeLogs.json as { action: string }).action, "logs");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI Wave A: thermite init --template (online client, offline bundled fallback, overwrite guard, invalid IDs, --json)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-init-tpl-"));
  try {
    const remoteYaml = [
      "name: cuda-fp8-gemm",
      "mode: goal",
      "device: cuda",
      "editable_paths:",
      "  - kernels/**",
      "build: cmake --build build -j",
      "goals:",
      "  - id: g_compile",
      "    run: cmake --build build --target fp8_gemm",
      "",
    ].join("\n");

    const seenUrls: string[] = [];
    const onlineFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith("/v1/templates/cuda-fp8-gemm")) {
        return new Response(
          JSON.stringify({
            id: "cuda-fp8-gemm",
            name: "FP8 CUDA GEMM Kernel",
            mode: "goal",
            categories: ["gpu-kernels"],
            tags: ["cuda", "fp8", "gemm"],
            summary: "Multi-goal CUDA kernel starter.",
            yamlUrl: "https://usethermite.com/examples/gpu-kernels/cuda-fp8-gemm/thermite.yaml",
            sha256: "740dd3f404d547d295df84a60e5d126f6d6607bb1501120ef1bcff0fdaaaac7a",
            device: "cuda",
            yaml: remoteYaml,
            source: "remote",
            offlineMode: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          error: { code: "NOT_FOUND", message: 'Template "missing-one" not found.' },
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Online via Control client (`templates.get`) + `--json` + default `thermite.yaml` path
    const onlineRes = await invokeCli(["init", "--template", "cuda-fp8-gemm", "--json"], {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: onlineFetch,
    });
    assert.equal(onlineRes.code, 0, onlineRes.stderr);
    assert.equal(seenUrls.at(-1), "http://127.0.0.1:8800/v1/templates/cuda-fp8-gemm");
    assert.deepEqual(onlineRes.json, {
      path: join(dir, "thermite.yaml"),
      name: "cuda-fp8-gemm",
      mode: "goal",
      template: "cuda-fp8-gemm",
      source: "remote",
      overwritten: false,
    });
    const writtenOnline = await readFile(join(dir, "thermite.yaml"), "utf8");
    assert.equal(parseCampaignYaml(writtenOnline, { strict: true }).valid, true);
    assert.match(writtenOnline, /name: cuda-fp8-gemm/);

    // 2. No-overwrite guard without `--force`, then `--force` + `--name` override
    const noForce = await invokeCli(["init", "--template", "cuda-fp8-gemm"], {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800" },
      fetch: onlineFetch,
    });
    assert.equal(noForce.code, 1);
    assert.match(noForce.stderr, /File exists/i);

    const forced = await invokeCli(
      ["init", "--template", "cuda-fp8-gemm", "--name", "my-hopper-gemm", "--force", "--json"],
      {
        cwd: dir,
        env: { THERMITE_URL: "http://127.0.0.1:8800" },
        fetch: onlineFetch,
      },
    );
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal((forced.json as { name: string; overwritten: boolean }).name, "my-hopper-gemm");
    assert.equal((forced.json as { overwritten: boolean }).overwritten, true);
    const writtenCustom = await readFile(join(dir, "thermite.yaml"), "utf8");
    assert.match(writtenCustom, /^name: my-hopper-gemm$/m);
    assert.equal(parseCampaignYaml(writtenCustom, { strict: true }).valid, true);

    // 3. Offline fallback to bundled `examples/registry.json` with SHA-256 verification
    const offlineFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8800");
    };
    const offlineOut = join(dir, "offline-research.yaml");
    const offlineRes = await invokeCli(
      ["init", "--template", "kv-cache-survey", "--out", offlineOut, "--json"],
      {
        cwd: dir,
        env: {},
        fetch: offlineFetch,
      },
    );
    assert.equal(offlineRes.code, 0, offlineRes.stderr);
    assert.deepEqual(offlineRes.json, {
      path: offlineOut,
      name: "kv-cache-quant-survey",
      mode: "research",
      template: "kv-cache-survey",
      source: "bundled",
      overwritten: false,
    });
    const offlineYaml = await readFile(offlineOut, "utf8");
    const strictOffline = parseCampaignYaml(offlineYaml, { strict: true });
    assert.equal(strictOffline.valid, true, strictOffline.errors.join("; "));
    assert.deepEqual(strictOffline.errors, []);

    // 4. Online 404 NOT_FOUND and offline unknown template ID both fail cleanly (exit 1)
    const missingOnline = await invokeCli(
      ["init", "--template", "missing-one", "--out", join(dir, "m1.yaml")],
      {
        cwd: dir,
        env: { THERMITE_URL: "http://127.0.0.1:8800" },
        fetch: onlineFetch,
      },
    );
    assert.equal(missingOnline.code, 1);
    assert.match(missingOnline.stderr, /not found/i);
    assert.equal(existsSync(join(dir, "m1.yaml")), false);

    const missingOffline = await invokeCli(
      ["init", "--template", "does-not-exist", "--out", join(dir, "m2.yaml")],
      {
        cwd: dir,
        env: {},
        fetch: offlineFetch,
      },
    );
    assert.equal(missingOffline.code, 1);
    assert.match(missingOffline.stderr, /Unknown template "does-not-exist"/);
    assert.match(missingOffline.stderr, /matmul-cpu/);
    assert.equal(existsSync(join(dir, "m2.yaml")), false);

    // 5. Validation errors (exit 2): malformed template slug or combining --template with --mode
    const badSlug = await invokeCli(["init", "--template", "../escape"], {
      cwd: dir,
      env: {},
      fetch: offlineFetch,
    });
    assert.equal(badSlug.code, 2);
    const conflictMode = await invokeCli(["init", "--template", "matmul-cpu", "--mode", "goal"], {
      cwd: dir,
      env: {},
      fetch: offlineFetch,
    });
    assert.equal(conflictMode.code, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI Wave D: thermite explorer export (streaming stdout JSONL, --out CSV + --json, truncation trailer, validation & 403 redaction)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-exp-export-"));
  try {
    // 1. `thermite explorer --help` lists generated views subcommands AND ergonomic `export`.
    const grpHelp = await invokeCli(["explorer", "--help"], { cwd: dir, env: {} });
    assert.equal(grpHelp.code, 0, grpHelp.stderr);
    assert.match(grpHelp.stdout, /\bexport\b/);
    assert.match(grpHelp.stdout, /\bviews\b/);

    const expHelp = await invokeCli(["explorer", "export", "--help"], { cwd: dir, env: {} });
    assert.equal(expHelp.code, 0, expHelp.stderr);
    assert.match(expHelp.stdout, /1,000 rows in OSS/);
    assert.match(expHelp.stdout, /50,000 rows/);
    assert.match(expHelp.stdout, /distill-sft/);
    for (const flag of [
      "--format",
      "--query",
      "--run",
      "--since",
      "--until",
      "--include-payloads",
      "--out",
    ]) {
      assert.ok(expHelp.stdout.includes(flag), `explorer export --help missing ${flag}`);
    }
    const logsEntry = ERGONOMIC_CLI_COMMANDS.find((c) => c.command === "logs");
    assert.ok(
      logsEntry?.summary.includes("logs query|facets|context|tail"),
      "logs ergonomic command summary must not be truncated at pipe delimiter",
    );

    // 2. Streaming JSONL to stdout with --query, --run, --since, --until, --include-payloads.
    const seen: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seen.push({ url, method: init?.method ?? "GET", headers, body });

      if (body.runId === "run_forbidden") {
        return new Response(
          JSON.stringify({
            error: {
              code: "FORBIDDEN",
              message: "Out-of-scope run for token thm_tok_secret_exp_99",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }

      const encoder = new TextEncoder();
      if (body.format === "csv") {
        const chunks = [
          encoder.encode("id,atMs,source,message\r\n"),
          encoder.encode('log_1,1733558400000,attempt_log,"\'=SUM(A1)"\r\n'),
        ];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8" },
        });
      }

      const lines = [
        `${JSON.stringify({ id: "log_1", source: "llm_request", runId: body.runId ?? "run_1" })}\n`,
        ...(body.query === "truncated_case"
          ? [
              `${JSON.stringify({
                _thermiteExportNotice: "truncated",
                reason: "max_rows",
                rowsWritten: 50_000,
                bytesWritten: 2048,
                nextCursor: "cur_next",
              })}\n`,
            ]
          : []),
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const l of lines) controller.enqueue(encoder.encode(l));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/x-ndjson; charset=utf-8" },
      });
    };

    const stdoutRes = await invokeCli(
      [
        "explorer",
        "export",
        "--format",
        "jsonl",
        "--query",
        "level:error,warn",
        "--run",
        "run_wave_d",
        "--since",
        "1733550000000",
        "--until",
        "2026-12-08T12:00:00Z",
        "--include-payloads",
      ],
      {
        cwd: dir,
        env: { THERMITE_URL: "http://127.0.0.1:8800", THERMITE_TOKEN: "thm_tok_secret_exp_99" },
        fetch: mockFetch,
      },
    );
    assert.equal(stdoutRes.code, 0, stdoutRes.stderr);
    assert.equal(seen[0]?.url, "http://127.0.0.1:8800/v1/explorer/export");
    assert.equal(seen[0]?.method, "POST");
    assert.equal(seen[0]?.headers.get("authorization"), "Bearer thm_tok_secret_exp_99");
    assert.equal(seen[0]?.body.format, "jsonl");
    assert.equal(seen[0]?.body.query, "level:error,warn");
    assert.equal(seen[0]?.body.runId, "run_wave_d");
    assert.equal(seen[0]?.body.sinceMs, 1_733_550_000_000);
    assert.equal(seen[0]?.body.untilMs, Date.parse("2026-12-08T12:00:00Z"));
    assert.equal(seen[0]?.body.includePayloads, true);
    assert.match(stdoutRes.stdout, /"id":"log_1"/);

    // 3. Streaming CSV to --out with --json returns structured metadata.
    const csvOut = join(dir, "exports", "logs.csv");
    const csvRes = await invokeCli(
      ["explorer", "export", "--format", "csv", "--out", csvOut, "--json"],
      {
        cwd: dir,
        env: { THERMITE_URL: "http://127.0.0.1:8800" },
        fetch: mockFetch,
      },
    );
    assert.equal(csvRes.code, 0, csvRes.stderr);
    const csvMeta = csvRes.json as {
      outPath: string;
      format: string;
      bytesWritten: number;
      truncated: boolean;
    };
    assert.equal(csvMeta.outPath, csvOut);
    assert.equal(csvMeta.format, "csv");
    assert.equal(csvMeta.truncated, false);
    assert.ok(csvMeta.bytesWritten > 0);
    const csvDisk = await readFile(csvOut, "utf8");
    assert.match(csvDisk, /^id,atMs,source,message\r\n/);
    assert.match(csvDisk, /'=SUM\(A1\)/);

    // 4. Streaming JSONL to --out detects truncation notice trailer.
    const truncOut = join(dir, "exports", "trunc.jsonl");
    const truncRes = await invokeCli(
      [
        "explorer",
        "export",
        "--format",
        "jsonl",
        "--query",
        "truncated_case",
        "--since",
        "24h",
        "--out",
        truncOut,
        "--json",
      ],
      {
        cwd: dir,
        env: { THERMITE_URL: "http://127.0.0.1:8800" },
        fetch: mockFetch,
      },
    );
    assert.equal(truncRes.code, 0, truncRes.stderr);
    const truncMeta = truncRes.json as { truncated: boolean; notice?: { reason: string } };
    assert.equal(truncMeta.truncated, true);
    assert.equal(truncMeta.notice?.reason, "max_rows");

    // 5. Validation errors exit 2; 403 exits 1 with token redaction.
    assert.equal(
      (
        await invokeCli(["explorer", "export", "--format", "xml"], {
          cwd: dir,
          env: {},
          fetch: mockFetch,
        })
      ).code,
      2,
    );
    assert.equal(
      (
        await invokeCli(["explorer", "export", "--since", "2000", "--until", "1000"], {
          cwd: dir,
          env: {},
          fetch: mockFetch,
        })
      ).code,
      2,
    );
    assert.equal(
      (
        await invokeCli(["explorer", "export", "--since", "not-a-date"], {
          cwd: dir,
          env: {},
          fetch: mockFetch,
        })
      ).code,
      2,
    );

    const forbRes = await invokeCli(["explorer", "export", "--run", "run_forbidden"], {
      cwd: dir,
      env: { THERMITE_URL: "http://127.0.0.1:8800", THERMITE_TOKEN: "thm_tok_secret_exp_99" },
      fetch: mockFetch,
    });
    assert.equal(forbRes.code, 1);
    assert.equal(forbRes.stderr.includes("thm_tok_secret_exp_99"), false);
    assert.match(forbRes.stderr, /\[redacted\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Track A (A7): thermite join parses repeatable --device-plugin, rejects invalid slugs, and forwards devicePluginSlugs", async () => {
  const parsed = await parseJoinFlags([
    "join",
    "https://control.example",
    "--device-plugin",
    "device-rocm",
    "--device-plugin",
    "device-vulkan",
    "--device-plugin",
    "device-rocm",
  ]);
  assert.deepEqual(parsed.devicePlugins, ["device-rocm", "device-vulkan"]);

  await assert.rejects(
    parseJoinFlags(["join", "https://control.example", "--device-plugin", "../escape"]),
    /Invalid device plugin/,
  );

  let receivedSlugs: readonly string[] | undefined;
  const res = await invokeCli(
    [
      "join",
      "https://control.example",
      "--token",
      "thm_join_devplug",
      "--device-plugin",
      "device-rocm",
      "--skip-service",
      "--json",
    ],
    {
      env: {},
      joinMachine: async (opts: JoinOptions): Promise<JoinResult> => {
        receivedSlugs = opts.devicePluginSlugs;
        return {
          machineId: "m_devplug",
          publicKey: "UD_MOCK",
          nkeyPath: "/tmp/runner.nk",
          configPath: "/tmp/runner.json",
          config: {
            machineId: "m_devplug",
            controlUrl: opts.controlUrl,
            natsUrl: "nats://127.0.0.1:4222",
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            ...(opts.devicePluginSlugs ? { devicePlugins: opts.devicePluginSlugs } : {}),
          },
          devices: [],
          wallProof: {
            passed: true,
            proofDigest: "sha256:test",
            detail: "ok",
            report: {
              ok: true,
              wallId: "wall-host",
              boundary: "app",
              probes: {},
              skipped: [],
            },
          },
        };
      },
    },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(receivedSlugs, ["device-rocm"]);
});

test("CLI dynamic plugin dispatch: custom `thermite plugin ...` cli.command paths and subcommand `--url` forwarding", async () => {
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  const catalog = {
    actions: [
      {
        name: "thermy.permissions.get",
        group: "thermy",
        summary: "Read Thermy permissions.",
        capability: "thermy:read",
        http: { method: "GET", path: "/v1/plugins/thermy/permissions" },
        cli: { command: "thermite plugin thermy permissions" },
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "thermy.permissions.set_mode",
        group: "thermy",
        summary: "Set Thermy permission mode.",
        capability: "thermy:write",
        http: { method: "POST", path: "/v1/plugins/thermy/permissions/mode" },
        cli: { command: "thermite plugin thermy permissions-mode" },
        inputSchema: {
          type: "object",
          properties: { mode: { type: "string", enum: ["ask", "auto", "yolo"] } },
          required: ["mode"],
        },
      },
      {
        name: "web.fetch",
        group: "web",
        summary: "Fetch a URL through Control.",
        capability: "web:use",
        http: { method: "POST", path: "/v1/plugins/web/fetch" },
        cli: { command: "thermite web fetch" },
        inputSchema: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
        },
      },
    ],
  };

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, ...(body !== undefined ? { body } : {}) });
    if (url === "http://127.0.0.1:8899/v1/catalog.json") {
      return new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "http://127.0.0.1:8899/v1/plugins/thermy/permissions") {
      return new Response(JSON.stringify({ mode: "ask" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "http://127.0.0.1:8899/v1/plugins/thermy/permissions/mode") {
      return new Response(JSON.stringify({ ok: true, mode: (body as { mode?: string })?.mode }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "http://127.0.0.1:8899/v1/plugins/web/fetch") {
      return new Response(JSON.stringify({ ok: true, fetched: (body as { url?: string })?.url }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { message: `unexpected ${url}` } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  // 1. Custom `cli.command: "thermite plugin thermy ..."` paths dispatch cleanly
  const permsRes = await invokeCli(["plugin", "thermy", "permissions", "--json"], {
    env: { THERMITE_URL: "http://127.0.0.1:8899" },
    fetch: mockFetch,
  });
  assert.equal(permsRes.code, 0, permsRes.stderr);
  assert.deepEqual(permsRes.json, { mode: "ask" });

  const modeRes = await invokeCli(
    ["plugin", "thermy", "permissions-mode", "--mode", "ask", "--json"],
    {
      env: { THERMITE_URL: "http://127.0.0.1:8899" },
      fetch: mockFetch,
    },
  );
  assert.equal(modeRes.code, 0, modeRes.stderr);
  assert.deepEqual(modeRes.json, { ok: true, mode: "ask" });

  // 2. Subcommand `--url` is forwarded to `web.fetch` instead of hijacking Control baseUrl
  const fetchEnvRes = await invokeCli(
    ["plugin", "web.fetch", "--url", "https://example.com/", "--json"],
    {
      env: { THERMITE_URL: "http://127.0.0.1:8899" },
      fetch: mockFetch,
    },
  );
  assert.equal(fetchEnvRes.code, 0, fetchEnvRes.stderr);
  assert.deepEqual(fetchEnvRes.json, { ok: true, fetched: "https://example.com/" });

  // 3. Explicit leading `--url <control>` + subcommand `--url <target>` both work cleanly
  const fetchDualRes = await invokeCli(
    [
      "--url",
      "http://127.0.0.1:8899",
      "plugin",
      "web.fetch",
      "--url",
      "https://example.com/docs",
      "--json",
    ],
    {
      env: {},
      fetch: mockFetch,
    },
  );
  assert.equal(fetchDualRes.code, 0, fetchDualRes.stderr);
  assert.deepEqual(fetchDualRes.json, { ok: true, fetched: "https://example.com/docs" });
  assert.ok(
    requests.every((r) => r.url.startsWith("http://127.0.0.1:8899/")),
    `Global --url hijack leaked request outside Control: ${JSON.stringify(requests)}`,
  );
});

test("CLI nullable array flag (--devices null) sends explicit null instead of crashing", async () => {
  let seenBody: unknown;
  let seenUrl = "";
  let seenMethod = "";
  const res = await invokeCli(["machines", "local-host-configure", "--devices", "null", "--json"], {
    env: { THERMITE_URL: "http://127.0.0.1:8800" },
    fetch: async (input, init) => {
      seenUrl = String(input);
      seenMethod = init?.method ?? "GET";
      seenBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return new Response(
        JSON.stringify({
          queued: true,
          requestId: "req-local-1",
          devices: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(seenMethod, "POST");
  assert.ok(seenUrl.endsWith("/v1/machines/local-host/configure"));
  assert.deepEqual(seenBody, { devices: null });
});

test("CLI join/pair --artifact-plugin, --no-artifact-plugins, machines set-artifact-plugins, and join.sh --dry-run (REQ-193)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-cli-art-plugins-"));
  const joinCalls: JoinOptions[] = [];
  const mockJoin = async (opts: JoinOptions): Promise<JoinResult> => {
    joinCalls.push(opts);
    return {
      machineId: "m-cli-art",
      publicKey: "UDUMMYKEY",
      nkeyPath: join(opts.configDir, "runner.nk"),
      configPath: join(opts.configDir, "runner.json"),
      config: {
        machineId: "m-cli-art",
        controlUrl: opts.controlUrl,
        natsUrl: "nats://127.0.0.1:4222",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      },
      devices: [],
      wallProof: {
        passed: true,
        proofDigest: "sha256:0000",
        detail: "ok",
        report: {
          ok: true,
          wallId: "wall-host",
          boundary: "app",
          probes: { isolation: "none" },
          skipped: [],
        },
      },
    };
  };

  try {
    // 1. Direct join forwards repeatable --artifact-plugin (deduplicated)
    const jAdd = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_tok_1",
        "--artifact-plugin",
        "artifact-alpha",
        "--artifact-plugin",
        "artifact-beta",
        "--artifact-plugin",
        "artifact-alpha",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jAdd.code, 0, jAdd.stderr);
    assert.deepEqual(joinCalls.at(-1)?.artifactPluginSlugs, ["artifact-alpha", "artifact-beta"]);
    assert.equal(joinCalls.at(-1)?.noArtifactPlugins, undefined);

    // 2. Direct join forwards --no-artifact-plugins
    const jNo = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_tok_2",
        "--no-artifact-plugins",
        "--skip-service",
        "--json",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(jNo.code, 0, jNo.stderr);
    assert.equal(joinCalls.at(-1)?.noArtifactPlugins, true);
    assert.equal(joinCalls.at(-1)?.artifactPluginSlugs, undefined);

    // 3. Pair flags parsing supports --artifact-plugin & --no-artifact-plugins and rejects conflict/bad slug
    const parsedPair = await parseJoinFlags(
      ["pair", "thm_pair_v1_demo", "--artifact-plugin", "artifact-alpha"],
      { cwd: dir, env: {} },
    );
    assert.deepEqual(parsedPair.artifactPlugins, ["artifact-alpha"]);
    const parsedPairNo = await parseJoinFlags(
      ["pair", "thm_pair_v1_demo", "--no-artifact-plugins"],
      { cwd: dir, env: {} },
    );
    assert.equal(parsedPairNo.noArtifactPlugins, true);

    const badConflict = await invokeCli(
      [
        "join",
        "http://127.0.0.1:8800",
        "--token",
        "thm_tok_3",
        "--artifact-plugin",
        "artifact-alpha",
        "--no-artifact-plugins",
      ],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(badConflict.code, 2);
    assert.match(badConflict.stderr, /Cannot combine/i);

    const badSlug = await invokeCli(
      ["join", "http://127.0.0.1:8800", "--token", "thm_tok_4", "--artifact-plugin", "../bad"],
      { cwd: dir, env: {}, joinMachine: mockJoin },
    );
    assert.equal(badSlug.code, 2);
    assert.match(badSlug.stderr, /Invalid artifact plugin/i);

    // 4. Auto-generated CLI includes thermite machines set-artifact-plugins
    const cmds = buildGeneratedCommands();
    const setCmd = cmds.find((c) => c.def.name === "machines.set_artifact_plugins");
    assert.ok(setCmd, "machines.set_artifact_plugins must exist in generated CLI");
    assert.equal(canonicalCliCommandPath(setCmd.def), "thermite machines set-artifact-plugins");

    // 5. join.sh --dry-run renders --artifact-plugin and --no-artifact-plugins
    const repoRoot = join(new URL(".", import.meta.url).pathname, "../../..");
    const joinSh = join(repoRoot, "join.sh");
    const dryAdd = execFileSync(
      "sh",
      [
        joinSh,
        "http://127.0.0.1:8800",
        "--token",
        "thm_dry_1",
        "--artifact-plugin",
        "artifact-alpha",
        "--artifact-plugin=artifact-beta",
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    assert.match(dryAdd, /--artifact-plugin artifact-alpha --artifact-plugin artifact-beta/);

    const dryNo = execFileSync(
      "sh",
      [
        joinSh,
        "http://127.0.0.1:8800",
        "--token",
        "thm_dry_2",
        "--no-artifact-plugins",
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    assert.match(dryNo, /--no-artifact-plugins/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
