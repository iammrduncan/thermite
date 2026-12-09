import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { WallSelfTestTargets, ZoneSpec } from "@thermite/core/plugin";
import { type ExecChunk, spawnInProcessGroup } from "../src/pgid.ts";
import {
  buildContainerArgs,
  type ContainerExecRunner,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createWallContainerPlugin,
} from "../src/wall/index.ts";

const assertPidDeadEsrch = async (pid: number): Promise<void> => {
  try {
    process.kill(pid, 0);
  } catch (err) {
    assert.ok(err instanceof Error && "code" in err && err.code === "ESRCH", String(err));
    return;
  }
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  if (/\)\s+[ZX]\s/.test(stat)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process exited between checks.
  }
  assert.fail(
    `Expected grandchild PID ${pid} to be dead (ESRCH or Z/X), got stat="${stat.trim()}"`,
  );
};

test("spawnInProcessGroup streams LIVE chunks, bounds maxOutputBytes, and kills parent + grandchild on timeout", async () => {
  const chunks: ExecChunk[] = [];
  const bounded = await spawnInProcessGroup(
    [
      process.execPath,
      "-e",
      'process.stdout.write("A".repeat(200)); process.stderr.write("err!");',
    ],
    { maxOutputBytes: 64, onChunk: (c) => chunks.push(c) },
  );
  assert.equal(bounded.exitCode, 0);
  assert.equal(bounded.timedOut, false);
  assert.equal(bounded.cancelled, false);
  assert.equal(bounded.killedFor, undefined);
  assert.ok(Buffer.byteLength(bounded.stdout, "utf8") <= 64);
  assert.match(bounded.stdout, /^A+\n… \d+ bytes omitted …\nA+$/);
  assert.equal(bounded.stderr, "err!");
  assert.ok(chunks.some((c) => c.stream === "stdout" && c.data.includes("A")));
  assert.ok(chunks.some((c) => c.stream === "stderr" && c.data.includes("err!")));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-pgid-timeout-"));
  try {
    const pidFile = path.join(tmp, "gc.pid");
    // Parent catches TERM (non-empty trap so child keeps SIG_DFL!) and reaps grandchild after -pgid kill
    const script = 'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait';
    const res = await spawnInProcessGroup(["sh", "-c", script, "_", pidFile], {
      cwd: tmp,
      timeoutMs: 200,
      killGraceMs: 100,
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.cancelled, false);
    assert.equal(res.killedFor, "timeout");
    const gcPid = Number((await fs.readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 1);
    await assertPidDeadEsrch(gcPid);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("spawnInProcessGroup kills parent + grandchild via -pgid on AbortSignal cancel (including pre-aborted)", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const preRes = await spawnInProcessGroup(["sh", "-c", "echo should-not-run"], {
    signal: preAborted.signal,
  });
  assert.equal(preRes.cancelled, true);
  assert.equal(preRes.killedFor, "cancelled");
  assert.equal(preRes.stdout, "");

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-pgid-cancel-"));
  try {
    const pidFile = path.join(tmp, "gc-cancel.pid");
    const ac = new AbortController();
    const script =
      'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; echo READY; wait; wait';
    const res = await spawnInProcessGroup(["sh", "-c", script, "_", pidFile], {
      cwd: tmp,
      signal: ac.signal,
      killGraceMs: 100,
      onChunk: (c) => {
        if (c.stream === "stdout" && c.data.includes("READY")) ac.abort();
      },
    });
    assert.equal(res.cancelled, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.killedFor, "cancelled");
    const gcPid = Number((await fs.readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 1);
    await assertPidDeadEsrch(gcPid);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("buildContainerArgs emits rootless hardened container flags, mounts, and env vars", () => {
  const spec: ZoneSpec = {
    runId: "run_1",
    laneId: "lane_a",
    workspaceDir: "/var/tmp/ws",
    scratchDir: "/var/tmp/scratch",
    readOnlyMounts: ["/opt/datasets"],
    limits: { memoryMb: 1024, diskMb: 256, maxProcs: 128, timeoutMs: 30_000 },
  };
  const args = buildContainerArgs(spec, ["make", "bench"], {
    engine: "podman",
    image: "alpine:3.20",
    containerName: "thermite-test-1",
    env: { CUDA_VISIBLE_DEVICES: "0" },
  });
  assert.equal(args[0], "run");
  assert.ok(args.includes("--rm"));
  assert.ok(args.includes("--name"));
  assert.ok(args.includes("thermite-test-1"));
  assert.ok(args.includes("--network=none"));
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--security-opt=no-new-privileges"));
  assert.ok(args.includes("--pids-limit"));
  assert.ok(args.includes("128"));
  assert.ok(args.includes("--memory"));
  assert.ok(args.includes("1024m"));
  assert.equal(args.includes("--cpus"), false, "--cpus must be omitted when cpuCores is unset");
  assert.ok(args.includes("--tmpfs=/tmp:rw,noexec,nosuid,size=512m"));
  assert.ok(args.includes("/var/tmp/ws:/workspace:rw"));
  assert.ok(args.includes("/workspace"));
  assert.ok(args.includes("/opt/datasets:/opt/datasets:ro"));
  assert.ok(args.includes("CUDA_VISIBLE_DEVICES=0"));
  assert.deepEqual(args.slice(-3), ["alpine:3.20", "make", "bench"]);

  const withCpus = buildContainerArgs(
    { ...spec, limits: { ...spec.limits, cpuCores: 3.5 } },
    ["make", "bench"],
    {
      engine: "podman",
      image: "alpine:3.20",
      containerName: "thermite-test-cpus",
    },
  );
  const cpusIdx = withCpus.indexOf("--cpus");
  assert.ok(cpusIdx >= 0, "--cpus must be emitted when cpuCores is positive");
  assert.equal(withCpus[cpusIdx + 1], "3.5");
  const memIdx = withCpus.indexOf("--memory");
  assert.ok(memIdx >= 0 && withCpus[memIdx + 1] === "1024m");

  for (const invalid of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
    const invalidArgs = buildContainerArgs(
      { ...spec, limits: { ...spec.limits, cpuCores: invalid } },
      ["true"],
      {
        engine: "docker",
        image: "alpine:3.20",
        containerName: "thermite-test-invalid-cpus",
      },
    );
    assert.equal(
      invalidArgs.includes("--cpus"),
      false,
      `--cpus must be omitted for invalid cpuCores=${String(invalid)}`,
    );
  }
});

test("wall zone confines file operations to workspaceDir and blocks .., absolute, and symlink escapes", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-jail-"));
  const workspaceDir = path.join(base, "ws");
  const scratchDir = path.join(base, "scratch");
  const outsideFile = path.join(base, "secret.txt");
  const outsideDir = path.join(base, "outside-dir");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(outsideFile, "TOP_SECRET", "utf8");
  await fs.symlink(outsideFile, path.join(workspaceDir, "evil-link.txt"));
  await fs.symlink(outsideDir, path.join(workspaceDir, "evil-dir"));
  await fs.symlink(path.join(outsideDir, "dangling.txt"), path.join(workspaceDir, "dangling-link"));

  const wall = createHostTestWallPlugin();
  const zone = await wall.createZone({
    runId: "run-jail",
    laneId: "lane-1",
    workspaceDir,
    scratchDir,
    limits: { memoryMb: 256, diskMb: 64 },
  });
  try {
    await zone.writeFile("src/main.txt", "hello world\nhello again\n");
    assert.equal(await zone.readFile("src/main.txt"), "hello world\nhello again\n");
    assert.equal(await zone.readFile("src/main.txt", { offset: 1, limit: 1 }), "hello again");
    assert.equal(await zone.editFile("src/main.txt", "hello", "hi", true), 2);
    assert.equal(await zone.readFile("src/main.txt"), "hi world\nhi again\n");
    assert.deepEqual(await zone.listFiles(), ["src/main.txt"]);
    assert.deepEqual(await zone.searchFiles("again"), ["src/main.txt"]);
    assert.deepEqual(await zone.listFiles("src/main.txt"), ["src/main.txt"]);
    assert.deepEqual(await zone.searchFiles("again", "src/main.txt"), ["src/main.txt"]);
    assert.deepEqual(await zone.searchFiles("absent", "src/main.txt"), []);

    // Reject traversal, absolute paths, existing symlink escapes, parent symlink escapes, and dangling symlinks
    await assert.rejects(() => zone.readFile("../secret.txt"), /escapes/i);
    await assert.rejects(() => zone.readFile(outsideFile), /escapes/i);
    await assert.rejects(() => zone.writeFile("../pwn.txt", "x"), /escapes/i);
    await assert.rejects(() => zone.readFile("evil-link.txt"), /escapes/i);
    await assert.rejects(() => zone.listFiles("evil-link.txt"), /escapes/i);
    await assert.rejects(() => zone.searchFiles("TOP_SECRET", "evil-link.txt"), /escapes/i);
    await assert.rejects(() => zone.writeFile("evil-dir/pwn.txt", "x"), /escapes/i);
    await assert.rejects(() => zone.writeFile("dangling-link", "x"));
    assert.equal(
      await fs
        .access(path.join(outsideDir, "dangling.txt"))
        .then(() => true)
        .catch(() => false),
      false,
    );
  } finally {
    await zone.destroy();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("wall-container active selfTest passes when probes are blocked and fails closed on ANY leak or error", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-selftest-"));
  const targets: WallSelfTestTargets = {
    secretFile: path.join(base, "secret.key"),
    stateDir: path.join(base, "state"),
    siblingDir: path.join(base, "sibling"),
    blockedTcp: [{ host: "127.0.0.1", port: 5432 }],
  };
  await fs.mkdir(targets.stateDir, { recursive: true });
  await fs.mkdir(targets.siblingDir, { recursive: true });
  await fs.writeFile(targets.secretFile, "super-secret", "utf8");

  const makeMockRunner =
    (leakMatch?: string, crashProbe?: boolean): ContainerExecRunner =>
    async (argv) => {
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
      if (argv[1] === "kill") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (crashProbe) {
        return {
          exitCode: 125,
          signal: null,
          stdout: "",
          stderr: "image not found",
          timedOut: false,
          cancelled: false,
        };
      }
      const joined = argv.join(" ");
      const leaked = leakMatch !== undefined && joined.includes(leakMatch);
      return {
        exitCode: 0,
        signal: null,
        stdout: leaked ? "LEAKED\n" : "BLOCKED\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };

  try {
    // 1. All probes blocked + REAL OS -pgid orphan_kill => ok: true
    const cleanWall = createWallContainerPlugin({ engine: "podman", execRunner: makeMockRunner() });
    assert.deepEqual(await cleanWall.probeAvailable(), { ok: true });
    const passReport = await cleanWall.selfTest(targets);
    assert.equal(passReport.ok, true, JSON.stringify(passReport));
    assert.equal(passReport.wallId, "wall-container");
    assert.equal(passReport.boundary, "container");
    assert.equal(passReport.probes.secret_read, "blocked");
    assert.equal(passReport.probes.state_write, "blocked");
    assert.equal(passReport.probes.sibling_read, "blocked");
    assert.equal(passReport.probes.network_egress, "blocked");
    assert.equal(passReport.probes.orphan_kill, "killed");
    assert.deepEqual(passReport.skipped, []);

    // 2. Fail closed if ANY probe leaks (secret_read, state_write, sibling_read, network_egress)
    for (const [probeKey, match] of [
      ["secret_read", "cat --"],
      ["state_write", "echo x >"],
      ["sibling_read", "ls -A --"],
      ["network_egress", "node:net"],
    ] as const) {
      const leaky = createWallContainerPlugin({
        engine: "podman",
        execRunner: makeMockRunner(match),
      });
      const report = await leaky.selfTest(targets);
      assert.equal(report.ok, false, `expected fail-closed for ${probeKey}`);
      assert.match(report.probes[probeKey] ?? "", /^ALLOWED:/);
    }

    // 3. Fail closed if container runtime crashes (exit 125, no BLOCKED marker)
    const crashed = createWallContainerPlugin({
      engine: "podman",
      execRunner: makeMockRunner(undefined, true),
    });
    const crashReport = await crashed.selfTest(targets);
    assert.equal(crashReport.ok, false);
    assert.match(crashReport.probes.secret_read ?? "", /^ERROR:/);

    // 4. Fail closed if no container engine is installed
    const unavailable = createWallContainerPlugin({
      engine: "auto",
      execRunner: async () => {
        throw new Error("ENOENT");
      },
    });
    const unavailReport = await unavailable.selfTest(targets);
    assert.equal(unavailReport.ok, false);
    assert.equal(unavailReport.skipped.length, 5);

    // 5. Timeout invokes `<engine> kill <containerName>`
    const killedNames: string[] = [];
    const timeoutWall = createWallContainerPlugin({
      engine: "podman",
      execRunner: async (argv) => {
        if (argv[1] === "--version") {
          return {
            exitCode: 0,
            signal: null,
            stdout: "podman 5\n",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        if (argv[1] === "kill") {
          if (argv[2]) killedNames.push(argv[2]);
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        return {
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          killedFor: "timeout",
          timedOut: true,
          cancelled: false,
        };
      },
    });
    const zone = await timeoutWall.createZone({
      runId: "r1",
      laneId: "l1",
      workspaceDir: path.join(base, "tws"),
      scratchDir: path.join(base, "tscr"),
      limits: { memoryMb: 256, diskMb: 64 },
    });
    const tRes = await zone.exec(["sleep", "60"], { timeoutMs: 50 });
    assert.equal(tRes.killedFor, "timeout");
    assert.equal(killedNames.length, 1);
    assert.match(killedNames[0] ?? "", /^thermite-r1-/);
    await zone.destroy();

    // 6. Host wall plugins report honest unisolated metadata (never boundary: "os" or "blocked" on unsandboxed exec)
    const warnings: string[] = [];
    const prodHost = createHostWallPlugin({ onWarning: (m) => warnings.push(m) });
    assert.equal(prodHost.id, "wall-host");
    assert.equal(prodHost.capabilities.boundary, "app");
    const prodReport = await prodHost.selfTest(targets);
    assert.equal(prodReport.ok, true, JSON.stringify(prodReport));
    assert.equal(prodReport.wallId, "wall-host");
    assert.equal(prodReport.boundary, "app");
    assert.notEqual(prodReport.boundary, "os");
    assert.equal(prodReport.probes.orphan_kill, "killed");
    assert.equal(prodReport.probes.workspace_jail, "blocked");
    assert.match(prodReport.probes.isolation ?? "", /UNISOLATED_HOST/);
    for (const key of ["secret_read", "state_write", "sibling_read", "network_egress"] as const) {
      assert.equal(prodReport.probes[key], "unisolated_host");
      assert.notEqual(prodReport.probes[key], "blocked");
      assert.ok(prodReport.skipped.includes(key), `expected ${key} in skipped`);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /UNISOLATED_HOST/);

    // Host wall scrubs unrelated host secrets from process.env while passing explicit job env
    const prevSecret = process.env.THERMITE_TEST_HOST_SECRET;
    process.env.THERMITE_TEST_HOST_SECRET = "should-not-leak-to-host-job";
    const hostZone = await prodHost.createZone({
      runId: "r-env",
      laneId: "l-env",
      workspaceDir: path.join(base, "hws"),
      scratchDir: path.join(base, "hscr"),
      limits: { memoryMb: 256, diskMb: 64 },
    });
    try {
      const envRes = await hostZone.exec(
        [
          process.execPath,
          "-e",
          "process.stdout.write(JSON.stringify({ secret: process.env.THERMITE_TEST_HOST_SECRET ?? null, job: process.env.THERMITE_JOB_VAR ?? null }))",
        ],
        { env: { THERMITE_JOB_VAR: "allowed-val" } },
      );
      assert.equal(envRes.exitCode, 0, envRes.stderr);
      assert.deepEqual(JSON.parse(envRes.stdout), { secret: null, job: "allowed-val" });
    } finally {
      await hostZone.destroy();
      if (prevSecret === undefined) delete process.env.THERMITE_TEST_HOST_SECRET;
      else process.env.THERMITE_TEST_HOST_SECRET = prevSecret;
    }

    // Host test wall plugin reports honest boundary: "app" / unisolated probes and fails closed for EVERY failProbe without unhandled rejections
    const hostOk = createHostTestWallPlugin();
    assert.equal(hostOk.capabilities.boundary, "app");
    const hostPass = await hostOk.selfTest(targets);
    assert.equal(hostPass.ok, true, JSON.stringify(hostPass));
    assert.equal(hostPass.boundary, "app");
    assert.equal(hostPass.probes.orphan_kill, "killed");
    assert.equal(hostPass.probes.network_egress, "unisolated_host");
    assert.deepEqual(hostPass.skipped, [
      "secret_read",
      "state_write",
      "sibling_read",
      "network_egress",
    ]);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const fp of ["secret_read", "state_write", "sibling_read", "network_egress"] as const) {
        const hostFail = createHostTestWallPlugin({ failProbe: fp });
        const hostFailReport = await hostFail.selfTest(targets);
        assert.equal(hostFailReport.ok, false, `expected host fail-closed for ${fp}`);
        assert.match(hostFailReport.probes[fp] ?? "", /^ALLOWED:/);
      }
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
