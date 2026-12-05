import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createUser } from "@nats-io/nkeys";
import type { WallPlugin, WallSelfTestTargets } from "@thermite/core/plugin";
import {
  bootRunnerDaemon,
  type ContainerExecRunner,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createRunnerWorker,
  createWallContainerPlugin,
  joinMachine,
  type RunnerBus,
  runActiveWallSelfTest,
} from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const JOIN_SH = join(REPO_ROOT, "join.sh");

function runCmd(
  cmd: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    const child = spawn(cmd, [...args], {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", rej);
    child.on("close", (status) => {
      res({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function createNoopBus(): RunnerBus {
  return {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async () => {},
    publishLive: async () => {},
    publishHeartbeat: async () => {},
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
}

test("wall selfTest() probes git --version honestly: ok when present, fails closed with actionable message when missing", async () => {
  const base = await mkdtemp(join(tmpdir(), "thermite-git-probe-wall-"));
  const targets: WallSelfTestTargets = {
    secretFile: join(base, "secret.key"),
    stateDir: join(base, "state"),
    siblingDir: join(base, "sibling"),
    blockedTcp: [{ host: "127.0.0.1", port: 5432 }],
  };
  await mkdir(targets.stateDir, { recursive: true });
  await mkdir(targets.siblingDir, { recursive: true });
  await writeFile(targets.secretFile, "super-secret", "utf8");

  const makeMockContainerExec =
    (gitMissing: boolean): ContainerExecRunner =>
    async (argv) => {
      if (argv[0] === "git" && argv[1] === "--version") {
        if (gitMissing) {
          const err = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
          throw err;
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "git version 2.47.0\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (argv[1] === "--version") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "podman version 5.0.0\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: "BLOCKED\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };

  try {
    // 1. wall-container reports probes.git = "ok" when git is available.
    const containerOk = createWallContainerPlugin({
      engine: "podman",
      execRunner: makeMockContainerExec(false),
    });
    const okReport = await containerOk.selfTest(targets);
    assert.equal(okReport.ok, true, JSON.stringify(okReport));
    assert.equal(okReport.probes.git, "ok");

    // 2. wall-container fails closed when git binary is missing (ENOENT).
    const containerNoGit = createWallContainerPlugin({
      engine: "podman",
      execRunner: makeMockContainerExec(true),
    });
    const noGitReport = await containerNoGit.selfTest(targets);
    assert.equal(noGitReport.ok, false, "selfTest MUST fail closed when git is missing");
    assert.match(noGitReport.probes.git ?? "", /missing/i);
    assert.match(
      noGitReport.probes.git ?? "",
      /git binary not found on runner host; install git and reverify/,
    );

    // 3. wall-host reports probes.git = "ok" when git is present on host.
    const hostOk = createHostWallPlugin();
    const hostOkReport = await hostOk.selfTest(targets);
    assert.equal(hostOkReport.ok, true, JSON.stringify(hostOkReport));
    assert.equal(hostOkReport.probes.git, "ok");

    // 4. wall-host fails closed when injected gitProbe reports git missing.
    const hostMissingGit = createHostWallPlugin({
      gitProbe: async () => ({ ok: false, detail: "ENOENT" }),
    });
    const hostNoGitReport = await hostMissingGit.selfTest(targets);
    assert.equal(hostNoGitReport.ok, false);
    assert.match(hostNoGitReport.probes.git ?? "", /missing/i);
    assert.match(
      hostNoGitReport.probes.git ?? "",
      /git binary not found on runner host; install git and reverify/,
    );

    // 5. runActiveWallSelfTest enforces git probe even for custom WallPlugin implementations.
    const customWall: WallPlugin = {
      ...createHostTestWallPlugin(),
      async selfTest() {
        return {
          ok: true,
          wallId: "wall-custom",
          boundary: "container",
          probes: { secret_read: "blocked", orphan_kill: "killed" },
          skipped: [],
        };
      },
    };
    const customFail = await runActiveWallSelfTest(customWall, targets, async () => ({
      ok: false,
      detail: "ENOENT",
    }));
    assert.equal(customFail.passed, false);
    assert.equal(customFail.report.ok, false);
    assert.match(customFail.report.probes.git ?? "", /missing/i);
    assert.match(
      customFail.detail,
      /git binary not found on runner host; install git and reverify/,
    );

    const customPass = await runActiveWallSelfTest(customWall, targets, async () => ({ ok: true }));
    assert.equal(customPass.passed, true);
    assert.equal(customPass.report.probes.git, "ok");
    assert.match(customPass.detail, /\bgit=ok\b/);

    // 6. Non-zero git --version exit (e.g. broken shim) also fails closed with detail.
    const brokenGitWall = createWallContainerPlugin({
      engine: "podman",
      execRunner: async (argv) => {
        if (argv[0] === "git" && argv[1] === "--version") {
          return {
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "xcrun: error: invalid active developer path",
            timedOut: false,
            cancelled: false,
          };
        }
        return makeMockContainerExec(false)(argv);
      },
    });
    const brokenReport = await brokenGitWall.selfTest(targets);
    assert.equal(brokenReport.ok, false);
    assert.match(
      brokenReport.probes.git ?? "",
      /git binary not found on runner host; install git and reverify.*invalid active developer path/,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("runner startup, self_test job, bootRunnerDaemon, and joinMachine all fail closed when git is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-git-probe-lifecycle-"));
  const missingGit = async () => ({ ok: false, detail: "ENOENT" });
  let enrollCalls = 0;

  const srv = createServer((req: IncomingMessage, res) => {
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
      enrollCalls += 1;
      return json(200, { machineId: "m-should-not-enroll", natsUrl: "nats://127.0.0.1:4222" });
    }
    json(404, { error: { code: "NOT_FOUND" } });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  const controlUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. joinMachine rejects without burning join token when git is missing.
    await assert.rejects(
      joinMachine({
        controlUrl,
        token: "thm_join_no_git",
        configDir: join(dir, "join-cfg"),
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins(),
        gitProbe: missingGit,
        skipService: true,
      }),
      /git binary not found on runner host; install git and reverify/,
    );
    assert.equal(enrollCalls, 0, "joinMachine must NOT consume join token when git is missing");

    // 2. createRunnerWorker.start() fails closed and self_test job reports outcome="invalid" with actionable error.
    const worker = createRunnerWorker({
      machineId: "m-no-git",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work"),
      gitProbe: missingGit,
    });
    await assert.rejects(
      worker.start(),
      /git binary not found on runner host; install git and reverify/,
    );

    const selfTestRes = await worker.processOne({
      job: {
        jobId: "st-no-git",
        runId: "system",
        kind: "self_test",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        env: { THERMITE_SELF_TEST_NONCE: "nonce-no-git" },
      },
      ack: async () => {},
    });
    assert.equal(selfTestRes.outcome, "invalid");
    assert.match(
      selfTestRes.error ?? "",
      /git binary not found on runner host; install git and reverify/,
    );

    // 3. bootRunnerDaemon refuses to start when git is missing.
    const cfgDir = join(dir, "daemon-cfg");
    await mkdir(cfgDir, { recursive: true });
    const seed = new TextDecoder().decode(createUser().getSeed());
    await writeFile(join(cfgDir, "runner.nk"), `${seed}\n`, { mode: 0o600 });
    await writeFile(
      join(cfgDir, "runner.json"),
      JSON.stringify({
        machineId: "m-daemon-no-git",
        controlUrl,
        natsUrl: "nats://127.0.0.1:4222",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      bootRunnerDaemon({
        configDir: cfgDir,
        bus: createNoopBus(),
        wall: createHostTestWallPlugin(),
        devicePlugins: [],
        gitProbe: missingGit,
      }),
      /git binary not found on runner host; install git and reverify/,
    );
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("join.sh checks for git, fails cleanly when non-root or unsupported pkg mgr, and installs git as root before enrolling", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux-only join.sh git bootstrap test");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-git-"));
  const fakeBin = join(dir, "bin");
  const shimDir = join(dir, "shim");
  const actionLog = join(dir, "actions.log");
  const fakeCli = join(dir, "fake-thermite");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(shimDir, { recursive: true });

  await writeFile(
    join(fakeBin, "id"),
    `#!/bin/sh\nif [ "\${1:-}" = "-u" ]; then printf "%s\\n" "\${FAKE_UID:-0}"; else exec /usr/bin/id "$@"; fi\n`,
    "utf8",
  );
  await writeFile(
    fakeCli,
    `#!/bin/sh\nprintf 'thermite %s\\n' "$*" >> "${actionLog}"\nexit 0\n`,
    "utf8",
  );
  await chmod(join(fakeBin, "id"), 0o755);
  await chmod(fakeCli, 0o755);

  // Isolated PATH with standard POSIX utils + node, intentionally WITHOUT git or package managers.
  for (const cmd of [
    "sh",
    "uname",
    "dirname",
    "basename",
    "mkdir",
    "rm",
    "mv",
    "cat",
    "chmod",
    "ln",
    "sed",
    "tr",
    "awk",
    "mktemp",
    "hostname",
  ]) {
    const found = await runCmd("sh", ["-c", `command -v ${cmd}`]);
    if (found.status === 0 && found.stdout.trim()) {
      await runCmd("ln", ["-sf", found.stdout.trim(), join(shimDir, cmd)]);
    }
  }
  await runCmd("ln", ["-sf", process.execPath, join(shimDir, "node")]);

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBin}:${shimDir}`,
    THERMITE_BIN: fakeCli,
  };

  try {
    // 1. Non-root without git refuses cleanly BEFORE calling thermite join.
    const nonRoot = await runCmd(
      "sh",
      [
        JOIN_SH,
        "--pair",
        "thm_pair_v1_git_nonroot",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "cfg-nonroot"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "1000" } },
    );
    assert.notEqual(nonRoot.status, 0);
    assert.match(nonRoot.stderr, /git/i);
    assert.match(nonRoot.stderr, /sudo|install git/i);
    assert.equal(existsSync(actionLog), false, "thermite join must not run when git is missing");

    // 2. Root without git and without a supported package manager fails cleanly BEFORE enrolling.
    const noPm = await runCmd(
      "sh",
      [
        JOIN_SH,
        "--pair",
        "thm_pair_v1_git_nopm",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "cfg-nopm"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "0" } },
    );
    assert.notEqual(noPm.status, 0);
    assert.match(noPm.stderr, /git/i);
    assert.match(noPm.stderr, /package manager|install git/i);
    assert.equal(existsSync(actionLog), false);

    // 3. Root with apt-get: dry-run plans git install, and --yes installs git BEFORE enrolling.
    await writeFile(
      join(fakeBin, "apt-get"),
      `#!/bin/sh
printf 'apt-get %s\\n' "$*" >> "${actionLog}"
for a in "$@"; do
  if [ "$a" = "git" ]; then
    cat > "${fakeBin}/git" <<'G'
#!/bin/sh
printf 'git version 2.47.0\\n'
exit 0
G
    chmod 0755 "${fakeBin}/git"
  fi
done
exit 0
`,
      "utf8",
    );
    await chmod(join(fakeBin, "apt-get"), 0o755);

    const dryRoot = await runCmd(
      "sh",
      [JOIN_SH, "--pair", "thm_pair_v1_git_dry", "--wall", "host", "--dry-run"],
      { env: { ...baseEnv, FAKE_UID: "0" } },
    );
    assert.equal(dryRoot.status, 0, dryRoot.stderr);
    assert.match(dryRoot.stdout, /Git:\s*install git via apt-get/);

    const rootOk = await runCmd(
      "sh",
      [
        JOIN_SH,
        "--pair",
        "thm_pair_v1_git_ok",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "cfg-root"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "0" } },
    );
    assert.equal(rootOk.status, 0, rootOk.stderr);
    const log = await readFile(actionLog, "utf8");
    const aptIdx = log.indexOf("apt-get install -y -qq git");
    const joinIdx = log.indexOf("thermite join --pair thm_pair_v1_git_ok --wall host");
    assert.ok(aptIdx >= 0, `expected apt-get install git in log:\n${log}`);
    assert.ok(joinIdx > aptIdx, `expected git install before thermite join:\n${log}`);

    // 4. If package manager exits 0 without placing git on PATH, join.sh fails BEFORE enrolling.
    await rm(join(fakeBin, "git"), { force: true });
    await rm(actionLog, { force: true });
    await writeFile(
      join(fakeBin, "apt-get"),
      `#!/bin/sh\nprintf 'apt-get %s\\n' "$*" >> "${actionLog}"\nexit 0\n`,
      "utf8",
    );
    await chmod(join(fakeBin, "apt-get"), 0o755);
    const missingAfterInstall = await runCmd(
      "sh",
      [
        JOIN_SH,
        "--pair",
        "thm_pair_v1_git_still_missing",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "cfg-still-missing"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "0" } },
    );
    assert.notEqual(missingAfterInstall.status, 0);
    assert.match(missingAfterInstall.stderr, /git was not found on PATH/);
    const afterLog = await readFile(actionLog, "utf8");
    assert.equal(
      afterLog.includes("thermite join"),
      false,
      "thermite join must not run if git is still absent after install",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
