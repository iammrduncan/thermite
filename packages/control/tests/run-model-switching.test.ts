import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import type { HarnessEvent, HarnessPlugin, HarnessSessionSpec } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  classifyModelTurnError,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  manifestToRunConfig,
  parseCampaignYaml,
  validateManifestModelWarnings,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

const ownerAuth = () => ({
  principalId: "owner:model-test",
  grant: createGrantFromProfile({
    id: "grant-owner-models",
    label: "model-test-owner",
    profile: "owner",
    grantedBy: "test",
  }),
  nowMs: Date.now(),
});

function makeHarness(
  onTurn: (
    spec: HarnessSessionSpec,
    sig: AbortSignal | undefined,
    turnIndex: number,
  ) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  let turnIndex = 0;
  return {
    id: "mock-model-harness",
    name: "Mock Model Harness",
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
        runTurn(_input, opts) {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            return (async function* (): AsyncIterable<HarnessEvent> {
              yield {
                type: "text_delta",
                delta: JSON.stringify({
                  finding: { kind: "clean", summary: "Mock advisor check passed." },
                }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
            })();
          }
          turnIndex += 1;
          return onTurn(spec, opts?.signal, turnIndex);
        },
        steer: async (_t, id) => ({ id: id ?? "s1", mode: "queued" }),
        cancel: async () => {},
        close: async () => {},
      };
    },
  };
}

async function writeKernelEdit(spec: HarnessSessionSpec, tag: string) {
  const writeTool = spec.tools.find((t) => t.name === "write_file");
  assert.ok(writeTool, "worker session must expose write_file tool");
  await writeTool.execute(
    { path: "src/matmul.mjs", content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// edit:${tag}\n` },
    { signal: new AbortController().signal, callId: `call-${tag}` },
  );
  if (spec.tools.some((t) => t.name === "submit_attempt")) {
    await submitWorkerTools(spec.tools, {
      summary: `edit:${tag}`,
      instructions: spec.instructions,
      callIdPrefix: `ms-${tag}`,
    });
  }
}

async function bootTestEnv(opts: {
  harness: HarnessPlugin;
  maxAttemptsPerRun?: number;
  onMeasureJob?: (jobIndex: number) => Promise<void>;
}) {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-model-switch-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    harness: opts.harness,
    maxAttemptsPerRun: opts.maxAttemptsPerRun ?? 2,
    hillClimbBlocks: 2,
    trialPollMs: 10,
    connectRetries: 1,
    retryDelayMs: 10,
  });
  const store = rt.server.providerStore;
  assert.ok(store, "runtime must expose providerStore");
  const auth = ownerAuth();
  const { token } = await rt.server.door.execute(
    "machines.token_create",
    { label: "cpu-node", ttlSeconds: 300 },
    auth,
  );
  const { machineId } = await rt.server.door.execute(
    "machines.enroll",
    {
      token,
      publicKey: createUser().getPublicKey(),
      name: "cpu-node",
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
    proofDigest: "a".repeat(64),
    detail: "verified",
  });

  const runnerStop = new AbortController();
  const runnerPort = bus.createRunnerPort(machineId);
  let measureIdx = 0;
  const runnerLoop = (async () => {
    while (!runnerStop.signal.aborted) {
      const pulled = await runnerPort.pullJob(20);
      if (!pulled) continue;
      const { job } = pulled;
      const role = job.env?.THERMITE_JOB_ROLE;
      if (role === "baseline" || role === "candidate") {
        measureIdx += 1;
        await opts.onMeasureJob?.(measureIdx);
      }
      const timeMs = role === "baseline" ? 10.0 : 2.0;
      await runnerPort.publishJobResult({
        jobId: job.jobId,
        runId: job.runId,
        machineId,
        outcome: "ok",
        metrics: { primary: timeMs, extra: { time_ms: timeMs } },
        artifactsDigest: `sha256:art-${job.jobId}`,
        exitCode: 0,
      });
      await pulled.ack();
    }
  })();

  const cleanup = async () => {
    runnerStop.abort();
    await runnerLoop.catch(() => {});
    await runnerPort.close();
    await rt.close();
    await bus.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  };

  return { rt, store, bus, auth, machineId, cleanup };
}

