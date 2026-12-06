import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { WebSocket, WebSocketServer } from "ws";
import { createControlServer } from "../../control/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../control/tests/helpers/pg-test.ts";
import {
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createRunnerWorker,
  joinMachine,
  type PulledJob,
  type RunnerBus,
} from "../src/index.ts";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createBareRepoWithCommit(
  reposDir: string,
  repoId: string,
  files: Record<string, string>,
): Promise<string> {
  return (async () => {
    const bareDir = join(reposDir, `${repoId}.git`);
    const workDir = join(reposDir, `${repoId}-work`);
    await mkdir(bareDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Thermite Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Thermite Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        },
        encoding: "utf8",
      });
    git(bareDir, ["init", "--bare", "-q"]);
    git(workDir, ["init", "-q"]);
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(join(workDir, rel), content, "utf8");
    }
    git(workDir, ["add", "."]);
    git(workDir, ["commit", "-q", "-m", "initial commit"]);
    const sha = git(workDir, ["rev-parse", "HEAD"]).trim();
    git(workDir, ["push", "-q", bareDir, "HEAD:refs/heads/main"]);
    await rm(workDir, { recursive: true, force: true });
    return sha;
  })();
}

test("Control <-> Runner E2E: join, Git-HTTP fetch, LIVE stream, -pgid timeout, heartbeats, and restart dedup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-e2e-"));
  const reposDir = join(dir, "repos");
  const natsConfPath = join(dir, "nats-users.conf");
  await mkdir(reposDir, { recursive: true });

  // Upstream echo WS server behind Control's /nats proxy
  const upstreamWs = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => upstreamWs.once("listening", r));
  const upstreamPort = (upstreamWs.address() as AddressInfo).port;
  upstreamWs.on("connection", (ws) => {
    ws.on("message", (data, isBin) => ws.send(data, { binary: isBin }));
  });

  const sql = await createTestPgSql();
  const bus = createTestBus();
  await bus.provisionStreams();
  const controlKey = createUser().getPublicKey();
  const sysKey = createUser().getPublicKey();

  const control = await createControlServer({
    sql,
    bus,
    port: 0,
    reposDir,
    natsUrl: "tls://127.0.0.1:4222",
    natsWsUpstreamUrl: `ws://127.0.0.1:${upstreamPort}`,
    natsUsersConfig: { configPath: natsConfPath, controlPubKey: controlKey, systemPubKey: sysKey },
  });

  try {
    // 1. Owner bootstrap & mint join token via Control Door
    const bootRes = await fetch(`${control.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "correct-horse-battery-staple" }),
    });
    assert.equal(bootRes.status, 201);
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(cookie, /^thermite_session=/);

    const tokRes = await fetch(`${control.url}/v1/machines/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ label: "e2e-lab-node", ttlSeconds: 600 }),
    });
    assert.equal(tokRes.status, 200);
    const { token } = (await tokRes.json()) as { tokenId: string; token: string };
    assert.match(token, /^thm_join_/);

    // Preflight failure does NOT burn the real Control join token!
    await assert.rejects(
      joinMachine({
        controlUrl: control.url,
        token,
        configDir: join(dir, "runner-bad-wall"),
        wall: createHostTestWallPlugin({ failProbe: "network_egress" }),
        devicePlugins: createBuiltinDevicePlugins(),
        skipService: true,
      }),
      /self-test failed/i,
    );

    // 2. Real joinMachine -> non-destructive preflight -> wall selfTest -> Ed25519 NKey enrolled
    const joined = await joinMachine({
      controlUrl: control.url,
      token,
      configDir: join(dir, "runner-cfg"),
      name: "e2e-lab-node",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      platform: "linux",
    });
    const { machineId } = joined;
    assert.ok(machineId);
    assert.equal(joined.wallProof.passed, true);
    assert.ok(bus.consumers.has(`runner-${machineId}`), "runner consumer must be provisioned");
    assert.ok(bus.reloadCount >= 1, "$SYS reload must have executed on enrollment");
    assert.ok(
      bus.lastUsersConfig?.includes(joined.publicKey),
      "NATS config must include runner pubkey",
    );
    const enrolledRows = await sql<{ type: string; machine_id: string }>`
      SELECT type, machine_id FROM thermite_events WHERE type = 'machine.enrolled'
    `;
    assert.equal(enrolledRows.length, 1);
    assert.equal(enrolledRows[0]?.machine_id, machineId);

    // Verify Control's /nats WebSocket proxy works end-to-end
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(control.wsFallbackUrl);
      ws.once("error", reject);
      ws.once("open", () => ws.send("PING_NATS_PROXY"));
      ws.once("message", (d) => {
        ws.close();
        resolve(Buffer.isBuffer(d) ? d.toString("utf8") : String(d));
      });
    });
    assert.equal(wsEcho, "PING_NATS_PROXY");

    // Seed a run in Control record so job.finished links cleanly
    await control.record.dispatch({
      type: "run.created",
      runId: "run-e2e-1",
      campaignId: "camp-1",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });

    // 3 & 4. Bare git repo + short-lived job token + JOBS dispatch + Git-HTTP fetch + LIVE stream
    const commitSha = await createBareRepoWithCommit(reposDir, "kernel-bench", {
      "bench.mjs": [
        'import { readFileSync } from "node:fs";',
        'const cfg = readFileSync("config.txt", "utf8").trim();',
        'console.log("LIVE_STAGE_1:" + cfg);',
        'console.log("LIVE_STAGE_2:measuring");',
        "console.log(JSON.stringify({ time_s: 0.125, gflops: 98.4 }));",
      ].join("\n"),
      "config.txt": "matmul-512\n",
    });

    const dedupStatePath = join(dir, "runner-cfg", "completed-jobs.json");
    const workRoot = join(dir, "runner-work");
    const wallChecked: Array<{ passed: boolean; proofDigest: string }> = [];
    const runnerPort = bus.createRunnerPort(machineId);
    const worker = createRunnerWorker({
      machineId,
      bus: runnerPort,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      workRoot,
      dedupStatePath,
      heartbeatIntervalMs: 60,
      pollTimeoutMs: 25,
      onWallChecked: async (proof) => {
        wallChecked.push({ passed: proof.passed, proofDigest: proof.proofDigest });
        await control.record.dispatch({
          type: "machine.wall_checked",
          machineId,
          passed: proof.passed,
          proofDigest: proof.proofDigest,
          detail: proof.detail,
        });
      },
    });
    const startProof = await worker.start();
    assert.equal(startProof.passed, true);
    assert.equal(wallChecked.length, 1);

    const jobId1 = "job-git-measure-1";
    const jobToken1 = control.jobTokens.issue({ jobId: jobId1, machineId, repoId: "kernel-bench" });
    const deadline1 = Date.now() + 10_000;
    const disp1 = await bus.dispatchJob(machineId, {
      jobId: jobId1,
      runId: "run-e2e-1",
      kind: "measure",
      deviceIds: ["cpu-0"],
      deadlineAt: deadline1,
      repoUrl: `${control.url}/git/kernel-bench.git`,
      commitRef: commitSha,
      jobToken: jobToken1,
      command: [process.execPath, "bench.mjs"],
    });
    assert.equal(disp1.duplicate, false);
    await control.record.dispatch({
      type: "job.dispatched",
      jobId: jobId1,
      runId: "run-e2e-1",
      machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: deadline1,
    });

    await waitFor(async () => {
      const evs = await control.record.listEvents();
      return evs.some((e) => e.event.type === "job.finished" && e.event.jobId === jobId1);
    });
    const ev1 = (await control.record.listEvents()).find(
      (e) => e.event.type === "job.finished" && e.event.jobId === jobId1,
    );
    assert.ok(ev1 && ev1.event.type === "job.finished");
    assert.equal(ev1.event.outcome, "ok");
    assert.equal(ev1.event.metrics?.extra?.time_s, 0.125);
    assert.equal(ev1.event.metrics?.extra?.gflops, 98.4);

    const liveForJob1 = bus.liveMessages.filter(
      (m) => m.subject === `t.machine.${machineId}.job.${jobId1}.live`,
    );
    assert.ok(liveForJob1.length >= 1, "stdout chunks must stream over LIVE");
    const liveCombined = liveForJob1.map((m) => (m.data as { data?: string }).data ?? "").join("");
    assert.ok(liveCombined.includes("LIVE_STAGE_1:matmul-512"));
    assert.ok(liveCombined.includes("LIVE_STAGE_2:measuring"));

    // HIGH-08: once jobId1 finishes, Control immediately rejects reusing jobToken1 (403)
    const { fetchCommitFromControl } = await import("../src/index.ts");
    await assert.rejects(
      () =>
        fetchCommitFromControl({
          repoUrl: `${control.url}/git/kernel-bench.git`,
          commitRef: commitSha,
          jobToken: jobToken1,
          targetDir: join(dir, "git-fetch-revoked"),
        }),
      /403|Invalid or expired token|exited/i,
      "finished job's git token must be rejected post-completion (HIGH-08)",
    );

    // Verify fetchCommitFromControl never persists a valid jobToken into .git/config
    const fetchCheckDir = join(dir, "git-fetch-verify");
    const jobTokenVerify = control.jobTokens.issue({
      jobId: "job-git-fetch-verify",
      machineId,
      repoId: "kernel-bench",
    });
    const fetched = await fetchCommitFromControl({
      repoUrl: `${control.url}/git/kernel-bench.git`,
      commitRef: commitSha,
      jobToken: jobTokenVerify,
      targetDir: fetchCheckDir,
    });
    assert.equal(fetched.commitSha, commitSha);
    const gitCfg = await readFile(join(fetchCheckDir, ".git", "config"), "utf8");
    assert.ok(!gitCfg.includes(jobTokenVerify), "jobToken must NEVER be written to .git/config");

    // 5. Timed-out job spawning grandchild -> -pgid kills parent AND grandchild (ESRCH!)
    const gcPidFile = join(dir, "timeout-grandchild.pid");
    const jobIdTimeout = "job-timeout-pgid-2";
    const deadlineTimeout = Date.now() + 250;
    await bus.dispatchJob(machineId, {
      jobId: jobIdTimeout,
      runId: "run-e2e-1",
      kind: "experiment",
      deviceIds: ["cpu-0"],
      deadlineAt: deadlineTimeout,
      command: [
        "sh",
        "-c",
        'trap "wait" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait',
        "_",
        gcPidFile,
      ],
    });
    await control.record.dispatch({
      type: "job.dispatched",
      jobId: jobIdTimeout,
      runId: "run-e2e-1",
      machineId,
      deviceIds: ["cpu-0"],
      kind: "experiment",
      deadlineAt: deadlineTimeout,
    });
    await waitFor(async () => {
      const evs = await control.record.listEvents();
      return evs.some((e) => e.event.type === "job.finished" && e.event.jobId === jobIdTimeout);
    });
    const evTimeout = (await control.record.listEvents()).find(
      (e) => e.event.type === "job.finished" && e.event.jobId === jobIdTimeout,
    );
    assert.ok(evTimeout && evTimeout.event.type === "job.finished");
    assert.equal(evTimeout.event.outcome, "timeout");
    const gcPid = Number((await readFile(gcPidFile, "utf8")).trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 1);
    assert.throws(() => process.kill(gcPid, 0), { code: "ESRCH" });

    // 5b. Live cancellation via t.machine.<m>.cancel kills running job + grandchild (-pgid)
    const cancelPidFile = join(dir, "cancel-grandchild.pid");
    const jobIdCancel = "job-cancel-pgid-2b";
    const deadlineCancel = Date.now() + 10_000;
    await bus.dispatchJob(machineId, {
      jobId: jobIdCancel,
      runId: "run-e2e-1",
      kind: "experiment",
      deviceIds: ["cpu-0"],
      deadlineAt: deadlineCancel,
      command: [
        "sh",
        "-c",
        'trap "wait" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait',
        "_",
        cancelPidFile,
      ],
    });
    await control.record.dispatch({
      type: "job.dispatched",
      jobId: jobIdCancel,
      runId: "run-e2e-1",
      machineId,
      deviceIds: ["cpu-0"],
      kind: "experiment",
      deadlineAt: deadlineCancel,
    });
    await waitFor(async () => {
      try {
        return Number((await readFile(cancelPidFile, "utf8")).trim()) > 1;
      } catch {
        return false;
      }
    });
    await bus.cancelJob(machineId, jobIdCancel, "operator_cancelled");
    await waitFor(async () => {
      const evs = await control.record.listEvents();
      return evs.some((e) => e.event.type === "job.finished" && e.event.jobId === jobIdCancel);
    });
    const evCancel = (await control.record.listEvents()).find(
      (e) => e.event.type === "job.finished" && e.event.jobId === jobIdCancel,
    );
    assert.ok(evCancel && evCancel.event.type === "job.finished");
    assert.equal(evCancel.event.outcome, "cancelled");
    const cancelGcPid = Number((await readFile(cancelPidFile, "utf8")).trim());
    assert.throws(() => process.kill(cancelGcPid, 0), { code: "ESRCH" });

    // 6. Heartbeats update machine telemetry WITHOUT polluting EVENTS
    await waitFor(() => bus.heartbeats.length >= 2);
    const mState = control.record.getState().machines[machineId];
    assert.ok(mState?.lastHeartbeatAt && mState.lastHeartbeatAt > 0);
    assert.ok(mState.telemetry.some((t) => t.id === "cpu-0"));
    const hbRows = await sql<{ type: string }>`
      SELECT type FROM thermite_events WHERE type = 'machine.heartbeat'
    `;
    assert.equal(hbRows.length, 0, "heartbeats must NEVER pollute EVENTS");

    await worker.stop();
    await runnerPort.close();

    // 7. NATS / runner restart resilience without duplicate execution!
    const counterFile = join(dir, "exec-counter.txt");
    await writeFile(counterFile, "0", "utf8");
    const jobIdRestart = "job-restart-once-3";
    const incScript = [
      'const fs = require("node:fs");',
      "const f = process.argv[1];",
      'const n = Number(fs.readFileSync(f, "utf8").trim() || "0") + 1;',
      'fs.writeFileSync(f, String(n), "utf8");',
      "console.log(JSON.stringify({ run_count: n }));",
    ].join(" ");
    const restartSpec = {
      jobId: jobIdRestart,
      runId: "run-e2e-1",
      kind: "build" as const,
      deviceIds: ["cpu-0"],
      deadlineAt: Date.now() + 10_000,
      command: [process.execPath, "-e", incScript, counterFile],
    };

    // (a) Simulate crash right BEFORE ack on worker #1, leaving job unacked in-flight
    const rawPort1 = bus.createRunnerPort(machineId);
    let crashedBeforeAck = false;
    const crashPort1: RunnerBus = {
      ...rawPort1,
      async pullJob(ms?: number): Promise<PulledJob | null> {
        const pulled = await rawPort1.pullJob(ms);
        if (!pulled) return null;
        return {
          ...pulled,
          async ack() {
            crashedBeforeAck = true;
            throw new Error("simulated runner crash before ack");
          },
        };
      },
    };
    const worker1 = createRunnerWorker({
      machineId,
      bus: crashPort1,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      workRoot,
      dedupStatePath,
      heartbeatIntervalMs: 5_000,
      pollTimeoutMs: 25,
    });
    await worker1.start();
    await bus.dispatchJob(machineId, restartSpec);
    await control.record.dispatch({
      type: "job.dispatched",
      jobId: jobIdRestart,
      runId: "run-e2e-1",
      machineId,
      deviceIds: ["cpu-0"],
      kind: "build",
      deadlineAt: restartSpec.deadlineAt,
    });
    await waitFor(() => crashedBeforeAck);
    await worker1.stop();
    await rawPort1.close();
    assert.equal((await readFile(counterFile, "utf8")).trim(), "1");

    // (b) Duplicate dispatch with same jobMsgId is rejected as duplicate by JetStream
    const dupDisp = await bus.dispatchJob(machineId, restartSpec);
    assert.equal(dupDisp.duplicate, true);

    // (c) Simulate NATS/runner restart: broker redelivers unacked job to restarted worker #2!
    bus.simulateRestart();
    const port2 = bus.createRunnerPort(machineId);
    let redeliveredAcked = false;
    const trackedPort2: RunnerBus = {
      ...port2,
      async pullJob(ms?: number): Promise<PulledJob | null> {
        const pulled = await port2.pullJob(ms);
        if (!pulled) return null;
        return {
          ...pulled,
          async ack() {
            await pulled.ack();
            redeliveredAcked = true;
          },
        };
      },
    };
    const worker2 = createRunnerWorker({
      machineId,
      bus: trackedPort2,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      workRoot,
      dedupStatePath,
      heartbeatIntervalMs: 5_000,
      pollTimeoutMs: 25,
    });
    await worker2.start();
    await waitFor(() => redeliveredAcked);
    await worker2.stop();
    await port2.close();

    // Command executed STRICTLY ONCE across crash + restart + redelivery + dup dispatch!
    assert.equal((await readFile(counterFile, "utf8")).trim(), "1");
    const finishedForRestart = (await control.record.listEvents()).filter(
      (e) => e.event.type === "job.finished" && e.event.jobId === jobIdRestart,
    );
    assert.equal(finishedForRestart.length, 1, "job.finished must be recorded strictly once");
  } finally {
    await control.close();
    await bus.close();
    await sql.end();
    await new Promise<void>((r) => upstreamWs.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
