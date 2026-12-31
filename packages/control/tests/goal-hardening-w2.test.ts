import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createInitialState, type DomainEvent, reduce } from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlServer,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  registerDefaultJudge,
} from "../src/index.ts";
import { buildWorkerPrompts } from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function ownerAuth() {
  return {
    principalId: "owner:w2-test",
    grant: createGrantFromProfile({
      id: "grant-owner-w2",
      label: "w2-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

describe("W2 Control (REQ-169): recentShelved prompts, polish mode, and discard_wip dismiss vs release", () => {
  test("buildWorkerPrompts renders lane.recentShelved, Polish/Verification Repair Mode, and no false wipHandoff after discard", () => {
    const yaml = [
      "name: w2-prompts",
      "mode: goal",
      "device: cpu",
      "goals:",
      '  - { id: g1, run: "./g1" }',
      '  - { id: h1, run: "./h1", hidden: true }',
      "git: { onChampion: none }",
    ].join("\n");
    const parsed = parseCampaignYaml(yaml);
    assert.ok(parsed.valid && parsed.manifest);

    let s = createInitialState();
    const step = (ev: DomainEvent, now: number) => {
      s = reduce(s, ev, now).state;
    };
    step(
      {
        type: "run.created",
        runId: "r-w2",
        campaignId: "cmp-w2",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    );
    step(
      {
        type: "run.epoch_baseline_recorded",
        runId: "r-w2",
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: "sha-base",
        status: "measured",
        stage: "check_ok_partial_goals",
        passedGoalIds: ["g1"],
      },
      1_100,
    );
    step(
      {
        type: "lane.wip_shelved",
        runId: "r-w2",
        laneId: "lane-1",
        shelved: {
          seq: 1,
          ref: "refs/thermite/runs/r-w2/shelved/lane-1/1",
          reason: "Dead-end vectorization approach broke edge cases",
          at: 1_200,
        },
        clearActiveIdea: true,
      },
      1_200,
    );

    const out = buildWorkerPrompts(parsed.manifest, s.runs["r-w2"]!, 2, s, {
      laneId: "lane-1",
      wipHandoff: false,
    });
    assert.match(out.prompt, /Recent shelved dead-ends on this lane \(do NOT repeat\):/);
    assert.match(out.prompt, /Dead-end vectorization approach broke edge cases/);
    assert.match(out.prompt, /Polish \/ Verification Repair Mode:/);
    assert.doesNotMatch(out.prompt, /your draft edits are already loaded in the worktree/);
  });

  test("discard_wip in Goal mode dismisses worker-authored ideas, releases external unmet ideas with lastReleasedByLaneId, and increments noSubmitTurns", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w2-discard-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: [
        { a1: [10, 10.1], a2: [10.05, 9.95] },
        { a1: [10.02, 9.98], a2: [10.01, 9.99] },
        { a1: [9.97, 10.03], a2: [10.0, 10.02] },
      ],
    });
    const reposDir = path.join(tmp, "repos");
    const wtRoot = path.join(tmp, "wt");
    const snapshotDir = path.join(tmp, "snap");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });
    const srv = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
      reposDir,
    });
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtRoot });
    const record = srv.record;
    try {
      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m-w2",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4, memoryBytes: 8e9 }],
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-w2",
        passed: true,
        proofDigest: "b".repeat(64),
      });
      await record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-w2",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const bare = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-w2");
      await worktrees.ensureBareMirror("repo-w2", bare.bareRepoPath);
      const headSha = await worktrees.resolveCommitSha("repo-w2", "HEAD");
      assert.ok(headSha);

      const runId = "run-w2-disc";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-w2",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      // Enqueue 1 worker-authored idea and 1 teacher-authored idea
      await record.dispatch({
        type: "idea.enqueued",
        runId,
        ideaId: "idea-worker",
        title: "Worker dead-end idea",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      });
      await record.dispatch({
        type: "idea.enqueued",
        runId,
        ideaId: "idea-teacher",
        title: "Teacher strategic idea",
        priority: "high",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      });

      const runDiscardTurn = async (ideaId: string, attemptId: string) => {
        await record.dispatch({ type: "idea.claimed", runId, laneId: "lane-1", ideaId });
        const claimToken = record.getState().ideas[ideaId]?.claimToken;
        const engine = createCampaignEngine({
          record,
          pluginHost,
          runJob: async () => ({ outcome: "ok", passed: true }),
          harness: {
            id: "fake-w2",
            name: "Fake W2",
            version: "1.0.0",
            capabilities: {
              tools: "host_fn",
              steering: "none",
              durableResume: true,
              interactiveTerminal: false,
              compactionControl: "native_only",
              supportsResearch: true,
            },
            supportsAuth: () => true,
            async openSession(spec) {
              return {
                sessionId: spec.sessionId,
                async *runTurn(): AsyncIterable<HarnessEvent> {
                  const disc = spec.tools.find((t) => t.name === "discard_wip");
                  await disc?.execute(
                    { reason: `Dead end for ${ideaId}`, ideaId },
                    { callId: `d-${attemptId}`, signal: new AbortController().signal },
                  );
                  yield { type: "turn_end", stopReason: "end_turn" };
                },
                async steer() {
                  return { id: "st", mode: "queued" as const };
                },
                async cancel() {},
                async close() {},
              };
            },
          } as HarnessPlugin,
          wall: createWallToolsPlugin(),
          worktrees,
          scratchRoot,
          modelConfig: () => ({
            config: {
              model: { id: "test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
              provider: {
                id: "test-prov",
                authKind: "api_key" as const,
                apiShape: "openai_chat" as const,
                baseUrl: "http://127.0.0.1:9",
              },
              credentials: async () => ({ apiKey: ["mock", "test", "key", "w2"].join("-") }),
            },
            provenance: { providerId: "p", modelId: "m" },
          }),
        });
        return await engine.runGoalAttempt({
          runId,
          attemptId,
          laneId: "lane-1",
          repoId: "repo-w2",
          baseRef: headSha,
          editablePaths: ["src/**"],
          machineId: "m-w2",
          deviceIds: ["cpu-0"],
          snapshotDir,
          goals: [{ id: "g1", run: "./g1" }],
          ideaId,
          ...(claimToken !== undefined ? { ideaClaimToken: claimToken } : {}),
          instructions: "Work",
          prompt: "Work",
        });
      };

      // 1. Worker-authored idea -> dismissed immediately (never re-claimed 3x!)
      const r1 = await runDiscardTurn("idea-worker", "att-d1");
      assert.equal("turnOutcome" in r1 ? r1.turnOutcome : undefined, "discarded");
      assert.equal(record.getState().ideas["idea-worker"]?.status, "dismissed");
      assert.equal(record.getState().runs[runId]?.lanes["lane-1"]?.noSubmitTurns, 1);

      // 2. Teacher-authored idea -> released (not destroyed!) with lastReleasedByLaneId="lane-1"
      const r2 = await runDiscardTurn("idea-teacher", "att-d2");
      assert.equal("turnOutcome" in r2 ? r2.turnOutcome : undefined, "discarded");
      assert.equal(record.getState().ideas["idea-teacher"]?.status, "queued");
      assert.equal(record.getState().ideas["idea-teacher"]?.lastReleasedByLaneId, "lane-1");
      assert.equal(record.getState().runs[runId]?.lanes["lane-1"]?.noSubmitTurns, 2);
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("runtime parks with 0 LLM calls when awaiting manual promotions.approve, stays active for hidden-goal polish, and rotates sessionGen with wipHandoff=false on discard_wip", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w2-rt-"));
    const extRepoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w2-repo-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const seenTurns: Array<{ role: string; sessionId: string; prompt: string }> = [];
    const harness: HarnessPlugin = {
      id: "w2-rt-harness",
      name: "W2 RT Harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: true,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            seenTurns.push({ role: spec.role, sessionId: spec.sessionId, prompt });
            if (spec.role !== "worker") {
              yield {
                type: "text_delta",
                delta: JSON.stringify({ finding: { kind: "clean", summary: "Clean advisor." } }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            const wr = spec.tools.find((t) => t.name === "write_file");
            if (wr) {
              await wr.execute(
                { path: "src/matmul.mjs", content: `// polish draft ${seenTurns.length}\n` },
                { callId: `wr-${seenTurns.length}`, signal: new AbortController().signal },
              );
            }
            const disc = spec.tools.find((t) => t.name === "discard_wip");
            if (disc) {
              await disc.execute(
                { reason: "Discarding polish draft to verify sessionGen rotation" },
                { callId: `disc-${seenTurns.length}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "st", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness,
      maxAttemptsPerRun: 2,
      trialPollMs: 15,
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
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "w2-cpu", ttlSeconds: 300 },
        auth,
      );
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "w2-cpu",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: enrolled.machineId,
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await rt.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      // Runner completes baseline jobs so both runs advance immediately past startup.
      const runnerPort = bus.createRunnerPort(enrolled.machineId);
      runnerLoop = (async () => {
        while (!runnerStop.signal.aborted) {
          const pulled = await runnerPort.pullJob(30);
          if (!pulled) continue;
          const { job } = pulled;
          await runnerPort.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId: enrolled.machineId,
            outcome: "ok",
            stepResults: [
              { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 },
              { id: "h1", kind: "goal", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
            artifactsDigest: `sha256:art-${job.jobId}`,
            exitCode: 0,
          });
          await pulled.ack();
        }
      })();

      const { bareRepoPath: repoPath } = await createMatmulSampleBareRepo(
        extRepoRoot,
        "matmul-cpu",
      );
      const hiddenYaml = [
        "name: w2-hidden-polish",
        "mode: goal",
        `repo: "${repoPath}"`,
        "editable_paths: ['src/**']",
        "device: cpu",
        "goals:",
        '  - { id: g1, run: "true" }',
        '  - { id: h1, run: "false", hidden: true }',
        "git: { onChampion: none }",
      ].join("\n");

      // Case A: Hidden goal remains after public g1 is met -> lane MUST NOT park, and discard_wip rotates sessionGen!
      const createdHidden = await rt.server.door.execute(
        "campaigns.create",
        { yaml: hiddenYaml, name: "w2-hidden" },
        auth,
      );
      const startedHidden = await rt.server.door.execute(
        "runs.start",
        { campaignId: createdHidden.campaignId, live: false },
        auth,
      );
      const runHiddenId = startedHidden.runId;

      const deadlineA = Date.now() + 8_000;
      while (Date.now() < deadlineA) {
        if (
          seenTurns.filter((t) => t.role === "worker" && t.sessionId.startsWith(`${runHiddenId}-`))
            .length >= 2
        )
          break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const hiddenTurns = seenTurns.filter(
        (t) => t.role === "worker" && t.sessionId.startsWith(`${runHiddenId}-`),
      );
      assert.equal(hiddenTurns.length, 2, "hidden-goal polish must dispatch worker turns");
      assert.notEqual(
        hiddenTurns[0]!.sessionId,
        hiddenTurns[1]!.sessionId,
        "discard_wip must rotate sessionGen before next turn",
      );
      assert.match(hiddenTurns[1]!.prompt, /Polish \/ Verification Repair Mode:/);
      assert.doesNotMatch(
        hiddenTurns[1]!.prompt,
        /your draft edits are already loaded in the worktree/,
        "rotated session after discard_wip must have wipHandoff=false",
      );
      await rt.server.door.execute("runs.pause", { runId: runHiddenId }, auth);

      // Case B: Audit-cleared pass awaiting manual promotions.approve -> 0 LLM turns!
      const manualYaml = [
        "name: w2-manual-promo",
        "mode: goal",
        `repo: "${repoPath}"`,
        "editable_paths: ['src/**']",
        "device: cpu",
        "goals:",
        '  - { id: g1, run: "true" }',
        "git: { onChampion: none }",
      ].join("\n");
      const createdManual = await rt.server.door.execute(
        "campaigns.create",
        { yaml: manualYaml, name: "w2-manual" },
        auth,
      );
      // Create paused run with an audit-cleared pass awaiting manual promotions.approve, then resume.
      const startedManual = await rt.server.door.execute(
        "runs.start",
        { campaignId: createdManual.campaignId, live: false },
        auth,
      );
      const runManualId = startedManual.runId;
      await rt.server.door.execute("runs.pause", { runId: runManualId }, auth);
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: runManualId,
        laneId: "lane-1",
        attemptId: "att-manual-pass",
        commitRef: "HEAD",
        summary: "All goals met awaiting manual approval",
        judgeEpoch: 1,
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId: runManualId,
        attemptId: "att-manual-pass",
        judgePlugin: "goal",
        judgeVersion: "1.0.0",
        judgeEpoch: 1,
        verdict: {
          outcome: "pass",
          metrics: {},
          details: { passedGoalIds: ["g1"], goalStage: "pass" },
        },
      });
      const pendingAudit =
        rt.server.record.getState().runs[runManualId]?.pendingAudits["att-manual-pass"];
      if (pendingAudit) {
        await rt.server.record.dispatch({
          type: "advisor.completed",
          runId: runManualId,
          role: "auditor",
          targetId: "att-manual-pass",
          finding: { kind: "clean", summary: "Clean pass" },
        });
      }
      const turnsBeforeResume = seenTurns.filter(
        (t) => t.role === "worker" && t.sessionId.startsWith(`${runManualId}-`),
      ).length;
      await rt.server.door.execute("runs.resume", { runId: runManualId }, auth);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(
        seenTurns.filter((t) => t.role === "worker" && t.sessionId.startsWith(`${runManualId}-`))
          .length,
        turnsBeforeResume,
        "lane awaiting manual promotions.approve must park with 0 new worker LLM turns",
      );
      await rt.server.door.execute("runs.pause", { runId: runManualId }, auth);
    } finally {
      runnerStop.abort();
      await runnerLoop?.catch(() => undefined);
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(extRepoRoot, { recursive: true, force: true });
    }
  });
});
