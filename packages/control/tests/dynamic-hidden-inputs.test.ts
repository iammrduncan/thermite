import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_DYNAMIC_HIDDEN_FILES_BYTES } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { type DomainEvent, type RunConfig, resolveRunModelSpec } from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSessionSpec,
  type HiddenInputGeneratorContext,
} from "@thermite/core/plugin";
import { createJudgeSnapshot, createMatmulSampleBareRepo } from "../src/campaigns/index.ts";
import {
  createCampaignEngine,
  createJudgeGeneratorModelCaller,
  formatRecentRunnerFeedback,
  type JobRunContext,
  type JobRunResult,
  registerDefaultJudge,
  validateAndEncodeHiddenFiles,
} from "../src/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createLlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

function makeScriptedHarness(opts: {
  workerCommitText?: string;
  judgeGeneratorResponse?: string;
  onSession?: (spec: HarnessSessionSpec) => void;
}): HarnessPlugin {
  return {
    id: "scripted-dyn-harness",
    name: "Scripted Dynamic Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: false,
      compactionControl: "host",
    },
    supportsAuth: () => true,
    async openSession(spec) {
      opts.onSession?.(spec);
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt): AsyncGenerator<HarnessEvent> {
          if (spec.role === "judge_generator") {
            yield {
              type: "text_delta",
              delta: opts.judgeGeneratorResponse ?? '{"cases":["edge_case_1"]}',
            };
            yield {
              type: "model_usage",
              usage: {
                at: new Date().toISOString(),
                calls: 1,
                tokensIn: 120,
                cachedIn: 0,
                cacheWriteIn: 0,
                tokensOut: 45,
                reasoning: 0,
                firstTokenMs: 12,
                callMs: 35,
                purpose: "auxiliary",
                providerId: spec.provider.id,
                modelId: spec.model.id,
              },
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          // Worker edits kernel.c and submits via real worker-verified submission tools
          const writeTool = spec.tools.find((t) => t.name === "write_file");
          if (writeTool) {
            await writeTool.execute(
              {
                path: "kernel.c",
                content:
                  opts.workerCommitText ?? `/* candidate edit ${Date.now()}-${Math.random()} */\n`,
              },
              { signal: new AbortController().signal, callId: "tc-write-1" },
            );
          }
          await submitWorkerTools(spec.tools, {
            summary: "optimize candidate kernel",
            runPreview: false,
            instructions: spec.instructions,
          });
          yield { type: "text_delta", delta: "Submitted candidate." };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-1", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

test("Enabler 5 (Core): PluginApi.registerHiddenInputGenerator registers, blocks pluginName spoofing, cleans up on unload, and validates <= 256 KiB cap", async () => {
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  await host.load({
    manifest: {
      name: "dyn-gen-plugin",
      version: "1.0.0",
      description: "Test dynamic hidden-input generator plugin",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(api) {
      api.registerHiddenInputGenerator({
        id: "gen-alpha",
        generate: async () => null,
      });
    },
  });

  const registered = host.getHiddenInputGenerators();
  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.id, "gen-alpha");
  assert.equal(registered[0]?.pluginName, "dyn-gen-plugin");

  // Spoofing another plugin's name fails closed
  await assert.rejects(
    () =>
      host.load({
        manifest: {
          name: "spoof-plugin",
          version: "1.0.0",
          description: "Spoof test plugin",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup(api) {
          api.registerHiddenInputGenerator({
            id: "spoof-gen",
            pluginName: "dyn-gen-plugin",
            generate: async () => null,
          });
        },
      }),
    (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
  );

  await host.unload("dyn-gen-plugin");
  assert.equal(host.getHiddenInputGenerators().length, 0);

  // validateAndEncodeHiddenFiles enforces flat safe names, no duplicates, and <= 256 KiB cap
  const encoded = validateAndEncodeHiddenFiles([
    { name: "case_a.json", content: '{"x":1}' },
    { name: "case_b.bin", content: new Uint8Array([1, 2, 3]) },
  ]);
  assert.equal(encoded.length, 2);
  assert.equal(Buffer.from(encoded[0]?.contentBase64 ?? "", "base64").toString("utf8"), '{"x":1}');

  assert.throws(
    () => validateAndEncodeHiddenFiles([{ name: "../escape.json", content: "x" }]),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      validateAndEncodeHiddenFiles([
        { name: "dup.txt", content: "a" },
        { name: "dup.txt", content: "b" },
      ]),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      validateAndEncodeHiddenFiles([
        { name: "too_big.bin", content: new Uint8Array(MAX_DYNAMIC_HIDDEN_FILES_BYTES + 1) },
      ]),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
});

test("Enabler 5 (Control): dynamic hidden-input generator routes models.roles.judge -> default, logs role='judge_generator' to thermite_llm_requests, autonomously regresses without audit_hold, passes category-only feedback, and emits attempt.judged details", async () => {
  const sql = await createTestPgSql();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-dyn-hidden-"));
  const llmStore = createLlmExchangeStore({ sql });
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(host, {
      aaBlocks: [
        { a1: [1.0, 1.01, 0.99, 1.0], a2: [1.0, 0.99, 1.01, 1.0] },
        { a1: [1.0, 1.0, 1.01, 0.99], a2: [1.0, 1.01, 0.99, 1.0] },
        { a1: [1.0, 0.99, 1.0, 1.01], a2: [1.0, 1.0, 1.01, 0.99] },
        { a1: [1.01, 0.99, 1.0, 1.0], a2: [0.99, 1.01, 1.0, 1.0] },
      ],
    });

    const judgedEvents: Array<Extract<DomainEvent, { type: "attempt.judged" }>> = [];
    const generatorContexts: HiddenInputGeneratorContext[] = [];
    let generatorCallCount = 0;

    await host.load({
      manifest: {
        name: "adversarial-suite",
        version: "1.0.0",
        description: "Test dynamic adversarial hidden-input suite",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(api) {
        api.onEvent("attempt.judged", (ev) => {
          judgedEvents.push(ev);
        });
        api.registerHiddenInputGenerator({
          id: "dyn-check-gen",
          async generate(ctx) {
            generatorCallCount += 1;
            generatorContexts.push(ctx);
            const modelOut = await ctx.callModel({
              system: "Generate targeted adversarial inputs as JSON.",
              prompt: `Changed files: ${ctx.changedFiles.join(", ")}`,
              maxTokens: 256,
              jsonSchema: { type: "object", properties: { cases: { type: "array" } } },
            });
            return {
              files: [
                {
                  name: "dynamic_cases.json",
                  content: modelOut.text,
                },
              ],
              summary: "Generated 1 adversarial edge case",
            };
          },
        });
      },
    });

    const reposDir = path.join(dir, "repos");
    const wtRoot = path.join(dir, "wt");
    const scratchRoot = path.join(dir, "scratch");
    const snapRoot = path.join(dir, "snaps");
    await fs.mkdir(reposDir, { recursive: true });
    await fs.mkdir(wtRoot, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });

    const { bareRepoPath } = await createMatmulSampleBareRepo(reposDir, "repo-dyn-1");
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtRoot });
    const snapshot = await createJudgeSnapshot(
      {
        name: "dyn-test",
        mode: "hill_climb",
        repo: bareRepoPath,
        device: "cpu",
        editable_paths: ["**"],
        live: false,
        git: { onChampion: "none" },
        run: "./bench",
        score: {
          metric: "time_s",
          direction: "min",
          scale: "ratio",
          deterministic: false,
          minEffect: 0.03,
        },
      },
      { snapshotRoot: snapRoot },
    );

    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-dyn-1",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: [] }],
      wallPlugin: "wall-tools",
      wallVersion: "1.0.0",
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-dyn-1",
      passed: true,
      proofDigest: "sha256:test-proof",
      detail: "ok",
    });

    const runConfig: RunConfig = {
      mode: "hill_climb",
      live: false,
      gitPolicy: { onChampion: "none" },
      models: {
        default: { providerId: "prv-default", modelId: "default-model-1" },
        roles: {
          judge: { providerId: "prv-judge", modelId: "judge-model-dedicated" },
        },
      },
      parallelism: { submissionGate: "explicit_only" },
    };

    await record.dispatch({
      type: "run.created",
      runId: "run-dyn-1",
      campaignId: "cmp-dyn-1",
      mode: "hill_climb",
      repoId: "repo-dyn-1",
      config: runConfig,
    });

    // Verify resolveRunModelSpec uses models.roles.judge when set, and falls back to models.default when unset
    assert.equal(resolveRunModelSpec(runConfig, "judge")?.modelId, "judge-model-dedicated");
    assert.equal(
      resolveRunModelSpec(
        {
          ...runConfig,
          models: { default: { providerId: "prv-default", modelId: "default-only" } },
        },
        "judge",
      )?.modelId,
      "default-only",
    );

    const openedSessions: HarnessSessionSpec[] = [];
    const harness = makeScriptedHarness({
      judgeGeneratorResponse: '{"cases":["boundary_zero"]}',
      onSession: (s) => openedSessions.push(s),
    });

    const resolveModel = (req: {
      runId: string;
      role: "worker" | "advisor" | "research" | "judge";
    }) => {
      const curRun = record.getState().runs[req.runId];
      const spec = resolveRunModelSpec(curRun?.config ?? runConfig, req.role);
      const providerId = spec?.providerId ?? "prv-default";
      const modelId = spec?.modelId ?? "fallback-model";
      return {
        config: {
          model: { id: modelId },
          provider: {
            id: providerId,
            authKind: "api_key" as const,
            apiShape: "openai_chat" as const,
          },
          credentials: async () => ({ apiKey: "test-key" }),
        },
        provenance: { providerId, modelId, harness: harness.id },
      };
    };

    const callJudgeGeneratorModel = createJudgeGeneratorModelCaller({
      harness,
      modelConfig: resolveModel,
      campaignId: "cmp-dyn-1",
      llmExchangeStore: llmStore,
    });

    const dispatchedJobCtxs: Array<{ jobId: string; ctx: JobRunContext }> = [];
    let dynamicBehavior: "fail_guard" | "fail_outcome" | "pass" = "fail_guard";

    let signedDiffMode = false;
    const runJob = async (job: { jobId: string }, ctx: JobRunContext): Promise<JobRunResult> => {
      dispatchedJobCtxs.push({ jobId: job.jobId, ctx });
      if (ctx.hiddenFiles?.length) {
        if (dynamicBehavior === "fail_guard") {
          return {
            outcome: "ok",
            passed: true,
            metrics: { primary: signedDiffMode ? 4.5 : 0.7, extra: { dynamic_ok: 0 } },
            hiddenFeedbackCategory: "edge_case_overflow",
          };
        }
        if (dynamicBehavior === "fail_outcome") {
          return {
            outcome: "invalid",
            passed: false,
            error: "RAW_SECRET_DYNAMIC_STDERR_SHOULD_NOT_LEAK",
            hiddenFeedbackCategory: "timeout_on_sparse_input",
          };
        }
        return {
          outcome: "ok",
          passed: true,
          metrics: { primary: signedDiffMode ? 4.5 : 0.7, extra: { dynamic_ok: 1 } },
        };
      }
      if (signedDiffMode) {
        const val = ctx.role === "baseline" ? -3.0 : 4.5;
        return {
          outcome: "ok",
          passed: true,
          metrics: { primary: val, extra: { static_ok: 1, dynamic_ok: 1 } },
        };
      }
      // Static paired A/B blocks: candidate is clearly faster than baseline
      const val = ctx.role === "baseline" ? 1.0 : 0.6;
      return {
        outcome: "ok",
        passed: true,
        metrics: { primary: val, extra: { static_ok: 1 } },
      };
    };

    let auditorCalls = 0;
    const engine = createCampaignEngine({
      record,
      pluginHost: host,
      harness,
      wall: createWallToolsPlugin(),
      worktrees,
      runJob,
      modelConfig: resolveModel,
      scratchRoot,
      onAdvisor: async (ef) => {
        if (ef.role === "auditor") auditorCalls += 1;
        return { finding: { kind: "clean", summary: "verified clean" } };
      },
      readAttemptDiff: async () => ({ diffText: "+ optimized_loop();" }),
      listAttemptArtifacts: async () => [
        {
          name: "static_summary.json",
          bytes: 16,
          readText: async () => '{"blocks":2}',
        },
      ],
      callJudgeGeneratorModel,
    });

    const commonReq = {
      runId: "run-dyn-1",
      laneId: "lane-1",
      repoId: "repo-dyn-1",
      machineId: "m-dyn-1",
      deviceIds: ["cpu-0"],
      editablePaths: ["**"],
      instructions: "Optimize kernel",
      prompt: "Improve runtime",
      snapshotDir: snapshot.dir,
      direction: "min" as const,
      blocks: 2,
      guards: [
        { metric: "static_ok", op: "==" as const, value: 1 },
        { metric: "dynamic_ok", op: "==" as const, value: 1 },
      ],
      campaignExtensions: { "adversarial-suite": { enabled: true } },
    };

    // Case 1: Dynamic guard fails (dynamic_ok == 0) with hiddenFeedback="category" -> autonomous regress, NO audit_hold, category-only feedback
    dynamicBehavior = "fail_guard";
    const res1 = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-fail-cat",
      hiddenFeedback: "category",
    });
    assert.equal(res1.verdict?.outcome, "regress");
    assert.equal(res1.promoted, false);
    assert.equal(res1.held, false, "dynamic hidden failure must NEVER trigger audit_hold");
    assert.equal(auditorCalls, 0, "dynamic hidden failure must not trigger auditor");
    assert.equal(Object.keys(record.getState().needs).length, 0);
    assert.equal(generatorCallCount, 1);

    // Generator context checks
    const gCtx = generatorContexts[0];
    assert.ok(gCtx);
    assert.equal(gCtx.runId, "run-dyn-1");
    assert.equal(gCtx.attemptId, "att-dyn-fail-cat");
    assert.equal(gCtx.diff, "+ optimized_loop();");
    assert.equal(gCtx.publicArtifacts.length, 1);
    assert.equal(await gCtx.publicArtifacts[0]?.readText(), '{"blocks":2}');
    assert.equal(gCtx.publicMetrics.static_ok, 1);

    // Verify dynamic job received executionRole="judge", includeHidden=true, and hiddenFiles,
    // and that hiddenFiles was NOT persisted in ControlState.jobs!
    const dynJobDispatch = dispatchedJobCtxs.find((j) => j.ctx.hiddenFiles?.length);
    assert.ok(dynJobDispatch);
    assert.equal(dynJobDispatch.ctx.executionRole, "judge");
    assert.equal(dynJobDispatch.ctx.includeHidden, true);
    assert.equal(dynJobDispatch.ctx.hiddenFiles?.[0]?.name, "dynamic_cases.json");
    const stateJob = record.getState().jobs[dynJobDispatch.jobId] as Record<string, unknown>;
    assert.equal("hiddenFiles" in stateJob, false, "hiddenFiles must never be persisted in state");

    // Verify judge_generator model session used models.roles.judge, safe libfx sessionId, and logged row in thermite_llm_requests
    const genSession = openedSessions.find((s) => s.role === "judge_generator");
    assert.ok(genSession);
    assert.match(
      genSession.sessionId,
      /^[A-Za-z0-9._-]{1,255}$/,
      `judge_generator sessionId must be libfx-safe without colons, got "${genSession.sessionId}"`,
    );
    assert.equal(genSession.model.id, "judge-model-dedicated");
    assert.equal(genSession.provider.id, "prv-judge");
    const llmRows = await sql<{ role: string; model_id: string; attempt_id: string }>`
      SELECT role, model_id, attempt_id FROM thermite_llm_requests
      WHERE run_id = ${"run-dyn-1"} AND role = ${"judge_generator"}
    `;
    assert.equal(llmRows.length, 1);
    assert.equal(llmRows[0]?.role, "judge_generator");
    assert.equal(llmRows[0]?.model_id, "judge-model-dedicated");
    assert.equal(llmRows[0]?.attempt_id, "att-dyn-fail-cat");

    // Verify worker feedback receives ONLY category string (no raw dynamic internals)
    const runState1 = record.getState().runs["run-dyn-1"];
    assert.ok(runState1);
    const fbCat = formatRecentRunnerFeedback(runState1, record.getState());
    assert.ok(
      fbCat.some((l) => l.includes("Hidden verification: edge_case_overflow")),
      `expected category-only worker feedback, got: ${fbCat.join("\n")}`,
    );

    // Verify attempt.judged event delivered to PluginApi.onEvent includes metrics, dynamicSummary, heldOutOk
    const ev1 = judgedEvents.find((e) => e.attemptId === "att-dyn-fail-cat");
    assert.ok(ev1);
    assert.equal(ev1.verdict.outcome, "regress");
    assert.equal(ev1.heldOutOk, 0);
    assert.equal(ev1.dynamicSummary, "Generated 1 adversarial edge case");
    assert.equal(ev1.metrics?.dynamic_ok, 0);

    // Case 2: Dynamic job non-ok outcome with hiddenFeedback="binary" -> binary-only feedback, raw stderr redacted!
    dynamicBehavior = "fail_outcome";
    const res2 = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-fail-bin",
      hiddenFeedback: "binary",
    });
    assert.equal(res2.verdict?.outcome, "regress");
    assert.equal(res2.held, false);
    const runState2 = record.getState().runs["run-dyn-1"];
    assert.ok(runState2);
    const fbBin = formatRecentRunnerFeedback(runState2, record.getState());
    const joinedFbBin = fbBin.join("\n");
    assert.ok(joinedFbBin.includes("Hidden verification: Hidden verification failed."));
    assert.ok(!joinedFbBin.includes("timeout_on_sparse_input"));
    assert.ok(!joinedFbBin.includes("RAW_SECRET_DYNAMIC_STDERR_SHOULD_NOT_LEAK"));

    // Case 3: Dynamic judge passes -> promotes cleanly and emits heldOutOk=1
    dynamicBehavior = "pass";
    const res3 = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-pass",
      hiddenFeedback: "category",
    });
    assert.equal(res3.verdict?.outcome, "improve");
    assert.equal(res3.promoted, true);
    const ev3 = judgedEvents.find((e) => e.attemptId === "att-dyn-pass");
    assert.ok(ev3);
    assert.equal(ev3.heldOutOk, 1);
    assert.equal(ev3.metrics?.dynamic_ok, 1);
    assert.equal(ev3.dynamicSummary, "Generated 1 adversarial edge case");

    // Case 4: Disabled extension does NOT invoke generator
    const beforeDisabledCount = generatorCallCount;
    const res4 = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-disabled",
      guards: [{ metric: "static_ok", op: "==", value: 1 }],
      campaignExtensions: { "adversarial-suite": { enabled: false } },
    });
    assert.equal(res4.verdict?.outcome, "improve");
    assert.equal(generatorCallCount, beforeDisabledCount);

    // Case 5: Combined deterministic=true + scale="diff" (signed negative->positive) invokes HiddenInputGenerator cleanly
    signedDiffMode = true;
    const beforeDetCount = generatorCallCount;
    const beforeDetJobs = dispatchedJobCtxs.length;
    dynamicBehavior = "fail_guard";
    const res5Fail = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-det-fail",
      direction: "max",
      scale: "diff",
      deterministic: true,
      minEffect: 0.25,
      equivalenceBand: 0.1,
      baselinePrimary: -3.0,
      hiddenFeedback: "category",
    });
    assert.equal(res5Fail.verdict?.outcome, "regress");
    assert.equal(res5Fail.promoted, false);
    assert.equal(res5Fail.held, false);
    assert.equal(generatorCallCount, beforeDetCount + 1);
    const detFailJobs = dispatchedJobCtxs.slice(beforeDetJobs);
    assert.equal(
      detFailJobs.some((j) => j.ctx.includeHidden === true && (j.ctx.hiddenFiles?.length ?? 0) > 0),
      true,
      "deterministic path must dispatch dynamic hiddenFiles job with includeHidden=true",
    );

    dynamicBehavior = "pass";
    const res5Pass = await engine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-dyn-det-pass",
      direction: "max",
      scale: "diff",
      deterministic: true,
      minEffect: 0.25,
      equivalenceBand: 0.1,
      baselinePrimary: -3.0,
      hiddenFeedback: "category",
    });
    assert.equal(res5Pass.verdict?.outcome, "improve");
    assert.equal(res5Pass.promoted, true);
    assert.equal(generatorCallCount, beforeDetCount + 2);

    // Case 6: worker_preview (run_experiment) defers hidden/dynamic-only guard metrics when hasHiddenJudge
    // or an enabled HiddenInputGenerator is active, while still failing closed on present public guards.
    let previewEmitStaticOk = 1;
    let previewJobCount = 0;
    const prevRunJob = async (
      job: { jobId: string; kind?: string },
      ctx: JobRunContext,
    ): Promise<JobRunResult> => {
      if (job.kind === "worker_preview" || ctx.executionRole === "worker_preview") {
        previewJobCount += 1;
        // Public preview omits judge-only hidden/dynamic guards (hidden_ok, dynamic_ok)
        return {
          outcome: "ok",
          passed: true,
          metrics: { primary: 8.5, extra: { static_ok: previewEmitStaticOk } },
        };
      }
      if (ctx.hiddenFiles?.length) {
        return {
          outcome: "ok",
          passed: true,
          metrics: { primary: 8.5, extra: { static_ok: 1, hidden_ok: 1, dynamic_ok: 1 } },
        };
      }
      return {
        outcome: "ok",
        passed: true,
        metrics: {
          primary: ctx.role === "baseline" ? 4.5 : 8.5,
          extra: { static_ok: 1, hidden_ok: 1, dynamic_ok: 1 },
        },
      };
    };
    type PreviewOutcome = {
      guardsOk?: boolean;
      gateStatus?: string;
      guardViolations?: readonly { metric: string; reason: string }[];
    };
    const previewResults: PreviewOutcome[] = [];
    const prevHarness: HarnessPlugin = {
      ...harness,
      id: "scripted-preview-dyn-harness",
      async openSession(spec) {
        if (spec.role === "judge_generator") return harness.openSession(spec);
        return {
          sessionId: spec.sessionId,
          async *runTurn(_prompt): AsyncGenerator<HarnessEvent> {
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            if (writeTool) {
              await writeTool.execute(
                {
                  path: "kernel.c",
                  content: `/* preview test ${Date.now()}-${Math.random()} */\n`,
                },
                { signal: new AbortController().signal, callId: "tc-prev-write" },
              );
            }
            const sub = await submitWorkerTools(spec.tools, {
              summary: "verified preview with deferred hidden guards",
              runPreview: true,
              instructions: spec.instructions,
            });
            if (sub.preview && typeof sub.preview === "object") {
              previewResults.push(sub.preview as PreviewOutcome);
            }
            yield { type: "text_delta", delta: "Done." };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "st-p", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const prevEngine = createCampaignEngine({
      record,
      pluginHost: host,
      harness: prevHarness,
      wall: createWallToolsPlugin(),
      worktrees,
      runJob: prevRunJob,
      modelConfig: resolveModel,
      scratchRoot,
      onAdvisor: async () => ({ finding: { kind: "clean", summary: "verified clean" } }),
      readAttemptDiff: async () => ({ diffText: "+ preview_guard_change();" }),
      listAttemptArtifacts: async () => [],
      callJudgeGeneratorModel,
    });
    const res6Pass = await prevEngine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-preview-deferred-ok",
      enableWorkerPreview: true,
      workerPreviewMachineId: "m-dyn-1",
      hasHiddenJudge: true,
      direction: "max",
      scale: "diff",
      deterministic: true,
      minEffect: 0.25,
      baselinePrimary: 4.5,
      guards: [
        { metric: "static_ok", op: "==", value: 1 },
        { metric: "hidden_ok", op: "==", value: 1 },
        { metric: "dynamic_ok", op: "==", value: 1 },
      ],
    });
    assert.ok(previewJobCount >= 1, "worker_preview job must have executed");
    const firstPreview = previewResults.at(-1);
    assert.equal(firstPreview?.guardsOk, true);
    assert.equal(firstPreview?.gateStatus, "ready");
    assert.equal(res6Pass.verdict?.outcome, "improve");
    assert.equal(res6Pass.promoted, true);

    // Public guard violation during preview still fails closed (guardsOk=false, gateStatus="not_ready")
    previewEmitStaticOk = 0;
    await prevEngine.runHillClimbAttempt({
      ...commonReq,
      attemptId: "att-preview-public-guard-fail",
      enableWorkerPreview: true,
      workerPreviewMachineId: "m-dyn-1",
      hasHiddenJudge: true,
      direction: "max",
      scale: "diff",
      deterministic: true,
      minEffect: 0.25,
      baselinePrimary: 8.5,
      guards: [
        { metric: "static_ok", op: "==", value: 1 },
        { metric: "hidden_ok", op: "==", value: 1 },
      ],
    });
    const secondPreview = previewResults.at(-1);
    assert.equal(secondPreview?.guardsOk, false);
    assert.equal(secondPreview?.gateStatus, "not_ready");
    assert.equal(secondPreview?.guardViolations?.[0]?.metric, "static_ok");
  } finally {
    await llmStore.close();
    await sql.end();
    const snapsDir = path.join(dir, "snaps");
    for (const ent of await fs.readdir(snapsDir).catch(() => [])) {
      await fs.chmod(path.join(snapsDir, ent), 0o755).catch(() => {});
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
