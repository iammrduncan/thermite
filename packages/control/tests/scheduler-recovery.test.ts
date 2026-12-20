import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { ThermiteError } from "@thermite/core/errors";
import type { RunConfig } from "@thermite/core/machine";
import type { HarnessEvent, HarnessPlugin, HarnessSessionSpec } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  classifyModelTurnError,
  classifyTrialError,
  computeBackoffDelayMs,
  createTrialRecoveryTracker,
  DEFAULT_TRANSIENT_RETRY_CONFIG,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  resolveWorkerFallbackSpec,
  sleepWithAbort,
  type TransientRetryConfig,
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
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

const ownerAuth = () => ({
  principalId: "owner:recovery-test",
  grant: createGrantFromProfile({
    id: "grant-owner-recovery",
    label: "recovery-test-owner",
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
    input: string,
  ) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  let turnIndex = 0;
  return {
    id: "mock-recovery-harness",
    name: "Mock Recovery Harness",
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
        runTurn(input, opts) {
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
          return onTurn(spec, opts?.signal, turnIndex, input);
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
    { path: "src/matmul.mjs", content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// recovery:${tag}\n` },
    { signal: new AbortController().signal, callId: `call-${tag}` },
  );
  if (spec.tools.some((t) => t.name === "submit_attempt")) {
    await submitWorkerTools(spec.tools, {
      summary: `recovery:${tag}`,
      instructions: spec.instructions,
      callIdPrefix: `rec-${tag}`,
    });
  }
}

async function bootRecoveryEnv(opts: {
  harness: HarnessPlugin;
  maxAttemptsPerRun?: number;
  transientRetry?: TransientRetryConfig;
}) {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-recovery-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const logs: string[] = [];
  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus,
    port: 0,
    noAuthLoopback: true,
    harness: opts.harness,
    maxAttemptsPerRun: opts.maxAttemptsPerRun ?? 1,
    hillClimbBlocks: 2,
    trialPollMs: 10,
    connectRetries: 1,
    retryDelayMs: 10,
    transientRetry: opts.transientRetry,
    onLog: (msg) => logs.push(msg),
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
    proofDigest: "b".repeat(64),
    detail: "verified",
  });

  const runnerStop = new AbortController();
  const runnerPort = bus.createRunnerPort(machineId);
  const runnerLoop = (async () => {
    while (!runnerStop.signal.aborted) {
      const pulled = await runnerPort.pullJob(20);
      if (!pulled) continue;
      const { job } = pulled;
      const role = job.env?.THERMITE_JOB_ROLE;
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

  return { rt, store, bus, auth, machineId, logs, cleanup };
}

const baseRunConfig = (models?: RunConfig["models"]): RunConfig => ({
  mode: "hill_climb",
  live: false,
  gitPolicy: { onChampion: "none" },
  ...(models ? { models } : {}),
});

describe("Scheduler transient error recovery", () => {
  test("1. classifyTrialError & classifyModelTurnError distinguish transient, hard, and other errors", () => {
    // Transient stream/transport errors
    const transientCases: unknown[] = [
      new Error("Model turn failed: HostStreamFailed"),
      new Error(
        "Model turn failed: HostStreamFailed: fetch failed (UND_ERR_SOCKET: other side closed)",
      ),
      new Error("Model turn failed: Stream stalled after 30000ms"),
      new Error("Model turn failed: Transport error after 4 attempts: upstream reset"),
      new Error("Model turn failed: The operation was aborted due to timeout"),
      new Error("Model turn failed: TimeoutError: The operation was aborted due to timeout"),
      new Error("Model turn failed: Provider HTTP 502 after 4 attempts"),
      new Error("Model turn failed: Provider HTTP 503: Service Unavailable"),
      new ThermiteError(
        "INTERNAL",
        "Model turn failed: Provider HTTP 503: model is temporarily unavailable",
      ),
      new ThermiteError("RATE_LIMITED", "too many requests"),
      new Error("Model turn failed: Provider HTTP 504: Gateway Timeout"),
      new Error("Model turn failed: Provider HTTP 429 after 4 attempts"),
      new Error("Model turn failed: read ECONNRESET"),
      new Error("Model turn failed: connect ETIMEDOUT example.test:443"),
      new Error("Model turn failed: socket hang up"),
      new Error("Model turn failed: fetch failed"),
      new Error("Model turn failed: write EPIPE"),
      new Error(
        "httputil: ReverseProxy read error during body copy: use of closed network connection",
      ),
      new Error("Model turn failed: terminated"),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket died"), { code: "ECONNRESET" }),
      }),
      Object.assign(new Error("upstream failure"), { status: 503 }),
      new AggregateError([Object.assign(new Error("conn drop"), { code: "UND_ERR_SOCKET" })]),
    ];
    for (const err of transientCases) {
      assert.deepEqual(
        classifyTrialError(err),
        { kind: "transient", reason: "transient_stream" },
        `expected transient classification for: ${String(err)}`,
      );
      assert.equal(classifyModelTurnError(err), null);
    }

    // Cyclic cause chain must not hang
    const cyclic = new Error("Model turn failed: HostStreamFailed") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    assert.deepEqual(classifyTrialError(cyclic), {
      kind: "transient",
      reason: "transient_stream",
    });

    // Hard auth errors (401/403)
    const authCases: unknown[] = [
      new ThermiteError("UNAUTHORIZED", "bad token"),
      new Error("Model turn failed: Provider HTTP 401: invalid_api_key"),
      new Error("Model turn failed: Provider HTTP 403: permission_error"),
      new Error("Model turn failed: HostStreamFailed: HTTP 401 unauthorized"),
      Object.assign(new Error("denied"), { status: 403 }),
    ];
    for (const err of authCases) {
      assert.deepEqual(classifyTrialError(err), {
        kind: "hard",
        reason: "provider_auth",
        tag: "provider_auth",
      });
      assert.deepEqual(classifyModelTurnError(err), {
        reason: "provider_auth",
        tag: "provider_auth",
      });
    }

    // Hard model errors (404 / invalid model / effort)
    const modelCases: unknown[] = [
      new Error("Model turn failed: Provider HTTP 404: model_not_found: gpt-99"),
      new ThermiteError(
        "INTERNAL",
        "Model turn failed: Provider HTTP 404: model_not_found: gpt-99",
      ),
      new Error("LIBFX_MODEL_UNSUPPORTED_EFFORT: bad effort"),
      new Error("Model turn failed: Provider HTTP 400: Unsupported reasoning parameter for model"),
    ];
    for (const err of modelCases) {
      assert.deepEqual(classifyTrialError(err), {
        kind: "hard",
        reason: "model_not_found",
        tag: "model",
      });
      assert.deepEqual(classifyModelTurnError(err), {
        reason: "model_not_found",
        tag: "model",
      });
    }

    // Hard bad request errors (400 / 422)
    const badReqCases: unknown[] = [
      new Error("Model turn failed: Provider HTTP 400: invalid_request_error: messages is empty"),
      new ThermiteError(
        "INTERNAL",
        "Model turn failed: Provider HTTP 400: invalid_request_error: unsupported parameter",
      ),
      new Error("Model turn failed: Provider refused request (HTTP 400)"),
      new Error("Model turn failed: Provider HTTP 422: unprocessable entity"),
      Object.assign(new Error("bad payload"), { status: 400 }),
    ];
    for (const err of badReqCases) {
      assert.deepEqual(classifyTrialError(err), {
        kind: "hard",
        reason: "bad_request",
        tag: "model",
      });
      assert.deepEqual(classifyModelTurnError(err), {
        reason: "bad_request",
        tag: "model",
      });
    }

    // Non-transient, non-hard errors
    for (const err of [
      new Error("Model turn failed: boom"),
      new ThermiteError("INTERNAL", "Model turn failed: boom"),
      new Error("Unexpected harness failure"),
      new Error("HostStreamFailed: ERR_INVALID_URL: Invalid URL"),
    ]) {
      assert.deepEqual(classifyTrialError(err), { kind: "other", reason: "unknown" });
      assert.equal(classifyModelTurnError(err), null);
    }
  });

  test("2. computeBackoffDelayMs exponential progression, jitter bounds, and sleepWithAbort cancellation", async () => {
    // Default progression without jitter: 10s -> 30s -> 90s -> 90s
    assert.equal(DEFAULT_TRANSIENT_RETRY_CONFIG.baseDelayMs, 10_000);
    assert.equal(DEFAULT_TRANSIENT_RETRY_CONFIG.backoffFactor, 3);
    assert.equal(DEFAULT_TRANSIENT_RETRY_CONFIG.maxDelayMs, 90_000);
    assert.equal(computeBackoffDelayMs(0, { jitterFraction: 0 }), 10_000);
    assert.equal(computeBackoffDelayMs(1, { jitterFraction: 0 }), 30_000);
    assert.equal(computeBackoffDelayMs(2, { jitterFraction: 0 }), 90_000);
    assert.equal(computeBackoffDelayMs(3, { jitterFraction: 0 }), 90_000);

    // Symmetric ±20% jitter clamped to maxDelayMs
    assert.equal(computeBackoffDelayMs(0, { random: () => 0 }), 8_000);
    assert.equal(computeBackoffDelayMs(0, { random: () => 0.5 }), 10_000);
    assert.equal(computeBackoffDelayMs(0, { random: () => 1 }), 12_000);
    assert.equal(computeBackoffDelayMs(1, { random: () => 0 }), 24_000);
    assert.equal(computeBackoffDelayMs(1, { random: () => 1 }), 36_000);
    assert.equal(computeBackoffDelayMs(2, { random: () => 0 }), 72_000);
    assert.equal(computeBackoffDelayMs(2, { random: () => 1 }), 90_000);

    // sleepWithAbort completes normally
    assert.equal(await sleepWithAbort(10), true);

    // sleepWithAbort returns false immediately when pre-aborted
    const preAc = new AbortController();
    preAc.abort("paused");
    const tPre = Date.now();
    assert.equal(await sleepWithAbort(60_000, preAc.signal), false);
    assert.ok(Date.now() - tPre < 200);

    // sleepWithAbort cancels immediately when aborted mid-wait
    const midAc = new AbortController();
    const tMid = Date.now();
    setTimeout(() => midAc.abort("stop"), 20);
    assert.equal(await sleepWithAbort(60_000, midAc.signal), false);
    assert.ok(Date.now() - tMid < 500, "abort must wake backoff immediately");
  });

  test("3. resolveWorkerFallbackSpec & createTrialRecoveryTracker handle failover, config reset, and mixed errors", () => {
    // Cross-provider fallback does not inherit primary providerId
    const cfgCross = baseRunConfig({
      default: { providerId: "prov-a", modelId: "primary-1", effort: "high" },
      fallback: { providerId: "prov-b", modelId: "backup-1" },
    });
    assert.deepEqual(resolveWorkerFallbackSpec(cfgCross, "lane-1"), {
      providerId: "prov-b",
      modelId: "backup-1",
      effort: "high",
    });

    // Same-provider fallback inherits providerId
    const cfgSame = baseRunConfig({
      default: { providerId: "prov-a", modelId: "primary-1" },
      fallback: { modelId: "backup-2" },
    });
    assert.deepEqual(resolveWorkerFallbackSpec(cfgSame, "lane-1"), {
      providerId: "prov-a",
      modelId: "backup-2",
    });

    // Identical fallback returns null
    const cfgDup = baseRunConfig({
      default: { providerId: "prov-a", modelId: "primary-1" },
      fallback: { providerId: "prov-a", modelId: "primary-1" },
    });
    assert.equal(resolveWorkerFallbackSpec(cfgDup, "lane-1"), null);

    // Tracker progression: 2 backoffs -> failover -> 2 backoffs on fallback -> pause
    const tracker = createTrialRecoveryTracker({
      maxTransientErrors: 3,
      baseDelayMs: 100,
      backoffFactor: 3,
      maxDelayMs: 900,
      jitterFraction: 0,
    });
    const hsf = new Error("Model turn failed: HostStreamFailed");
    assert.equal(tracker.activeSpecOverride(cfgCross, "lane-1"), undefined);

    const d1 = tracker.onError({ err: hsf, config: cfgCross, laneId: "lane-1" });
    assert.deepEqual(d1, {
      action: "backoff",
      delayMs: 100,
      streak: 1,
      maxErrors: 3,
      usingFallback: false,
    });
    const d2 = tracker.onError({ err: hsf, config: cfgCross, laneId: "lane-1" });
    assert.deepEqual(d2, {
      action: "backoff",
      delayMs: 300,
      streak: 2,
      maxErrors: 3,
      usingFallback: false,
    });
    const d3 = tracker.onError({ err: hsf, config: cfgCross, laneId: "lane-1" });
    assert.equal(d3.action, "failover");
    assert.deepEqual(d3.fallbackSpec, {
      providerId: "prov-b",
      modelId: "backup-1",
      effort: "high",
    });
    assert.deepEqual(tracker.activeSpecOverride(cfgCross, "lane-1"), {
      providerId: "prov-b",
      modelId: "backup-1",
      effort: "high",
    });

    // Updating primary model resets failover lock
    const cfgUpdated = baseRunConfig({
      default: { providerId: "prov-c", modelId: "new-primary" },
      fallback: { providerId: "prov-b", modelId: "backup-1" },
    });
    assert.equal(tracker.activeSpecOverride(cfgUpdated, "lane-1"), undefined);
    assert.equal(tracker.isUsingFallback(), false);

    // Alternating transient + non-transient errors trip the pause breaker when pauseOnExhausted is opted in
    const mixTracker = createTrialRecoveryTracker({
      maxTransientErrors: 3,
      maxTrialErrors: 2,
      pauseOnExhausted: true,
      baseDelayMs: 10,
      jitterFraction: 0,
    });
    const noFb = baseRunConfig({ default: { providerId: "prov-a", modelId: "primary-1" } });
    assert.equal(mixTracker.onError({ err: hsf, config: noFb }).action, "backoff");
    assert.equal(
      mixTracker.onError({ err: new Error("Unexpected harness failure"), config: noFb }).action,
      "retry_now",
    );
    assert.equal(mixTracker.onError({ err: hsf, config: noFb }).action, "backoff");
    const tripped = mixTracker.onError({
      err: new Error("Unexpected harness failure"),
      config: noFb,
    });
    assert.equal(tripped.action, "pause");
  });

  test("4. Runtime retries transient stream drops with exponential backoff and succeeds without pausing", async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const harness = makeHarness(async function* (spec, _sig, idx) {
      calls += 1;
      if (calls === 1) {
        yield {
          type: "turn_end",
          stopReason: "error",
          error: "HostStreamFailed: fetch failed (UND_ERR_SOCKET: other side closed)",
        };
        return;
      }
      if (calls === 2) {
        yield {
          type: "turn_end",
          stopReason: "error",
          error: "read ECONNRESET",
        };
        return;
      }
      await writeKernelEdit(spec, `recovered-${idx}`);
      yield { type: "text_delta", delta: "Recovered after transient stream errors." };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        maxTransientErrors: 4,
        baseDelayMs: 25,
        backoffFactor: 3,
        maxDelayMs: 250,
        jitterFraction: 0,
        sleep: async (ms, sig) => {
          recordedSleeps.push(ms);
          return sleepWithAbort(ms, sig);
        },
      },
    });
    try {
      const prov = await env.store.connectProvider({
        kind: "local-openai",
        name: "Local Model",
        baseUrl: "http://127.0.0.1:18452/v1",
        config: { defaultModel: "inkling-2-mini" },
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
          models: { default: { providerId: prov.id, modelId: "inkling-2-mini" } },
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.equal(calls, 3, "should succeed on 3rd attempt after 2 transient failures");
      assert.deepEqual(recordedSleeps, [25, 75], "must apply exponential backoff between retries");

      const trialErrs = env.bus.liveMessages
        .filter(
          (m) =>
            m.subject === `t.run.${runId}.live.control` &&
            (m.data as { type?: string })?.type === "control.trial_error",
        )
        .map((m) => m.data as { transient?: boolean; retryInMs?: number; streak?: number });
      assert.equal(trialErrs.length, 2);
      assert.equal(trialErrs[0]?.transient, true);
      assert.equal(trialErrs[0]?.retryInMs, 25);
      assert.equal(trialErrs[1]?.transient, true);
      assert.equal(trialErrs[1]?.retryInMs, 75);

      const { attempts } = await env.rt.server.door.execute("attempts.list", { runId }, env.auth);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.status, "promoted");
    } finally {
      await env.cleanup();
    }
  });

  test("5. Pausing or closing a run immediately cancels an active transient backoff sleep", async () => {
    const backoffEntered = deferred();
    let backoffAborted = false;
    let calls = 0;

    const harness = makeHarness(async function* () {
      calls += 1;
      yield { type: "turn_end", stopReason: "error", error: "HostStreamFailed" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        maxTransientErrors: 4,
        baseDelayMs: 60_000,
        backoffFactor: 3,
        maxDelayMs: 180_000,
        jitterFraction: 0,
        sleep: async (ms, sig) => {
          backoffEntered.resolve();
          const done = await sleepWithAbort(ms, sig);
          backoffAborted = !done;
          return done;
        },
      },
    });
    try {
      const prov = await env.store.connectProvider({
        kind: "local-openai",
        name: "Local Model",
        baseUrl: "http://127.0.0.1:18452/v1",
        config: { defaultModel: "inkling-2-mini" },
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
          models: { default: { providerId: prov.id, modelId: "inkling-2-mini" } },
        },
        env.auth,
      );

      await backoffEntered.promise;
      const t0 = Date.now();
      await env.rt.server.door.execute(
        "runs.pause",
        { runId, reason: "operator_paused" },
        env.auth,
      );
      await waitFor(() => !env.rt.activeRunIds().includes(runId));
      const elapsed = Date.now() - t0;

      assert.equal(backoffAborted, true, "pause must abort in-flight backoff sleep");
      assert.ok(elapsed < 1_000, `pause should wake backoff immediately (took ${elapsed}ms)`);
      assert.equal(calls, 1, "must not launch another attempt after pause during backoff");

      // Resume to re-enter backoff, then verify runtime close() also aborts immediately
      backoffAborted = false;
      const closeBackoffEntered = deferred();
      // Start a fresh run in a second env to verify rt.close() cancels backoff cleanly
      const env2 = await bootRecoveryEnv({
        harness: makeHarness(async function* () {
          yield { type: "turn_end", stopReason: "error", error: "HostStreamFailed" };
        }),
        maxAttemptsPerRun: 1,
        transientRetry: {
          maxTransientErrors: 4,
          baseDelayMs: 60_000,
          jitterFraction: 0,
          sleep: async (ms, sig) => {
            closeBackoffEntered.resolve();
            const done = await sleepWithAbort(ms, sig);
            backoffAborted = !done;
            return done;
          },
        },
      });
      try {
        const prov2 = await env2.store.connectProvider({
          kind: "local-openai",
          name: "Local Model 2",
          baseUrl: "http://127.0.0.1:18452/v1",
          config: { defaultModel: "inkling-2-mini" },
        });
        const cmp2 = await env2.rt.server.door.execute(
          "campaigns.create",
          { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
          env2.auth,
        );
        await env2.rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp2.campaignId,
            models: { default: { providerId: prov2.id, modelId: "inkling-2-mini" } },
          },
          env2.auth,
        );
        await closeBackoffEntered.promise;
        const tClose = Date.now();
        await env2.rt.close();
        const closeElapsed = Date.now() - tClose;
        assert.equal(backoffAborted, true, "rt.close() must abort in-flight backoff sleep");
        assert.ok(
          closeElapsed < 1_000,
          `rt.close() should cancel backoff immediately (took ${closeElapsed}ms)`,
        );
      } finally {
        await env2.cleanup();
      }
    } finally {
      await env.cleanup();
    }
  });

  test("6. Persistent transient errors automatically fail over to configured fallback model and complete run", async () => {
    const seenModels: Array<{ providerId: string; modelId: string }> = [];
    const recordedSleeps: number[] = [];

    const harness = makeHarness(async function* (spec, _sig, idx) {
      seenModels.push({ providerId: spec.provider.id, modelId: spec.model.id });
      if (spec.model.id === "inkling-primary") {
        yield { type: "turn_end", stopReason: "error", error: "HostStreamFailed" };
        return;
      }
      await writeKernelEdit(spec, `fallback-ok-${idx}`);
      yield { type: "text_delta", delta: "Completed on fallback model." };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        maxTransientErrors: 3,
        baseDelayMs: 15,
        backoffFactor: 3,
        maxDelayMs: 200,
        jitterFraction: 0,
        sleep: async (ms, sig) => {
          recordedSleeps.push(ms);
          return sleepWithAbort(ms, sig);
        },
      },
    });
    try {
      const provPrimary = await env.store.connectProvider({
        kind: "local-openai",
        name: "Local Primary",
        baseUrl: "http://127.0.0.1:18452/v1",
        config: { defaultModel: "inkling-primary" },
      });
      const provFallback = await env.store.connectProvider({
        kind: "openai",
        name: "Backup OpenAI",
        apiKey: "sk-oai-backup",
        config: { defaultModel: "gpt-5-mini" },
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
            default: { providerId: provPrimary.id, modelId: "inkling-primary" },
            fallback: { providerId: provFallback.id, modelId: "gpt-5-mini" },
          },
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.deepEqual(recordedSleeps, [15, 45]);
      assert.deepEqual(seenModels, [
        { providerId: provPrimary.id, modelId: "inkling-primary" },
        { providerId: provPrimary.id, modelId: "inkling-primary" },
        { providerId: provPrimary.id, modelId: "inkling-primary" },
        { providerId: provFallback.id, modelId: "gpt-5-mini" },
      ]);

      const fbEvent = env.bus.liveMessages.find(
        (m) =>
          m.subject === `t.run.${runId}.live.control` &&
          (m.data as { type?: string })?.type === "control.model_fallback",
      );
      assert.ok(fbEvent, "must publish control.model_fallback live event on failover");

      const { attempts } = await env.rt.server.door.execute("attempts.list", { runId }, env.auth);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.model?.providerId, provFallback.id);
      assert.equal(attempts[0]?.model?.modelId, "gpt-5-mini");
    } finally {
      await env.cleanup();
    }
  });

  test("7. Persistent transient errors past budget (primary + fallback) trip pause breaker with clear summary", async () => {
    const seenModels: string[] = [];
    const harness = makeHarness(async function* (spec) {
      seenModels.push(spec.model.id);
      yield {
        type: "turn_end",
        stopReason: "error",
        error: "HostStreamFailed: Provider HTTP 502 Bad Gateway",
      };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        maxTransientErrors: 2,
        pauseOnExhausted: true,
        baseDelayMs: 5,
        backoffFactor: 2,
        maxDelayMs: 20,
        jitterFraction: 0,
      },
    });
    try {
      const provA = await env.store.connectProvider({
        kind: "local-openai",
        name: "Primary Host",
        baseUrl: "http://127.0.0.1:18452/v1",
        config: { defaultModel: "model-a" },
      });
      const provB = await env.store.connectProvider({
        kind: "openai",
        name: "Backup Host",
        apiKey: "sk-backup",
        config: { defaultModel: "model-b" },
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
            default: { providerId: provA.id, modelId: "model-a" },
            fallback: { providerId: provB.id, modelId: "model-b" },
          },
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "paused");
      assert.deepEqual(seenModels, ["model-a", "model-a", "model-b", "model-b"]);

      const openNeed = Object.values(env.rt.server.record.getState().needs).find(
        (n) => n.runId === runId && n.status === "open",
      );
      assert.ok(openNeed, "exhausted transient errors must open an operator decision need");
      assert.match(openNeed.summary, /transient model\/stream errors/i);
      assert.match(openNeed.summary, /model-a/);
      assert.match(openNeed.summary, /model-b/);
      assert.match(openNeed.summary, /HostStreamFailed/);

      const blocked = env.bus.liveMessages.find(
        (m) =>
          m.subject === `t.run.${runId}.live.control` &&
          (m.data as { type?: string; reason?: string })?.type === "control.blocked" &&
          (m.data as { reason?: string })?.reason === "transient_model_error",
      );
      assert.ok(blocked, "must publish control.blocked with reason=transient_model_error");
    } finally {
      await env.cleanup();
    }
  });

  test("8. Hard errors (400 bad request, 401/403 auth, 404 invalid model) pause immediately without waiting on backoff", async () => {
    const hardErrorCases = [
      {
        error: "Provider HTTP 400: invalid_request_error: unsupported parameter",
        expectedReason: "bad_request",
      },
      {
        error: "Provider HTTP 403: permission_error: token lacks scope",
        expectedReason: "provider_auth",
      },
      {
        error: "Provider HTTP 404: model_not_found: bad-model",
        expectedReason: "model_not_found",
      },
    ];

    for (const tc of hardErrorCases) {
      let calls = 0;
      let slept = false;
      const harness = makeHarness(async function* () {
        calls += 1;
        yield { type: "turn_end", stopReason: "error", error: tc.error };
      });

      const env = await bootRecoveryEnv({
        harness,
        maxAttemptsPerRun: 1,
        transientRetry: {
          maxTransientErrors: 4,
          baseDelayMs: 60_000,
          backoffFactor: 3,
          maxDelayMs: 180_000,
          jitterFraction: 0,
          sleep: async (ms, sig) => {
            slept = true;
            return sleepWithAbort(ms, sig);
          },
        },
      });
      try {
        const prov = await env.store.connectProvider({
          kind: "openai",
          name: "OpenAI",
          apiKey: "sk-test-hard",
          config: { defaultModel: "gpt-5" },
        });
        const cmp = await env.rt.server.door.execute(
          "campaigns.create",
          { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
          env.auth,
        );
        const t0 = Date.now();
        const { runId } = await env.rt.server.door.execute(
          "runs.start",
          {
            campaignId: cmp.campaignId,
            models: { default: { providerId: prov.id, modelId: "gpt-5" } },
          },
          env.auth,
        );

        await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "paused");
        assert.equal(calls, 1, `hard error (${tc.expectedReason}) must pause on 1st failure`);
        assert.equal(slept, false, `hard error (${tc.expectedReason}) must never wait on backoff`);
        assert.ok(Date.now() - t0 < 5_000);
        assert.ok(
          env.bus.liveMessages.some(
            (m) =>
              m.subject === `t.run.${runId}.live.control` &&
              (m.data as { type?: string; reason?: string })?.type === "control.blocked" &&
              (m.data as { reason?: string })?.reason === tc.expectedReason,
          ),
          `must emit control.blocked with reason=${tc.expectedReason}`,
        );
      } finally {
        await env.cleanup();
      }
    }
  });

  test("9. apply_now model switch wakes a lane immediately out of a long transient backoff and rolls its session", async () => {
    const backoffEntered = deferred();
    const seenModels: string[] = [];
    const seenSessionIds: string[] = [];

    const harness = makeHarness(async function* (spec, _sig, idx) {
      seenModels.push(spec.model.id);
      seenSessionIds.push(spec.sessionId);
      if (spec.model.id === "flaky-model") {
        yield { type: "turn_end", stopReason: "error", error: "HostStreamFailed" };
        return;
      }
      await writeKernelEdit(spec, `switched-out-of-backoff-${idx}`);
      yield { type: "text_delta", delta: "Completed after apply_now wake." };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        maxTransientErrors: 4,
        baseDelayMs: 60_000,
        backoffFactor: 3,
        maxDelayMs: 180_000,
        jitterFraction: 0,
        sleep: async (ms, sig) => {
          backoffEntered.resolve();
          return sleepWithAbort(ms, sig);
        },
      },
    });
    try {
      const prov = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-wake",
        config: { defaultModel: "flaky-model" },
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
          models: { default: { providerId: prov.id, modelId: "flaky-model" } },
        },
        env.auth,
      );

      await backoffEntered.promise;
      const t0 = Date.now();
      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: { models: { default: { providerId: prov.id, modelId: "healthy-model" } } },
          applyMode: "apply_now",
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.ok(Date.now() - t0 < 5_000, "apply_now must wake backoff immediately");
      assert.deepEqual(seenModels, ["flaky-model", "healthy-model"]);
      assert.equal(seenSessionIds.length, 2);
      assert.notEqual(
        seenSessionIds[0],
        seenSessionIds[1],
        "apply_now switch waking backoff must roll lane session generation",
      );
      assert.match(seenSessionIds[0] ?? "", /-g0$/);
      assert.match(seenSessionIds[1] ?? "", /-g1$/);
    } finally {
      await env.cleanup();
    }
  });

  test("10. Multi-lane: sibling lane finishing a turn (onTurnDone) does not break apply_now wakeup of a sleeping lane", async () => {
    const lane1BackoffEntered = deferred();
    const lane2Release = deferred();
    const lane2Finished = deferred();
    const seenByModel: string[] = [];
    let lane1Slept = false;
    let lane1Woken = false;
    let firstTurnDone = false;

    const harness = makeHarness(async function* (spec, _sig, idx) {
      seenByModel.push(spec.model.id);
      if (spec.model.id === "flaky-model") {
        // First worker turn enters 60s backoff; second worker turn waits until lane-1 is sleeping,
        // then finishes cleanly (triggering onTurnDone) before apply_now is dispatched.
        if (!firstTurnDone) {
          firstTurnDone = true;
          yield { type: "turn_end", stopReason: "error", error: "HostStreamFailed" };
          return;
        }
        await lane2Release.promise;
        await writeKernelEdit(spec, `sibling-turn-${idx}`);
        yield { type: "text_delta", delta: "Sibling lane completed while lane-1 slept." };
        yield { type: "turn_end", stopReason: "end_turn" };
        lane2Finished.resolve();
        return;
      }
      await writeKernelEdit(spec, `post-wake-${idx}`);
      yield { type: "text_delta", delta: "Woken lane completed on healthy-model." };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 2,
      transientRetry: {
        maxTransientErrors: 4,
        baseDelayMs: 60_000,
        backoffFactor: 3,
        maxDelayMs: 180_000,
        jitterFraction: 0,
        sleep: async (ms, sig) => {
          lane1Slept = true;
          lane1BackoffEntered.resolve();
          const done = await sleepWithAbort(ms, sig);
          if (!done) lane1Woken = true;
          return done;
        },
      },
    });

    // Enroll a second runner so runCoordinator spawns 2 concurrent lanes (lane-1 & lane-2)
    const { token: tok2 } = await env.rt.server.door.execute(
      "machines.token_create",
      { label: "cpu-node-2", ttlSeconds: 300 },
      env.auth,
    );
    const { machineId: machineId2 } = await env.rt.server.door.execute(
      "machines.enroll",
      {
        token: tok2,
        publicKey: createUser().getPublicKey(),
        name: "cpu-node-2",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU 2", capabilities: ["cpu"] }],
      },
      env.auth,
    );
    await env.rt.server.record.dispatch({
      type: "machine.wall_checked",
      machineId: machineId2,
      passed: true,
      proofDigest: "c".repeat(64),
      detail: "verified",
    });

    const runner2Stop = new AbortController();
    const runner2Port = env.bus.createRunnerPort(machineId2);
    const runner2Loop = (async () => {
      while (!runner2Stop.signal.aborted) {
        const pulled = await runner2Port.pullJob(20);
        if (!pulled) continue;
        const { job } = pulled;
        const role = job.env?.THERMITE_JOB_ROLE;
        const timeMs = role === "baseline" ? 10.0 : 2.0;
        await runner2Port.publishJobResult({
          jobId: job.jobId,
          runId: job.runId,
          machineId: machineId2,
          outcome: "ok",
          metrics: { primary: timeMs, extra: { time_ms: timeMs } },
          artifactsDigest: `sha256:art-${job.jobId}`,
          exitCode: 0,
        });
        await pulled.ack();
      }
    })();

    try {
      const prov = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-multi-lane",
        config: { defaultModel: "flaky-model" },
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
          models: { default: { providerId: prov.id, modelId: "flaky-model" } },
          resources: {
            machines: [{ machineId: env.machineId }, { machineId: machineId2 }],
          },
        },
        env.auth,
      );

      // 1. Wait until lane-1 is sleeping in its 60s backoff
      await lane1BackoffEntered.promise;
      // 2. Let sibling lane finish its turn (invoking onTurnDone(runId)) while lane-1 is still sleeping
      lane2Release.resolve();
      await lane2Finished.promise;
      // Wait for sibling attempt #1 to be recorded so onTurnDone has definitely completed
      await waitFor(
        () =>
          Object.values(env.rt.server.record.getState().attempts).filter((a) => a.runId === runId)
            .length >= 1,
      );
      // 3. Issue apply_now switch; lane-1 must STILL wake immediately out of its 60s backoff
      const t0 = Date.now();
      await env.rt.server.door.execute(
        "runs.update_config",
        {
          runId,
          patch: { models: { default: { providerId: prov.id, modelId: "healthy-model" } } },
          applyMode: "apply_now",
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.equal(lane1Slept, true);
      assert.equal(
        lane1Woken,
        true,
        "sleeping lane must still wake on apply_now after sibling onTurnDone",
      );
      assert.ok(Date.now() - t0 < 5_000, "multi-lane apply_now wakeup must not wait 60s");
      assert.ok(seenByModel.includes("healthy-model"));
    } finally {
      runner2Stop.abort();
      await runner2Loop.catch(() => {});
      await runner2Port.close();
      await env.cleanup();
    }
  });

  test("11. Default trial recovery never pauses on transient outages or unknown errors — backs off, cycles primary/fallback, and auto-recovers", () => {
    const cfgNoFb = baseRunConfig({ default: { providerId: "prov-a", modelId: "model-a" } });
    const cfgWithFb = baseRunConfig({
      default: { providerId: "prov-a", modelId: "model-a" },
      fallback: { providerId: "prov-b", modelId: "model-b" },
    });
    const hsf = new Error("HostStreamFailed: Provider HTTP 502 Bad Gateway");

    // 1. Without fallback: 10 consecutive HTTP 502s -> always backoff (capped), NEVER pause
    const tNoFb = createTrialRecoveryTracker({
      maxTransientErrors: 3,
      baseDelayMs: 100,
      backoffFactor: 3,
      maxDelayMs: 900,
      jitterFraction: 0,
    });
    for (let i = 1; i <= 10; i += 1) {
      const dec = tNoFb.onError({ err: hsf, config: cfgNoFb, laneId: "lane-1" });
      assert.equal(dec.action, "backoff", `attempt ${i} without fallback must backoff, not pause`);
      assert.ok(dec.delayMs <= 900, `backoff delay must stay capped at maxDelayMs`);
    }

    // 2. With fallback: fails over on error #3, retries fallback, then rotates back to primary with backoff (NEVER pause)
    const tFb = createTrialRecoveryTracker({
      maxTransientErrors: 2,
      baseDelayMs: 100,
      backoffFactor: 2,
      maxDelayMs: 400,
      jitterFraction: 0,
    });
    assert.equal(tFb.onError({ err: hsf, config: cfgWithFb, laneId: "lane-1" }).action, "backoff");
    assert.equal(tFb.onError({ err: hsf, config: cfgWithFb, laneId: "lane-1" }).action, "failover");
    assert.equal(tFb.isUsingFallback(), true);
    assert.equal(tFb.onError({ err: hsf, config: cfgWithFb, laneId: "lane-1" }).action, "backoff");
    const rotated = tFb.onError({ err: hsf, config: cfgWithFb, laneId: "lane-1" });
    assert.equal(
      rotated.action,
      "backoff",
      "exhausted fallback must rotate back to primary with backoff instead of pausing",
    );
    assert.equal(tFb.isUsingFallback(), false, "must rotate back to primary after fallback fails");

    // 3. Unknown non-hard errors: retries immediately then backs off — NEVER pauses by default
    const tOther = createTrialRecoveryTracker({
      maxTrialErrors: 2,
      baseDelayMs: 50,
      backoffFactor: 2,
      maxDelayMs: 200,
      jitterFraction: 0,
    });
    assert.equal(
      tOther.onError({ err: new Error("Unexpected transient glitch"), config: cfgNoFb }).action,
      "retry_now",
    );
    for (let i = 2; i <= 6; i += 1) {
      const dec = tOther.onError({
        err: new Error("Unexpected transient glitch"),
        config: cfgNoFb,
      });
      assert.equal(dec.action, "backoff", `unknown error #${i} must backoff instead of pausing`);
      assert.ok(dec.delayMs <= 200);
    }

    // 4. Hard errors (401 auth) STILL block immediately
    const hard = tNoFb.onError({
      err: new Error("Provider HTTP 401 unauthorized: token expired"),
      config: cfgNoFb,
    });
    assert.equal(hard.action, "block");
  });

  test("12. context_full turn rolls lane session generation with WIP handoff and does not trigger zero-action streak", async () => {
    const seenSessionIds: string[] = [];
    const seenPrompts: string[] = [];

    const harness = makeHarness(async function* (spec, _sig, idx, input) {
      seenSessionIds.push(spec.sessionId);
      seenPrompts.push(input);
      if (idx === 1) {
        // Turn 1 hits context capacity before executing any tools (0-action context overflow).
        yield {
          type: "turn_end",
          stopReason: "context_full",
          error: "ContextCapacityExceeded",
        };
        return;
      }
      await writeKernelEdit(spec, `rolled-session-${idx}`);
      yield { type: "text_delta", delta: "Submitted on rolled session." };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const env = await bootRecoveryEnv({
      harness,
      maxAttemptsPerRun: 1,
      transientRetry: {
        baseDelayMs: 60_000,
        maxDelayMs: 60_000,
        jitterFraction: 0,
      },
    });
    try {
      const prov = await env.store.connectProvider({
        kind: "openai",
        name: "OpenAI",
        apiKey: "sk-ctx-full",
        config: { defaultModel: "worker-model" },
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
          models: { default: { providerId: prov.id, modelId: "worker-model" } },
        },
        env.auth,
      );

      await waitFor(() => env.rt.server.record.getState().runs[runId]?.status === "completed");
      assert.equal(seenSessionIds.length, 2);
      assert.notEqual(
        seenSessionIds[0],
        seenSessionIds[1],
        "context_full must roll lane session generation instead of reusing the full session",
      );
      assert.match(seenSessionIds[0] ?? "", /-g0$/);
      assert.match(seenSessionIds[1] ?? "", /-g1$/);
      assert.ok(
        seenPrompts[1]?.includes("WIP Handoff (session rolled after context_full"),
        `expected WIP Handoff header in turn 2 prompt, got:\n${seenPrompts[1]}`,
      );
      assert.equal(
        seenPrompts[1]?.includes("Action Required (zero-action turn"),
        false,
        "context_full rollover must not accuse the rolled session of a zero-action refusal",
      );
    } finally {
      await env.cleanup();
    }
  });
});
