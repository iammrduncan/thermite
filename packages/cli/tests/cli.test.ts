import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { CORE_ACTIONS } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { createPluginHost } from "@thermite/core/plugin";
import {
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  joinMachine,
} from "@thermite/runner";
import {
  createControlServer,
  createGitSyncPlugin,
  createMatmulSampleBareRepo,
} from "../../control/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../control/tests/helpers/pg-test.ts";
import {
  buildGeneratedCommands,
  type CliIo,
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

test("@thermite/cli resolves workspace @thermite/core version and covers all 35 CORE_ACTIONS", async () => {
  assert.equal(PACKAGE.name, "@thermite/cli");
  assert.equal(PACKAGE.version, THERMITE_VERSION);

  const generated = buildGeneratedCommands();
  assert.equal(generated.length, CORE_ACTIONS.length);
  assert.equal(generated.length, 35);
  const names = new Set(generated.map((c) => c.def.name));
  for (const def of CORE_ACTIONS) {
    assert.equal(names.has(def.name), true, `missing generated command for ${def.name}`);
  }

  // Every generated command renders per-command --help cleanly with exit code 0.
  for (const cmd of generated) {
    const res = await invokeCli([...cmd.canonicalPath, "--help"]);
    assert.equal(res.code, 0, `--help failed for ${cmd.def.name}: ${res.stderr}`);
    assert.ok(res.stdout.includes(cmd.def.summary), `summary missing for ${cmd.def.name}`);
    assert.equal(ANSI_RE.test(res.stdout), false);
  }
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
    initHelp.stdout.includes("--mode") && initHelp.stdout.includes("hill_climb|goal|research"),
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

    // 4. Rejects --out against non-loopback Control URL, while allowing pull without --out.
    const outRemote = join(dir, "remote.bundle");
    const remoteOut = await invokeCli(["pull", "run_1", "--out", outRemote], {
      cwd: dir,
      env: { THERMITE_URL: "https://control.example.com" },
      fetch: mockPullFetch(validBundle),
    });
    assert.equal(remoteOut.code, 1);
    assert.match(remoteOut.stderr, /non-loopback/i);
    assert.equal(existsSync(outRemote), false);

    const remoteNoOut = await invokeCli(["pull", "run_1", "--json"], {
      cwd: dir,
      env: { THERMITE_URL: "https://control.example.com" },
      fetch: mockPullFetch("/srv/bundles/run_1.bundle"),
    });
    assert.equal(remoteNoOut.code, 0, remoteNoOut.stderr);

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
    const upObj = up.json as { dryRun: boolean; file: string; args: string[] };
    assert.equal(upObj.dryRun, true);
    assert.equal(upObj.file, "podman");
    assert.deepEqual(upObj.args.slice(-2), ["up", "-d"]);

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
  } finally {
    await ctl.close();
    await bus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
