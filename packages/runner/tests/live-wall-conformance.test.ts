import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWallContainerPlugin, spawnInProcessGroup } from "../src/index.ts";

const LIVE_ENABLED = process.env.THERMITE_LIVE_WALL_TESTS === "1";
const REQUIRE_LIVE = process.env.THERMITE_LIVE_WALL_REQUIRE === "1";

async function probeCmd(argv: readonly string[]): Promise<boolean> {
  try {
    const r = await spawnInProcessGroup(argv, { timeoutMs: 5_000 });
    return r.exitCode === 0 && !r.timedOut && !r.cancelled;
  } catch {
    return false;
  }
}

test("REQ-200 (opt-in live wall): real container engine enforces --network=none, sibling isolation, and honest wall selfTest", {
  skip: !LIVE_ENABLED && "Opt-in live wall suite: set THERMITE_LIVE_WALL_TESTS=1 to run",
}, async (t) => {
  const engine = (await probeCmd(["podman", "info"]))
    ? ("podman" as const)
    : (await probeCmd(["docker", "info"]))
      ? ("docker" as const)
      : null;
  if (!engine) {
    if (REQUIRE_LIVE)
      assert.fail(
        "THERMITE_LIVE_WALL_REQUIRE=1 set, but neither podman info nor docker info succeeded",
      );
    t.skip("No reachable podman/docker daemon available under current UID");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-live-wall-"));
  const srv = net.createServer((s) => s.destroy());
  const port = await new Promise<number>((resolve, reject) =>
    srv.once("error", reject).listen(0, "127.0.0.1", () => {
      const a = srv.address();
      resolve(typeof a === "object" && a ? a.port : 0);
    }),
  );
  try {
    const [secretFile, stateDir, siblingDir] = [
      path.join(dir, "secret.key"),
      path.join(dir, "state"),
      path.join(dir, "sibling"),
    ];
    await Promise.all([
      fs.mkdir(stateDir, { recursive: true }),
      fs.mkdir(siblingDir, { recursive: true }),
    ]);
    await fs.writeFile(secretFile, "live-wall-secret-sentinel\n", { mode: 0o600 });
    await fs.writeFile(path.join(siblingDir, "other.txt"), "sibling-secret\n", "utf8");

    const wall = createWallContainerPlugin({ engine });
    const report = await wall.selfTest({
      secretFile,
      stateDir,
      siblingDir,
      blockedTcp: [{ host: "127.0.0.1", port }],
    });
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.boundary, "container");
    assert.deepEqual(
      [
        report.probes.secret_read,
        report.probes.state_write,
        report.probes.sibling_read,
        report.probes.network_egress,
        report.probes.orphan_kill,
      ],
      ["blocked", "blocked", "blocked", "blocked", "killed"],
    );

    const zone = await wall.createZone({
      runId: "live-conformance",
      laneId: "lane-0",
      workspaceDir: path.join(dir, "ws"),
      scratchDir: path.join(dir, "scratch"),
      limits: { memoryMb: 256, diskMb: 64, maxProcs: 64, timeoutMs: 10_000 },
    });
    try {
      const probe = await zone.exec([
        "sh",
        "-c",
        `echo ok > /workspace/out.txt && ! cat "${secretFile}" 2>/dev/null && ! ls "${siblingDir}" 2>/dev/null && echo ISOLATED`,
      ]);
      assert.equal(probe.exitCode, 0, probe.stderr);
      assert.match(probe.stdout, /ISOLATED/);
    } finally {
      await zone.destroy();
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-200 (opt-in live wall): real bwrap masks linked .git file and standalone .git directory inside /workspace", {
  skip: !LIVE_ENABLED && "Opt-in live wall suite: set THERMITE_LIVE_WALL_TESTS=1 to run",
}, async (t) => {
  if (!(await probeCmd(["bwrap", "--version"]))) {
    if (REQUIRE_LIVE) assert.fail("THERMITE_LIVE_WALL_REQUIRE=1 set, but bwrap is not installed");
    t.skip("bwrap binary not available on this host");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-live-bwrap-"));
  const runBwrap = (ws: string, maskArgs: readonly string[], cmd: string) =>
    spawnInProcessGroup(
      [
        "bwrap",
        "--ro-bind",
        "/",
        "/",
        "--bind",
        ws,
        "/workspace",
        ...maskArgs,
        "--chdir",
        "/workspace",
        "--unshare-net",
        "--die-with-parent",
        "sh",
        "-c",
        cmd,
      ],
      { timeoutMs: 10_000 },
    );
  try {
    const wsFile = path.join(dir, "ws-file");
    await fs.mkdir(wsFile, { recursive: true });
    await fs.writeFile(path.join(wsFile, ".git"), "gitdir: /secret/bare/worktrees/wt1\n", "utf8");
    const rFile = await runBwrap(
      wsFile,
      ["--ro-bind", "/dev/null", "/workspace/.git"],
      "test ! -s /workspace/.git && ! (echo evil > /workspace/.git) 2>/dev/null && echo MASKED_FILE",
    );
    assert.equal(rFile.exitCode, 0, rFile.stderr);
    assert.match(rFile.stdout, /MASKED_FILE/);

    const wsDir = path.join(dir, "ws-dir");
    await fs.mkdir(path.join(wsDir, ".git"), { recursive: true });
    await fs.writeFile(path.join(wsDir, ".git", "config"), "[core]\nsecret=1\n", "utf8");
    const rDir = await runBwrap(
      wsDir,
      ["--tmpfs", "/workspace/.git"],
      "test ! -e /workspace/.git/config && echo MASKED_DIR",
    );
    assert.equal(rDir.exitCode, 0, rDir.stderr);
    assert.match(rDir.stdout, /MASKED_DIR/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
