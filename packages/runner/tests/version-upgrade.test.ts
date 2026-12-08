import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createUser } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import { WebSocketServer } from "ws";
import {
  bootRunnerDaemon,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createNatsRunnerBus,
  createRunnerWorker,
  joinMachine,
  MAX_RUNNER_VERSION_LENGTH,
  normalizeRunnerVersion,
  PACKAGE,
  RUNNER_VERSION,
  type RunnerBus,
  type RunnerHeartbeat,
  type RunnerJobResult,
  readRunnerVersion,
  runActiveWallSelfTest,
  type WallCheckProof,
} from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RUNNER_PKG_JSON = resolve(REPO_ROOT, "packages/runner/package.json");
const JOIN_SH = resolve(REPO_ROOT, "join.sh");

type CmdResult = { status: number | null; stdout: string; stderr: string };

function runCmd(
  cmd: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string; detached?: boolean },
): Promise<CmdResult> {
  return new Promise((res, rej) => {
    const child = spawn(cmd, [...args], {
      cwd: opts?.cwd,
      env: opts?.env,
      detached: opts?.detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", rej);
    child.on("close", (status) => res({ status, stdout, stderr }));
  });
}

async function resolvePosixShell(): Promise<string> {
  const dash = await runCmd("sh", ["-c", "command -v dash >/dev/null 2>&1"]);
  return dash.status === 0 ? "dash" : "sh";
}

async function createMockSourceTree(
  rootDir: string,
  version: string,
  marker: string,
  opts?: { includeNodeModules?: boolean },
): Promise<void> {
  await mkdir(join(rootDir, "packages", "core"), { recursive: true });
  await mkdir(join(rootDir, "packages", "runner"), { recursive: true });
  await mkdir(join(rootDir, "packages", "cli", "src"), { recursive: true });
  await mkdir(join(rootDir, "plugins", "p2p-webrtc", "src"), { recursive: true });
  if (opts?.includeNodeModules !== false) {
    await mkdir(join(rootDir, "node_modules"), { recursive: true });
  }
  await writeFile(join(rootDir, "package.json"), '{"name":"thermite","type":"module"}\n', "utf8");
  await writeFile(join(rootDir, "package-lock.json"), "{}\n", "utf8");
  await writeFile(
    join(rootDir, "packages", "core", "package.json"),
    JSON.stringify({ name: "@thermite/core", version }, null, 2),
    "utf8",
  );
  await writeFile(
    join(rootDir, "packages", "runner", "package.json"),
    JSON.stringify({ name: "@thermite/runner", version }, null, 2),
    "utf8",
  );
  await writeFile(
    join(rootDir, "packages", "cli", "package.json"),
    JSON.stringify({ name: "@thermite/cli", version }, null, 2),
    "utf8",
  );
  await writeFile(
    join(rootDir, "plugins", "p2p-webrtc", "plugin.json"),
    '{"name":"p2p-webrtc","extensions":{"com.usethermite":{"runner":"./src/runner-adapter.ts"}}}\n',
    "utf8",
  );
  await writeFile(
    join(rootDir, "plugins", "p2p-webrtc", "src", "runner-adapter.ts"),
    `export const marker = ${JSON.stringify(marker)};\n`,
    "utf8",
  );
  await writeFile(
    join(rootDir, "packages", "cli", "src", "bin.ts"),
    `process.stdout.write(${JSON.stringify(`${marker}:${version}:`)} + process.argv.slice(2).join(" ") + "\\n");\n`,
    "utf8",
  );
}

async function seedEnrolledConfigDir(cfgDir: string): Promise<{
  runnerJsonPath: string;
  runnerNkPath: string;
  caPath: string;
  dedupPath: string;
  runnerJsonBytes: string;
  runnerNkBytes: string;
}> {
  await mkdir(cfgDir, { recursive: true, mode: 0o700 });
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  const runnerJsonBytes = `${JSON.stringify(
    {
      machineId: "m-upgrade-preserve-01",
      controlUrl: "https://control.example.test",
      natsUrl: "tls://198.51.100.10:4222",
      wsFallbackUrl: "wss://control.example.test/nats",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
    },
    null,
    2,
  )}\n`;
  const runnerNkBytes = `${seed}\n`;
  const runnerJsonPath = join(cfgDir, "runner.json");
  const runnerNkPath = join(cfgDir, "runner.nk");
  const caPath = join(cfgDir, "bus-ca.pem");
  const dedupPath = join(cfgDir, "dedup.json");
  await writeFile(runnerJsonPath, runnerJsonBytes, { encoding: "utf8", mode: 0o600 });
  await chmod(runnerJsonPath, 0o600);
  await writeFile(runnerNkPath, runnerNkBytes, { encoding: "utf8", mode: 0o600 });
  await chmod(runnerNkPath, 0o600);
  await writeFile(caPath, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(caPath, 0o600);
  await writeFile(dedupPath, '{"job-1":{"outcome":"ok"}}\n', { encoding: "utf8", mode: 0o600 });
  return { runnerJsonPath, runnerNkPath, caPath, dedupPath, runnerJsonBytes, runnerNkBytes };
}

test("REQ-102: readRunnerVersion reads packages/runner/package.json cleanly and normalizes bounds", async () => {
  const pkg = JSON.parse(await readFile(RUNNER_PKG_JSON, "utf8")) as { version: string };
  assert.equal(RUNNER_VERSION, pkg.version);
  assert.equal(PACKAGE.version, pkg.version);
  assert.equal(readRunnerVersion(), pkg.version);

  const dir = await mkdtemp(join(tmpdir(), "thermite-runner-ver-"));
  try {
    const customPkg = join(dir, "package.json");
    await writeFile(
      customPkg,
      JSON.stringify({ name: "@thermite/runner", version: " 2.4.1-rc.3 " }),
    );
    assert.equal(readRunnerVersion(customPkg), "2.4.1-rc.3");

    // Malformed / missing / invalid package.json falls back cleanly to THERMITE_VERSION.
    assert.equal(readRunnerVersion(join(dir, "missing.json")), THERMITE_VERSION);
    const badJson = join(dir, "bad.json");
    await writeFile(badJson, "{not-json");
    assert.equal(readRunnerVersion(badJson), THERMITE_VERSION);

    const emptyVer = join(dir, "empty.json");
    await writeFile(emptyVer, JSON.stringify({ version: "   " }));
    assert.equal(readRunnerVersion(emptyVer), THERMITE_VERSION);

    const longVer = join(dir, "long.json");
    await writeFile(
      longVer,
      JSON.stringify({ version: "1".repeat(MAX_RUNNER_VERSION_LENGTH + 1) }),
    );
    assert.equal(readRunnerVersion(longVer), THERMITE_VERSION);

    assert.equal(normalizeRunnerVersion("1.0.0"), "1.0.0");
    assert.equal(normalizeRunnerVersion("  1.2.3-alpha.1  "), "1.2.3-alpha.1");
    assert.equal(
      normalizeRunnerVersion("1".repeat(MAX_RUNNER_VERSION_LENGTH)),
      "1".repeat(MAX_RUNNER_VERSION_LENGTH),
    );
    assert.equal(normalizeRunnerVersion("1".repeat(MAX_RUNNER_VERSION_LENGTH + 1)), undefined);
    assert.equal(normalizeRunnerVersion("1.0.0\n2.0.0"), undefined);
    assert.equal(normalizeRunnerVersion("1.0.0\0"), undefined);
    assert.equal(normalizeRunnerVersion(""), undefined);
    assert.equal(normalizeRunnerVersion(123), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("REQ-102: joinMachine includes runnerVersion in POST /v1/machines/enroll and wallProof without persisting stale version in runner.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-ver-"));
  const enrollPayloads: Array<Record<string, unknown>> = [];

  const srv = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && req.url === "/v1/health") {
      return json(200, { ok: true, natsUrl: "nats://127.0.0.1:4222" });
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      return json(200, { valid: true });
    }
    if (req.method === "POST" && req.url === "/v1/machines/enroll") {
      enrollPayloads.push(JSON.parse(raw) as Record<string, unknown>);
      // Intentionally return minimal legacy response shape (proving backward compatibility).
      return json(200, {
        machineId: `m-ver-${enrollPayloads.length}`,
        natsUrl: "nats://127.0.0.1:4222",
      });
    }
    return json(404, { error: { code: "NOT_FOUND" } });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  const controlUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Default runnerVersion comes from packages/runner/package.json (RUNNER_VERSION).
    const j1 = await joinMachine({
      controlUrl,
      token: "thm_join_ver_1",
      configDir: join(dir, "cfg-1"),
      name: "ver-host-1",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      skipService: true,
    });
    assert.equal(enrollPayloads[0]?.runnerVersion, RUNNER_VERSION);
    assert.equal(j1.wallProof.runnerVersion, RUNNER_VERSION);
    const persisted = JSON.parse(await readFile(j1.configPath, "utf8")) as Record<string, unknown>;
    assert.equal(
      Object.hasOwn(persisted, "runnerVersion"),
      false,
      "runner.json must not persist a stale runnerVersion across join.sh --upgrade",
    );

    // 2. Explicit runnerVersion override is forwarded cleanly.
    const j2 = await joinMachine({
      controlUrl,
      token: "thm_join_ver_2",
      configDir: join(dir, "cfg-2"),
      name: "ver-host-2",
      runnerVersion: "1.4.0-beta.2",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      skipService: true,
    });
    assert.equal(enrollPayloads[1]?.runnerVersion, "1.4.0-beta.2");
    assert.equal(j2.wallProof.runnerVersion, "1.4.0-beta.2");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("REQ-102: worker, wall self-test, NATS bus, and bootRunnerDaemon include runnerVersion on wall_checked/self_test and heartbeats", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-hb-ver-"));
  try {
    // 1. runActiveWallSelfTest reports runnerVersion without mutating proofDigest.
    const wall = createHostTestWallPlugin();
    const pDefault = await runActiveWallSelfTest(wall);
    const pCustom = await runActiveWallSelfTest(wall, undefined, undefined, {
      runnerVersion: "9.8.7",
    });
    assert.equal(pDefault.runnerVersion, RUNNER_VERSION);
    assert.equal(pCustom.runnerVersion, "9.8.7");
    assert.equal(
      pDefault.proofDigest,
      pCustom.proofDigest,
      "runnerVersion must not perturb wall proofDigest",
    );

    // 2. createRunnerWorker stamps runnerVersion on onWallChecked, self_test RunnerJobResult, and heartbeats.
    const heartbeats: RunnerHeartbeat[] = [];
    const results: RunnerJobResult[] = [];
    const wallProofs: WallCheckProof[] = [];
    const memBus: RunnerBus = {
      transport: "memory",
      pullJob: () => new Promise((r) => setTimeout(() => r(null), 25)),
      publishJobResult: async (r) => {
        results.push(r);
      },
      publishLive: async () => {},
      publishHeartbeat: async (hb) => {
        heartbeats.push(hb);
      },
      subscribeCancel: async () => ({ unsubscribe() {} }),
      close: async () => {},
    };

    const worker = createRunnerWorker({
      machineId: "m-worker-ver",
      bus: memBus,
      wall,
      devicePlugins: createBuiltinDevicePlugins(),
      workRoot: join(dir, "work"),
      heartbeatIntervalMs: 60_000,
      onWallChecked: (proof) => {
        wallProofs.push(proof);
      },
    });
    assert.equal(worker.runnerVersion, RUNNER_VERSION);

    const startProof = await worker.start();
    try {
      assert.equal(startProof.runnerVersion, RUNNER_VERSION);
      assert.equal(wallProofs[0]?.runnerVersion, RUNNER_VERSION);
      assert.ok(heartbeats.length >= 1);
      assert.equal(heartbeats[0]?.runnerVersion, RUNNER_VERSION);

      const explicitHb = await worker.emitHeartbeat();
      assert.equal(explicitHb.runnerVersion, RUNNER_VERSION);

      const selfTestRes = await worker.processOne({
        job: {
          jobId: "self_test:m-worker-ver:1",
          runId: "system",
          kind: "self_test",
          deviceIds: [],
          deadlineAt: Date.now() + 10_000,
          selfTestNonce: "nonce-ver-check",
        },
        ack: async () => {},
      });
      assert.equal(selfTestRes.outcome, "ok");
      assert.equal(selfTestRes.runnerVersion, RUNNER_VERSION);
      assert.equal(selfTestRes.selfTestNonce, "nonce-ver-check");
      assert.equal(results[0]?.runnerVersion, RUNNER_VERSION);
      assert.equal(wallProofs[1]?.runnerVersion, RUNNER_VERSION);
    } finally {
      await worker.stop();
    }

    // 3. createNatsRunnerBus.publishHeartbeat defaults runnerVersion on wire PUB frames when omitted.
    const wireFrames: string[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
    await new Promise<void>((r) => wss.once("listening", r));
    const wsPort = (wss.address() as AddressInfo).port;
    wss.on("connection", (sock) => {
      const info = JSON.stringify({
        server_id: "ver-nats-ws",
        version: "2.11.0",
        proto: 1,
        max_payload: 1048576,
        headers: true,
        nonce: "ver-nonce-1",
      });
      sock.send(Buffer.from(`INFO ${info}\r\n`));
      sock.on("message", (raw) => {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        wireFrames.push(text);
        if (text.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
      });
    });

    const kp = createUser();
    const seed = new TextDecoder().decode(kp.getSeed());
    try {
      const natsBus = await createNatsRunnerBus({
        machineId: "m-nats-ver",
        natsUrl: "nats://127.0.0.1:1",
        wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
        preferWs: true,
        seed,
        connectTimeoutMs: 1_000,
      });
      await natsBus.publishHeartbeat({
        machineId: "m-nats-ver",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
        at: 1_700_000_000_000,
      });
      await natsBus.publishHeartbeat({
        machineId: "m-nats-ver",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
        at: 1_700_000_000_100,
        runnerVersion: "2.0.0-custom",
      });
      await natsBus.close();

      const rawWire = wireFrames.join("");
      const pubMatches = [
        ...rawWire.matchAll(/PUB t\.machine\.m-nats-ver\.hb \d+\r\n([^\r\n]+)\r\n/g),
      ];
      assert.equal(pubMatches.length, 2, `expected 2 heartbeat PUB frames, got ${rawWire}`);
      const hb1 = JSON.parse(pubMatches[0]?.[1] ?? "{}") as { runnerVersion?: string };
      const hb2 = JSON.parse(pubMatches[1]?.[1] ?? "{}") as { runnerVersion?: string };
      assert.equal(hb1.runnerVersion, RUNNER_VERSION);
      assert.equal(hb2.runnerVersion, "2.0.0-custom");
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }

    // 4. bootRunnerDaemon exposes runnerVersion on handle, onReady, and emitted heartbeats.
    const cfgDir = join(dir, "daemon-cfg");
    await seedEnrolledConfigDir(cfgDir);
    const daemonHbs: RunnerHeartbeat[] = [];
    let readyVersion = "";
    const daemonBus: RunnerBus = {
      transport: "memory",
      pullJob: () => new Promise((r) => setTimeout(() => r(null), 25)),
      publishJobResult: async () => {},
      publishLive: async () => {},
      publishHeartbeat: async (hb) => {
        daemonHbs.push(hb);
      },
      subscribeCancel: async () => ({ unsubscribe() {} }),
      close: async () => {},
    };
    const handle = await bootRunnerDaemon({
      configDir: cfgDir,
      runnerVersion: "1.5.0-daemon",
      bus: daemonBus,
      wall,
      devicePlugins: createBuiltinDevicePlugins(),
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 50,
      onReady: (info) => {
        readyVersion = info.runnerVersion;
      },
    });
    try {
      assert.equal(handle.runnerVersion, "1.5.0-daemon");
      assert.equal(readyVersion, "1.5.0-daemon");
      assert.ok(daemonHbs.length >= 1);
      assert.equal(daemonHbs[0]?.runnerVersion, "1.5.0-daemon");
    } finally {
      await handle.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("REQ-102: join.sh passes POSIX syntax check and --upgrade validates config, preserves runner.json/runner.nk intact, requires no token, and restarts systemd/launchd", async () => {
  // 1. Strict POSIX syntax check with sh (and dash when available).
  const shCheck = await runCmd("sh", ["-n", JOIN_SH]);
  assert.equal(shCheck.status, 0, shCheck.stderr);
  const posixShell = await resolvePosixShell();
  if (posixShell === "dash") {
    const dashCheck = await runCmd("dash", ["-n", JOIN_SH]);
    assert.equal(dashCheck.status, 0, dashCheck.stderr);
  }

  const helpOut = await runCmd(posixShell, [JOIN_SH, "--help"]);
  assert.equal(helpOut.status, 0, helpOut.stderr);
  assert.match(helpOut.stdout, /--upgrade/);
  assert.match(helpOut.stdout, /--version/);

  const dir = await mkdtemp(join(tmpdir(), "thermite-join-upgrade-"));
  try {
    const cfgDir = join(dir, "runner-cfg");
    const appDir = join(dir, "runner-app");
    const binDir = join(dir, "local-bin");
    const binLink = join(binDir, "thermite");
    const fakeBin = join(dir, "fake-bin");
    const svcLog = join(dir, "svc.log");
    const joinSpyLog = join(dir, "join-spy.log");
    await mkdir(binDir, { recursive: true });
    await mkdir(fakeBin, { recursive: true });

    // 2. Missing config fails clearly BEFORE mutating anything.
    const missingDir = await runCmd(posixShell, [
      JOIN_SH,
      "--upgrade",
      "--config-dir",
      join(dir, "does-not-exist"),
      "--yes",
    ]);
    assert.notEqual(missingDir.status, 0);
    assert.match(missingDir.stderr, /No existing enrolled runner config found.*runner\.json/i);

    const partialCfg = join(dir, "partial-cfg");
    await mkdir(partialCfg, { recursive: true });
    await writeFile(join(partialCfg, "runner.json"), '{"machineId":"m1"}\n', { mode: 0o600 });
    const missingNk = await runCmd(posixShell, [
      JOIN_SH,
      "--upgrade",
      "--config-dir",
      partialCfg,
      "--yes",
    ]);
    assert.notEqual(missingNk.status, 0);
    assert.match(missingNk.stderr, /No existing enrolled runner NKey found.*runner\.nk/i);

    // Seed valid enrolled runner config & NKey.
    const seeded = await seedEnrolledConfigDir(cfgDir);

    // 3. Conflicting enrollment flags (--token, --pair, positional URL) & unsafe CONFIG_DIR inside APP_DIR are rejected cleanly.
    const withTok = await runCmd(posixShell, [
      JOIN_SH,
      "--upgrade",
      "--token",
      "thm_join_nope",
      "--config-dir",
      cfgDir,
      "--yes",
    ]);
    assert.notEqual(withTok.status, 0);
    assert.match(withTok.stderr, /cannot be combined with --token or --pair/i);

    const withPair = await runCmd(posixShell, [
      JOIN_SH,
      "--upgrade",
      "--pair",
      "thm_pair_nope",
      "--config-dir",
      cfgDir,
      "--yes",
    ]);
    assert.notEqual(withPair.status, 0);
    assert.match(withPair.stderr, /cannot be combined with --token or --pair/i);

    const withUrl = await runCmd(posixShell, [
      JOIN_SH,
      "--upgrade",
      "https://control.example.test",
      "--config-dir",
      cfgDir,
      "--yes",
    ]);
    assert.notEqual(withUrl.status, 0);
    assert.match(withUrl.stderr, /does not take a positional <control-url>/i);

    const badNest = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", join(appDir, "cfg"), "--yes"],
      { env: { ...process.env, THERMITE_RUNNER_APP_DIR: appDir } },
    );
    assert.notEqual(badNest.status, 0);
    assert.match(badNest.stderr, /must not equal or be inside THERMITE_RUNNER_APP_DIR/i);

    // 4. Dry-run requires NO token and leaves disk untouched.
    const dryRun = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", cfgDir, "--dry-run"],
      {
        env: {
          ...process.env,
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
          THERMITE_VERSION: "v1.2.0",
        },
      },
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /upgrade dry-run/i);
    assert.match(dryRun.stdout, /Token needed:\s+none/i);
    assert.match(dryRun.stdout, /v1\.2\.0/);
    assert.equal(existsSync(appDir), false, "dry-run must not create THERMITE_RUNNER_APP_DIR");

    // 5. Non-interactive upgrade (detached, no TTY, no --yes) refuses cleanly without mutating disk.
    const nonInteractive = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", cfgDir],
      {
        detached: true,
        env: {
          ...process.env,
          THERMITE_YES: "0",
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
        },
      },
    );
    assert.notEqual(nonInteractive.status, 0);
    assert.match(nonInteractive.stderr, /non-interactive shell detected.*--yes/i);

    // 6. Real non-destructive Linux systemd upgrade:
    //    - Existing old appDir (v0.9.9) with bundled node/ dir + existing `thermite` on PATH
    //    - Upgrade from mockSrcV2 (v1.2.0) with NO join token and leftover THERMITE_PAIR_TOKEN ignored
    //    - Verifies runner.json + runner.nk bytes & 0o600 permissions survive intact
    //    - Verifies appDir refreshed to v1.2.0, node/ preserved, wrapper updated, join never run, systemctl restarted
    await createMockSourceTree(appDir, "0.9.9", "OLD_V1");
    await mkdir(join(appDir, "node", "bin"), { recursive: true });
    await writeFile(join(appDir, "node", "bin", "sentinel"), "KEEP_NODE\n", "utf8");

    const spyThermite = join(fakeBin, "thermite");
    await writeFile(
      spyThermite,
      `#!/bin/sh\nprintf 'thermite %s\\n' "$*" >> "${joinSpyLog}"\nexit 99\n`,
      "utf8",
    );
    await chmod(spyThermite, 0o755);

    const fakeSystemctl = join(fakeBin, "systemctl");
    await writeFile(
      fakeSystemctl,
      `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "${svcLog}"
if [ "\${1:-}" = "list-unit-files" ]; then
  printf 'thermite-runner.service enabled enabled\\n'
  exit 0
fi
exit 0
`,
      "utf8",
    );
    await chmod(fakeSystemctl, 0o755);

    const mockSrcV2 = join(dir, "mock-src-v2");
    await createMockSourceTree(mockSrcV2, "1.2.0", "UPGRADED_V2");

    const upgradeOk = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", cfgDir, "--yes"],
      {
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          THERMITE_BIN: spyThermite,
          THERMITE_PAIR_TOKEN: "thm_pair_should_be_ignored",
          THERMITE_SOURCE_DIR: mockSrcV2,
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
          THERMITE_VERSION: "v1.2.0",
        },
      },
    );
    assert.equal(upgradeOk.status, 0, `${upgradeOk.stdout}\n${upgradeOk.stderr}`);
    assert.match(upgradeOk.stdout, /runner upgrade complete \(v1\.2\.0/i);
    assert.equal(
      existsSync(joinSpyLog),
      false,
      "join.sh --upgrade must NEVER invoke thermite join or re-enroll",
    );

    // Enrolled config & NKey bytes + 0o600 permissions MUST survive bit-for-bit intact.
    assert.equal(await readFile(seeded.runnerJsonPath, "utf8"), seeded.runnerJsonBytes);
    assert.equal(await readFile(seeded.runnerNkPath, "utf8"), seeded.runnerNkBytes);
    assert.equal((await stat(seeded.runnerJsonPath)).mode & 0o777, 0o600);
    assert.equal((await stat(seeded.runnerNkPath)).mode & 0o777, 0o600);
    assert.equal(existsSync(seeded.caPath), true);
    assert.equal(existsSync(seeded.dedupPath), true);

    // Upgraded bundle, wrapper, symlink, bundled node/, and runner plugin are all intact.
    const upgradedPkg = JSON.parse(
      await readFile(join(appDir, "packages", "runner", "package.json"), "utf8"),
    ) as { version: string };
    assert.equal(upgradedPkg.version, "1.2.0");
    assert.equal(await readFile(join(appDir, "node", "bin", "sentinel"), "utf8"), "KEEP_NODE\n");
    assert.equal(
      existsSync(join(appDir, "plugins", "p2p-webrtc", "src", "runner-adapter.ts")),
      true,
    );
    assert.equal((await lstat(binLink)).isSymbolicLink(), true);
    const runUpgraded = await runCmd(binLink, ["runner"]);
    assert.equal(runUpgraded.status, 0, runUpgraded.stderr);
    assert.equal(runUpgraded.stdout.trim(), "UPGRADED_V2:1.2.0:runner");

    // systemd restart was called without re-enrolling.
    const svcActions = await readFile(svcLog, "utf8");
    assert.match(svcActions, /systemctl restart thermite-runner\.service/);

    // 7. Tarball upgrade via THERMITE_APP_TARBALL_URL + --version, plus safe rollback on HTTP 404.
    const tarStage = join(dir, "tar-stage");
    const tarInner = join(tarStage, "thermite-1.3.0");
    await createMockSourceTree(tarInner, "1.3.0", "TARBALL_V3", { includeNodeModules: false });
    const tarballPath = join(dir, "v1.3.0.tar.gz");
    const mkTar = await runCmd("tar", ["-czf", tarballPath, "-C", tarStage, "thermite-1.3.0"]);
    assert.equal(mkTar.status, 0, mkTar.stderr);
    const tarballBytes = await readFile(tarballPath);

    // Fake npm shim so tarball upgrade stays 100% offline/sandbox-safe.
    const fakeNpm = join(fakeBin, "npm");
    await writeFile(fakeNpm, "#!/bin/sh\nmkdir -p node_modules\nexit 0\n", "utf8");
    await chmod(fakeNpm, 0o755);

    const tarSrv = createServer((req, res) => {
      if (req.url === "/v1.3.0.tar.gz") {
        res.writeHead(200, { "content-type": "application/gzip" });
        res.end(tarballBytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((r) => tarSrv.listen(0, "127.0.0.1", r));
    const tarPort = (tarSrv.address() as AddressInfo).port;
    try {
      const tarUpgrade = await runCmd(
        posixShell,
        [JOIN_SH, "--upgrade", "--version", "v1.3.0", "--config-dir", cfgDir, "--yes"],
        {
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            THERMITE_SOURCE_DIR: "",
            THERMITE_APP_TARBALL_URL: `http://127.0.0.1:${tarPort}/v1.3.0.tar.gz`,
            THERMITE_RUNNER_APP_DIR: appDir,
            THERMITE_BIN_LINK: binLink,
          },
        },
      );
      assert.equal(tarUpgrade.status, 0, `${tarUpgrade.stdout}\n${tarUpgrade.stderr}`);
      const runTar = await runCmd(binLink, ["runner"]);
      assert.equal(runTar.status, 0, runTar.stderr);
      assert.equal(runTar.stdout.trim(), "TARBALL_V3:1.3.0:runner");
      assert.equal(await readFile(seeded.runnerJsonPath, "utf8"), seeded.runnerJsonBytes);
      assert.equal(await readFile(seeded.runnerNkPath, "utf8"), seeded.runnerNkBytes);

      // Failed download (HTTP 404) leaves existing v1.3.0 appDir AND runner.{json,nk} completely intact.
      const badTar = await runCmd(
        posixShell,
        [JOIN_SH, "--upgrade", "--version", "v9.9.9", "--config-dir", cfgDir, "--yes"],
        {
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            THERMITE_SOURCE_DIR: "",
            THERMITE_APP_TARBALL_URL: `http://127.0.0.1:${tarPort}/missing.tar.gz`,
            THERMITE_RUNNER_APP_DIR: appDir,
            THERMITE_BIN_LINK: binLink,
          },
        },
      );
      assert.notEqual(badTar.status, 0);
      const stillV3 = await runCmd(binLink, ["runner"]);
      assert.equal(stillV3.stdout.trim(), "TARBALL_V3:1.3.0:runner");
      assert.equal(await readFile(seeded.runnerJsonPath, "utf8"), seeded.runnerJsonBytes);
      assert.equal(await readFile(seeded.runnerNkPath, "utf8"), seeded.runnerNkBytes);
    } finally {
      await new Promise<void>((r) => tarSrv.close(() => r()));
    }

    // 8. Linux without thermite-runner.service installed succeeds cleanly without calling restart.
    const noSvcBin = join(dir, "nosvc-bin");
    const noSvcLog = join(dir, "nosvc.log");
    await mkdir(noSvcBin, { recursive: true });
    await writeFile(
      join(noSvcBin, "systemctl"),
      `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "${noSvcLog}"
if [ "\${1:-}" = "list-unit-files" ]; then
  printf 'UNIT FILE STATE PRESET\\n\\n0 unit files listed.\\n'
  exit 0
fi
exit 1
`,
      "utf8",
    );
    await chmod(join(noSvcBin, "systemctl"), 0o755);
    const noSvcUpgrade = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", cfgDir, "--yes"],
      {
        env: {
          ...process.env,
          PATH: `${noSvcBin}:${process.env.PATH ?? ""}`,
          THERMITE_SOURCE_DIR: mockSrcV2,
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
        },
      },
    );
    assert.equal(noSvcUpgrade.status, 0, `${noSvcUpgrade.stdout}\n${noSvcUpgrade.stderr}`);
    assert.match(noSvcUpgrade.stdout, /thermite-runner\.service is not installed/i);
    const noSvcActions = await readFile(noSvcLog, "utf8");
    assert.equal(noSvcActions.includes("restart"), false);

    // 9. macOS launchd upgrade path (via fake uname=Darwin + fake launchctl) restarts com.usethermite.runner cleanly.
    const macBin = join(dir, "mac-bin");
    const macLog = join(dir, "mac-launchctl.log");
    await mkdir(macBin, { recursive: true });
    await writeFile(
      join(macBin, "uname"),
      `#!/bin/sh\nif [ "\${1:-}" = "-m" ]; then printf "arm64\\n"; else printf "Darwin\\n"; fi\n`,
      "utf8",
    );
    await chmod(join(macBin, "uname"), 0o755);
    await writeFile(
      join(macBin, "launchctl"),
      `#!/bin/sh
printf 'launchctl %s\\n' "$*" >> "${macLog}"
if [ "\${1:-}" = "print" ] && [ "\${2:-}" = "system/com.usethermite.runner" ]; then
  exit 0
fi
exit 0
`,
      "utf8",
    );
    await chmod(join(macBin, "launchctl"), 0o755);

    const macUpgrade = await runCmd(
      posixShell,
      [JOIN_SH, "--upgrade", "--config-dir", cfgDir, "--yes"],
      {
        env: {
          ...process.env,
          PATH: `${macBin}:${process.env.PATH ?? ""}`,
          THERMITE_SOURCE_DIR: mockSrcV2,
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
        },
      },
    );
    assert.equal(macUpgrade.status, 0, `${macUpgrade.stdout}\n${macUpgrade.stderr}`);
    const macActions = await readFile(macLog, "utf8");
    assert.match(macActions, /launchctl kickstart -k system\/com\.usethermite\.runner/);
    assert.equal(await readFile(seeded.runnerJsonPath, "utf8"), seeded.runnerJsonBytes);
    assert.equal(await readFile(seeded.runnerNkPath, "utf8"), seeded.runnerNkBytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
