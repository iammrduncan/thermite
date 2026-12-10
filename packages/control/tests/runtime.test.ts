import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  computeRemainingResources,
  createControlServer,
  deriveWsFallbackUrl,
  initNatsAuthConfig,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  machineHasRemainingHeadroom,
  renderNatsUsersConfig,
  STATISTICAL_JUDGE_ID,
  writeNatsConfigAtomic,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileP = promisify(execFile);

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function ownerAuth() {
  return {
    principalId: "owner:test",
    grant: createGrantFromProfile({
      id: "grant-owner-rt",
      label: "runtime-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

function createScriptedMatmulHarness(): HarnessPlugin {
  return {
    id: "scripted-matmul",
    name: "Scripted Matmul Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(prompt): AsyncIterable<HarnessEvent> {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            yield {
              type: "text_delta",
              delta: JSON.stringify({
                finding: { kind: "clean", summary: "Scripted advisor check passed." },
              }),
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          const writeTool = spec.tools.find((t) => t.name === "write_file");
          assert.ok(writeTool, "worker session must expose write_file tool");
          const ac = new AbortController();
          await writeTool.execute(
            { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
            { signal: ac.signal, callId: "call-write-matmul" },
          );
          if (spec.tools.some((t) => t.name === "submit_attempt")) {
            await submitWorkerTools(spec.tools, {
              summary: "Optimized matmul kernel with i-k-j loop unrolling.",
              prompt,
              instructions: spec.instructions,
              callIdPrefix: "rt-matmul",
            });
          }
          yield { type: "text_delta", delta: "Optimized matmul kernel with i-k-j loop unrolling." };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("Control production runtime (bootControlRuntime)", () => {
  test("boot initializes dirs, NKeys, users.conf, matmul-cpu repo, git-sync, statistical judge, wall-tools self-test, and preserves runners across restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-ctl-boot-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    try {
      const rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
      });

      let controlNkFirst = "";
      let enrolledPubKey = "";
      try {
        // Data subdirectories & 0755 perms on nats/ (so NATS reads 0644 users.conf; 0600 on *.nk seeds)
        for (const sub of ["repos", "bundles", "worktrees", "scratch", "snapshots", "nats"]) {
          const st = await stat(join(dataDir, sub));
          assert.ok(st.isDirectory(), `expected ${sub}/ directory`);
        }
        const natsMode = (await stat(join(dataDir, "nats"))).mode & 0o777;
        assert.equal(natsMode, 0o755);

        // NKeys exist with 0600 perms and users.conf written 0644 with control & system pubkeys
        for (const keyFile of ["control.nk", "system.nk"]) {
          const p = join(dataDir, "nats", keyFile);
          assert.equal((await stat(p)).mode & 0o777, 0o600);
          assert.ok((await readFile(p, "utf8")).trim().startsWith("SU"));
        }
        controlNkFirst = (await readFile(join(dataDir, "nats", "control.nk"), "utf8")).trim();
        assert.equal((await stat(rt.natsUsersConfigPath)).mode & 0o777, 0o644);
        const usersConf = await readFile(rt.natsUsersConfigPath, "utf8");
        assert.match(usersConf, /# control/);
        assert.match(usersConf, /# system/);
        assert.ok(bus.reloadCount >= 1, "boot must trigger NATS reload for synced users.conf");

        // PluginHost receives the real bound localUrl even when port: 0 (#17)
        let seenLocalUrl = "";
        await rt.pluginHost.load({
          manifest: {
            name: "url-probe-test",
            version: "1.0.0",
            description: "Checks bound localUrl",
            license: "Apache-2.0",
            extensions: { "com.usethermite": { minThermite: "1.0.0" } },
          },
          setup: (api) => {
            seenLocalUrl = api.localUrl;
          },
        });
        assert.equal(seenLocalUrl, rt.url);
        assert.ok(!seenLocalUrl.endsWith(":0"));
        await rt.pluginHost.unload("url-probe-test");

        // Pre-bundled matmul-cpu bare repo initialized
        assert.ok((await stat(join(dataDir, "repos", "matmul-cpu.git", "HEAD"))).isFile());

        // Bundled git-sync plugin loaded & Door actions registered
        assert.ok(rt.pluginHost.getPlugin("git-sync"));
        assert.ok(rt.server.door.getAction("git-sync.pull_bundle"));
        assert.ok(rt.server.door.getAction("git-sync.sync_now"));

        // Default statistical judge calibrated & verified
        assert.ok(rt.pluginHost.getVerifiedJudge(STATISTICAL_JUDGE_ID));

        // Control wall selected & verified via selfTest()
        assert.equal(rt.wallId, "wall-tools");
        assert.equal(rt.wallProof.ok, true);
        assert.equal(rt.wallProof.probes.secret_read, "blocked");
        assert.equal(rt.wallProof.probes.network_egress, "blocked");

        // HTTP /v1/health responds 200
        const healthRes = await fetch(`${rt.url}/v1/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as { ok: boolean };
        assert.equal(health.ok, true);

        // Enroll a runner so restart persistence of users.conf can be verified
        const auth = ownerAuth();
        const { token } = await rt.server.door.execute(
          "machines.token_create",
          { label: "persist-node", ttlSeconds: 300 },
          auth,
        );
        enrolledPubKey = createUser().getPublicKey();
        await rt.server.door.execute(
          "machines.enroll",
          {
            token,
            publicKey: enrolledPubKey,
            name: "persist-node",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
          },
          auth,
        );
      } finally {
        await rt.close();
      }

      // Restart against same dataDir + Postgres: reuses NKeys and preserves enrolled runner in users.conf
      const bus2 = createTestBus();
      const rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      try {
        const controlNkSecond = (
          await readFile(join(dataDir, "nats", "control.nk"), "utf8")
        ).trim();
        assert.equal(controlNkSecond, controlNkFirst);
        const usersConf2 = await readFile(rt2.natsUsersConfigPath, "utf8");
        assert.ok(usersConf2.includes(enrolledPubKey), "restart must preserve runner pubkey");
      } finally {
        await rt2.close();
        await bus2.close();
      }
    } finally {
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("starting matmul-cpu via Control Door runs live orchestrator, dispatches jobs with Git-HTTP tokens, judges/promotes, and closes cleanly", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-ctl-e2e-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      maxAttemptsPerRun: 1,
      hillClimbBlocks: 3,
      trialPollMs: 10,
      connectRetries: 1,
      retryDelayMs: 10,
    });

    const runnerStop = new AbortController();
    let runnerLoop: Promise<void> | null = null;

    try {
      const auth = ownerAuth();
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      // Enroll a CPU runner and mark wall verified
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "cpu-node-1", ttlSeconds: 300 },
        auth,
      );
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "cpu-node-1",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      const { machineId } = enrolled;
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "sha256:verified-test",
        detail: "all probes blocked",
      });

      // In-process runner worker consuming dispatched JOBS from bus and validating Git-HTTP token
      const runnerPort = bus.createRunnerPort(machineId);
      const dispatchedJobs: Array<{
        jobId: string;
        role?: string;
        repoUrl?: string;
        jobToken?: string;
        commitRef?: string;
        gitHttpStatus: number;
      }> = [];

      runnerLoop = (async () => {
        while (!runnerStop.signal.aborted) {
          const pulled = await runnerPort.pullJob(30);
          if (!pulled) continue;
          const { job } = pulled;
          assert.ok(
            job.repoUrl?.endsWith("/git/matmul-cpu.git"),
            `unexpected repoUrl ${job.repoUrl}`,
          );
          assert.ok(job.jobToken, "dispatched job must carry short-lived jobToken");
          assert.ok(job.commitRef, "dispatched job must carry commitRef");
          assert.ok(job.command && job.command.length > 0, "dispatched job must carry command");

          // Verify the short-lived jobToken actually authenticates against Control's Git-HTTP server
          const gitRes = await fetch(`${job.repoUrl}/info/refs?service=git-upload-pack`, {
            headers: { authorization: `Bearer ${job.jobToken}` },
          });
          await gitRes.arrayBuffer();
          const role = job.env?.THERMITE_JOB_ROLE;
          dispatchedJobs.push({
            jobId: job.jobId,
            role,
            repoUrl: job.repoUrl,
            jobToken: job.jobToken,
            commitRef: job.commitRef,
            gitHttpStatus: gitRes.status,
          });

          const timeMs = role === "baseline" ? 10.0 : 2.1;
          await runnerPort.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId,
            outcome: "ok",
            metrics: {
              primary: timeMs,
              extra: { time_ms: timeMs, gflops: role === "baseline" ? 2.0 : 9.5 },
            },
            artifactsDigest: `sha256:art-${job.jobId}`,
            exitCode: 0,
          });
          await pulled.ack();
        }
      })();

      // Create & start matmul-cpu campaign via Control Door
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, live: false },
        auth,
      );
      const { runId } = started;

      // Wait for Live Run Orchestrator to complete attempt, judge, promote, and finish run
      await waitFor(() => rt.server.record.getState().runs[runId]?.status === "completed");

      const run = rt.server.record.getState().runs[runId];
      assert.ok(run);
      assert.equal(run.status, "completed");
      assert.ok(run.championAttemptId, "improving matmul attempt must be promoted as champion");

      const champion = rt.server.record.getState().attempts[run.championAttemptId];
      assert.ok(champion);
      assert.equal(champion.status, "promoted");
      assert.equal(champion.verdict?.outcome, "improve");

      // 2 worker_preview jobs (lazy baseline + candidate) + 3 interleaved AB/BA Judge blocks (6 legs) + 1 held-out case ("held") = 9 dispatched jobs (7 Judge)
      const judgeJobs = dispatchedJobs.filter((j) => j.role !== "worker_preview");
      const previewJobs = dispatchedJobs.filter((j) => j.role === "worker_preview");
      assert.equal(previewJobs.length, 2);
      assert.equal(judgeJobs.length, 7);
      assert.ok(dispatchedJobs.every((j) => j.gitHttpStatus === 200));

      // All short-lived job tokens must be revoked once their jobs complete
      for (const j of dispatchedJobs) {
        assert.equal(rt.server.jobTokens.validate(j.jobToken ?? "", "matmul-cpu"), false);
      }

      // Bundled git-sync.pull_bundle works immediately on the promoted run
      const pulled = (await rt.server.door.execute(
        "git-sync.pull_bundle",
        { runId, outputPath: `${runId}.bundle` },
        auth,
      )) as { bundlePath: string; commit: string; incremental: boolean; bytes: number };
      assert.equal(pulled.commit, champion.commitRef);
      assert.ok(pulled.bytes > 0);

      // Live control messages published for started + attempt_done
      assert.ok(
        bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${runId}.live.control` &&
            (m.data as { type?: string })?.type === "control.started",
        ),
      );
      assert.ok(
        bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${runId}.live.control` &&
            (m.data as { type?: string; promoted?: boolean })?.type === "control.attempt_done" &&
            (m.data as { promoted?: boolean }).promoted === true,
        ),
      );

      // Stop cleanly with zero lingering active runs
      runnerStop.abort();
      await runnerLoop;
      await runnerPort.close();
      await rt.close();
      assert.deepEqual(rt.activeRunIds(), []);
    } finally {
      runnerStop.abort();
      if (runnerLoop) await runnerLoop.catch(() => {});
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("gracefully opens actionable needs + live status when no provider or no wall-verified machine is ready", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-ctl-needs-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      connectRetries: 1,
      retryDelayMs: 10,
    });

    try {
      const auth = ownerAuth();
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );

      // 1. No provider configured -> opens actionable need, pauses run, and publishes live blocked status
      const r1 = await rt.server.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().needs).some(
            (n) => n.runId === r1.runId && n.status === "open",
          ) && rt.server.record.getState().runs[r1.runId]?.status === "paused",
      );
      assert.equal(
        rt.server.record.getState().runs[r1.runId]?.status,
        "paused",
        "blocked run with no provider must transition immediately to paused",
      );
      const provNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === r1.runId,
      );
      assert.ok(provNeed);
      assert.match(provNeed.summary, /provider/i);
      assert.ok(
        bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${r1.runId}.live.control` &&
            (m.data as { reason?: string })?.reason === "no_provider",
        ),
      );

      // 2. Provider connected, but no online wall-verified machine yet -> opens actionable need & pauses run
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });
      const r2 = await rt.server.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().needs).some(
            (n) => n.runId === r2.runId && n.status === "open",
          ) && rt.server.record.getState().runs[r2.runId]?.status === "paused",
      );
      assert.equal(
        rt.server.record.getState().runs[r2.runId]?.status,
        "paused",
        "blocked run with no wall-verified machine must transition immediately to paused",
      );
      const machNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === r2.runId,
      );
      assert.ok(machNeed);
      assert.match(machNeed.summary, /runner|cpu/i);
      assert.ok(
        bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${r2.runId}.live.control` &&
            (m.data as { reason?: string })?.reason === "no_machine",
        ),
      );

      // Dismissing a blocking need does NOT auto-resume the paused run
      await rt.server.door.execute(
        "needs.resolve",
        { needId: provNeed.needId, resolution: "dismiss" },
        auth,
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(rt.server.record.getState().runs[r1.runId]?.status, "paused");

      // 3. Enroll & wall-verify a CPU runner, then resolve r2's Need with "approve" -> transitions back to "running" and dispatches work!
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "resume-cpu-node", ttlSeconds: 300 },
        auth,
      );
      const { machineId } = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "resume-cpu-node",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: createHash("sha256").update("verified-resume").digest("hex"),
      });

      const runnerPort = bus.createRunnerPort(machineId);
      try {
        await rt.server.door.execute(
          "needs.resolve",
          { needId: machNeed.needId, resolution: "approve" },
          auth,
        );
        await waitFor(() => rt.server.record.getState().runs[r2.runId]?.status === "running");
        assert.equal(rt.server.record.getState().runs[r2.runId]?.status, "running");

        const dispatched = await runnerPort.pullJob(3_000);
        assert.ok(dispatched, "resumed run must dispatch jobs to the newly enrolled machine");
        assert.equal(dispatched.job.runId, r2.runId);
        await rt.server.door.execute("runs.pause", { runId: r2.runId, reason: "test_done" }, auth);
        await dispatched.ack();
      } finally {
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("handles startup DB retries, fail-closed missing databaseUrl, self_test probe verification, and runs.pause job cancellation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-ctl-hardening-"));
    const rawSql = await createTestPgSql();
    const bus = createTestBus();

    // Fail-closed when THERMITE_DATABASE_URL is missing and no sql injected (and creates ZERO dirs/keys, #11)
    const noDbDir = join(dataDir, "no-db");
    const prevDbUrl = process.env.THERMITE_DATABASE_URL;
    delete process.env.THERMITE_DATABASE_URL;
    try {
      await assert.rejects(
        bootControlRuntime({ dataDir: noDbDir, port: 0, connectRetries: 0 }),
        /THERMITE_DATABASE_URL/i,
      );
      await assert.rejects(stat(noDbDir), /ENOENT/);
    } finally {
      if (prevDbUrl !== undefined) process.env.THERMITE_DATABASE_URL = prevDbUrl;
    }

    // Wrap sql so first 2 readiness checks fail (simulating Compose db startup)
    let failuresLeft = 2;
    const flakySql: typeof rawSql = Object.assign(
      async <T extends Record<string, unknown> = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: readonly unknown[]
      ): Promise<T[]> => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("ECONNREFUSED");
        }
        return rawSql<T>(strings, ...values);
      },
      {
        db: rawSql.db,
        ...(rawSql.unsafe ? { unsafe: rawSql.unsafe.bind(rawSql) } : {}),
        ...(rawSql.begin ? { begin: rawSql.begin.bind(rawSql) } : {}),
        end: rawSql.end.bind(rawSql),
      },
    );

    const rt = await bootControlRuntime({
      dataDir,
      sql: flakySql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      connectRetries: 5,
      retryDelayMs: 5,
      jobTimeoutMs: 5_000,
    });

    try {
      assert.equal(failuresLeft, 0, "startup retry loop must recover after transient DB errors");
      const auth = ownerAuth();
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "probe-node", ttlSeconds: 300 },
        auth,
      );
      const { machineId } = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "probe-node",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      assert.equal(rt.server.record.getState().machines[machineId]?.wallPassed, false);

      const runnerPort = bus.createRunnerPort(machineId);

      // Forged self_test jobId not issued by Control must NOT flip wallPassed
      await runnerPort.publishJobResult({
        jobId: `self_test:${machineId}:forged`,
        machineId,
        outcome: "ok",
        artifactsDigest: "sha256:forged",
      });
      assert.equal(rt.server.record.getState().machines[machineId]?.wallPassed, false);

      // Heartbeat triggers Control's genuine self_test job with a random nonce (#7)
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const probeJob1 = await runnerPort.pullJob(1_000);
      assert.ok(probeJob1 && probeJob1.job.kind === "self_test");
      assert.match(probeJob1.job.env?.THERMITE_SELF_TEST_NONCE ?? "", /^[0-9a-f]{32}$/);

      // Forged exit-0 response with non-hex / empty-exec digest must be REJECTED (#7)
      await runnerPort.publishJobResult({
        jobId: probeJob1.job.jobId,
        runId: probeJob1.job.runId,
        machineId,
        outcome: "ok",
        artifactsDigest: createHash("sha256").update(":").digest("hex"),
      });
      await probeJob1.ack();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(rt.server.record.getState().machines[machineId]?.wallPassed, false);

      // MED-10: Valid 64-hex digest with WRONG selfTestNonce must be REJECTED!
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const probeJobWrongNonce = await runnerPort.pullJob(1_000);
      assert.ok(probeJobWrongNonce && probeJobWrongNonce.job.kind === "self_test");
      assert.match(probeJobWrongNonce.job.selfTestNonce ?? "", /^[0-9a-f]{32}$/);
      await runnerPort.publishJobResult({
        jobId: probeJobWrongNonce.job.jobId,
        runId: probeJobWrongNonce.job.runId,
        machineId,
        outcome: "ok",
        artifactsDigest: "b".repeat(64),
        selfTestNonce: "wrong-nonce-value",
      });
      await probeJobWrongNonce.ack();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(
        rt.server.record.getState().machines[machineId]?.wallPassed,
        false,
        "mismatched selfTestNonce must not flip wallPassed",
      );

      // Next heartbeat issues a fresh self_test; answering with a genuine 64-hex wall proof + matching selfTestNonce flips wallPassed -> true
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const probeJob2 = await runnerPort.pullJob(1_000);
      assert.ok(probeJob2 && probeJob2.job.kind === "self_test");
      const validDigest = createHash("sha256")
        .update(`wall-ok:${probeJob2.job.env?.THERMITE_SELF_TEST_NONCE}`)
        .digest("hex");
      await runnerPort.publishJobResult({
        jobId: probeJob2.job.jobId,
        runId: probeJob2.job.runId,
        machineId,
        outcome: "ok",
        artifactsDigest: validDigest,
        selfTestNonce: probeJob2.job.selfTestNonce,
      });
      await probeJob2.ack();
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      // Start a run, wait for first measurement job to be dispatched, then pause the run mid-job
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const { runId } = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      const inFlight = await runnerPort.pullJob(3_000);
      assert.ok(inFlight, "expected in-flight measurement job");

      await rt.server.door.execute("runs.pause", { runId, reason: "operator_pause" }, auth);
      await waitFor(() => bus.cancels.some((c) => c.jobId === inFlight.job.jobId));
      await waitFor(() => !rt.activeRunIds().includes(runId));
      await inFlight.ack();
      await runnerPort.close();
    } finally {
      await rt.close();
      await bus.close();
      await rawSql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("audit regressions: --init-nats-config (0644, omitJetstream, symlink refuse), pause+immediate resume (#8), manifest.build + mktemp (#10/#18), and remote repo cache across restart (#12)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-audit-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    try {
      // 1. initNatsAuthConfig + bin.ts --init-nats-config (#1)
      const natsConfPath = join(dir, "nats-shared", "users.conf");
      const initDir = join(dir, "init-data");
      const initRes = await initNatsAuthConfig({
        dataDir: initDir,
        natsUsersConfigPath: natsConfPath,
        omitJetstream: true,
      });
      assert.equal((await stat(natsConfPath)).mode & 0o777, 0o644);
      const rendered = await readFile(natsConfPath, "utf8");
      assert.match(rendered, /system_account: SYS/);
      assert.ok(rendered.includes(initRes.controlPubKey));
      assert.ok(rendered.includes(initRes.systemPubKey));
      assert.ok(!rendered.includes("jetstream {"), "omitJetstream must omit jetstream block");
      // Default renderNatsUsersConfig aligns store_dir to /data
      const fullConf = renderNatsUsersConfig({
        controlPubKey: initRes.controlPubKey,
        systemPubKey: initRes.systemPubKey,
        runners: [],
      });
      assert.match(fullConf, /store_dir: "\/data"/);

      // Symlink refusal in writeNatsConfigAtomic
      const symTarget = join(dir, "victim.txt");
      const symLink = join(dir, "evil-users.conf");
      await symlink(symTarget, symLink);
      await assert.rejects(writeNatsConfigAtomic(symLink, "content"), /symlink/i);

      // bin.ts --init-nats-config CLI works with zero DB/NATS running
      const binOut = await execFileP(
        process.execPath,
        [
          "--experimental-strip-types",
          "--disable-warning=ExperimentalWarning",
          join(process.cwd(), "packages/control/src/bin.ts"),
          "--init-nats-config",
        ],
        {
          env: {
            ...process.env,
            THERMITE_DATA_DIR: initDir,
            THERMITE_NATS_CONFIG_PATH: natsConfPath,
            THERMITE_NATS_OMIT_JETSTREAM: "1",
          },
        },
      );
      assert.match(binOut.stdout, /NATS auth config ready/);

      // 2. Boot Control with omitJetstream, test manifest.build + mktemp (#10/#18) & immediate pause+resume (#8)
      const dataDir = join(dir, "ctl-data");
      const rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        port: 0,
        noAuthLoopback: true,
        omitJetstream: true,
        harness: createScriptedMatmulHarness(),
        gitPreflightCache: createMockGitPreflightCache(),
        maxAttemptsPerRun: 1,
        hillClimbBlocks: 2,
        trialPollMs: 10,
        connectRetries: 1,
        retryDelayMs: 10,
      });

      const auth = ownerAuth();
      const runnerStop = new AbortController();
      let runnerTask: Promise<void> | null = null;
      try {
        const ctlConf = await readFile(rt.natsUsersConfigPath, "utf8");
        assert.ok(!ctlConf.includes("jetstream {"));
        assert.ok(rt.server.providerStore);
        await rt.server.providerStore.connectProvider({
          kind: "ollama",
          name: "Local Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          config: { defaultModel: "llama3.1" },
        });
        const { token } = await rt.server.door.execute(
          "machines.token_create",
          { label: "n1", ttlSeconds: 300 },
          auth,
        );
        const { machineId } = await rt.server.door.execute(
          "machines.enroll",
          {
            token,
            publicKey: createUser().getPublicKey(),
            name: "n1",
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
          },
          auth,
        );
        await rt.server.record.dispatch({
          type: "machine.wall_checked",
          machineId,
          passed: true,
          proofDigest: createHash("sha256").update("ok").digest("hex"),
        });

        const buildYaml = `${MATMUL_CPU_SAMPLE_YAML}\nbuild: echo THERMITE_BUILD_STEP\n`;
        const cmp = await rt.server.door.execute(
          "campaigns.create",
          { name: "matmul-cpu", yaml: buildYaml },
          auth,
        );
        const { runId } = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId },
          auth,
        );

        const runnerPort = bus.createRunnerPort(machineId);
        const firstJob = await runnerPort.pullJob(3_000);
        assert.ok(firstJob);
        const cmdStr = (firstJob.job.command ?? []).join(" ");
        assert.ok(cmdStr.includes("echo THERMITE_BUILD_STEP"), "manifest.build must be executed");
        assert.ok(cmdStr.includes("mktemp -d"), "buildJobCommand must use mktemp -d");
        assert.ok(!cmdStr.includes("/tmp/thermite-out-job"), "must not use predictable /tmp path");

        // Pause and IMMEDIATELY resume while first coordinator is unwinding (#8)
        await rt.server.door.execute("runs.pause", { runId, reason: "quick_pause" }, auth);
        await rt.server.door.execute("runs.resume", { runId, reason: "immediate_resume" }, auth);
        await firstJob.ack();

        // Now answer resumed run's jobs and verify it was NOT orphaned and completes!
        runnerTask = (async () => {
          while (!runnerStop.signal.aborted) {
            const pulled = await runnerPort.pullJob(25);
            if (!pulled) continue;
            const role = pulled.job.env?.THERMITE_JOB_ROLE;
            const t = role === "baseline" ? 10.0 : 2.0;
            await runnerPort.publishJobResult({
              jobId: pulled.job.jobId,
              runId: pulled.job.runId,
              machineId,
              outcome: "ok",
              metrics: { primary: t, extra: { time_ms: t } },
              artifactsDigest: createHash("sha256").update(pulled.job.jobId).digest("hex"),
            });
            await pulled.ack();
          }
        })();

        await waitFor(() => rt.server.record.getState().runs[runId]?.status === "completed", 8_000);
        assert.ok(rt.server.record.getState().runs[runId]?.championAttemptId);

        // 3. Seed a remote-repo campaign & verify restart preserves its repo path instead of matmul-cpu (#12)
        const remoteCmp = await rt.server.door.execute(
          "campaigns.create",
          {
            name: "custom-remote-repo",
            yaml: "name: custom-remote-repo\nmode: hill_climb\nrun: echo ok\n",
            repoUrl: "https://example.invalid/org/custom-remote-repo.git",
          },
          auth,
        );
        const remoteRun = await rt.server.door.execute(
          "runs.start",
          { campaignId: remoteCmp.campaignId },
          auth,
        );
        await rt.server.door.execute("runs.pause", { runId: remoteRun.runId }, auth);

        runnerStop.abort();
        await runnerTask;
        await runnerPort.close();
        await rt.close();

        // Restart Control: git-sync.pull_bundle on remoteRun must NOT silently pull matmul-cpu.git!
        const bus2 = createTestBus();
        const rt2 = await bootControlRuntime({
          dataDir,
          sql,
          bus: bus2,
          port: 0,
          noAuthLoopback: true,
          autoResumeRuns: false,
          connectRetries: 1,
          retryDelayMs: 10,
        });
        try {
          await assert.rejects(
            rt2.server.door.execute(
              "git-sync.pull_bundle",
              { runId: remoteRun.runId, outputPath: "remote.bundle" },
              auth,
            ),
            /custom-remote-repo\.git|does not exist|failed/i,
          );
        } finally {
          await rt2.close();
          await bus2.close();
        }
      } finally {
        runnerStop.abort();
        if (runnerTask) await runnerTask.catch(() => {});
        await rt.close();
      }
    } finally {
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("aborting a run while dispatchJob is in flight triggers ZERO unhandledRejection events and revokes jobToken (#341)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-abort-dispatch-"));
    const sql = await createTestPgSql();
    const baseBus = createTestBus();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let dispatchStartedResolve: (() => void) | null = null;
    const dispatchStarted = new Promise<void>((r) => {
      dispatchStartedResolve = r;
    });
    let issuedToken = "";
    const slowBus: typeof baseBus = {
      ...baseBus,
      async dispatchJob(machineId, job) {
        if (job.jobToken) issuedToken = job.jobToken;
        dispatchStartedResolve?.();
        // Simulate slow NATS ack that succeeds AFTER runs.pause aborts the run
        await new Promise((r) => setTimeout(r, 80));
        return baseBus.dispatchJob(machineId, job);
      },
    };

    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus: slowBus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      connectRetries: 1,
      retryDelayMs: 10,
    });

    try {
      const auth = ownerAuth();
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "slow-bus-node", ttlSeconds: 300 },
        auth,
      );
      const { machineId } = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "slow-bus-node",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: createHash("sha256").update("ok").digest("hex"),
      });

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const { runId } = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );

      // Wait until dispatchJob is mid-await, then immediately pause the run
      await dispatchStarted;
      await rt.server.door.execute("runs.pause", { runId, reason: "abort_during_dispatch" }, auth);
      await waitFor(() => !rt.activeRunIds().includes(runId), 3_000);
      // Give macrotask/microtask queue time to surface any unhandledRejection
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(unhandled.length, 0, `Unexpected unhandledRejections: ${String(unhandled)}`);
      assert.ok(issuedToken.length > 0, "expected jobToken to be issued");
      assert.equal(
        rt.server.jobTokens.validate(issuedToken, "matmul-cpu"),
        false,
        "issued jobToken must be revoked on abort during dispatchJob",
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rt.close();
      await baseBus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deriveWsFallbackUrl, wildcard bind host substitution, and THERMITE_PUBLIC_URL propagation to wsFallbackUrl and job repoUrl", async () => {
    // Pure helper unit assertions
    assert.equal(deriveWsFallbackUrl("https://thermite.example"), "wss://thermite.example/nats");
    assert.equal(deriveWsFallbackUrl("https://thermite.example/"), "wss://thermite.example/nats");
    assert.equal(
      deriveWsFallbackUrl("https://thermite.example/app/"),
      "wss://thermite.example/app/nats",
    );
    assert.equal(
      deriveWsFallbackUrl("https://thermite.example:8443/app"),
      "wss://thermite.example:8443/app/nats",
    );
    assert.equal(deriveWsFallbackUrl("http://203.0.113.10:8800"), "ws://203.0.113.10:8800/nats");
    assert.equal(
      deriveWsFallbackUrl("https://thermite.example/app/", "/custom-ws"),
      "wss://thermite.example/app/custom-ws",
    );
    for (const bad of ["ftp://thermite.example", "ws://thermite.example/nats", "not-a-url", ""]) {
      assert.throws(() => deriveWsFallbackUrl(bad), /http:\/\/ or https:\/\//i);
    }

    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-public-url-"));
    const sqlWild = await createTestPgSql();
    const busWild = createTestBus();
    const sqlPub = await createTestPgSql();
    const busPub = createTestBus();
    const sqlV6 = await createTestPgSql();

    try {
      // Invalid publicControlUrl fails closed before creating dataDir
      const badDir = join(dir, "bad-public-url");
      await assert.rejects(
        bootControlRuntime({
          dataDir: badDir,
          sql: sqlWild,
          bus: busWild,
          port: 0,
          publicControlUrl: "ftp://thermite.example",
        }),
        /THERMITE_PUBLIC_URL/i,
      );
      await assert.rejects(stat(badDir), /ENOENT/);

      // 1. Control booted with host: "0.0.0.0" NEVER returns 0.0.0.0 in wsFallbackUrl
      const rtWild = await bootControlRuntime({
        dataDir: join(dir, "wild"),
        sql: sqlWild,
        bus: busWild,
        host: "0.0.0.0",
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      try {
        assert.equal(rtWild.server.wsFallbackUrl, `ws://127.0.0.1:${rtWild.port}/nats`);
        assert.equal(rtWild.server.wsFallbackUrl.includes("0.0.0.0"), false);
        const healthRes = await fetch(`http://127.0.0.1:${rtWild.port}/v1/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as { ok: boolean; wsFallbackUrl: string };
        assert.equal(health.ok, true);
        assert.equal(health.wsFallbackUrl, `ws://127.0.0.1:${rtWild.port}/nats`);
      } finally {
        await rtWild.close();
      }

      // 1b. Control server bound on wildcard IPv6 "::" substitutes "[::1]" (when IPv6 is available)
      try {
        const ctlV6 = await createControlServer({ sql: sqlV6, host: "::", port: 0 });
        try {
          assert.equal(ctlV6.wsFallbackUrl, `ws://[::1]:${ctlV6.port}/nats`);
          assert.equal(ctlV6.wsFallbackUrl.includes("[::]:"), false);
        } finally {
          await ctlV6.close();
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EAFNOSUPPORT" && code !== "EADDRNOTAVAIL") throw err;
      }

      // 2. Control booted with publicControlUrl advertises derived wss:// wsFallbackUrl
      //    on /v1/health + /v1/machines/enroll AND uses publicControlUrl in dispatched job.repoUrl
      const rtPub = await bootControlRuntime({
        dataDir: join(dir, "pub"),
        sql: sqlPub,
        bus: busPub,
        host: "0.0.0.0",
        port: 0,
        publicControlUrl: "https://thermite.example",
        noAuthLoopback: true,
        harness: createScriptedMatmulHarness(),
        maxAttemptsPerRun: 1,
        hillClimbBlocks: 1,
        trialPollMs: 10,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      try {
        assert.equal(rtPub.server.wsFallbackUrl, "wss://thermite.example/nats");
        const health = (await (await fetch(`http://127.0.0.1:${rtPub.port}/v1/health`)).json()) as {
          wsFallbackUrl: string;
        };
        assert.equal(health.wsFallbackUrl, "wss://thermite.example/nats");

        const auth = ownerAuth();
        assert.ok(rtPub.server.providerStore);
        await rtPub.server.providerStore.connectProvider({
          kind: "ollama",
          name: "Local Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          config: { defaultModel: "llama3.1" },
        });
        const { token } = await rtPub.server.door.execute(
          "machines.token_create",
          { label: "remote-vm", ttlSeconds: 300 },
          auth,
        );
        const enrollRes = await fetch(`http://127.0.0.1:${rtPub.port}/v1/machines/enroll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            token,
            publicKey: createUser().getPublicKey(),
            name: "remote-vm",
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
          }),
        });
        assert.equal(enrollRes.status, 200);
        const enrolled = (await enrollRes.json()) as { machineId: string; wsFallbackUrl: string };
        assert.equal(enrolled.wsFallbackUrl, "wss://thermite.example/nats");

        await rtPub.server.record.dispatch({
          type: "machine.wall_checked",
          machineId: enrolled.machineId,
          passed: true,
          proofDigest: createHash("sha256").update("ok").digest("hex"),
        });

        const cmp = await rtPub.server.door.execute(
          "campaigns.create",
          { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
          auth,
        );
        const { runId } = await rtPub.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId },
          auth,
        );

        const runnerPort = busPub.createRunnerPort(enrolled.machineId);
        const pulled = await runnerPort.pullJob(3_000);
        assert.ok(pulled, "expected dispatched measurement job");
        assert.equal(pulled.job.repoUrl, "https://thermite.example/git/matmul-cpu.git");
        await rtPub.server.door.execute("runs.pause", { runId, reason: "test_done" }, auth);
        await pulled.ack();
        await runnerPort.close();
      } finally {
        await rtPub.close();
      }
    } finally {
      await busWild.close();
      await busPub.close();
      await sqlWild.end();
      await sqlPub.end();
      await sqlV6.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resource-aware scheduling: dispatches payload.limits, honors pinned machineId, slices GPU deviceIds, and blocks clearly when CPU/RAM exceeds eligible runners", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-resources-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      maxAttemptsPerRun: 1,
      hillClimbBlocks: 1,
      trialPollMs: 10,
      connectRetries: 1,
      retryDelayMs: 10,
    });

    try {
      const auth = ownerAuth();
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const enrollAndVerify = async (
        name: string,
        devices: Array<{
          id: string;
          kind: string;
          name: string;
          cpuCores?: number;
          memoryBytes?: number;
          capabilities?: string[];
        }>,
      ) => {
        const { token } = await rt.server.door.execute(
          "machines.token_create",
          { label: name, ttlSeconds: 300 },
          auth,
        );
        const { machineId } = await rt.server.door.execute(
          "machines.enroll",
          {
            token,
            publicKey: createUser().getPublicKey(),
            name,
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            devices,
          },
          auth,
        );
        await rt.server.record.dispatch({
          type: "machine.wall_checked",
          machineId,
          passed: true,
          proofDigest: createHash("sha256").update(`verified-${name}`).digest("hex"),
        });
        return machineId;
      };

      // Small runner uses "(2 cores)" fallback in device name (no explicit cpuCores) + 4 GiB RAM
      const smallId = await enrollAndVerify("small-cpu", [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Small CPU (2 cores)",
          memoryBytes: 4 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
      ]);
      // Big runner has 16 explicit CPU cores, 32 GiB RAM, and two 24 GiB CUDA GPUs
      const bigId = await enrollAndVerify("big-gpu", [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Big CPU",
          cpuCores: 16,
          memoryBytes: 32 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "GPU 0",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          capabilities: ["cuda", "gpu"],
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "GPU 1",
          memoryBytes: 24 * 1024 * 1024 * 1024,
          capabilities: ["cuda", "gpu"],
        },
      ]);

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );

      const smallPort = bus.createRunnerPort(smallId);
      const bigPort = bus.createRunnerPort(bigId);
      try {
        // 1. Requesting more CPU/RAM than any eligible runner blocks with clear actionable need
        const blockedRun = await rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp.campaignId,
            resources: { cpuCores: 64, memoryMb: 131072 },
          },
          auth,
        );
        await waitFor(
          () =>
            rt.server.record.getState().runs[blockedRun.runId]?.status === "paused" &&
            Object.values(rt.server.record.getState().needs).some(
              (n) => n.runId === blockedRun.runId && n.status === "open",
            ),
        );
        const blockedNeed = Object.values(rt.server.record.getState().needs).find(
          (n) => n.runId === blockedRun.runId,
        );
        assert.ok(blockedNeed);
        assert.match(blockedNeed.summary, /cpuCores>=64/);
        assert.match(blockedNeed.summary, /memoryMb>=131072/);
        assert.match(blockedNeed.summary, /Available runners:/);

        // 2. Pinning bigId with cpuCores, memoryMb, gpuCount: 1, gpuMemoryMb dispatches limits & slices GPU deviceIds
        const pinnedBigRun = await rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp.campaignId,
            resources: {
              machineId: bigId,
              cpuCores: 8,
              memoryMb: 12288,
              gpuCount: 1,
              gpuMemoryMb: 16384,
            },
          },
          auth,
        );
        const bigJob = await bigPort.pullJob(3_000);
        assert.ok(bigJob, "pinned run must dispatch to bigId");
        assert.equal(await smallPort.pullJob(50), null, "pinned run must not dispatch to smallId");
        assert.deepEqual(bigJob.job.limits, {
          memoryMb: 12288,
          cpuCores: 8,
          gpuCount: 1,
          gpuMemoryMb: 16384,
        });
        assert.deepEqual(bigJob.job.deviceIds, ["cuda-0"]);
        await rt.server.door.execute(
          "runs.pause",
          { runId: pinnedBigRun.runId, reason: "test_done" },
          auth,
        );
        await bigJob.ack();

        // 3. Pinning smallId verifies "(2 cores)" name fallback & routes specifically to smallId
        const pinnedSmallRun = await rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp.campaignId,
            resources: { machineId: smallId, cpuCores: 2, memoryMb: 2048 },
          },
          auth,
        );
        const smallJob = await smallPort.pullJob(3_000);
        assert.ok(smallJob, "pinned run must dispatch to smallId via (2 cores) name fallback");
        assert.deepEqual(smallJob.job.limits, { memoryMb: 2048, cpuCores: 2 });
        await rt.server.door.execute(
          "runs.pause",
          { runId: pinnedSmallRun.runId, reason: "test_done" },
          auth,
        );
        await smallJob.ack();

        // 4. Unpinned run requesting 4 cores / 8192 MiB filters out smallId (2 cores / 4 GiB) and routes to bigId
        const filteredRun = await rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp.campaignId,
            resources: { cpuCores: 4, memoryMb: 8192 },
          },
          auth,
        );
        const filteredJob = await bigPort.pullJob(3_000);
        assert.ok(filteredJob, "resource filter must select bigId when smallId lacks CPU/RAM");
        assert.equal(await smallPort.pullJob(50), null);
        assert.deepEqual(filteredJob.job.limits, { memoryMb: 8192, cpuCores: 4 });
        await rt.server.door.execute(
          "runs.pause",
          { runId: filteredRun.runId, reason: "test_done" },
          auth,
        );
        await filteredJob.ack();
      } finally {
        await smallPort.close();
        await bigPort.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POST /v1/machines/:machineId/reverify enforces authz, clears in-flight probe, dispatches fresh self_test flipping wallPassed, and exposes wall diagnostics + lastHeartbeatAt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-reverify-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: false,
      connectRetries: 1,
      retryDelayMs: 10,
    });

    try {
      const bootRes = await fetch(`${rt.url}/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "owner", password: "very-strong-password" }),
      });
      assert.equal(bootRes.status, 201);
      const ownerCookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const auth = ownerAuth();

      const viewerTok = await rt.server.door.execute(
        "tokens.create",
        { label: "reverify-viewer", principalKind: "operator_token", profile: "viewer" },
        auth,
      );
      const ownerTok = await rt.server.door.execute(
        "tokens.create",
        { label: "reverify-owner", principalKind: "operator_token", profile: "owner" },
        auth,
      );

      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "reverify-node", ttlSeconds: 300 },
        auth,
      );
      const { machineId } = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "reverify-node",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "CPU (8 cores)",
              cpuCores: 8,
              memoryBytes: 16 * 1024 * 1024 * 1024,
              capabilities: ["cpu"],
            },
          ],
        },
        auth,
      );

      // Viewer forbidden (403); missing machine 404
      assert.equal(
        (
          await fetch(`${rt.url}/v1/machines/${machineId}/reverify`, {
            method: "POST",
            headers: { authorization: `Bearer ${viewerTok.token}` },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${rt.url}/v1/machines/m_missing/reverify`, {
            method: "POST",
            headers: { authorization: `Bearer ${ownerTok.token}` },
          })
        ).status,
        404,
      );

      const runnerPort = bus.createRunnerPort(machineId);
      try {
        // Heartbeat records lastHeartbeatAt and queues initial self_test probe1
        await runnerPort.publishHeartbeat({
          devices: [{ id: "cpu-0", drained: true }],
          activeJobs: [],
        });
        const probe1 = await runnerPort.pullJob(1_000);
        assert.ok(probe1 && probe1.job.kind === "self_test");
        await probe1.ack();

        // Owner triggers 1-click reverify while probe1 is still uncompleted -> clears probe1 & dispatches fresh probe2
        const revRes = await fetch(`${rt.url}/v1/machines/${machineId}/reverify`, {
          method: "POST",
          headers: { cookie: ownerCookie },
        });
        assert.equal(revRes.status, 202);
        assert.equal(revRes.headers.get("cache-control"), "no-store");
        assert.deepEqual(await revRes.json(), { queued: true, machineId });

        const probe2 = await runnerPort.pullJob(1_000);
        assert.ok(probe2 && probe2.job.kind === "self_test");
        assert.notEqual(probe2.job.jobId, probe1.job.jobId);
        assert.match(probe2.job.env?.THERMITE_SELF_TEST_NONCE ?? "", /^[0-9a-f]{32}$/);

        // Stale response to superseded probe1 must NOT flip wallPassed
        const staleDigest = createHash("sha256")
          .update(`wall-ok:${probe1.job.env?.THERMITE_SELF_TEST_NONCE}`)
          .digest("hex");
        await runnerPort.publishJobResult({
          jobId: probe1.job.jobId,
          runId: probe1.job.runId,
          machineId,
          outcome: "ok",
          artifactsDigest: staleDigest,
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(rt.server.record.getState().machines[machineId]?.wallPassed, false);

        // Fresh response to probe2 flips wallPassed -> true and exposes wallDetail, wallProofDigest, lastHeartbeatAt
        const validDigest = createHash("sha256")
          .update(`wall-ok:${probe2.job.env?.THERMITE_SELF_TEST_NONCE}`)
          .digest("hex");
        await runnerPort.publishJobResult({
          jobId: probe2.job.jobId,
          runId: probe2.job.runId,
          machineId,
          outcome: "ok",
          artifactsDigest: validDigest,
          selfTestNonce: probe2.job.selfTestNonce,
        });
        await probe2.ack();
        await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

        const got = await rt.server.door.execute("machines.get", { machineId }, auth);
        assert.equal(got.wallPassed, true);
        assert.equal(got.wallDetail, "runner active wall selfTest verified");
        assert.equal(got.wallProofDigest, validDigest);
        assert.ok(got.lastHeartbeatAt && !Number.isNaN(Date.parse(got.lastHeartbeatAt)));

        const listed = await rt.server.door.execute("machines.list", {}, auth);
        const item = listed.machines.find((m) => m.machineId === machineId);
        assert.ok(item);
        assert.equal(item.wallDetail, "runner active wall selfTest verified");
        assert.equal(item.wallProofDigest, validDigest);
        assert.equal(item.lastHeartbeatAt, got.lastHeartbeatAt);

        // Draining machine is still allowed to reverify and dispatches another fresh self_test
        await rt.server.door.execute("machines.drain", { machineId }, auth);
        const drainRev = await fetch(`${rt.url}/v1/machines/${machineId}/reverify`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerTok.token}` },
        });
        assert.equal(drainRev.status, 202);
        const probe3 = await runnerPort.pullJob(1_000);
        assert.ok(probe3 && probe3.job.kind === "self_test");
        assert.notEqual(probe3.job.jobId, probe2.job.jobId);
        await probe3.ack();

        // Retired machine is rejected with 409 CONFLICT
        await rt.server.door.execute("machines.retire", { machineId }, auth);
        const retRev = await fetch(`${rt.url}/v1/machines/${machineId}/reverify`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerTok.token}` },
        });
        assert.equal(retRev.status, 409);
      } finally {
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("computeRemainingResources & headroom scheduling: open runs reserve compute on sole runner, oversized runs block honestly, and closing frees capacity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ctl-headroom-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createScriptedMatmulHarness(),
      maxAttemptsPerRun: 1,
      hillClimbBlocks: 1,
      trialPollMs: 10,
      connectRetries: 1,
      retryDelayMs: 10,
    });

    try {
      const auth = ownerAuth();
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "sole-8core", ttlSeconds: 300 },
        auth,
      );
      const { machineId } = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "sole-8core",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "Workstation CPU (8 cores)",
              cpuCores: 8,
              memoryBytes: 16 * 1024 * 1024 * 1024,
              capabilities: ["cpu"],
            },
          ],
        },
        auth,
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: createHash("sha256").update("verified-sole-8core").digest("hex"),
      });

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );

      const runnerPort = bus.createRunnerPort(machineId);
      try {
        const getSoleMachine = () => {
          const m = rt.server.record.getState().machines[machineId];
          assert.ok(m);
          return m;
        };

        // Initially all 8 cores / 16 GiB RAM are unallocated
        const rem0 = computeRemainingResources(getSoleMachine(), rt.server.record.getState());
        assert.equal(rem0.cpuCores, 8);
        assert.equal(rem0.memoryMb, 16384);
        assert.equal(rem0.reserved.runCount, 0);

        // Run A reserves 4 of 8 CPU cores on the sole runner (unpinned)
        const runA = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, resources: { cpuCores: 4, memoryMb: 4096 } },
          auth,
        );
        const jobA = await runnerPort.pullJob(3_000);
        assert.ok(jobA, "run A must dispatch to the sole 8-core runner");
        assert.equal(jobA.job.limits?.cpuCores, 4);

        const stateWithA = rt.server.record.getState();
        const remWithA = computeRemainingResources(getSoleMachine(), stateWithA);
        assert.equal(remWithA.cpuCores, 4);
        assert.equal(remWithA.memoryMb, 12288);
        assert.equal(remWithA.reserved.cpuCores, 4);
        assert.equal(remWithA.reserved.runCount, 1);
        // Excluding runA itself shows full 8 cores
        assert.equal(
          computeRemainingResources(getSoleMachine(), stateWithA, runA.runId).cpuCores,
          8,
        );
        const chkOver = machineHasRemainingHeadroom(getSoleMachine(), stateWithA, { cpuCores: 6 });
        assert.equal(chkOver.ok, false);
        assert.match(chkOver.reason ?? "", /CPU 6 requested, 4 free of 8/);
        assert.equal(
          machineHasRemainingHeadroom(getSoleMachine(), stateWithA, { cpuCores: 4 }).ok,
          true,
        );

        // Run B requesting 6 cores while run A is running blocks with an honest headroom message
        const runB = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, resources: { cpuCores: 6 } },
          auth,
        );
        await waitFor(
          () =>
            rt.server.record.getState().runs[runB.runId]?.status === "paused" &&
            Object.values(rt.server.record.getState().needs).some(
              (n) => n.runId === runB.runId && n.status === "open",
            ),
        );
        const needB = Object.values(rt.server.record.getState().needs).find(
          (n) => n.runId === runB.runId,
        );
        assert.ok(needB);
        assert.match(needB.summary, /Not enough free compute/i);
        assert.match(needB.summary, /cpuCores>=6/);
        assert.match(needB.summary, /4\/8 CPU cores/);
        await rt.server.door.execute("runs.close", { runId: runB.runId, reason: "cleanup" }, auth);

        // Pausing run A keeps its 4-core reservation; a 6-core run STILL blocks while a 4-core run succeeds
        await rt.server.door.execute("runs.pause", { runId: runA.runId, reason: "hold" }, auth);
        await jobA.ack();
        assert.equal(
          computeRemainingResources(getSoleMachine(), rt.server.record.getState()).cpuCores,
          4,
        );

        const runB2 = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, resources: { cpuCores: 6 } },
          auth,
        );
        await waitFor(
          () =>
            rt.server.record.getState().runs[runB2.runId]?.status === "paused" &&
            Object.values(rt.server.record.getState().needs).some(
              (n) => n.runId === runB2.runId && n.status === "open",
            ),
        );
        await rt.server.door.execute("runs.close", { runId: runB2.runId, reason: "cleanup" }, auth);

        const runC = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, resources: { cpuCores: 4 } },
          auth,
        );
        const jobC = await runnerPort.pullJob(3_000);
        assert.ok(
          jobC,
          "run requesting 4 remaining cores must succeed alongside paused 4-core run A",
        );
        assert.equal(jobC.job.runId, runC.runId);
        assert.equal(jobC.job.limits?.cpuCores, 4);
        await rt.server.door.execute("runs.close", { runId: runC.runId, reason: "done" }, auth);
        await jobC.ack();

        // Closing run A immediately frees its 4 cores, so a 6-core run now succeeds
        await rt.server.door.execute("runs.close", { runId: runA.runId, reason: "release" }, auth);
        const remAfterClose = computeRemainingResources(
          getSoleMachine(),
          rt.server.record.getState(),
        );
        assert.equal(remAfterClose.cpuCores, 8);
        assert.equal(remAfterClose.memoryMb, 16384);
        assert.equal(remAfterClose.reserved.runCount, 0);

        const runD = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, resources: { cpuCores: 6 } },
          auth,
        );
        const jobD = await runnerPort.pullJob(3_000);
        assert.ok(jobD, "6-core run must succeed immediately after closing run A");
        assert.equal(jobD.job.runId, runD.runId);
        assert.equal(jobD.job.limits?.cpuCores, 6);
        await rt.server.door.execute("runs.close", { runId: runD.runId, reason: "done" }, auth);
        await jobD.ack();
      } finally {
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MED-09: resolveBareRepoPath requires exact repoId (no matmul-cpu fallback) and persists remoteUrl from campaigns.create", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-med09-rt-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      host: "127.0.0.1",
      autoResumeRuns: false,
      gitPreflightCache: createMockGitPreflightCache(),
      onLog: () => {},
    });
    const auth = ownerAuth();
    try {
      const { createMatmulSampleBareRepo } = await import("../src/campaigns/index.ts");
      // Seed matmul-cpu.git so fallback bug would have matched it!
      await createMatmulSampleBareRepo(join(dir, "repos"), "matmul-cpu");
      // Create a brand new campaign with an unmirrored repoId + remoteUrl
      const remoteUrl = "https://github.com/acme/custom-project.git";
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "custom-project",
          repoUrl: remoteUrl,
          yaml: `name: custom-project\nmode: hill_climb\nrepo: ${remoteUrl}\nrun: ./bench\ngit: { on_champion: push }\n`,
        },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      const runState = rt.server.record.getState().runs[started.runId];
      assert.equal(
        runState?.remoteUrl,
        remoteUrl,
        "run.created must persist remoteUrl on RunState",
      );

      // Submit + promote an attempt and call git-sync.sync_now: because custom-project.git does NOT exist,
      // git-sync MUST NOT silently fall back to matmul-cpu.git!
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: started.runId,
        laneId: "lane-1",
        attemptId: "att-missing-repo",
        commitRef: "HEAD",
        summary: "test",
      });
      const syncRes = (await rt.server.door.execute(
        "git-sync.sync_now",
        { runId: started.runId, attemptId: "att-missing-repo" },
        auth,
      )) as { ok: boolean; error?: string };
      assert.equal(
        syncRes.ok,
        false,
        "missing bare repo must fail instead of falling back to matmul-cpu.git",
      );
      assert.match(syncRes.error ?? "", /No bare repo/i);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("HIGH-05 & MED-04: Goal manual promotions.approve after audit_hold runs sync_git AND completes run (goal_achieved); openNeed deduplicates per tag rather than suppressing distinct blockRun tags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-audit-fixes-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      host: "127.0.0.1",
      autoResumeRuns: false,
      gitPreflightCache: createMockGitPreflightCache(),
      onLog: () => {},
    });
    const auth = ownerAuth();
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const execFileP = promisify(execFile);
      const { createMatmulSampleBareRepo } = await import("../src/campaigns/index.ts");

      // 1. HIGH-05 / Gate 5 #4: Goal audit_hold -> needs.resolve(approve) -> manual promotions.approve -> sync_git + completed(goal_achieved)
      const remoteBare = join(dir, "remote-goal.git");
      await execFileP("git", ["init", "--bare", remoteBare]);
      const sample = await createMatmulSampleBareRepo(join(dir, "repos"), "goal-manual-promote");
      await execFileP("git", [
        "--git-dir",
        sample.bareRepoPath,
        "remote",
        "add",
        "origin",
        remoteBare,
      ]);
      const headSha = (
        await execFileP("git", ["--git-dir", sample.bareRepoPath, "rev-parse", "HEAD"])
      ).stdout.trim();

      const goalCmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "goal-manual-promote",
          yaml: [
            "name: goal-manual-promote",
            "mode: goal",
            "goals:",
            '  - { id: g1, run: "true" }',
            "git: { on_champion: push }",
          ].join("\n"),
        },
        auth,
      );
      const goalRun = await rt.server.door.execute(
        "runs.start",
        { campaignId: goalCmp.campaignId },
        auth,
      );
      // Pause while seeding the held attempt so startRunLoop doesn't race on missing provider/machine
      await rt.server.door.execute("runs.pause", { runId: goalRun.runId, reason: "setup" }, auth);
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: goalRun.runId,
        laneId: "lane-1",
        attemptId: "att-goal-held",
        commitRef: headSha,
        summary: "passes all goals",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId: goalRun.runId,
        attemptId: "att-goal-held",
        judgePlugin: "thermite-stat-judge",
        judgeVersion: "1.0.0",
        verdict: { outcome: "pass", score: 1, metricDelta: 0, summary: "all goals met" },
      });
      await rt.server.record.dispatch({
        type: "advisor.completed",
        runId: goalRun.runId,
        role: "auditor",
        targetId: "att-goal-held",
        finding: { kind: "defect", severity: "medium", summary: "manual review requested" },
      });
      assert.equal(rt.server.record.getState().attempts["att-goal-held"]?.status, "held");
      const holdNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === goalRun.runId && n.kind === "audit_hold" && n.status === "open",
      );
      assert.ok(holdNeed, "expected open audit_hold Need");

      // Owner resolves audit_hold with "approve" -> held -> judged (does NOT auto-promote)
      await rt.server.door.execute(
        "needs.resolve",
        { needId: holdNeed.needId, runId: goalRun.runId, resolution: "approve" },
        auth,
      );
      assert.equal(rt.server.record.getState().attempts["att-goal-held"]?.status, "judged");

      // Owner clicks manual Promote -> triggers sync_git AND completes Goal run with reason='goal_achieved'
      await rt.server.door.execute(
        "promotions.approve",
        { runId: goalRun.runId, attemptId: "att-goal-held" },
        auth,
      );
      await waitFor(
        () =>
          rt.server.record.getState().runs[goalRun.runId]?.status === "completed" &&
          rt.server.record.getState().runs[goalRun.runId]?.lastGitSync?.ok === true,
        4_000,
      );
      const events = await rt.server.record.listEvents(0);
      const completedEv = events.find(
        (e) =>
          e.event.type === "run.status_changed" &&
          e.event.runId === goalRun.runId &&
          e.event.status === "completed",
      );
      assert.ok(completedEv && completedEv.event.type === "run.status_changed");
      assert.equal(completedEv.event.reason, "goal_achieved");

      // 2. MED-04: openNeed deduplicates per tag (not across distinct custom Need tags)
      const cmp2 = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "matmul-cpu",
          yaml: MATMUL_CPU_SAMPLE_YAML,
        },
        auth,
      );
      const run2 = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp2.campaignId },
        auth,
      );
      // No provider configured -> blocks with custom Need tag "provider"
      await waitFor(
        () =>
          rt.server.record.getState().runs[run2.runId]?.status === "paused" &&
          Object.values(rt.server.record.getState().needs).some(
            (n) =>
              n.runId === run2.runId &&
              n.kind === "custom" &&
              n.status === "open" &&
              n.needId.includes("_provider_"),
          ),
        3_000,
      );
      // Connect a provider and resume run WITHOUT closing the "provider" Need -> hits no_machine -> must open a distinct "_machine_" Need!
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_med04_tag",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);
      await rt.server.door.execute("runs.resume", { runId: run2.runId, reason: "retry" }, auth);
      await waitFor(
        () =>
          rt.server.record.getState().runs[run2.runId]?.status === "paused" &&
          Object.values(rt.server.record.getState().needs).some(
            (n) =>
              n.runId === run2.runId &&
              n.kind === "custom" &&
              n.status === "open" &&
              n.needId.includes("_machine_"),
          ),
        3_000,
      );
      const openCustomBefore = Object.values(rt.server.record.getState().needs).filter(
        (n) => n.runId === run2.runId && n.kind === "custom" && n.status === "open",
      );
      assert.equal(openCustomBefore.length, 2, "distinct tags (provider, machine) must both open");

      // Resuming again with still no machine must deduplicate the existing "_machine_" tag (stay at 2, not 3)
      await rt.server.door.execute("runs.resume", { runId: run2.runId, reason: "retry2" }, auth);
      await waitFor(() => rt.server.record.getState().runs[run2.runId]?.status === "paused", 3_000);
      const openCustomAfter = Object.values(rt.server.record.getState().needs).filter(
        (n) => n.runId === run2.runId && n.kind === "custom" && n.status === "open",
      );
      assert.equal(openCustomAfter.length, 2, "same-tag blockRun must deduplicate cleanly");
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