describe("Run model selection & live mid-run model switching (Gate 6 M2)", () => {
  test("1. YAML portable hints, prv_* warnings, launch-time snapshot, and explicit no_model block (no gpt-4o-mini)", async () => {
    const portable = parseCampaignYaml(
      `${MATMUL_CPU_SAMPLE_YAML}\nmodel:\n  provider_kind: anthropic\n  model: claude-opus-4-1\n  effort: high\n`,
      { strict: true },
    );
    assert.equal(portable.valid, true);
    assert.deepEqual(portable.warnings, []);
    assert.ok(portable.manifest);
    assert.deepEqual(portable.manifest.model, {
      providerKind: "anthropic",
      modelId: "claude-opus-4-1",
      effort: "high",
    });
    assert.deepEqual(validateManifestModelWarnings(portable.manifest), []);
    assert.deepEqual(manifestToRunConfig(portable.manifest).models, {
      default: { providerKind: "anthropic", modelId: "claude-opus-4-1", effort: "high" },
    });

    const nonPortable = parseCampaignYaml(
      `${MATMUL_CPU_SAMPLE_YAML}\nmodels:\n  default: { provider_kind: prv_local1, model: gpt-5 }\n  roles:\n    worker: { providerId: prv_local2, model: o3 }\n`,
      { strict: true },
    );
    assert.equal(nonPortable.valid, true);
    assert.ok(nonPortable.manifest);
    assert.equal(nonPortable.manifest.modelWarnings?.length, 2);
    assert.equal(validateManifestModelWarnings(nonPortable.manifest).length, 2);
    assert.ok(nonPortable.warnings.some((w) => w.includes("prv_local1")));
    assert.ok(nonPortable.warnings.some((w) => w.includes("prv_local2")));

    const seenModels: Array<{ providerId: string; modelId: string; effort?: string }> = [];
    const harness = makeHarness(async function* (spec, _sig, idx) {
      seenModels.push({
        providerId: spec.provider.id,
        modelId: spec.model.id,
        effort: spec.model.effort,
      });
      await writeKernelEdit(spec, `snap-${idx}`);
      yield { type: "text_delta", delta: `edit-${idx}` };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootTestEnv({ harness, maxAttemptsPerRun: 1 });
    try {
      // Unconfigured keyless ollama has no defaultModel/modelIds/catalog defaults -> must pause with no_model, NEVER gpt-4o-mini!
      await env.store.connectProvider({
        kind: "ollama",
        name: "Bare Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
      });
      const cmpBare = await env.rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        env.auth,
      );
      const rBare = await env.rt.server.door.execute(
        "runs.start",
        { campaignId: cmpBare.campaignId },
        env.auth,
      );
      await waitFor(() => env.rt.server.record.getState().runs[rBare.runId]?.status === "paused");
      assert.equal(seenModels.length, 0, "must never invoke harness with silent gpt-4o-mini");
      assert.ok(
        env.bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${rBare.runId}.live.control` &&
            (m.data as { reason?: string })?.reason === "no_model",
        ),
        "must emit control.blocked with reason=no_model",
      );

      // Portable YAML hint snapshots resolved Anthropic provider + model + effort at launch and stamps provenance
      const anth = await env.store.connectProvider({
        kind: "anthropic",
        name: "Anthropic Direct",
        apiKey: "sk-ant-test-key",
        config: { defaultModel: "claude-sonnet-4-5" },
      });
      const cmpHint = await env.rt.server.door.execute(
        "campaigns.create",
        {
          name: "matmul-cpu",
          yaml: `${MATMUL_CPU_SAMPLE_YAML}\nmodel: { provider_kind: anthropic, model: claude-opus-4-1, effort: high }\n`,
        },
        env.auth,
      );
      const rHint = await env.rt.server.door.execute(
        "runs.start",
        { campaignId: cmpHint.campaignId },
        env.auth,
      );
      await waitFor(
        () => env.rt.server.record.getState().runs[rHint.runId]?.status === "completed",
      );
      assert.deepEqual(seenModels, [
        { providerId: anth.id, modelId: "claude-opus-4-1", effort: "high" },
      ]);
      const listed = await env.rt.server.door.execute(
        "attempts.list",
        { runId: rHint.runId },
        env.auth,
      );
      assert.equal(listed.attempts.length, 1);
      assert.deepEqual(listed.attempts[0]?.model, {
        providerId: anth.id,
        providerKind: "anthropic",
        providerName: "Anthropic Direct",
        modelId: "claude-opus-4-1",
        effort: "high",
        harness: "mock-model-harness",
      });
    } finally {
      await env.cleanup();
    }
  });

  test("2. Live next_attempt switch: attempt #1 finishes with old provenance; attempt #2 runs and stamps new provenance", async () => {
    const [turn1Entered, releaseTurn1] = [deferred(), deferred()];
    let turn1Aborted = false;

    const harness = makeHarness(async function* (spec, sig, idx) {
      if (idx === 1) {
        turn1Entered.resolve();
        await releaseTurn1.promise;
        turn1Aborted = Boolean(sig?.aborted);
      }
      await writeKernelEdit(spec, `next-${idx}`);
      yield { type: "text_delta", delta: `attempt-${idx}` };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootTestEnv({ harness, maxAttemptsPerRun: 2 });
    try {
      const provA = await env.store.connectProvider({
        kind: "anthropic",
        name: "Anthropic",
        apiKey: "sk-ant-1",
        config: { defaultModel: "claude-sonnet-4-5" },
      });
      const provB = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-oai-1",
        config: { defaultModel: "gpt-5" },
      });
      const cmp = await env.rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        env.auth,
      );
      const { runId } = await env.rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: {
            default: { providerId: provA.id, modelId: "claude-sonnet-4-5", effort: "low" },
          },
        },
        env.auth,
      );

      await turn1Entered.promise;
      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: {
            models: {
              default: {
                providerId: provB.id,
                providerKind: "openai",
                modelId: "gpt-5",
                effort: "high",
              },
            },
          },
          applyMode: "next_attempt",
        },
        env.auth,
      );
      releaseTurn1.resolve();

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.equal(turn1Aborted, false, "next_attempt must not abort in-flight worker turn");

      const { attempts } = await env.rt.server.door.execute("attempts.list", { runId }, env.auth);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0]?.model, {
        providerId: provA.id,
        providerKind: "anthropic",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4-5",
        effort: "low",
        harness: "mock-model-harness",
      });
      assert.deepEqual(attempts[1]?.model, {
        providerId: provB.id,
        providerKind: "openai",
        providerName: "OpenAI",
        modelId: "gpt-5",
        effort: "high",
        harness: "mock-model-harness",
      });
    } finally {
      await env.cleanup();
    }
  });

  test("3. Opt-in apply_now cancels only in-flight worker turn (zero errStreak) and NEVER aborts an active Judge measurement", async () => {
    const [turn1Entered, judge1Entered, releaseJudge1] = [deferred(), deferred(), deferred()];
    let turn1WasAborted = false;

    const harness = makeHarness(async function* (spec, sig, idx) {
      if (idx === 1) {
        turn1Entered.resolve();
        await new Promise<void>((res) => {
          if (sig?.aborted) return res();
          sig?.addEventListener("abort", () => res(), { once: true });
        });
        turn1WasAborted = Boolean(sig?.aborted);
        yield {
          type: "model_usage",
          usage: {
            at: new Date().toISOString(),
            calls: 1,
            tokensIn: 1100,
            tokensOut: 120,
            cachedIn: 400,
            cacheWriteIn: 0,
            reasoning: null,
            firstTokenMs: 20,
            callMs: 80,
            purpose: "agent",
            providerId: spec.provider.id,
            modelId: spec.model.id,
            costUsd: 0.004,
          },
        };
        yield { type: "turn_end", stopReason: "cancelled" };
        return;
      }
      await writeKernelEdit(spec, `apply-now-${idx}`);
      yield {
        type: "model_usage",
        usage: {
          at: new Date().toISOString(),
          calls: 1,
          tokensIn: 2000,
          tokensOut: 300,
          cachedIn: 800,
          cacheWriteIn: 100,
          reasoning: 50,
          firstTokenMs: 25,
          callMs: 110,
          purpose: "agent",
          providerId: spec.provider.id,
          modelId: spec.model.id,
          costUsd: 0.01,
        },
      };
      yield { type: "text_delta", delta: `switched-${idx}` };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootTestEnv({
      harness,
      maxAttemptsPerRun: 2,
      async onMeasureJob(jobIdx) {
        if (jobIdx === 1) {
          judge1Entered.resolve();
          await releaseJudge1.promise;
        }
      },
    });
    try {
      const provA = await env.store.connectProvider({
        kind: "anthropic",
        name: "Anthropic",
        apiKey: "sk-ant-2",
        config: { defaultModel: "claude-sonnet-4-5" },
      });
      const provB = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-oai-2",
        config: { defaultModel: "gpt-5" },
      });
      const cmp = await env.rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        env.auth,
      );
      const { runId } = await env.rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: { default: { providerId: provA.id, modelId: "claude-sonnet-4-5" } },
        },
        env.auth,
      );

      // Part A: apply_now during worker turn #1 cancels turn #1 cleanly and starts turn #2 on gpt-5
      await turn1Entered.promise;
      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: {
            models: {
              default: {
                providerId: provB.id,
                providerKind: "openai",
                modelId: "gpt-5",
                effort: "medium",
              },
            },
          },
          applyMode: "apply_now",
        },
        env.auth,
      );

      // Part B: wait until Attempt #1 enters Judge, then send apply_now again and assert Judge is untouched
      await judge1Entered.promise;
      assert.equal(turn1WasAborted, true, "apply_now must abort in-flight worker turn");
      assert.equal(
        env.bus.liveMessages.some(
          (m) => (m.data as { type?: string })?.type === "control.trial_error",
        ),
        false,
        "apply_now switch must not emit trial_error or increment errStreak",
      );

      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: {
            models: {
              default: {
                providerId: provA.id,
                providerKind: "anthropic",
                modelId: "claude-opus-4-1",
                effort: "high",
              },
            },
          },
          applyMode: "apply_now",
        },
        env.auth,
      );
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(env.bus.cancels.length, 0, "apply_now must NEVER cancel an active Judge job");
      assert.equal(env.rt.server.record.getState().runs[runId]?.status, "running");

      releaseJudge1.resolve();
      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");

      const { attempts } = await env.rt.server.door.execute("attempts.list", { runId }, env.auth);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]?.model?.modelId, "gpt-5");
      assert.equal(attempts[0]?.model?.effort, "medium");
      assert.equal(attempts[1]?.model?.modelId, "claude-opus-4-1");
      assert.equal(attempts[1]?.model?.effort, "high");
      // Spent tokens from aborted turn #1 (usage.recorded) + 2 submitted attempts all roll up with 0 double-counting
      const runDetail = await env.rt.server.door.execute("runs.get", { runId }, env.auth);
      assert.deepEqual(runDetail.usage, {
        inputTokens: 5100,
        outputTokens: 720,
        cacheReadTokens: 2000,
        cacheWriteTokens: 200,
        reasoningTokens: 100,
        costUsd: 0.024,
        calls: 3,
      });
      assert.equal(attempts[0]?.usage?.inputTokens, 2000);
      assert.equal(attempts[1]?.usage?.inputTokens, 2000);
    } finally {
      await env.cleanup();
    }
  });

  test("4. model_not_found pauses immediately without 3-retry burn -> update_config + resume continues from same champion", async () => {
    assert.deepEqual(
      classifyModelTurnError(new Error("LIBFX_MODEL_UNSUPPORTED_EFFORT: bad effort")),
      { reason: "model_not_found", tag: "model" },
    );
    assert.deepEqual(classifyModelTurnError(new Error("Provider HTTP 401: invalid_api_key")), {
      reason: "provider_auth",
      tag: "provider_auth",
    });

    let badModelCalls = 0;
    let firstAttemptDone = false;
    const triggerBadModel = deferred();
    const harness = makeHarness(async function* (spec, _sig, idx) {
      if (spec.model.id === "gpt-nonexistent-99") {
        badModelCalls += 1;
        yield {
          type: "turn_end",
          stopReason: "error",
          error: "Provider HTTP 404: model_not_found: gpt-nonexistent-99 does not exist",
        };
        return;
      }
      await writeKernelEdit(spec, `recover-${idx}`);
      yield { type: "text_delta", delta: `good-${idx}` };
      yield { type: "turn_end", stopReason: "end_turn" };
      if (!firstAttemptDone) {
        firstAttemptDone = true;
        triggerBadModel.resolve();
      }
    });

    const env = await bootTestEnv({ harness, maxAttemptsPerRun: 2 });
    try {
      const prov = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-oai-recover",
        config: { defaultModel: "gpt-5" },
      });
      const cmp = await env.rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        env.auth,
      );
      const { runId } = await env.rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: { default: { providerId: prov.id, modelId: "gpt-5" } },
        },
        env.auth,
      );

      await triggerBadModel.promise;
      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: { models: { default: { providerId: prov.id, modelId: "gpt-nonexistent-99" } } },
          applyMode: "next_attempt",
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "paused");
      assert.equal(badModelCalls, 1, "model_not_found must pause on first failure (no 3 retries)");
      const pausedRun = env.rt.server.record.getState().runs[runId];
      assert.ok(pausedRun?.championAttemptId, "champion from attempt #1 must remain intact");
      const champId = pausedRun.championAttemptId;
      assert.ok(
        env.bus.liveMessages.some(
          (m) =>
            m.subject === `t.run.${runId}.live.control` &&
            (m.data as { reason?: string })?.reason === "model_not_found",
        ),
      );
      const openNeed = Object.values(env.rt.server.record.getState().needs).find(
        (n) => n.runId === runId && n.status === "open",
      );
      assert.ok(openNeed?.summary.includes("gpt-nonexistent-99"));

      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: {
            models: { default: { providerId: prov.id, modelId: "gpt-5", effort: "high" } },
          },
        },
        env.auth,
      );
      await env.rt.server.door.execute("runs.resume", { runId, reason: "model_fixed" }, env.auth);

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      const { attempts } = await env.rt.server.door.execute("attempts.list", { runId }, env.auth);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1]?.parentId, champId, "resumed attempt must build on exact champion");
      assert.equal(attempts[1]?.model?.modelId, "gpt-5");
      assert.equal(attempts[1]?.model?.effort, "high");
    } finally {
      await env.cleanup();
    }
  });
});
