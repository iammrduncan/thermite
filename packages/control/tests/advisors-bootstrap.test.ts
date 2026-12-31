import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import type * as M from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createLibfxHarnessPlugin, createPgHarnessPersistence } from "@thermite/harness-libfx";
import {
  createMatmulSampleBareRepo,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  manifestToRunConfig,
  needsTeacherBootstrap,
  parseCampaignYaml,
  validateManifestModelWarnings,
} from "../src/campaigns/index.ts";
import { createAdvisorRunner, preserveOmittedDirectives } from "../src/engine/advisors.ts";
import { BootstrapLogBuffer, runTeacherBootstrap } from "../src/engine/bootstrap.ts";
import {
  createStatisticalJudgePlugin,
  evaluateGuards,
  registerDefaultJudge,
} from "../src/engine/judge.ts";
import {
  createCampaignEngine,
  type HarnessModelConfig,
  type ModelResolveRequest,
} from "../src/engine/scheduler.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { bootControlRuntime } from "../src/runtime.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const OWNER = { principalId: "owner-test", principalKind: "owner_session" as const };

function makeModelConfig(modelId: string, providerId = "prov-openai"): HarnessModelConfig {
  return {
    model: { id: modelId },
    provider: {
      id: providerId,
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-harness",
    name: "scripted-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: true,
      compactionControl: "native_only",
    },
    supportsAuth: () => true,
    async openSession(spec): Promise<HarnessSession> {
      return {
        sessionId: spec.sessionId,
        runTurn(input) {
          return handler(spec, input);
        },
        async steer() {
          return { id: "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

function usageEvent(modelId: string, tokensIn = 100, tokensOut = 40): HarnessEvent {
  return {
    type: "model_usage",
    usage: {
      at: new Date().toISOString(),
      calls: 1,
      tokensIn,
      cachedIn: 0,
      cacheWriteIn: 0,
      tokensOut,
      reasoning: 12,
      firstTokenMs: 10,
      callMs: 50,
      purpose: "agent",
      modelId,
      costUsd: 0.002,
    },
  };
}

describe("Wave 1A: YAML extensions, multi-advisor runner, judge guards & Teacher bootstrap", () => {
  test("yaml: parses models.advisors, merged_by, combiner: false, resources.machines, metrics/guards/knowledge & bootstrap detection", () => {
    const richYaml = `name: multi-adv-demo
mode: hill_climb
repo: https://github.com/org/demo.git
device: cuda
objective: Speed up kernel throughput without raising VRAM usage
secondary_metrics:
  - { metric: gflops, direction: max, unit: "GFLOP/s", label: Throughput }
  - bandwidth_gbps
tertiary_metrics:
  - { metric: compile_ms, direction: min, unit: ms }
guard_metrics:
  - { metric: memory_mb, op: "<=", value: 4096, label: "Peak VRAM" }
  - { metric: max_err, op: "<", value: 0.0001 }
resources:
  machines:
    - { machine_id: mach-a, cpu_cores: 8, memory_mb: 16384, gpu_count: 1, gpu_memory_mb: 12288, device_ids: [cuda-0] }
    - { machine_id: mach-b, cpu_cores: 4, gpu_count: 1, device_ids: [cuda-1] }
models:
  default: { provider_kind: openai, model_id: gpt-4o }
  advisors:
    teachers:
      - { provider_kind: anthropic, model_id: claude-sonnet-4 }
      - { provider_id: prv_local_123, model_id: o3-mini }
    merged_by: { provider_kind: google, model_id: gemini-2.5-pro }
    auditor: { provider_id: prv_audit_999, model_id: claude-opus-4 }
    strategist: gpt-4.1
    reviewer: { provider_kind: openai, model_id: gpt-4.1-mini }
kb:
  readable_collections: [col-shared-1, col-shared-2]
  own_run_only: false
  briefing: "Avoid unaligned shared-memory loads on Ampere GPUs."
`;

    const parsed = parseCampaignYaml(richYaml, { strict: true });
    assert.equal(parsed.valid, true, `unexpected errors: ${parsed.errors.join("; ")}`);
    assert.ok(parsed.manifest);
    const m = parsed.manifest;

    // Objective-only hillclimb without run triggers bootstrap and passes strict YAML check
    assert.equal(needsTeacherBootstrap(m), true);
    assert.equal(m.scoreExplicit, undefined);
    assert.equal(m.objective, "Speed up kernel throughput without raising VRAM usage");

    // Metrics & guards
    assert.deepEqual(m.secondaryMetrics, [
      { metric: "gflops", direction: "max", unit: "GFLOP/s", label: "Throughput" },
      { metric: "bandwidth_gbps" },
    ]);
    assert.deepEqual(m.tertiaryMetrics, [{ metric: "compile_ms", direction: "min", unit: "ms" }]);
    assert.deepEqual(m.guards, [
      { metric: "memory_mb", op: "<=", value: 4096, label: "Peak VRAM" },
      { metric: "max_err", op: "<", value: 0.0001 },
    ]);

    // Advisor models & merged_by alias (legacy strategist key stripped cleanly)
    assert.equal(m.models?.advisors?.teachers?.length, 2);
    assert.deepEqual(m.models?.advisors?.combiner, {
      providerKind: "google",
      modelId: "gemini-2.5-pro",
    });
    assert.equal(Object.hasOwn(m.models?.advisors ?? {}, "strategist"), false);
    assert.deepEqual(m.models?.advisors?.reviewer, {
      providerKind: "openai",
      modelId: "gpt-4.1-mini",
    });

    // Model warnings walk models.advisors.*
    const warnings = validateManifestModelWarnings(m);
    assert.ok(
      warnings.some(
        (w) => w.includes("models.advisors.teachers[1]") && w.includes("prv_local_123"),
      ),
    );
    assert.ok(
      warnings.some((w) => w.includes("models.advisors.auditor") && w.includes("prv_audit_999")),
    );

    // Resources machines & knowledge carried into RunConfig
    const cfg = manifestToRunConfig(m);
    assert.equal(cfg.resources?.machines?.length, 2);
    assert.deepEqual(cfg.resources?.machines?.[0], {
      machineId: "mach-a",
      cpuCores: 8,
      memoryMb: 16384,
      gpuCount: 1,
      gpuMemoryMb: 12288,
      deviceIds: ["cuda-0"],
    });
    assert.equal(cfg.models?.advisors?.teachers?.length, 2);
    assert.deepEqual(cfg.kb, {
      readableCollections: ["col-shared-1", "col-shared-2"],
      ownRunOnly: false,
      briefing: [
        {
          title: "Campaign briefing",
          content: "Avoid unaligned shared-memory loads on Ampere GPUs.",
        },
      ],
    });

    // Singular teacher alias & combiner: false
    const disabledComb = parseCampaignYaml(
      `name: single-t
mode: hill_climb
run: ./bench
models:
  advisors:
    teacher: { provider_kind: openai, model_id: gpt-4o }
    combiner: false
`,
      { strict: true },
    );
    assert.equal(disabledComb.valid, true);
    assert.ok(disabledComb.manifest);
    assert.equal(needsTeacherBootstrap(disabledComb.manifest), false);
    assert.equal(disabledComb.manifest.models?.advisors?.teachers?.length, 1);
    assert.equal(disabledComb.manifest.models?.advisors?.combiner, undefined);
    assert.equal(disabledComb.manifest.models?.advisors?.combinerEnabled, false);

    // >5 teachers rejected; duplicate machineId rejected
    const tooMany = parseCampaignYaml(
      `name: bad-t
mode: hill_climb
run: ./bench
models:
  advisors:
    teachers: [m1, m2, m3, m4, m5, m6]
`,
      { strict: true },
    );
    assert.equal(tooMany.valid, false);

    const dupMach = parseCampaignYaml(
      `name: bad-m
mode: hill_climb
run: ./bench
resources:
  machines:
    - { machine_id: m1, cpu_cores: 2 }
    - { machine_id: m1, cpu_cores: 4 }
`,
      { strict: true },
    );
    assert.equal(dupMach.valid, false);
  });

  test("advisors: single-advisor resolution, multi-teacher fan-out, partial failure tolerance, combiner synthesis & anti-loss invariant", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const runId = "run-adv-1";
      const runConfig: M.RunConfig = {
        mode: "hill_climb",
        live: false,
        gitPolicy: { onChampion: "none" },
        models: {
          default: { providerKind: "openai", modelId: "gpt-4o" },
          advisors: {
            teachers: [
              { providerKind: "anthropic", modelId: "teacher-1-model" },
              { providerKind: "openai", modelId: "teacher-2-model" },
              { providerKind: "google", modelId: "teacher-3-model" },
            ],
            combiner: { providerKind: "anthropic", modelId: "combiner-model" },
            auditor: { providerKind: "openai", modelId: "auditor-override" },
          },
        },
      };
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-adv",
        mode: "hill_climb",
        config: runConfig,
      });

      const resolvedSpecs: ModelResolveRequest[] = [];
      const kbRolesSeen: string[] = [];
      const recordedAdvisors: string[] = [];

      const harness = makeScriptedHarness(async function* (spec, prompt) {
        const modelId = spec.model.id;
        // Verify KB brief & tool arrived
        assert.ok(spec.instructions.includes("KB-BRIEF-TOKEN"));
        assert.ok(spec.tools.some((t) => t.name === "kb_search_mock"));

        if (modelId === "auditor-override") {
          const tool = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(tool);
          assert.equal(
            (tool.inputSchema.properties as Record<string, unknown> | undefined)?.directives,
            undefined,
            "REQ-199 (B8): Auditor submit_advisor_output schema must omit directives",
          );
          await tool.execute(
            {
              finding: { kind: "clean", summary: "Verified no benchmark gaming.", severity: "low" },
              directives: [{ kind: "constraint", instruction: "Keep deterministic RNG seeds" }],
            },
            { signal: new AbortController().signal, callId: "c-aud" },
          );
          yield usageEvent(modelId, 120, 30);
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        if (modelId === "teacher-1-model") {
          const tool = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(tool);
          await tool.execute(
            {
              summary: "Teacher 1 recommends cache tiling",
              directives: [
                {
                  id: "t1-tile",
                  kind: "focus",
                  instruction: "Use 64x64 cache tiling in inner loop",
                },
              ],
            },
            { signal: new AbortController().signal, callId: "c-t1" },
          );
          yield usageEvent(modelId, 200, 50);
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        if (modelId === "teacher-2-model") {
          // Simulate partial teacher failure
          yield usageEvent(modelId, 40, 5);
          yield { type: "turn_end", stopReason: "error", error: "upstream rate limit" };
          return;
        }
        if (modelId === "teacher-3-model") {
          const tool = spec.tools.find((t) => t.name === "submit_advisor_output");
          assert.ok(tool);
          await tool.execute(
            {
              summary: "Teacher 3 recommends SIMD vectorization",
              directives: [
                {
                  id: "t3-simd",
                  kind: "focus",
                  instruction: "Vectorize accumulator with AVX2 SIMD intrinsics",
                },
                {
                  id: "t3-avoid",
                  kind: "avoid",
                  instruction: "Avoid dynamic heap allocations inside benchmark kernel",
                },
              ],
            },
            { signal: new AbortController().signal, callId: "c-t3" },
          );
          yield usageEvent(modelId, 180, 45);
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        if (modelId === "combiner-model") {
          // Combiner sees both succeeding teachers, merges t1-tile + t3-simd,
          // and INTENTIONALLY omits t3-avoid to test the 0.2.x anti-loss invariant!
          assert.ok(prompt.includes("t1-tile"));
          assert.ok(prompt.includes("t3-simd"));
          assert.ok(prompt.includes("t3-avoid"));
          const tool = spec.tools.find((t) => t.name === "submit_combined_directives");
          assert.ok(tool);
          await tool.execute(
            {
              summary: "Synthesized tiling and SIMD guidance",
              coveredIds: ["t1-tile", "t3-simd"],
              directives: [
                {
                  id: "comb-1",
                  kind: "focus",
                  instruction: "Combine 64x64 cache tiling with AVX2 SIMD vectorization",
                },
              ],
            },
            { signal: new AbortController().signal, callId: "c-comb" },
          );
          yield usageEvent(modelId, 260, 70);
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        throw new Error(`Unexpected model: ${modelId}`);
      });

      const runner = createAdvisorRunner({
        harness,
        resolveModel: async (req) => {
          resolvedSpecs.push(req);
          const modelId = req.specOverride?.modelId ?? "fallback-model";
          const providerId = req.specOverride?.providerKind ?? "openai";
          return {
            config: makeModelConfig(modelId, providerId),
            provenance: { providerId, providerKind: providerId, modelId, harness: harness.id },
          };
        },
        dispatch: (ev) => record.dispatch(ev),
        kbBriefForRole: (ctx) => {
          kbRolesSeen.push(ctx.role);
          return "KB-BRIEF-TOKEN: prior findings";
        },
        kbToolsForRole: () => [
          {
            name: "kb_search_mock",
            description: "mock kb search",
            inputSchema: { type: "object", properties: {} },
            idempotent: true,
            writes: false,
            execute: async () => [],
          },
        ],
        onRecordAdvisor: (entry) => {
          recordedAdvisors.push(entry.role);
        },
      });

      // 1. Single advisor (auditor) resolves override spec
      const audRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "auditor",
          targetId: "att-1",
          reason: "candidate_audit",
          deadlineAt: Date.now() + 60_000,
        },
        record.getState(),
      );
      assert.ok(audRes);
      assert.equal(audRes.finding?.kind, "clean");
      assert.equal(audRes.model?.modelId, "auditor-override");
      // REQ-199 (B8/Q6A): Auditor must never emit worker directives even if attempted in tool args.
      assert.equal(audRes.directives?.length ?? 0, 0);

      // 2. Multi-teacher round with 1 failed teacher + 2 succeeded + combiner + anti-loss invariant
      const tRes = await runner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          reason: "scheduled_round",
          deadlineAt: Date.now() + 60_000,
        },
        record.getState(),
      );
      assert.equal(tRes.teachers?.length, 3);
      assert.equal(tRes.teachers?.filter((t) => t.ok).length, 2);
      assert.equal(tRes.teachers?.[1]?.ok, false);
      assert.equal(tRes.combinerUsed, true);
      assert.equal(tRes.combinerModel?.modelId, "combiner-model");

      // Anti-loss invariant preserved the omitted t3-avoid directive!
      assert.equal(tRes.preservedDirectives?.length, 1);
      assert.equal(tRes.preservedDirectives?.[0]?.id, "t3-avoid");
      assert.equal(tRes.directives?.length, 2);
      assert.ok(tRes.directives?.some((d) => d.id === "comb-1"));
      assert.ok(tRes.directives?.some((d) => d.id === "t3-avoid"));

      // Usage recorded across auditor + all 3 teachers (including partial failed teacher) + combiner = 5 calls
      const runUsage = record.getState().runs[runId]?.usage;
      assert.ok(runUsage);
      assert.equal(runUsage.calls, 5);
      assert.equal(runUsage.inputTokens, 120 + 200 + 40 + 180 + 260);
      assert.ok(kbRolesSeen.includes("auditor"));
      assert.ok(kbRolesSeen.includes("teacher"));
      assert.ok(kbRolesSeen.includes("combiner"));
      assert.deepEqual(recordedAdvisors, ["auditor", "teacher"]);

      // 3. Pure anti-loss helper check: matching idea words are NOT duplicated
      const pure = preserveOmittedDirectives(
        [{ id: "c1", kind: "focus", instruction: "Use cache tiling for matmul" }],
        [
          { id: "t1", kind: "focus", instruction: "cache tiling use matmul!" },
          { id: "t2", kind: "avoid", instruction: "Do not unroll outer loop excessively" },
        ],
      );
      assert.equal(pure.preserved.length, 1);
      assert.equal(pure.preserved[0]?.id, "t2");
      assert.equal(pure.directives.length, 2);

      // 4. All teachers fail -> rejects cleanly
      const failHarness = makeScriptedHarness(async function* () {
        yield { type: "turn_end", stopReason: "error", error: "provider down" };
      });
      const failRunner = createAdvisorRunner({
        harness: failHarness,
        resolveModel: async (req) => ({
          config: makeModelConfig(req.specOverride?.modelId ?? "m"),
          provenance: { modelId: req.specOverride?.modelId ?? "m" },
        }),
        dispatch: (ev) => record.dispatch(ev),
      });
      await assert.rejects(
        () =>
          failRunner.runTeacherRound(
            {
              kind: "trigger_advisor",
              runId,
              role: "teacher",
              reason: "all_fail_test",
              deadlineAt: Date.now() + 60_000,
            },
            record.getState(),
          ),
        /All 3 teacher\(s\) failed/,
      );
    } finally {
      await sql.end();
    }
  });

  test("judge & scheduler: guard violations reject otherwise-improving candidates and attach secondary/tertiary metrics + engine KB hooks", async () => {
    // 1. Direct guard evaluation + judge plugin test
    const gCheck = evaluateGuards(
      [
        { metric: "memory_mb", op: "<=", value: 1024, label: "Peak RAM" },
        { metric: "accuracy", op: ">=", value: 0.99 },
      ],
      { memory_mb: 1500, accuracy: 0.995 },
    );
    assert.equal(gCheck.ok, false);
    assert.equal(gCheck.violations.length, 1);
    assert.ok(gCheck.violations[0]?.reason.includes("Peak RAM"));

    const judge = createStatisticalJudgePlugin({
      direction: "min",
      guards: [{ metric: "memory_mb", op: "<=", value: 1024, label: "Peak RAM" }],
      secondaryMetrics: [{ metric: "gflops", direction: "max" }],
      tertiaryMetrics: [{ metric: "compile_ms", direction: "min" }],
    });

    // Primary improved 2x (10 -> 5), but memory_mb=1500 violates guard <= 1024!
    const rejected = await judge.evaluate({
      runId: "r1",
      attemptId: "a1",
      mode: "hill_climb",
      baselineMetrics: { primary: 10, b_0: 10, b_1: 10.1, b_2: 9.9, b_3: 10 },
      candidateMetrics: {
        primary: 5,
        c_0: 5,
        c_1: 5.05,
        c_2: 4.95,
        c_3: 5,
        heldOutOk: 1,
        memory_mb: 1500,
        gflops: 88.4,
        compile_ms: 420,
      },
    });
    assert.equal(rejected.verdict.outcome, "regress");
    assert.equal(rejected.verdict.metrics?.extra?.guardsOk, 0);
    assert.equal(rejected.verdict.metrics?.extra?.gflops, 88.4);
    assert.equal(rejected.verdict.metrics?.extra?.compile_ms, 420);
    assert.ok(rejected.verdict.summary?.includes("Peak RAM"));

    // 2. End-to-end through createCampaignEngine (measureInterleaved -> judge -> hooks)
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-guard-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unexpected");
        },
      });
      await registerDefaultJudge(host, {
        aaBlocks: [
          { a1: [10.0, 10.02, 9.98, 10.01], a2: [10.01, 9.99, 10.0, 10.0] },
          { a1: [9.99, 10.01, 10.0, 10.02], a2: [10.0, 9.98, 10.01, 10.0] },
          { a1: [10.02, 9.99, 10.01, 9.98], a2: [10.0, 10.01, 9.99, 10.0] },
          { a1: [10.0, 10.01, 9.99, 10.0], a2: [9.99, 10.0, 10.01, 10.0] },
        ],
      });

      const reposDir = path.join(root, "repos");
      const wtDir = path.join(root, "wt");
      const scratchRoot = path.join(root, "scratch");
      const snapDir = path.join(root, "snap");
      await fs.mkdir(snapDir, { recursive: true });
      const repo = await createMatmulSampleBareRepo(reposDir);
      const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtDir });
      const wall = createWallToolsPlugin();

      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m-1",
        wallPlugin: wall.id,
        wallVersion: wall.version,
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", cpuCores: 8 }],
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-1",
        passed: true,
        proofDigest: "sha256:ok",
      });
      await record.dispatch({
        type: "run.created",
        runId: "run-g",
        campaignId: "cmp-g",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });

      const verdictsRecorded: Array<{ attemptId: string; promoted: boolean; outcome: string }> = [];
      let workerSawKbBrief = false;
      let workerSawKbTool = false;
      let candidateMemoryMb = 2048;

      const harness = makeScriptedHarness(async function* (spec, prompt) {
        workerSawKbBrief = spec.instructions.includes("WORKER-KB-BRIEF");
        workerSawKbTool = spec.tools.some((t) => t.name === "kb_read_mock");
        const wr = spec.tools.find((t) => t.name === "write_file");
        assert.ok(wr);
        await wr.execute(
          {
            path: "src/matmul.mjs",
            content: `// attempt ${spec.sessionId}\nexport const v = 1;\n`,
          },
          { signal: new AbortController().signal, callId: "w1" },
        );
        await submitWorkerTools(spec.tools, {
          summary: `attempt ${spec.sessionId}`,
          prompt,
          instructions: spec.instructions,
          callIdPrefix: `guard-${spec.sessionId}`,
        });
        yield usageEvent("worker-m", 60, 20);
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const engine = createCampaignEngine({
        record,
        pluginHost: host,
        harness,
        wall,
        worktrees,
        scratchRoot,
        modelConfig: makeModelConfig("worker-m"),
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        kbBriefForRole: (ctx) => (ctx.role === "worker" ? "WORKER-KB-BRIEF" : undefined),
        kbToolsForRole: () => [
          {
            name: "kb_read_mock",
            description: "mock kb read",
            inputSchema: { type: "object", properties: {} },
            idempotent: true,
            writes: false,
            execute: async () => ({}),
          },
        ],
        onRecordVerdict: (v) => {
          verdictsRecorded.push({
            attemptId: v.attemptId,
            promoted: v.promoted,
            outcome: v.verdict.outcome,
          });
        },
        runJob: async (_job, ctx) => ({
          outcome: "ok",
          metrics:
            ctx.role === "baseline"
              ? { primary: 10.0, extra: { memory_mb: 512, gflops: 20, compile_ms: 100 } }
              : {
                  primary: 4.5,
                  extra: { memory_mb: candidateMemoryMb, gflops: 44.5, compile_ms: 110 },
                },
        }),
      });

      const guards: readonly M.GuardMetric[] = [
        { metric: "memory_mb", op: "<=", value: 1024, label: "Max Memory" },
      ];
      const secondaryMetrics: readonly M.MetricSpec[] = [{ metric: "gflops", direction: "max" }];
      const tertiaryMetrics: readonly M.MetricSpec[] = [{ metric: "compile_ms", direction: "min" }];

      // Attempt 1 violates guard (memory_mb = 2048 > 1024) -> regress, not promoted
      const r1 = await engine.runHillClimbAttempt({
        runId: "run-g",
        laneId: "lane-1",
        attemptId: "att-guard-fail",
        repoId: repo.repoId,
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        snapshotDir: snapDir,
        blocks: 4,
        direction: "min",
        guards,
        secondaryMetrics,
        tertiaryMetrics,
        instructions: "Optimize matmul",
        prompt: "Try faster kernel",
      });
      assert.equal(workerSawKbBrief, true);
      assert.equal(workerSawKbTool, true);
      assert.equal(r1.promoted, false);
      assert.equal(r1.verdict?.outcome, "regress");
      assert.equal(r1.verdict?.metrics?.extra?.guardsOk, 0);
      assert.equal(r1.verdict?.metrics?.extra?.gflops, 44.5);
      assert.ok(r1.verdict?.summary?.includes("Max Memory"));

      // Attempt 2 satisfies guard (memory_mb = 768 <= 1024) -> improve & promoted
      candidateMemoryMb = 768;
      const r2 = await engine.runHillClimbAttempt({
        runId: "run-g",
        laneId: "lane-1",
        attemptId: "att-guard-pass",
        repoId: repo.repoId,
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        snapshotDir: snapDir,
        blocks: 4,
        direction: "min",
        guards,
        secondaryMetrics,
        tertiaryMetrics,
        instructions: "Optimize matmul",
        prompt: "Try memory-safe faster kernel",
      });
      assert.equal(r2.promoted, true);
      assert.equal(r2.verdict?.outcome, "improve");
      assert.equal(r2.verdict?.metrics?.extra?.guardsOk, 1);
      assert.equal(r2.verdict?.metrics?.extra?.gflops, 44.5);
      assert.equal(r2.verdict?.metrics?.extra?.compile_ms, 110);
      assert.deepEqual(verdictsRecorded, [
        { attemptId: "att-guard-fail", promoted: false, outcome: "regress" },
        { attemptId: "att-guard-pass", promoted: true, outcome: "improve" },
      ]);
    } finally {
      await sql.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("bootstrap: BootstrapLogBuffer coalescing + runTeacherBootstrap happy path, retry & failure path", async () => {
    // 1. Log buffer coalescing and clearing
    const buf = new BootstrapLogBuffer(50);
    buf.append("r-buf", { data: { type: "bootstrap.stage", stage: "mirroring" } });
    buf.append("r-buf", {
      subject: "t.run.r-buf.live.harness",
      data: { type: "reasoning_delta", delta: "Think " },
    });
    buf.append("r-buf", {
      subject: "t.run.r-buf.live.harness",
      data: { type: "reasoning_delta", delta: "more." },
    });
    buf.append("r-buf", {
      subject: "t.run.r-buf.live.harness",
      data: { type: "tool_start", name: "list_files" },
    });
    buf.append("r-buf", {
      subject: "t.run.r-buf.live.harness",
      data: { type: "text_delta", delta: "Hello " },
    });
    buf.append("r-buf", {
      subject: "t.run.r-buf.live.harness",
      data: { type: "text_delta", delta: "world" },
    });
    const snap = buf.getLog("r-buf");
    assert.equal(snap.runId, "r-buf");
    assert.equal(snap.entries.length, 4);
    assert.deepEqual(snap.entries[1]?.data, { type: "reasoning_delta", delta: "Think more." });
    assert.deepEqual(snap.entries[3]?.data, { type: "text_delta", delta: "Hello world" });
    buf.clear("r-buf");
    assert.equal(buf.getLog("r-buf").entries.length, 0);

    // 2. End-to-end Teacher bootstrap on real bare git repo
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-test-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const srcReposDir = path.join(root, "src-repos");
      const mirrorsDir = path.join(root, "mirrors");
      const worktreesDir = path.join(root, "worktrees");
      const scratchRoot = path.join(root, "scratch");
      const sampleRepo = await createMatmulSampleBareRepo(srcReposDir);
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const wall = createWallToolsPlugin();

      const objectiveYaml = `name: matmul-auto
mode: hill_climb
repo: ${sampleRepo.bareRepoPath}
device: cpu
objective: Minimize matrix multiplication latency in src/matmul.mjs while keeping peak RSS under 512 MB
resources:
  machines:
    - { machine_id: mach-1, cpu_cores: 4, memory_mb: 4096 }
models:
  default: { provider_kind: openai, model_id: gpt-4o }
  advisors:
    teachers:
      - { provider_kind: anthropic, model_id: teacher-boot-1 }
`;
      const origParsed = parseCampaignYaml(objectiveYaml, { strict: true });
      assert.equal(origParsed.valid, true);
      assert.ok(origParsed.manifest);
      const origManifest = origParsed.manifest;
      assert.equal(needsTeacherBootstrap(origManifest), true);

      const runId = "run-boot-1";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-boot",
        mode: "hill_climb",
        initialStatus: "bootstrapping",
        bootstrap: {
          status: "running",
          objective: origManifest.objective,
          repoUrl: sampleRepo.bareRepoPath,
          attempt: 1,
          startedAt: Date.now(),
          updatedAt: Date.now(),
        },
        config: manifestToRunConfig(origManifest),
      });

      const liveEvents: Array<{ channel?: string; data: Record<string, unknown> }> = [];
      const logBuffer = new BootstrapLogBuffer();
      const promptsSeen: string[] = [];
      let shouldSkipProposal = false;

      const harness = makeScriptedHarness(async function* (spec, prompt) {
        promptsSeen.push(prompt);
        // Must resolve Teacher 1 model!
        assert.equal(spec.model.id, "teacher-boot-1");
        // Must expose read-only tools ONLY (no write_file/edit_file/bash)
        const names = spec.tools.map((t) => t.name).sort();
        assert.deepEqual(names, ["list_files", "propose_campaign_config", "read_file"]);

        yield { type: "reasoning_delta", delta: "Inspecting " };
        yield { type: "reasoning_delta", delta: "repository structure..." };

        const ls = spec.tools.find((t) => t.name === "list_files");
        const rd = spec.tools.find((t) => t.name === "read_file");
        const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
        assert.ok(ls && rd && prop);

        yield { type: "tool_start", callId: "tc-1", name: "list_files" };
        const files = (await ls.execute(
          {},
          { signal: new AbortController().signal, callId: "tc-1" },
        )) as string[];
        assert.ok(files.includes("src/matmul.mjs"));
        yield { type: "tool_end", callId: "tc-1", name: "list_files", isError: false };

        yield { type: "tool_start", callId: "tc-2", name: "read_file" };
        const src = (await rd.execute(
          { path: "src/matmul.mjs" },
          { signal: new AbortController().signal, callId: "tc-2" },
        )) as string;
        assert.ok(src.includes("matmul"));
        yield { type: "tool_end", callId: "tc-2", name: "read_file", isError: false };

        if (!shouldSkipProposal) {
          yield { type: "tool_start", callId: "tc-3", name: "propose_campaign_config" };
          await prop.execute(
            {
              run: "node bench.mjs --size 64",
              check: "node check.mjs",
              score: { metric: "time_ms", direction: "min", min_effect: 0.03 },
              secondary_metrics: [{ metric: "gflops", direction: "max", unit: "GFLOP/s" }],
              tertiary_metrics: [{ metric: "alloc_kb", direction: "min", unit: "KB" }],
              guards: [{ metric: "rss_mb", op: "<=", value: 512, label: "Peak RSS" }],
              editable_paths: ["src/matmul.mjs"],
              summary: "Optimize src/matmul.mjs for time_ms with RSS <= 512 MB guard.",
              rationale: "src/matmul.mjs contains the naive triple loop matmul kernel.",
            },
            { signal: new AbortController().signal, callId: "tc-3" },
          );
          yield {
            type: "tool_end",
            callId: "tc-3",
            name: "propose_campaign_config",
            isError: false,
          };
        }

        yield { type: "text_delta", delta: "Proposal " };
        yield { type: "text_delta", delta: "submitted." };
        yield usageEvent("teacher-boot-1", 320, 110);
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const bootDeps = {
        record,
        harness,
        wall,
        worktrees,
        scratchRoot,
        logBuffer,
        getCampaignYaml: async () => ({ yaml: objectiveYaml, repoUrl: sampleRepo.bareRepoPath }),
        resolveModel: async (req: ModelResolveRequest) => {
          const modelId = req.specOverride?.modelId ?? "default";
          return {
            config: makeModelConfig(modelId, req.specOverride?.providerKind ?? "anthropic"),
            provenance: {
              providerId: req.specOverride?.providerKind ?? "anthropic",
              providerKind: req.specOverride?.providerKind ?? "anthropic",
              modelId,
              harness: harness.id,
            },
          };
        },
        publishLive: (_rid: string, data: Readonly<Record<string, unknown>>, channel?: string) => {
          liveEvents.push({ channel, data: { ...data } });
        },
      };

      // Happy path
      const res = await runTeacherBootstrap(bootDeps, runId);
      assert.equal(res.ok, true);
      if (!res.ok) throw new Error("expected ok");
      assert.equal(res.model.modelId, "teacher-boot-1");
      assert.equal(res.proposal.run, "node bench.mjs --size 64");
      assert.equal(res.proposal.check, "node check.mjs");
      assert.equal(res.proposal.metric, "time_ms");
      assert.equal(res.proposal.direction, "min");
      assert.deepEqual(res.proposal.inspectedFiles, ["src/matmul.mjs"]);
      assert.deepEqual(res.proposal.editablePaths, ["src/matmul.mjs"]);
      assert.equal(res.proposal.guards?.length, 1);

      // Generated YAML parses strictly and preserves user resources + advisors + objective
      const parsedOut = parseCampaignYaml(res.proposal.yaml, { strict: true });
      assert.equal(parsedOut.valid, true, parsedOut.errors.join("; "));
      assert.equal(parsedOut.manifest?.resources?.machines?.[0]?.machineId, "mach-1");
      assert.equal(parsedOut.manifest?.models?.advisors?.teachers?.[0]?.modelId, "teacher-boot-1");
      assert.equal(parsedOut.manifest?.objective, origParsed.manifest?.objective);

      // Run state transitioned to awaiting_confirmation + usage recorded
      const runAfter = record.getState().runs[runId];
      assert.equal(runAfter?.status, "awaiting_confirmation");
      assert.equal(runAfter?.bootstrap?.status, "proposed");
      assert.equal(runAfter?.usage?.calls, 1);
      assert.equal(runAfter?.usage?.inputTokens, 320);

      // Live events & coalesced BootstrapLogBuffer
      assert.ok(
        liveEvents.some((e) => e.data.type === "bootstrap.stage" && e.data.stage === "mirroring"),
      );
      assert.ok(
        liveEvents.some((e) => e.data.type === "bootstrap.stage" && e.data.stage === "inspecting"),
      );
      assert.ok(liveEvents.some((e) => e.data.type === "bootstrap.ready"));
      const buffered = logBuffer.getLog(runId);
      assert.ok(
        buffered.entries.some(
          (e) =>
            typeof e.data === "object" &&
            e.data !== null &&
            (e.data as { type?: string }).type === "reasoning_delta" &&
            (e.data as { delta?: string }).delta === "Inspecting repository structure...",
        ),
      );

      // Worktree directory was cleaned up
      const remainingWt = await fs.readdir(worktreesDir);
      assert.deepEqual(remainingWt, []);

      // Failure path via retry (Teacher omits propose_campaign_config)
      await record.dispatch({
        type: "run.bootstrap_retry",
        runId,
        feedback: "Use size 128 instead of 64",
        actor: OWNER,
      });
      shouldSkipProposal = true;
      const failRes = await runTeacherBootstrap(bootDeps, runId);
      assert.equal(failRes.ok, false);
      assert.ok(promptsSeen[1]?.includes("Use size 128 instead of 64"));
      assert.equal(record.getState().runs[runId]?.status, "awaiting_confirmation");
      assert.equal(record.getState().runs[runId]?.bootstrap?.status, "failed");
      assert.ok(
        record.getState().runs[runId]?.bootstrap?.error?.includes("propose_campaign_config"),
      );
      assert.ok(liveEvents.some((e) => e.data.type === "bootstrap.error"));
      assert.deepEqual(await fs.readdir(worktreesDir), []);
    } finally {
      await sql.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("Wave 2 E2E: objective-only campaign -> runtime bootstrap -> HTTP log -> confirm -> worker KB tools + verdict searchable without stale emptyScope", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w2-e2e-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ownerCtx = () => ({
      principalId: "owner:e2e",
      grant: createGrantFromProfile({
        id: "grant-owner-w2",
        label: "w2-e2e-owner",
        profile: "owner",
        grantedBy: "test",
      }),
      nowMs: Date.now(),
    });
    const waitFor = async (fn: () => boolean | Promise<boolean>, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    let workerSawBriefing = false;
    let workerSawKbTools = false;
    let workerWroteKb = false;
    const advisorSessions: Array<{ sessionId: string; hasKbWrite: boolean }> = [];

    const harness: HarnessPlugin = {
      id: "scripted-w2-e2e",
      name: "Scripted Wave 2 E2E Harness",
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
      async openSession(spec: HarnessSessionSpec): Promise<HarnessSession> {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            const ac = new AbortController();
            if (spec.sessionId.startsWith("boot-")) {
              yield { type: "reasoning_delta", delta: "Inspecting matmul " };
              yield { type: "reasoning_delta", delta: "repository..." };
              const lsTool = spec.tools.find((t) => t.name === "list_files");
              const readTool = spec.tools.find((t) => t.name === "read_file");
              const proposeTool = spec.tools.find((t) => t.name === "propose_campaign_config");
              assert.ok(lsTool && readTool && proposeTool);
              await lsTool.execute({ path: "." }, { signal: ac.signal, callId: "boot-ls" });
              await readTool.execute(
                { path: "src/matmul.mjs" },
                { signal: ac.signal, callId: "boot-read" },
              );
              await proposeTool.execute(
                {
                  run: "node bench.mjs --size 64",
                  check: "node check.mjs",
                  score: { metric: "time_s", direction: "min", minEffect: 0.03 },
                  secondaryMetrics: [{ metric: "mem_mb", direction: "min" }],
                  guards: [{ metric: "max_err", op: "<=", value: 1e-6, label: "Accuracy guard" }],
                  editablePaths: ["src/matmul.mjs"],
                  summary: "Benchmark matmul time_s with accuracy guard.",
                  rationale: "Found src/matmul.mjs and bench.mjs.",
                },
                { signal: ac.signal, callId: "boot-propose" },
              );
              yield usageEvent(spec.model.id, 210, 95);
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }

            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              advisorSessions.push({
                sessionId: spec.sessionId,
                hasKbWrite: spec.tools.some((t) => t.name === "kb_write"),
              });
              const submitTool = spec.tools.find((t) => t.name === "submit_advisor_output");
              if (submitTool) {
                await submitTool.execute(
                  {
                    finding: { kind: "clean", summary: "Verified loop reorder improvement." },
                    summary: "Verified clean promotion.",
                  },
                  { signal: ac.signal, callId: "adv-submit" },
                );
              }
              yield { type: "text_delta", delta: "Verified clean promotion." };
              yield usageEvent(spec.model.id, 80, 30);
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }

            // Worker trial session
            workerSawBriefing = spec.instructions.includes("Keep numerical error <= 1e-6.");
            const kbSearch = spec.tools.find((t) => t.name === "kb_search");
            const kbRead = spec.tools.find((t) => t.name === "kb_read");
            const kbWrite = spec.tools.find((t) => t.name === "kb_write");
            workerSawKbTools = Boolean(kbSearch && kbRead && kbWrite);
            assert.ok(kbWrite, "worker must receive kb_write tool");
            await kbWrite.execute(
              {
                kind: "note",
                title: "Loop reorder hypothesis",
                content: "Switch from i-j-k to i-k-j loop order to improve cache locality.",
              },
              { signal: ac.signal, callId: "worker-kb-write" },
            );
            workerWroteKb = true;
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool, "worker must receive write_file tool");
            await writeTool.execute(
              { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
              { signal: ac.signal, callId: "worker-write" },
            );
            await submitWorkerTools(spec.tools, {
              summary: "Applied i-k-j loop reordering.",
              prompt,
              instructions: spec.instructions,
              callIdPrefix: "w2e2e",
            });
            yield { type: "text_delta", delta: "Applied i-k-j loop reordering." };
            yield usageEvent(spec.model.id, 140, 60);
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

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      harness,
      hillClimbBlocks: 2,
      maxAttemptsPerRun: 1,
      trialPollMs: 25,
    });

    try {
      assert.ok(rt.server.providerStore, "providerStore must exist");
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      // Enroll an online wall-verified CPU runner and consume dispatched jobs via runnerPort
      const nk = createUser();
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "cpu-node-e2e", ttlSeconds: 300 },
        ownerCtx(),
      );
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          name: "cpu-node-e2e",
          publicKey: nk.getPublicKey(),
          wallPlugin: "wall-tools",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "CPU 8c",
              capabilities: ["cpu"],
              memoryBytes: 8 * 1024 ** 3,
            },
          ],
        },
        ownerCtx(),
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: enrolled.machineId,
        passed: true,
        proofDigest: "sha256:verified-w2-e2e",
        detail: "all probes blocked",
      });
      await rt.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", utilizationPct: 5, drained: true }],
        activeJobs: [],
      });

      const runnerPort = bus.createRunnerPort(enrolled.machineId);
      const runnerStop = new AbortController();
      const runnerLoop = (async () => {
        while (!runnerStop.signal.aborted) {
          const pulled = await runnerPort.pullJob(30);
          if (!pulled) continue;
          const { job } = pulled;
          if (job.kind === "self_test") {
            await pulled.ack();
            continue;
          }
          const role = job.env?.THERMITE_JOB_ROLE;
          const timeS = role === "baseline" ? 1.0 : 0.4;
          await runnerPort.publishJobResult({
            jobId: job.jobId,
            machineId: enrolled.machineId,
            runId: job.runId,
            outcome: "ok",
            exitCode: 0,
            metrics: {
              primary: timeS,
              extra: { time_s: timeS, max_err: 0, mem_mb: 32 },
            },
            artifactsDigest: `sha256:art-${job.jobId}`,
          });
          await pulled.ack();
        }
      })();

      try {
        const objYaml = [
          "name: matmul-cpu",
          "mode: hill_climb",
          "device: cpu",
          'objective: "Minimize matmul latency while keeping numerical error <= 1e-6"',
          "knowledge:",
          '  briefing_text: "Keep numerical error <= 1e-6."',
        ].join("\n");

        // 1. Dry-run recognizes Teacher bootstrap from objective
        const dry = await rt.server.door.execute(
          "campaigns.dry_run",
          { yaml: objYaml, machineIds: [enrolled.machineId] },
          ownerCtx(),
        );
        assert.equal(dry.valid, true, dry.errors?.join("; "));
        assert.ok(
          dry.planSummary.includes("Teacher bootstrap from objective"),
          `unexpected planSummary: ${dry.planSummary}`,
        );

        // 2. Create campaign -> auto-creates campaign KB collection
        const cmp = await rt.server.door.execute(
          "campaigns.create",
          { name: "matmul-cpu", yaml: objYaml },
          ownerCtx(),
        );
        assert.ok(cmp.collectionId, "campaigns.create must return auto-created collectionId");

        // Prime singleton KnowledgeStore empty-scope cache BEFORE run writes anything
        const initialKb = await rt.server.door.execute(
          "kb.search",
          { query: "", collectionIds: [cmp.collectionId], limit: 20 },
          ownerCtx(),
        );
        assert.equal(initialKb.hits.length, 0);

        // 3. Start run -> enters bootstrapping
        const started = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId },
          ownerCtx(),
        );
        assert.equal(started.status, "bootstrapping");

        // Wait for Teacher bootstrap to finish and enter awaiting_confirmation
        await waitFor(
          () => rt.server.record.getState().runs[started.runId]?.status === "awaiting_confirmation",
        );

        // 4. Verify GET /v1/runs/:runId/bootstrap/log returns coalesced buffered entries
        const logRes = await fetch(
          `${rt.url}/v1/runs/${encodeURIComponent(started.runId)}/bootstrap/log`,
        );
        assert.equal(logRes.status, 200);
        const logJson = (await logRes.json()) as {
          runId: string;
          entries: Array<{ data?: { type?: string; delta?: string } }>;
        };
        assert.equal(logJson.runId, started.runId);
        assert.ok(
          logJson.entries.some(
            (e) =>
              e.data?.type === "reasoning_delta" &&
              e.data.delta === "Inspecting matmul repository...",
          ),
          "bootstrap log must contain coalesced reasoning_delta",
        );
        assert.ok(
          logJson.entries.some((e) => e.data?.type === "bootstrap.ready"),
          "bootstrap log must contain bootstrap.ready",
        );

        // 5. Confirm bootstrap -> transitions to running & executes 1 hillclimb attempt
        const confirmed = await rt.server.door.execute(
          "runs.confirm_bootstrap",
          { runId: started.runId },
          ownerCtx(),
        );
        assert.equal(confirmed.status, "running");

        await waitFor(
          () => rt.server.record.getState().runs[started.runId]?.status === "completed",
          4_000,
        ).catch((err) => {
          const st = rt.server.record.getState();
          throw new Error(
            `${err instanceof Error ? err.message : String(err)} | run=${JSON.stringify(st.runs[started.runId])} | needs=${JSON.stringify(Object.values(st.needs))} | attempts=${JSON.stringify(Object.values(st.attempts))}`,
          );
        });

        assert.equal(workerSawBriefing, true, "worker must see YAML briefing_text");
        assert.equal(workerSawKbTools, true, "worker must receive kb_search/kb_read/kb_write");
        assert.equal(workerWroteKb, true, "worker must have written a KB note");
        for (const s of advisorSessions) {
          if (s.sessionId.includes("adv-auditor") || s.sessionId.includes("adv-reviewer")) {
            assert.equal(s.hasKbWrite, false, `${s.sessionId} must receive read-only KB tools`);
          }
        }

        // 6. Singleton KnowledgeStore must NOT return stale emptyScope after engine/worker writes;
        //    authoritative attempt outcomes are served live via virtual attempt-log/ (REQ-096).
        const afterKb = await rt.server.door.execute(
          "kb.search",
          { query: "", collectionIds: [cmp.collectionId], includeAttemptLog: true, limit: 20 },
          ownerCtx(),
        );
        const rawAfter = await rt.kb.search({
          query: "",
          scope: {
            collectionIds: [cmp.collectionId],
            ownRunOnly: false,
            includeTranscripts: false,
          },
          limit: 20,
        });
        assert.equal(rawAfter.emptyScope, false, "singleton KB must not return stale emptyScope");
        assert.ok(
          afterKb.hits.length >= 2,
          "Door kb.search must return both virtual attempt-log verdict and worker note",
        );
        assert.ok(
          afterKb.hits.some((h) => h.slot === "records" && h.kind === "verdict" && h.virtual),
          "campaign KB collection must expose live virtual attempt-log verdict",
        );
        assert.ok(
          afterKb.hits.some((h) => h.slot === "worker:lane-1" && h.kind === "note"),
          "campaign KB collection must contain worker note",
        );
        const verdictHit = afterKb.hits.find(
          (h) => h.slot === "records" && h.kind === "verdict" && h.virtual,
        );
        assert.ok(verdictHit);
        const fullItem = await rt.server.door.execute(
          "kb.item_get",
          { itemId: verdictHit.itemId },
          ownerCtx(),
        );
        assert.equal(fullItem.item.virtual, true);
        assert.match(fullItem.item.content, /Outcome:\*\*\s*promoted|Status:\*\*\s*promoted/i);
      } finally {
        runnerStop.abort();
        await runnerLoop;
      }
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("goal mode: objective-only YAML, dry-run, Teacher bootstrap generating goals[], and confirm_bootstrap validation", async () => {
    // 1. YAML parsing & needsTeacherBootstrap rules for goal mode
    const objGoalYaml = `name: fp16-goal
mode: goal
device: cpu
objective: Pass the correctness verifier and bring matmul latency <= 50 ms
`;
    const parsedObj = parseCampaignYaml(objGoalYaml, { strict: true });
    assert.equal(parsedObj.valid, true, `unexpected errors: ${parsedObj.errors.join("; ")}`);
    assert.ok(parsedObj.manifest);
    assert.equal(needsTeacherBootstrap(parsedObj.manifest), true);

    // Goal with explicit goals[] does not trigger bootstrap
    const explicitGoal = parseCampaignYaml(
      `name: fp16-explicit
mode: goal
device: cpu
objective: Pass tests
goals:
  - { id: tests, run: node check.mjs }
`,
      { strict: true },
    );
    assert.equal(explicitGoal.valid, true);
    assert.ok(explicitGoal.manifest);
    assert.equal(needsTeacherBootstrap(explicitGoal.manifest), false);

    // REQ-100: Goal with objective + run (but no goals) unconditionally triggers Teacher bootstrap
    const goalWithRunOnly = parseCampaignYaml(
      `name: goal-run-boot
mode: goal
device: cpu
objective: Pass tests
run: node check.mjs
`,
      { strict: true },
    );
    assert.equal(goalWithRunOnly.valid, true);
    assert.ok(goalWithRunOnly.manifest);
    assert.equal(needsTeacherBootstrap(goalWithRunOnly.manifest), true);

    // REQ-100: Goal with explicit Hill-Climb score fails strict validation
    const goalWithScore = parseCampaignYaml(
      `name: bad-goal-score
mode: goal
device: cpu
score: { metric: ms, direction: min }
goals:
  - { id: tests, run: node check.mjs }
`,
      { strict: true },
    );
    assert.equal(goalWithScore.valid, false);

    // Goal with neither objective nor goals fails strict validation
    const emptyGoal = parseCampaignYaml(
      `name: empty-goal
mode: goal
device: cpu
`,
      { strict: true },
    );
    assert.equal(emptyGoal.valid, false);

    // 2. Unit test: runTeacherBootstrap for goal mode produces structured goals[] and rejects empty goals
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-goal-boot-"));
    const sqlUnit = await createTestPgSql();
    try {
      await migrateControlDb(sqlUnit);
      const record = await createControlRecord({ sql: sqlUnit });
      const srcReposDir = path.join(root, "src-repos");
      const mirrorsDir = path.join(root, "mirrors");
      const worktreesDir = path.join(root, "worktrees");
      const scratchRoot = path.join(root, "scratch");
      const sampleRepo = await createMatmulSampleBareRepo(srcReposDir);
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const wall = createWallToolsPlugin();

      const goalBootYaml = `name: matmul-goal-auto
mode: goal
repo: ${sampleRepo.bareRepoPath}
device: cpu
objective: Ensure matmul passes check.mjs and reaches time_ms <= 50
`;
      const origGoal = parseCampaignYaml(goalBootYaml, { strict: true });
      assert.equal(origGoal.valid, true);
      assert.ok(origGoal.manifest);
      assert.equal(needsTeacherBootstrap(origGoal.manifest), true);

      const runId = "run-goal-unit-1";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-goal-unit",
        mode: "goal",
        initialStatus: "bootstrapping",
        bootstrap: {
          status: "running",
          objective: origGoal.manifest.objective,
          repoUrl: sampleRepo.bareRepoPath,
          attempt: 1,
          startedAt: Date.now(),
          updatedAt: Date.now(),
        },
        config: manifestToRunConfig(origGoal.manifest),
      });

      const harness = makeScriptedHarness(async function* (spec, prompt) {
        assert.ok(spec.instructions.includes("goal campaign"));
        assert.ok(prompt.includes("goals[]"));
        const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
        assert.ok(prop);
        const schema = prop.inputSchema as { required?: string[] };
        assert.ok(schema.required?.includes("goals"));

        // Verify empty goals[] is rejected by propose_campaign_config
        await assert.rejects(
          () =>
            prop.execute(
              { goals: [], rationale: "Missing goals" },
              { signal: new AbortController().signal, callId: "bad-g" },
            ),
          /non-empty "goals"/,
        );

        await prop.execute(
          {
            goals: [
              { id: "correctness", run: "node check.mjs" },
              {
                id: "latency",
                run: "node bench.mjs --size 64",
                metric: "time_ms",
                op: "<=",
                value: 50,
                review: true,
              },
            ],
            guards: [{ metric: "rss_mb", op: "<=", value: 512, label: "Peak RSS" }],
            editable_paths: ["src/matmul.mjs"],
            summary: "Verify correctness and bring matmul latency <= 50 ms",
            rationale: "Found check.mjs and bench.mjs in the sample repository.",
          },
          { signal: new AbortController().signal, callId: "ok-g" },
        );
        yield usageEvent("teacher-goal", 150, 60);
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const bootRes = await runTeacherBootstrap(
        {
          record,
          harness,
          wall,
          worktrees,
          scratchRoot,
          getCampaignYaml: async () => ({ yaml: goalBootYaml, repoUrl: sampleRepo.bareRepoPath }),
          resolveModel: async () => ({
            config: makeModelConfig("teacher-goal", "anthropic"),
            provenance: {
              providerId: "anthropic",
              providerKind: "anthropic",
              modelId: "teacher-goal",
              harness: harness.id,
            },
          }),
        },
        runId,
      );
      assert.equal(bootRes.ok, true);
      if (!bootRes.ok) throw new Error("expected goal bootstrap ok");
      assert.equal(bootRes.proposal.goals?.length, 2);
      assert.deepEqual(bootRes.proposal.goals?.[0], { id: "correctness", run: "node check.mjs" });
      assert.deepEqual(bootRes.proposal.goals?.[1], {
        id: "latency",
        run: "node bench.mjs --size 64",
        metric: "time_ms",
        op: "<=",
        value: 50,
        review: true,
      });
      const parsedOut = parseCampaignYaml(bootRes.proposal.yaml, { strict: true });
      assert.equal(parsedOut.valid, true, parsedOut.errors.join("; "));
      assert.ok(parsedOut.manifest);
      assert.equal(parsedOut.manifest.mode, "goal");
      assert.equal(parsedOut.manifest.goals?.length, 2);
      assert.equal(needsTeacherBootstrap(parsedOut.manifest), false);
      assert.equal(record.getState().runs[runId]?.status, "awaiting_confirmation");
    } finally {
      await sqlUnit.end();
      await fs.rm(root, { recursive: true, force: true });
    }

    // 3. E2E Door test: campaigns.dry_run -> runs.start -> bootstrap -> runs.confirm_bootstrap rejects empty goals & accepts valid goals
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-goal-e2e-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ownerCtx = () => ({
      principalId: "owner:goal-e2e",
      grant: createGrantFromProfile({
        id: "grant-owner-goal",
        label: "goal-e2e-owner",
        profile: "owner",
        grantedBy: "test",
      }),
      nowMs: Date.now(),
    });
    const waitFor = async (fn: () => boolean | Promise<boolean>, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    const e2eHarness = makeScriptedHarness(async function* (spec) {
      const ac = new AbortController();
      if (spec.sessionId.startsWith("boot-")) {
        const proposeTool = spec.tools.find((t) => t.name === "propose_campaign_config");
        assert.ok(proposeTool);
        await proposeTool.execute(
          {
            goals: [
              { id: "tests", run: "node check.mjs" },
              {
                id: "speed",
                run: "node bench.mjs --size 64",
                metric: "time_ms",
                op: "<=",
                value: 40,
              },
            ],
            editable_paths: ["src/matmul.mjs"],
            summary: "Check correctness and latency target <= 40 ms.",
            rationale: "Detected check.mjs and bench.mjs in workspace.",
          },
          { signal: ac.signal, callId: "boot-goal-propose" },
        );
        yield usageEvent(spec.model.id, 100, 40);
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      yield usageEvent(spec.model.id, 20, 10);
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      harness: e2eHarness,
      maxAttemptsPerRun: 1,
      trialPollMs: 25,
    });

    try {
      assert.ok(rt.server.providerStore);
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const nk = createUser();
      const { token } = await rt.server.door.execute(
        "machines.token_create",
        { label: "goal-cpu-node", ttlSeconds: 300 },
        ownerCtx(),
      );
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          name: "goal-cpu-node",
          publicKey: nk.getPublicKey(),
          wallPlugin: "wall-tools",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "CPU 4c",
              capabilities: ["cpu"],
              memoryBytes: 8 * 1024 ** 3,
            },
          ],
        },
        ownerCtx(),
      );
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: enrolled.machineId,
        passed: true,
        proofDigest: "sha256:verified-goal-e2e",
        detail: "ok",
      });

      const e2eGoalYaml = `name: matmul-cpu-goal
mode: goal
device: cpu
objective: Pass the correctness verifier and bring matmul latency <= 50 ms
`;
      const dry = await rt.server.door.execute(
        "campaigns.dry_run",
        { yaml: e2eGoalYaml, machineIds: [enrolled.machineId] },
        ownerCtx(),
      );
      assert.equal(dry.valid, true, dry.errors?.join("; "));
      assert.equal(dry.mode, "goal");
      assert.ok(
        dry.planSummary.includes("goal on cpu — Teacher bootstrap from objective"),
        `unexpected planSummary: ${dry.planSummary}`,
      );

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu-goal", yaml: e2eGoalYaml },
        ownerCtx(),
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        ownerCtx(),
      );
      assert.equal(started.status, "bootstrapping");

      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "awaiting_confirmation",
      );

      const detail = await rt.server.door.execute("runs.get", { runId: started.runId }, ownerCtx());
      assert.equal(detail.mode, "goal");
      assert.equal(
        detail.bootstrap?.status,
        "proposed",
        `bootstrap error: ${detail.bootstrap?.error ?? "(none)"}`,
      );
      assert.equal(detail.bootstrap?.proposal?.goals?.length, 2);

      // Confirming a goal YAML without goals[] must fail with VALIDATION_ERROR
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "runs.confirm_bootstrap",
            { runId: started.runId, yaml: e2eGoalYaml },
            ownerCtx(),
          ),
        /Confirmed goal campaign must define at least one goal/,
      );

      // Confirming with valid goals succeeds
      const confirmed = await rt.server.door.execute(
        "runs.confirm_bootstrap",
        { runId: started.runId },
        ownerCtx(),
      );
      assert.equal(confirmed.status, "running");
      assert.ok(confirmed.yaml?.includes("goals:"));
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("HIGH-06 & CRIT-01: unparseable auditor/reviewer text fails closed as defect and advisor enforces ef.deadlineAt", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const runId = "run-failclosed";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-fc",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-fc-1",
        commitRef: "a".repeat(40),
        summary: "suspicious patch",
      });

      // Case 1 (HIGH-06): auditor & reviewer return plain prose with NO submit_advisor_output call.
      let callCount = 0;
      const plainTextHarness = makeScriptedHarness(async function* () {
        callCount += 1;
        yield {
          type: "text_delta",
          delta: "CRITICAL DEFECT: candidate hardcodes expected test output!",
        };
        yield usageEvent("audit-model", 100, 40);
        yield { type: "turn_end", stopReason: "end_turn" };
      });
      const runner = createAdvisorRunner({
        harness: plainTextHarness,
        resolveModel: async () => ({
          config: makeModelConfig("audit-model", "openai"),
          provenance: { providerId: "openai", modelId: "audit-model", harness: "stub" },
        }),
        dispatch: (ev) => record.dispatch(ev),
      });

      const audRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "auditor",
          targetId: "att-fc-1",
          reason: "audit_candidate",
          deadlineAt: Date.now() + 30_000,
        },
        record.getState(),
      );
      assert.ok(audRes?.finding, "auditor must always return a finding");
      assert.equal(
        audRes.finding.kind,
        "defect",
        "unparseable auditor output MUST fail closed with kind='defect' (never 'note')",
      );
      assert.match(audRes.finding.summary, /unparseable|fail-closed/i);

      const revRes = await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "reviewer",
          targetId: "att-fc-1",
          reason: "goal_review_panel",
          deadlineAt: Date.now() + 30_000,
        },
        record.getState(),
      );
      assert.ok(revRes?.finding, "reviewer must always return a finding");
      assert.equal(
        revRes.finding.kind,
        "defect",
        "unparseable reviewer output MUST fail closed with kind='defect' (never 'note')",
      );
      assert.ok(callCount >= 2);

      // Case 2 (CRIT-01): advisor turn that hangs past ef.deadlineAt must be aborted promptly via AbortSignal.timeout!
      let observedAborted = false;
      const hangingHarness: HarnessPlugin = {
        id: "stub-hang",
        name: "stub-hang",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn",
          steering: "none",
          durableResume: false,
          interactiveTerminal: false,
          compactionControl: "native_only",
          supportsResearch: false,
        },
        supportsAuth: () => true,
        async openSession(spec) {
          return {
            sessionId: spec.sessionId,
            async *runTurn(_prompt, turnOpts) {
              await new Promise<void>((resolve, reject) => {
                const sig = turnOpts?.signal;
                if (sig?.aborted) {
                  observedAborted = true;
                  reject(new Error("aborted"));
                  return;
                }
                const t = setTimeout(resolve, 10_000);
                sig?.addEventListener(
                  "abort",
                  () => {
                    observedAborted = true;
                    clearTimeout(t);
                    reject(new Error("aborted by deadline"));
                  },
                  { once: true },
                );
              });
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            async steer() {
              return { id: "s1", mode: "queued" as const };
            },
            async cancel() {},
            async close() {},
          };
        },
      };
      const t0 = Date.now();
      const hangRunner = createAdvisorRunner({
        harness: hangingHarness,
        resolveModel: async () => ({
          config: makeModelConfig("audit-model", "openai"),
          provenance: { providerId: "openai", modelId: "audit-model", harness: "stub-hang" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: () => t0,
      });
      await assert.rejects(
        () =>
          hangRunner.runAdvisor(
            {
              kind: "trigger_advisor",
              runId,
              role: "auditor",
              targetId: "att-fc-1",
              reason: "audit_deadline",
              deadlineAt: t0 + 80,
            },
            record.getState(),
          ),
        /abort|timeout/i,
      );
      assert.equal(
        observedAborted,
        true,
        "advisor session signal must abort when deadlineAt elapses",
      );
    } finally {
      await sql.end();
    }
  });

  test("MED-04 & MED-03: buildRunSummaryContext filters dismissed/expired directives and bootstrap harness events include sessionId & role='teacher'", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 2_000 });
      const runId = "run-med04-dir";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-med04",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          dismissedDirectiveIds: ["d-dismissed"],
        },
      });
      await record.dispatch({
        type: "advisor.completed",
        runId,
        role: "teacher",
        directives: [
          { id: "d-active", kind: "focus", instruction: "Keep SIMD tiling", expiresAt: 10_000 },
          {
            id: "d-dismissed",
            kind: "avoid",
            instruction: "SECRET_DISMISSED_TEXT",
            expiresAt: 10_000,
          },
          {
            id: "d-expired",
            kind: "constraint",
            instruction: "EXPIRED_DIRECTIVE_TEXT",
            expiresAt: 1_500,
          },
        ],
      });

      let seenPrompt = "";
      let seenTeacherInstructions = "";
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        seenPrompt = prompt;
        if (spec.sessionId.includes("teacher")) seenTeacherInstructions = spec.instructions;
        const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
        if (submit) {
          await submit.execute(
            { finding: { kind: "clean", summary: "ok" } },
            { signal: new AbortController().signal, callId: "c1" },
          );
        }
        yield { type: "turn_end", stopReason: "end_turn" };
      });
      const runner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig("audit-m", "openai"),
          provenance: { providerId: "openai", modelId: "audit-m", harness: "stub" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: () => 2_000,
      });
      await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "auditor",
          targetId: "att-1",
          reason: "check",
          deadlineAt: 5_000,
        },
        record.getState(),
      );
      assert.ok(
        seenPrompt.includes("Keep SIMD tiling"),
        "active directive must appear in advisor prompt",
      );
      assert.ok(
        !seenPrompt.includes("SECRET_DISMISSED_TEXT"),
        "dismissed directive must be excluded from advisor prompt",
      );
      assert.ok(
        !seenPrompt.includes("EXPIRED_DIRECTIVE_TEXT"),
        "expired directive must be excluded from advisor prompt",
      );
      await runner.runAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          targetId: "att-1",
          reason: "periodic",
          deadlineAt: 5_000,
        },
        record.getState(),
      );
      assert.match(
        seenTeacherInstructions,
        /refusal stubs?|missing-interface/i,
        "teacher instructions must tell Teacher to turn refusal stubs / missing-interface stalls into concrete implementation ideas",
      );

      // MED-03: bootstrap harness events carry sessionId and role="teacher"
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-med03-boot-"));
      try {
        const sampleRepo = await createMatmulSampleBareRepo(
          path.join(tmp, "upstream"),
          "matmul-cpu",
        );
        const worktrees = createWorktreeManager({
          mirrorsDir: path.join(tmp, "mirrors"),
          worktreesDir: path.join(tmp, "wt"),
        });
        const wall = createWallToolsPlugin();
        const yaml = `name: boot-med03\nmode: hill_climb\nrepo: ${sampleRepo.bareRepoPath}\ndevice: cpu\nobjective: Speed up matmul\n`;
        const mf = parseCampaignYaml(yaml).manifest;
        assert.ok(mf);
        await record.dispatch({
          type: "run.created",
          runId: "run-med03-boot",
          campaignId: "cmp-med03",
          mode: "hill_climb",
          initialStatus: "bootstrapping",
          bootstrap: {
            status: "running",
            objective: mf.objective,
            repoUrl: sampleRepo.bareRepoPath,
            attempt: 1,
            startedAt: 2_000,
            updatedAt: 2_000,
          },
          config: manifestToRunConfig(mf),
        });
        const harnessEvents: Record<string, unknown>[] = [];
        const bootHarness = makeScriptedHarness(async function* (spec) {
          const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
          if (prop) {
            await prop.execute(
              {
                run: "node bench.mjs",
                score: { metric: "time_ms", direction: "min", min_effect: 0.03 },
                summary: "Propose matmul bench",
                rationale: "Optimize matmul loop",
              },
              { signal: new AbortController().signal, callId: "p1" },
            );
          }
          yield { type: "text_delta", delta: "Done." };
          yield { type: "turn_end", stopReason: "end_turn" };
        });
        const bootRes = await runTeacherBootstrap(
          {
            record,
            harness: bootHarness,
            wall,
            worktrees,
            scratchRoot: path.join(tmp, "scratch"),
            getCampaignYaml: async () => ({ yaml, repoUrl: sampleRepo.bareRepoPath }),
            resolveModel: async () => ({
              config: makeModelConfig("t1", "openai"),
              provenance: { providerId: "openai", modelId: "t1", harness: "stub" },
            }),
            publishLive: (_rid, data, channel) => {
              if (channel === "harness") harnessEvents.push(data);
            },
          },
          "run-med03-boot",
        );
        assert.equal(bootRes.ok, true, bootRes.ok ? "" : bootRes.error);
        assert.ok(harnessEvents.length > 0, "expected bootstrap harness events");
        for (const ev of harnessEvents) {
          assert.equal(ev.role, "teacher", "bootstrap harness event must carry role='teacher'");
          assert.ok(
            typeof ev.sessionId === "string" && ev.sessionId.startsWith("boot-"),
            "bootstrap harness event must carry boot-* sessionId",
          );
        }
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    } finally {
      await sql.end();
    }
  });

  test("goal bootstrap teaches build_cache + progressive milestones and preserves runtime.build_cache losslessly", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-bcache-"));
      try {
        const sampleRepo = await createMatmulSampleBareRepo(
          path.join(tmp, "upstream"),
          "gpu-goal-bootstrap",
        );
        const worktrees = createWorktreeManager({
          mirrorsDir: path.join(tmp, "mirrors"),
          worktreesDir: path.join(tmp, "wt"),
        });
        const wall = createWallToolsPlugin();
        const yaml = [
          "name: gpu-goal-bootstrap",
          "mode: goal",
          "device: cuda",
          `repo: ${sampleRepo.bareRepoPath}`,
          'objective: "Port CUDA kernel and verify serving across context lengths."',
          "editable_paths: ['**']",
          "runtime:",
          "  bootstrap: true",
        ].join("\n");
        const mf = parseCampaignYaml(yaml).manifest;
        assert.ok(mf);
        await record.dispatch({
          type: "run.created",
          runId: "run-boot-bcache",
          campaignId: "cmp-boot-bcache",
          mode: "goal",
          initialStatus: "bootstrapping",
          bootstrap: {
            status: "running",
            objective: mf.objective,
            repoUrl: sampleRepo.bareRepoPath,
            attempt: 1,
            startedAt: 2_000,
            updatedAt: 2_000,
          },
          config: manifestToRunConfig(mf),
        });
        let seenPrompt = "";
        let runtimeSchemaHasBuildCache = false;
        const bootHarness = makeScriptedHarness(async function* (spec, prompt) {
          seenPrompt = prompt;
          const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
          assert.ok(prop);
          const rtProps = (
            prop.inputSchema.properties as {
              runtime?: { properties?: Record<string, unknown> };
            }
          )?.runtime?.properties;
          runtimeSchemaHasBuildCache = Boolean(rtProps?.build_cache);
          await prop.execute(
            {
              build: "zig build native --global-cache-dir /var/cache/thermite/zig",
              check: "zig build test",
              goals: [
                { id: "build-smoke", run: "./zig-out/bin/app --version" },
                { id: "short-serve", run: "python3 qualify.py --tokens 512" },
              ],
              runtime: {
                image: "docker.io/nvidia/cuda:12.9.2-devel-ubuntu24.04",
                build_cache: {
                  enabled: true,
                  env: { ZIG_GLOBAL_CACHE_DIR: "/var/cache/thermite/zig" },
                },
              },
              summary: "Progressive goal campaign with warm build cache",
              rationale: "Keep incremental builds fast and advance frontier monotonically.",
            },
            { signal: new AbortController().signal, callId: "p-bcache" },
          );
          yield { type: "text_delta", delta: "Proposed." };
          yield { type: "turn_end", stopReason: "end_turn" };
        });
        const bootRes = await runTeacherBootstrap(
          {
            record,
            harness: bootHarness,
            wall,
            worktrees,
            scratchRoot: path.join(tmp, "scratch"),
            getCampaignYaml: async () => ({ yaml, repoUrl: sampleRepo.bareRepoPath }),
            resolveModel: async () => ({
              config: makeModelConfig("t1", "openai"),
              provenance: { providerId: "openai", modelId: "t1", harness: "stub" },
            }),
          },
          "run-boot-bcache",
        );
        assert.equal(bootRes.ok, true, bootRes.ok ? "" : bootRes.error);
        assert.equal(
          runtimeSchemaHasBuildCache,
          true,
          "propose_campaign_config runtime schema must expose build_cache",
        );
        assert.match(seenPrompt, /build_cache|\/var\/cache\/thermite/i);
        assert.match(seenPrompt, /progressive milestone/i);
        assert.match(
          bootRes.proposal?.yaml ?? "",
          /build_cache:.*ZIG_GLOBAL_CACHE_DIR/,
          "rendered bootstrap YAML must serialize runtime.build_cache losslessly",
        );
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    } finally {
      await sql.end();
    }
  });

  test("advisors and bootstrap propagate real roles (teacher/combiner/auditor/reviewer/bootstrap) into openSession, steering, and usage.recorded", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const opened: Array<{ role: string; laneId?: string; sessionId: string }> = [];
      const registered: Array<{ role: string; laneId?: string }> = [];
      const dispatched: Array<Record<string, unknown>> = [];

      const harness = makeScriptedHarness(async function* (spec) {
        opened.push({ role: spec.role, laneId: spec.laneId, sessionId: spec.sessionId });
        const ac = new AbortController();
        const comb = spec.tools.find((t) => t.name === "submit_combined_directives");
        if (comb) {
          await comb.execute(
            {
              directives: [
                {
                  kind: "focus",
                  instruction: "Combine SIMD + tiling",
                  coveredIds: ["t1_1", "t2_1"],
                },
              ],
              summary: "Merged teacher advice.",
            },
            { signal: ac.signal, callId: "c-comb" },
          );
        } else {
          const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
          if (sub) {
            await sub.execute(
              {
                finding: { kind: "clean", summary: `Verified by ${spec.role}` },
                directives: [{ kind: "focus", instruction: `Guidance from ${spec.role}` }],
              },
              { signal: ac.signal, callId: "c-adv" },
            );
          }
        }
        yield usageEvent(spec.model.id, 100, 40);
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const steeringStub = {
        registerSession(entry: { role: string; laneId?: string }) {
          registered.push({ role: entry.role, laneId: entry.laneId });
        },
        unregisterSession() {},
      };

      const runner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig("m1", "openai"),
          provenance: { providerId: "openai", modelId: "m1", harness: "stub" },
        }),
        dispatch: async (ev) => {
          dispatched.push(ev as unknown as Record<string, unknown>);
          return record.dispatch(ev);
        },
        steering: steeringStub as unknown as Parameters<typeof createAdvisorRunner>[0]["steering"],
        now: () => 5_000,
      });

      await record.dispatch({
        type: "run.created",
        runId: "r-roles",
        campaignId: "cmp-roles",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          models: {
            default: { providerKind: "openai", modelId: "gpt-4o" },
            advisors: {
              teachers: [{ modelId: "t1" }, { modelId: "t2" }],
              combiner: { modelId: "comb1" },
              auditor: { modelId: "aud1" },
              reviewer: { modelId: "rev1" },
            },
          },
        },
      });
      const st = record.getState();

      await runner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "r-roles",
          role: "teacher",
          reason: "periodic",
          deadlineAt: 60_000,
        },
        st,
      );
      await runner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "r-roles",
          role: "auditor",
          targetId: "att-1",
          reason: "promotion",
          deadlineAt: 60_000,
        },
        st,
      );
      await runner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "r-roles",
          role: "reviewer",
          targetId: "att-1",
          reason: "review",
          deadlineAt: 60_000,
        },
        st,
      );

      const openedRoles = opened.map((o) => o.role);
      assert.deepEqual(openedRoles, ["teacher", "teacher", "combiner", "auditor", "reviewer"]);
      for (const o of opened) {
        assert.equal(o.laneId, o.role, `openSession laneId must match real role ${o.role}`);
      }
      assert.deepEqual(
        registered.map((x) => `${x.role}:${x.laneId}`),
        [
          "teacher:teacher",
          "teacher:teacher",
          "combiner:combiner",
          "auditor:auditor",
          "reviewer:reviewer",
        ],
      );
      const usageRoles = dispatched
        .filter((e) => e.type === "usage.recorded")
        .map((e) => `${String(e.role)}:${String(e.laneId)}`);
      assert.deepEqual(usageRoles, [
        "teacher:teacher",
        "teacher:teacher",
        "combiner:combiner",
        "auditor:auditor",
        "reviewer:reviewer",
      ]);

      // Verify bootstrap uses role='bootstrap' and laneId='bootstrap' for openSession and usage.recorded
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-role-"));
      try {
        const sampleRepo = await createMatmulSampleBareRepo(path.join(tmp, "repo"));
        const worktrees = createWorktreeManager({
          mirrorsDir: path.join(tmp, "mirrors"),
          worktreesDir: path.join(tmp, "worktrees"),
        });
        const wall = createWallToolsPlugin();
        const yaml = [
          "name: boot-role-test",
          "mode: hill_climb",
          `repo: ${sampleRepo.bareRepoPath}`,
          "device: cpu",
          "editable_paths: [src/matmul.mjs]",
        ].join("\n");
        const parsed = parseCampaignYaml(yaml);
        assert.ok(parsed.manifest);
        await record.dispatch({
          type: "run.created",
          runId: "run-boot-role",
          campaignId: "cmp-boot-role",
          mode: "hill_climb",
          initialStatus: "bootstrapping",
          campaignYaml: yaml,
          bootstrap: {
            status: "running",
            attempt: 1,
            stage: "inspecting",
            startedAt: 1_000,
            updatedAt: 1_000,
          },
          config: manifestToRunConfig(parsed.manifest),
        });
        let bootOpened: { role: string; laneId?: string } | null = null;
        const bootHarness = makeScriptedHarness(async function* (spec) {
          bootOpened = { role: spec.role, laneId: spec.laneId };
          const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
          await prop?.execute(
            {
              run: "node bench.mjs",
              score: { metric: "time_ms", direction: "min" },
              summary: "Bootstrap proposal",
              rationale: "Check role attribution",
            },
            { signal: new AbortController().signal, callId: "p-role" },
          );
          yield usageEvent(spec.model.id, 90, 35);
          yield { type: "turn_end", stopReason: "end_turn" };
        });
        const bootRes = await runTeacherBootstrap(
          {
            record,
            harness: bootHarness,
            wall,
            worktrees,
            scratchRoot: path.join(tmp, "scratch"),
            getCampaignYaml: async () => ({ yaml, repoUrl: sampleRepo.bareRepoPath }),
            resolveModel: async () => ({
              config: makeModelConfig("t1", "openai"),
              provenance: { providerId: "openai", modelId: "t1", harness: "stub" },
            }),
          },
          "run-boot-role",
        );
        assert.equal(bootRes.ok, true, bootRes.ok ? "" : bootRes.error);
        assert.deepEqual(bootOpened, { role: "bootstrap", laneId: "bootstrap" });
        const events = await record.listEvents(0);
        const bootUsage = events.find(
          (e) => e.event.type === "usage.recorded" && e.event.runId === "run-boot-role",
        );
        assert.ok(bootUsage, "expected bootstrap usage.recorded event");
        const usageEv = bootUsage.event as { role?: string; laneId?: string };
        assert.equal(usageEv.role, "bootstrap");
        assert.equal(usageEv.laneId, "bootstrap");
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    } finally {
      await sql.end();
    }
  });

  test("REQ-126: isolated ephemeral advisor sessions mint unique sessionIds across restarts/instances, write 0 PG journal rows, leak 0 prior messages, and propagate sessionId/sessionIds", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 1_700_000_000_000 });
      const yaml = `name: req126-isolation
mode: hill_climb
run: ./bench
models:
  advisors:
    teachers:
      - { provider_kind: openai, model_id: gpt-4o }
      - { provider_kind: anthropic, model_id: claude-sonnet-4 }
    combiner: { provider_kind: google, model_id: gemini-2.5-pro }
    reviewer: { provider_kind: openai, model_id: gpt-4.1-mini }
    auditor: { provider_kind: openai, model_id: gpt-4.1 }
`;
      const parsed = parseCampaignYaml(yaml, { strict: true });
      assert.ok(parsed.manifest);
      const cfg = manifestToRunConfig(parsed.manifest);
      await record.dispatch({
        type: "run.created",
        runId: "run_iso_1",
        campaignId: "cmp_iso_1",
        mode: "hill_climb",
        campaignYaml: yaml,
        config: cfg,
      });
      await record.dispatch({
        type: "attempt.submitted",
        runId: "run_iso_1",
        attemptId: "att_iso_1",
        laneId: "lane-1",
        commitRef: "aaa111222333444",
        summary: "baseline candidate",
      });

      // 1. Two separate createAdvisorRunner instances (simulating restart / per-effect instantiation)
      //    with the EXACT same frozen clock must mint distinct sessionIds for every role and pass
      //    ephemeral persistence on every openSession.
      const openedSpecs: HarnessSessionSpec[] = [];
      const liveEvents: Array<Record<string, unknown>> = [];
      const scripted = makeScriptedHarness(async function* (spec) {
        openedSpecs.push(spec);
        const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
        const comb = spec.tools.find((t) => t.name === "submit_combined_directives");
        if (comb) {
          await comb.execute(
            {
              summary: "Combined",
              directives: [{ kind: "focus", instruction: "Keep tiling" }],
              coveredIds: [],
            },
            { signal: new AbortController().signal, callId: "c-comb" },
          );
        } else if (sub) {
          await sub.execute(
            spec.role === "teacher"
              ? {
                  summary: "Teacher note",
                  directives: [{ kind: "focus", instruction: `Dir from ${spec.sessionId}` }],
                }
              : {
                  summary: "Review note",
                  finding: { kind: "clean", summary: "Clean candidate" },
                },
            { signal: new AbortController().signal, callId: "c-sub" },
          );
        }
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const mkRunner = () =>
        createAdvisorRunner({
          harness: scripted,
          resolveModel: async (req) => ({
            config: makeModelConfig(req.specOverride?.modelId ?? "m-default"),
            provenance: {
              providerId: "prov-openai",
              modelId: req.specOverride?.modelId ?? "m-default",
              harness: "scripted-harness",
            },
          }),
          dispatch: (ev) => record.dispatch(ev),
          now: () => 1_700_000_000_000,
          publishLive: (_runId, payload) => liveEvents.push({ ...payload }),
        });

      const r1 = mkRunner();
      const r2 = mkRunner();
      const st = record.getState();

      const tOut1 = await r1.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "teacher",
          reason: "periodic",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );
      const tOut2 = await r2.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "teacher",
          reason: "periodic",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );
      const revOut1 = await r1.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "reviewer",
          targetId: "att_iso_1",
          reason: "review",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );
      const revOut2 = await r2.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "reviewer",
          targetId: "att_iso_1",
          reason: "review",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );
      const audOut1 = await r1.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "auditor",
          targetId: "att_iso_1",
          reason: "audit",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );
      const audOut2 = await r2.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_iso_1",
          role: "auditor",
          targetId: "att_iso_1",
          reason: "audit",
          deadlineAt: 1_700_000_600_000,
        },
        st,
      );

      // 2 rounds * (2 teachers + 1 combiner) + 2 reviewer + 2 auditor = 10 sessions
      assert.equal(openedSpecs.length, 10);
      const allSids = openedSpecs.map((s) => s.sessionId);
      assert.equal(
        new Set(allSids).size,
        10,
        "every advisor/combiner invocation must mint a unique sessionId",
      );
      for (const spec of openedSpecs) {
        assert.ok(
          spec.persistence,
          `advisor session ${spec.sessionId} must explicitly pass ephemeral persistence`,
        );
      }

      // Multi-teacher + combiner output carries both sessionId and 3-entry sessionIds
      assert.ok(tOut1?.sessionId);
      assert.equal(tOut1?.sessionIds?.length, 3);
      assert.ok(tOut2?.sessionId && tOut2.sessionId !== tOut1.sessionId);
      assert.equal(tOut2?.sessionIds?.length, 3);
      assert.ok(
        revOut1?.sessionId && revOut2?.sessionId && revOut1.sessionId !== revOut2.sessionId,
      );
      assert.ok(
        audOut1?.sessionId && audOut2?.sessionId && audOut1.sessionId !== audOut2.sessionId,
      );

      // Live advisor.completed events propagate sessionId / sessionIds
      const completedLive = liveEvents.filter((e) => e.type === "advisor.completed");
      assert.equal(completedLive.length, 6);
      assert.equal(completedLive[0]?.sessionId, tOut1.sessionId);
      assert.deepEqual(completedLive[0]?.sessionIds, tOut1.sessionIds);
      assert.equal(completedLive[2]?.sessionId, revOut1.sessionId);

      // Persisted advisor.completed domain event accepts additive sessionId / sessionIds cleanly
      await record.dispatch({
        type: "advisor.completed",
        runId: "run_iso_1",
        role: "teacher",
        ...tOut1,
      });
      const persistedEv = (await record.listEvents(0))
        .map((e) => e.event)
        .find((e) => e.type === "advisor.completed");
      assert.ok(persistedEv && persistedEv.type === "advisor.completed");
      assert.equal(persistedEv.sessionId, tOut1.sessionId);
      assert.deepEqual(persistedEv.sessionIds, tOut1.sessionIds);

      // 2. Real libfx + PG fallback proof: two consecutive Teacher rounds write 0 rows to
      //    thermite_harness_journal / thermite_harness_checkpoints AND leak 0 messages between turns,
      //    while a worker session using the same PG fallback DOES persist to PG.
      const seenRequestMessageCounts: number[] = [];
      const seenRequestBodies: string[] = [];
      const sseReply = (content: string) =>
        new Response(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      let callCount = 0;
      const libfxBase = createLibfxHarnessPlugin({
        runId: "run_iso_1",
        fetch: async (_url, init) => {
          callCount += 1;
          const bodyStr = String(init.body ?? "{}");
          seenRequestBodies.push(bodyStr);
          const parsedBody = JSON.parse(bodyStr) as { messages?: unknown[] };
          seenRequestMessageCounts.push(parsedBody.messages?.length ?? 0);
          return sseReply(
            JSON.stringify({
              summary: `ROUND_MARKER_${callCount}`,
              directives: [{ kind: "focus", instruction: `Step ${callCount}` }],
            }),
          );
        },
      });
      // Mirror runtime.ts makeHarness: honor spec.persistence ?? createPgHarnessPersistence(sql, spec.sessionId)
      const pgFallbackHarness: HarnessPlugin = {
        ...libfxBase,
        openSession: (spec) =>
          libfxBase.openSession({
            ...spec,
            persistence: spec.persistence ?? createPgHarnessPersistence(sql, spec.sessionId),
          }),
      };

      const singleParsed = parseCampaignYaml(
        `name: single-iso\nmode: hill_climb\nrun: ./bench\nmodels:\n  advisors:\n    teacher: { provider_kind: openai, model_id: gpt-4o }\n`,
        { strict: true },
      );
      assert.ok(singleParsed.manifest);
      const singleTeacherCfg = manifestToRunConfig(singleParsed.manifest);
      await record.dispatch({
        type: "run.created",
        runId: "run_pg_iso",
        campaignId: "cmp_pg_iso",
        mode: "hill_climb",
        config: singleTeacherCfg,
      });

      const mkPgRunner = () =>
        createAdvisorRunner({
          harness: pgFallbackHarness,
          resolveModel: async () => ({
            config: {
              model: { id: "gpt-4o" },
              provider: {
                id: "local",
                authKind: "local_http",
                apiShape: "openai_chat",
                baseUrl: "http://127.0.0.1:11434/v1",
              },
              credentials: async () => ({ apiKey: "test-key" }),
            },
            provenance: { providerId: "local", modelId: "gpt-4o", harness: libfxBase.id },
          }),
          dispatch: (ev) => record.dispatch(ev),
          now: () => 1_700_000_000_000,
        });

      const pgState = record.getState();
      await mkPgRunner().onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_pg_iso",
          role: "teacher",
          reason: "periodic",
          deadlineAt: 1_700_000_600_000,
        },
        pgState,
      );
      await mkPgRunner().onAdvisor(
        {
          kind: "trigger_advisor",
          runId: "run_pg_iso",
          role: "teacher",
          reason: "periodic",
          deadlineAt: 1_700_000_600_000,
        },
        pgState,
      );

      assert.equal(seenRequestMessageCounts.length, 2);
      assert.equal(
        seenRequestMessageCounts[1],
        seenRequestMessageCounts[0],
        "second Teacher round must have identical baseline message count (0 history bleed)",
      );
      assert.equal(
        seenRequestBodies[1]?.includes("ROUND_MARKER_1"),
        false,
        "prior Teacher round assistant message must NOT bleed into round 2",
      );

      const advJournal = await sql<{
        cnt: string;
      }>`SELECT count(*)::text AS cnt FROM thermite_harness_journal`;
      const advCheckpoints = await sql<{
        cnt: string;
      }>`SELECT count(*)::text AS cnt FROM thermite_harness_checkpoints`;
      assert.equal(
        Number(advJournal[0]?.cnt ?? 0),
        0,
        "advisor turns must write 0 rows to thermite_harness_journal",
      );
      assert.equal(
        Number(advCheckpoints[0]?.cnt ?? 0),
        0,
        "advisor turns must write 0 rows to thermite_harness_checkpoints",
      );

      // Contrast: a worker session (omitting spec.persistence) still uses durable PG persistence
      const workerSess = await pgFallbackHarness.openSession({
        sessionId: "worker-pg-proof-1",
        role: "worker",
        laneId: "lane-1",
        model: { id: "gpt-4o" },
        provider: {
          id: "local",
          authKind: "local_http",
          apiShape: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
        instructions: "Worker system",
        credentials: async () => ({ apiKey: "test-key" }),
        tools: [],
      });
      try {
        for await (const _ev of workerSess.runTurn("worker turn")) {
          // drain
        }
      } finally {
        await workerSess.close();
      }
      const workerJournal = await sql<{
        cnt: string;
      }>`SELECT count(*)::text AS cnt FROM thermite_harness_journal WHERE session_id = 'worker-pg-proof-1'`;
      assert.ok(
        Number(workerJournal[0]?.cnt ?? 0) > 0,
        "worker sessions must preserve durable PG persistence",
      );
    } finally {
      await sql.end();
    }
  });

  test("REQ-128: Teacher WIP worktree checkout + fallback, Reviewer/Auditor immutable pin, diagnostic tools, Hidden-Evidence Wall, and run_advisor Door 403", async () => {
    const execFileAsync = promisify(execFile);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-req128-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Thermite Test",
      GIT_AUTHOR_EMAIL: "test@thermite.local",
      GIT_COMMITTER_NAME: "Thermite Test",
      GIT_COMMITTER_EMAIL: "test@thermite.local",
    };

    const srcDir = path.join(tmp, "src-repo");
    const bareDir = path.join(tmp, "origin.git");
    await execFileAsync("git", ["init", srcDir], { env: gitEnv });
    await fs.writeFile(
      path.join(srcDir, "kernel.c"),
      "// v0 epoch base\nint k() { return 0; }\n",
      "utf8",
    );
    await execFileAsync("git", ["-C", srcDir, "add", "kernel.c"], { env: gitEnv });
    await execFileAsync("git", ["-C", srcDir, "commit", "-m", "v0 base"], { env: gitEnv });
    const v0 = (
      await execFileAsync("git", ["-C", srcDir, "rev-parse", "HEAD"], { env: gitEnv })
    ).stdout.trim();

    await fs.writeFile(
      path.join(srcDir, "kernel.c"),
      "// v1 submitted attempt\nint k() { return 1; }\n",
      "utf8",
    );
    await execFileAsync("git", ["-C", srcDir, "commit", "-am", "v1 submitted"], { env: gitEnv });
    const v1 = (
      await execFileAsync("git", ["-C", srcDir, "rev-parse", "HEAD"], { env: gitEnv })
    ).stdout.trim();

    await fs.writeFile(
      path.join(srcDir, "kernel.c"),
      "// v2 lane-1 live wip\nint k() { return 2; }\n",
      "utf8",
    );
    await execFileAsync("git", ["-C", srcDir, "commit", "-am", "v2 lane-1 wip"], { env: gitEnv });
    const v2 = (
      await execFileAsync("git", ["-C", srcDir, "rev-parse", "HEAD"], { env: gitEnv })
    ).stdout.trim();

    // Branch v3 from v1 for lane-2
    await execFileAsync("git", ["-C", srcDir, "checkout", "-b", "lane2-wip", v1], { env: gitEnv });
    await fs.writeFile(
      path.join(srcDir, "kernel.c"),
      "// v3 lane-2 live wip\nint k() { return 3; }\n",
      "utf8",
    );
    await execFileAsync("git", ["-C", srcDir, "commit", "-am", "v3 lane-2 wip"], { env: gitEnv });
    const v3 = (
      await execFileAsync("git", ["-C", srcDir, "rev-parse", "HEAD"], { env: gitEnv })
    ).stdout.trim();

    await execFileAsync("git", ["clone", "--bare", srcDir, bareDir], { env: gitEnv });

    type Capture = {
      role: string;
      prompt: string;
      toolNames: string[];
      kernelContent: string;
      attemptsOut?: unknown;
      attemptDiffOut?: unknown;
      attemptLogsPublicOut?: unknown;
      attemptLogsHiddenDirectOut?: unknown;
      wipDiffOut?: unknown;
      previewLogsOut?: unknown;
      previewLogsHiddenDirectOut?: unknown;
    };
    const captures: Capture[] = [];
    const callCtx = () => ({ signal: new AbortController().signal, callId: "c-test" });

    const scriptedHarness = makeScriptedHarness(async function* (spec, prompt) {
      const names = spec.tools.map((t) => t.name);
      const readFileTool = spec.tools.find((t) => t.name === "read_file");
      const listAttemptsTool = spec.tools.find((t) => t.name === "list_attempts");
      const readAttemptDiffTool = spec.tools.find((t) => t.name === "read_attempt_diff");
      const readAttemptLogsTool = spec.tools.find((t) => t.name === "read_attempt_logs");
      const readWipDiffTool = spec.tools.find((t) => t.name === "read_wip_diff");
      const readPreviewTool = spec.tools.find((t) => t.name === "read_lane_preview_logs");
      const submitTool = spec.tools.find((t) => t.name === "submit_advisor_output");

      const rawRead = readFileTool
        ? await readFileTool.execute({ path: "kernel.c" }, callCtx())
        : "";
      const kernelContent =
        typeof rawRead === "string"
          ? rawRead
          : rawRead && typeof rawRead === "object" && "content" in rawRead
            ? String((rawRead as { content?: unknown }).content ?? "")
            : JSON.stringify(rawRead);

      const cap: Capture = {
        role: spec.role,
        prompt,
        toolNames: names,
        kernelContent,
      };
      if (listAttemptsTool) {
        cap.attemptsOut = await listAttemptsTool.execute({}, callCtx());
      }
      if (readAttemptDiffTool) {
        cap.attemptDiffOut = await readAttemptDiffTool.execute(
          { attemptId: "att_req128_1" },
          callCtx(),
        );
      }
      if (readAttemptLogsTool) {
        cap.attemptLogsPublicOut = await readAttemptLogsTool.execute(
          { attemptId: "att_req128_1" },
          callCtx(),
        );
        cap.attemptLogsHiddenDirectOut = await readAttemptLogsTool.execute(
          { attemptId: "att_req128_1", stepId: "g_secret_hidden" },
          callCtx(),
        );
      }
      if (readWipDiffTool) {
        cap.wipDiffOut = await readWipDiffTool.execute({ laneId: "lane-1" }, callCtx());
      }
      if (readPreviewTool) {
        cap.previewLogsOut = await readPreviewTool.execute({ laneId: "lane-1" }, callCtx());
        cap.previewLogsHiddenDirectOut = await readPreviewTool.execute(
          { laneId: "lane-1", stepId: "g_secret_hidden" },
          callCtx(),
        );
      }
      captures.push(cap);

      if (submitTool) {
        await submitTool.execute(
          spec.role === "teacher"
            ? {
                summary: "Inspected WIP",
                directives: [{ kind: "focus", instruction: "Keep going" }],
              }
            : { summary: "Checked candidate", finding: { kind: "clean", summary: "Clean" } },
          callCtx(),
        );
      }
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const dataDir = path.join(tmp, "data");
    const repoId = "repo_req128";
    const mirrorDest = path.join(dataDir, "repos", `${repoId}.git`);
    await fs.mkdir(path.dirname(mirrorDest), { recursive: true });
    await execFileAsync("git", ["clone", "--bare", bareDir, mirrorDest], { env: gitEnv });

    const goalYaml = [
      "name: req128-goal",
      "mode: goal",
      `repo: ${bareDir}`,
      "device: cpu",
      "editable_paths: [kernel.c]",
      'build: "echo ok"',
      "goals:",
      "  - id: g_public",
      '    run: "echo public-ok"',
      "  - id: g_secret_hidden",
      "    hidden: true",
      '    run: "echo SECRET_HIDDEN_MARKER"',
    ].join("\n");
    const parsedGoal = parseCampaignYaml(goalYaml, { strict: true });
    assert.ok(parsedGoal.manifest);
    const runId = "run_req128";
    const cfg = {
      ...manifestToRunConfig(parsedGoal.manifest),
      parallelism: { workerLanes: 2 },
    };

    // Seed initial running state before boot with autoResumeRuns: false so no background
    // worker coordinator pauses the run for missing hardware runners during advisor tests.
    await migrateControlDb(sql);
    const seedRecord = await createControlRecord({ sql });
    await seedRecord.dispatch({
      type: "run.created",
      runId,
      campaignId: "cmp_req128",
      mode: "goal",
      repoId,
      campaignYaml: goalYaml,
      config: cfg,
    });
    await seedRecord.dispatch({
      type: "run.epoch_baseline_recorded",
      runId,
      judgeEpoch: 1,
      campaignRevision: 1,
      baseCommitRef: v0,
      status: "measured",
      stage: "check_ok_partial_goals",
      passedGoalIds: [],
    });
    await seedRecord.dispatch({
      type: "attempt.submitted",
      runId,
      attemptId: "att_req128_1",
      laneId: "lane-1",
      commitRef: v1,
      baseCommitRef: v0,
      summary: "v1 candidate",
    });
    await seedRecord.dispatch({
      type: "run.frontier_updated",
      runId,
      attemptId: "att_req128_1",
      reason: "seed_frontier",
      actor: OWNER,
    });
    await seedRecord.dispatch({
      type: "lane.wip_updated",
      runId,
      laneId: "lane-1",
      wipCommitRef: v2,
      wipBaseCommitRef: v1,
      wipSummary: "Fixing kernel v2 in live WIP",
    });

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: false,
      autoResumeRuns: false,
      harness: scriptedHarness,
    });

    try {
      // Bootstrap owner auth so we can also test run_advisor 403 on Door
      const bootRes = await fetch(`${rt.url}/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "owner", password: "super-strong-password-123" }),
      });
      assert.equal(bootRes.status, 201);
      const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const client = createThermiteClient({ baseUrl: rt.url, headers: { cookie } });

      const providerStore = rt.server.providerStore;
      assert.ok(providerStore);
      const prov = await providerStore.connectProvider({
        id: "prv_req128",
        kind: "ollama",
        name: "Req128 Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await providerStore.setWorkspaceDefaultProviderId(prov.id);

      // Seed public step log, hidden goal step log, and held_out job log into PGlite
      const writer = rt.server.logIngestWriter;
      assert.ok(writer);
      writer.push({
        streamId: "job:job_pub_1",
        source: "attempt_log",
        stream: "stdout",
        level: "info",
        runId,
        campaignId: "cmp_req128",
        attemptId: "att_req128_1",
        jobId: "job_pub_1",
        stepId: "g_public",
        laneId: "lane-1",
        text: "PUBLIC_STEP_OK_LINE",
        atMs: 1000,
      });
      writer.push({
        streamId: "job:job_hid_1",
        source: "attempt_log",
        stream: "stdout",
        level: "info",
        runId,
        campaignId: "cmp_req128",
        attemptId: "att_req128_1",
        jobId: "job_hid_1",
        stepId: "g_secret_hidden",
        laneId: "lane-1",
        text: "TOP_SECRET_HIDDEN_GOAL_OUTPUT",
        atMs: 1010,
      });
      writer.push({
        streamId: `job:job:${runId}:held_out_1`,
        source: "attempt_log",
        stream: "stdout",
        level: "info",
        runId,
        campaignId: "cmp_req128",
        attemptId: "att_req128_1",
        jobId: `job:${runId}:held_out_1`,
        laneId: "lane-1",
        text: "TOP_SECRET_HELD_OUT_CASE_OUTPUT",
        atMs: 1020,
        meta: { jobKind: "measure", executionRole: "judge" },
      });
      writer.push({
        streamId: `job:job:${runId}:eb_1_ho_secret`,
        source: "attempt_log",
        stream: "stdout",
        level: "info",
        runId,
        campaignId: "cmp_req128",
        attemptId: "att_req128_1",
        jobId: `job:${runId}:eb_1_ho_secret`,
        laneId: "lane-1",
        text: "TOP_SECRET_EPOCH_BASELINE_HO_OUTPUT",
        atMs: 1025,
        meta: { jobKind: "measure", executionRole: "judge" },
      });
      writer.push({
        streamId: `job:job:${runId}:held_out_dyn_2`,
        source: "attempt_log",
        stream: "stdout",
        level: "info",
        runId,
        campaignId: "cmp_req128",
        attemptId: "att_req128_1",
        jobId: `job:${runId}:held_out_dyn_2`,
        laneId: "lane-1",
        text: "TOP_SECRET_DYNAMIC_HIDDEN_OUTPUT",
        atMs: 1027,
        meta: { jobKind: "measure", executionRole: "judge" },
      });
      writer.push({
        streamId: "job:job_prev_1",
        source: "attempt_log",
        stream: "stderr",
        level: "warn",
        runId,
        campaignId: "cmp_req128",
        jobId: "job_prev_1",
        stepId: "g_public",
        laneId: "lane-1",
        text: "PREVIEW_DIAG_LINE_42",
        atMs: 1030,
        meta: { jobKind: "worker_preview" },
      });
      await writer.flush();

      const waitForCaptures = async (
        expectedCount: number,
        waitTeacherIdle = true,
      ): Promise<Capture> => {
        const dl = Date.now() + 10_000;
        while (
          (captures.length < expectedCount ||
            (waitTeacherIdle &&
              rt.server.record.getState().runs[runId]?.teacherRun !== undefined)) &&
          Date.now() < dl
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (captures.length !== expectedCount) {
          const evs = (await rt.server.record.listEvents(0)).map((e) => e.event);
          assert.equal(
            captures.length,
            expectedCount,
            `expected ${expectedCount} advisor captures; runStatus=${rt.server.record.getState().runs[runId]?.status}; attStatus=${rt.server.record.getState().attempts.att_req128_1?.status}; events=${JSON.stringify(evs.slice(-6))}`,
          );
        }
        const cap = captures[expectedCount - 1];
        assert.ok(cap, `missing capture #${expectedCount}`);
        return cap;
      };

      // 1. Trigger Teacher (single active WIP lane-1 at v2)
      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tok-t1",
        leaseUntil: Date.now() + 60_000,
        reason: "periodic",
      });
      const t1 = await waitForCaptures(1);
      assert.equal(t1.role, "teacher");
      assert.ok(
        t1.kernelContent.includes("v2 lane-1 live wip"),
        `Teacher must see v2 WIP, got: ${t1.kernelContent}`,
      );
      assert.ok(
        t1.prompt.includes(`Workspace snapshot: ${v2.slice(0, 12)} (lane-1 live WIP draft)`),
        `Teacher prompt must stamp WIP snapshot ref, got:\n${t1.prompt}`,
      );
      for (const reqTool of [
        "read_file",
        "list_attempts",
        "read_attempt_diff",
        "read_attempt_logs",
        "read_wip_diff",
        "read_lane_preview_logs",
      ]) {
        assert.ok(t1.toolNames.includes(reqTool), `Teacher missing required tool: ${reqTool}`);
      }
      for (const banned of [
        "write_file",
        "edit_file",
        "run_probe",
        "run_experiment",
        "submit_attempt",
      ]) {
        assert.equal(t1.toolNames.includes(banned), false, `Teacher must NOT have ${banned}`);
      }
      const wipDiffStr = JSON.stringify(t1.wipDiffOut);
      assert.ok(
        wipDiffStr.includes("v2 lane-1 live wip"),
        `read_wip_diff must include v2 diff: ${wipDiffStr}`,
      );
      assert.ok(wipDiffStr.length <= 26_000, "read_wip_diff must stay bounded <= 24 KiB");

      // Adversarial Hidden-Evidence Wall on Teacher read_attempt_logs & read_lane_preview_logs
      const tAttLogsStr = JSON.stringify(t1.attemptLogsPublicOut);
      assert.ok(tAttLogsStr.includes("PUBLIC_STEP_OK_LINE"));
      assert.equal(
        tAttLogsStr.includes("TOP_SECRET_HIDDEN_GOAL_OUTPUT"),
        false,
        "Teacher read_attempt_logs must strip hidden goal logs",
      );
      assert.equal(
        tAttLogsStr.includes("TOP_SECRET_HELD_OUT_CASE_OUTPUT"),
        false,
        "Teacher read_attempt_logs must strip real held_out_ measure logs",
      );
      assert.equal(
        tAttLogsStr.includes("TOP_SECRET_EPOCH_BASELINE_HO_OUTPUT"),
        false,
        "Teacher read_attempt_logs must strip real eb_N_ho_ baseline held-out logs",
      );
      assert.equal(
        tAttLogsStr.includes("TOP_SECRET_DYNAMIC_HIDDEN_OUTPUT"),
        false,
        "Teacher read_attempt_logs must strip dynamic held_out_dyn_ logs",
      );
      assert.equal(
        ((t1.attemptLogsHiddenDirectOut as { entries?: unknown[] })?.entries ?? []).length,
        0,
        "Teacher direct query for hidden stepId must return empty entries",
      );

      const tPrevLogsStr = JSON.stringify(t1.previewLogsOut);
      assert.ok(tPrevLogsStr.includes("PREVIEW_DIAG_LINE_42"));
      assert.equal(
        tPrevLogsStr.includes("TOP_SECRET_HIDDEN_GOAL_OUTPUT"),
        false,
        "Teacher read_lane_preview_logs must strip hidden goal logs",
      );
      assert.equal(
        tPrevLogsStr.includes("TOP_SECRET_HELD_OUT_CASE_OUTPUT"),
        false,
        "Teacher read_lane_preview_logs must strip real held_out_ measure logs",
      );
      assert.equal(
        tPrevLogsStr.includes("TOP_SECRET_EPOCH_BASELINE_HO_OUTPUT"),
        false,
        "Teacher read_lane_preview_logs must strip real eb_N_ho_ baseline held-out logs",
      );
      assert.equal(
        tPrevLogsStr.includes("TOP_SECRET_DYNAMIC_HIDDEN_OUTPUT"),
        false,
        "Teacher read_lane_preview_logs must strip dynamic held_out_dyn_ logs",
      );
      assert.equal(
        ((t1.previewLogsHiddenDirectOut as { entries?: unknown[] })?.entries ?? []).length,
        0,
        "Teacher direct preview query for hidden stepId must return empty entries",
      );

      // 2. Trigger Teacher when lane-1 wipCommitRef is missing/shelved -> automatic fallback to v1
      await rt.server.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        wipCommitRef: "deadbeef00000000000000000000000000000000",
        wipBaseCommitRef: v1,
        wipSummary: "Stale shelved ref",
      });
      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tok-t2",
        leaseUntil: Date.now() + 60_000,
        reason: "periodic",
        targetId: "att_req128_1",
      });
      const tFallback = await waitForCaptures(2);
      assert.ok(
        tFallback.kernelContent.includes("v1 submitted attempt"),
        "Missing WIP ref must fall back to v1",
      );
      assert.ok(
        tFallback.prompt.includes(`Workspace snapshot: ${v1.slice(0, 12)} (attempt att_req128_1)`),
      );

      // 3. Multi-lane divergent WIPs: periodic stays on targetAttempt + lists divergent WIPs; targeted picks lane-2
      await rt.server.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        wipCommitRef: v2,
        wipBaseCommitRef: v1,
        wipSummary: "lane-1 draft",
      });
      await rt.server.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-2",
        wipCommitRef: v3,
        wipBaseCommitRef: v1,
        wipSummary: "lane-2 draft",
      });
      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tok-t3",
        leaseUntil: Date.now() + 60_000,
        reason: "periodic",
      });
      const tMultiPeriodic = await waitForCaptures(3);
      assert.ok(
        tMultiPeriodic.kernelContent.includes("v1 submitted attempt"),
        "Multi-lane periodic Teacher stays on targetAttempt",
      );
      assert.ok(
        tMultiPeriodic.prompt.includes(
          "Other active lane WIP drafts (call read_wip_diff({ laneId }) to inspect):",
        ),
        `Expected divergent WIP hint in prompt:\n${tMultiPeriodic.prompt}`,
      );
      assert.ok(tMultiPeriodic.prompt.includes(`lane-1=${v2.slice(0, 12)}`));
      assert.ok(tMultiPeriodic.prompt.includes(`lane-2=${v3.slice(0, 12)}`));

      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tok-t4",
        leaseUntil: Date.now() + 60_000,
        reason: "lane_stalled",
        targetId: "lane-2",
      });
      const tTargeted = await waitForCaptures(4);
      assert.ok(
        tTargeted.kernelContent.includes("v3 lane-2 live wip"),
        "Targeted Teacher checks out lane-2 WIP draft",
      );
      assert.ok(
        tTargeted.prompt.includes(`Workspace snapshot: ${v3.slice(0, 12)} (lane-2 live WIP draft)`),
      );

      // 4. Auditor must remain strictly pinned to immutable targetAttempt.commitRef (v1)
      //    even while lane-1 has active WIP v2, and Auditor must have 0 kb_write / 0 propose_idea / 0 WIP tools
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att_req128_aud",
        laneId: "lane-1",
        commitRef: v1,
        baseCommitRef: v0,
        summary: "v1 candidate for auditor",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att_req128_aud",
        judgePlugin: "statistical-default",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "pass",
          metricDelta: 1,
          summary: "Trigger auditor",
          details: { promotionEligible: true },
        },
      });
      const audCap = await waitForCaptures(5, false);
      assert.equal(audCap.role, "auditor");
      assert.ok(
        audCap.kernelContent.includes("v1 submitted attempt"),
        "Auditor MUST stay strictly pinned to immutable v1",
      );
      assert.ok(
        audCap.prompt.includes(`Workspace snapshot: ${v1.slice(0, 12)} (attempt att_req128_aud)`),
      );
      assert.ok(audCap.toolNames.includes("list_attempts"));
      assert.ok(audCap.toolNames.includes("read_attempt_diff"));
      assert.ok(audCap.toolNames.includes("read_attempt_logs"));
      assert.equal(
        audCap.toolNames.includes("read_wip_diff"),
        false,
        "Auditor must NOT receive read_wip_diff",
      );
      assert.equal(
        audCap.toolNames.includes("read_lane_preview_logs"),
        false,
        "Auditor must NOT receive read_lane_preview_logs",
      );
      assert.equal(audCap.toolNames.includes("kb_write"), false, "Auditor must have 0 kb_write");
      assert.equal(
        audCap.toolNames.includes("propose_idea"),
        false,
        "Auditor must have 0 propose_idea",
      );
      assert.equal(
        JSON.stringify(audCap.attemptLogsPublicOut).includes("TOP_SECRET_HIDDEN_GOAL_OUTPUT"),
        false,
        "Auditor read_attempt_logs stays public (excludeHiddenSteps: true)",
      );

      // 5. Verify Reviewer role directly via createAdvisorRunner: pinned to immutable targetAttempt,
      //    receives list_attempts / read_attempt_diff / read_attempt_logs (excludeHiddenSteps: true),
      //    receives 0 WIP/preview tools, and strips hidden logs.
      const revWsOptsSeen: Array<{ role?: string; targetLaneId?: string } | undefined> = [];
      let revExcludeHiddenSeen: boolean | undefined;
      let revToolsSeen: string[] = [];
      const revRunner = createAdvisorRunner({
        harness: makeScriptedHarness(async function* (spec) {
          revToolsSeen = spec.tools.map((t) => t.name);
          const logsTool = spec.tools.find((t) => t.name === "read_attempt_logs");
          if (logsTool) {
            await logsTool.execute({ attemptId: "att_req128_1" }, callCtx());
          }
          const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
          await sub?.execute(
            { summary: "Reviewer checked", finding: { kind: "clean", summary: "OK" } },
            callCtx(),
          );
          yield { type: "turn_end", stopReason: "end_turn" };
        }),
        resolveModel: async () => ({
          config: makeModelConfig("gpt-4.1-mini"),
          provenance: {
            providerId: "prov-openai",
            modelId: "gpt-4.1-mini",
            harness: "scripted-harness",
          },
        }),
        dispatch: (ev) => rt.server.record.dispatch(ev),
        getState: () => rt.server.record.getState(),
        buildWorkspaceTools: async (_r, targetAtt, _sig, wsOpts) => {
          revWsOptsSeen.push(wsOpts);
          return {
            tools: [],
            cleanup: async () => {},
            snapshotRef: targetAtt?.commitRef,
            snapshotLabel: targetAtt ? `attempt ${targetAtt.attemptId}` : "HEAD",
          };
        },
        readAttemptDiff: async () => ({ diff: "v0..v1" }),
        readAttemptLogs: async (inp) => {
          revExcludeHiddenSeen = inp.excludeHiddenSteps;
          return { entries: [{ stepId: "g_public", message: "PUBLIC_STEP_OK_LINE" }] };
        },
        readWipDiff: async () => ({ diff: "SHOULD_NOT_BE_EXPOSED_TO_REVIEWER" }),
        readLanePreviewLogs: async () => ({ entries: [] }),
      });
      await revRunner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "reviewer",
          targetId: "att_req128_1",
          reason: "goal_review_panel",
          deadlineAt: Date.now() + 60_000,
        },
        rt.server.record.getState(),
      );
      assert.deepEqual(revWsOptsSeen, [{ role: "reviewer" }]);
      assert.equal(
        revExcludeHiddenSeen,
        true,
        "Reviewer read_attempt_logs must hardcode excludeHiddenSteps: true",
      );
      assert.ok(revToolsSeen.includes("list_attempts"));
      assert.ok(revToolsSeen.includes("read_attempt_diff"));
      assert.ok(revToolsSeen.includes("read_attempt_logs"));
      assert.equal(
        revToolsSeen.includes("read_wip_diff"),
        false,
        "Reviewer must NOT receive read_wip_diff",
      );
      assert.equal(
        revToolsSeen.includes("read_lane_preview_logs"),
        false,
        "Reviewer must NOT receive read_lane_preview_logs",
      );

      // 6. Adversarial Door check: internal run_advisor principal is structurally 403 FORBIDDEN across REST & MCP
      const advLogsRes = await fetch(`${rt.url}/v1/logs?runId=${encodeURIComponent(runId)}`, {
        headers: { cookie, "x-thermite-internal-role": "run_advisor" },
      });
      assert.equal(
        advLogsRes.status,
        403,
        "run_advisor must be structurally 403 FORBIDDEN on /v1/logs",
      );
      const advMcpRes = await fetch(`${rt.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          "x-thermite-internal-role": "run_advisor",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(advMcpRes.status, 403, "run_advisor must be structurally 403 FORBIDDEN on /mcp");

      // Sanity check owner client still healthy
      const logsCheck = await client.call("logs.query", {
        runId,
        sources: ["attempt_log"],
        limit: 10,
      });
      assert.ok(logsCheck.entries.length >= 3);
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("Teacher sees truthful worker editing surface and can emit a non-blocking advisoryBlocker Need without pausing the lane", async () => {
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-teacher-surface-"));
    try {
      const record = await createControlRecord({ sql, now: () => 1_700_000_000_000 });
      const runId = "run_teacher_adv_1";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp_adv_1",
        mode: "goal",
        config: {
          mode: "goal",
          live: true,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 1, judgeConcurrency: 1 },
        },
        campaignYaml:
          "name: adv-test\nmode: goal\ndevice: cpu\neditable_paths: [scripts/**]\ngoals:\n  - { id: scaffold-and-pin, run: 'test -x scripts/build.sh' }\n",
        yamlSha256: "sha256:adv-yaml",
      });
      await record.dispatch({
        type: "lane.goal_assigned",
        runId,
        laneId: "lane-1",
        goalId: "scaffold-and-pin",
      });
      await record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        workingPhase: "working",
        wipSummary: "Still stalled on external missing dataset",
      });

      let seenPrompt = "";
      let seenInstructions = "";
      const fakeHarness: HarnessPlugin = {
        id: "fake-teacher-adv",
        name: "Fake Teacher Adv",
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
        openSession: async (spec) => {
          seenInstructions = spec.instructions;
          return {
            sessionId: spec.sessionId,
            async *runTurn(prompt: string) {
              seenPrompt = prompt;
              const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
              assert.ok(submit, "Teacher must receive submit_advisor_output");
              await submit.execute(
                {
                  summary: "Verified external asset missing in container image",
                  directives: [
                    {
                      kind: "focus",
                      laneId: "lane-1",
                      instruction: "Verify container fixture path and avoid empty retries",
                    },
                  ],
                  advisoryBlocker: {
                    category: "missing_asset",
                    laneId: "lane-1",
                    goalId: "scaffold-and-pin",
                    summary: "Fixture archive /opt/data/pin.tar.xz is absent from runtime image",
                    evidence: "run_probe ls /opt/data returned ENOENT across 3 checks",
                  },
                },
                { callId: "c-adv-1", signal: new AbortController().signal },
              );
              yield {
                type: "turn_end" as const,
                stopReason: "end_turn" as const,
              };
            },
            steer: async () => ({ id: "s1", mode: "queued" as const }),
            cancel: async () => {},
            close: async () => {},
          };
        },
      };

      const runner = createAdvisorRunner({
        harness: fakeHarness,
        resolveModel: async () => ({
          config: {
            model: { id: "gpt-4o" },
            provider: {
              id: "local",
              authKind: "local_http",
              apiShape: "openai_chat",
              baseUrl: "http://127.0.0.1:11434/v1",
            },
            credentials: async () => ({ apiKey: "k" }),
          },
          provenance: { providerId: "local", modelId: "gpt-4o", harness: "fake-teacher-adv" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        getState: () => record.getState(),
        workerWallId: "wall-tools",
        now: () => 1_700_000_010_000,
      });

      await runner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          targetId: "lane-1",
          reason: "lane_stagnation",
          deadlineAt: 1_700_000_600_000,
        },
        record.getState(),
      );

      // 1. Prompt discloses the real worker editing surface under wall-tools
      assert.match(seenPrompt, /Worker editing surface:/);
      assert.match(seenPrompt, /wall-tools/);
      assert.match(seenPrompt, /executable/);
      assert.match(seenPrompt, /virtual `bash`/i);
      assert.match(seenPrompt, /disposable/i);
      assert.match(seenInstructions, /advisoryBlocker/);

      // 2. Teacher advisoryBlocker opens ONE non-blocking Need without pausing lane-1
      const stAfter = record.getState();
      const openNeeds = Object.values(stAfter.needs).filter(
        (n) => n.runId === runId && n.kind === "worker_blocked" && n.status === "open",
      );
      assert.equal(openNeeds.length, 1);
      assert.equal(openNeeds[0]?.advisory, true);
      assert.deepEqual(openNeeds[0]?.scope, { laneId: "lane-1", goalId: "scaffold-and-pin" });
      assert.equal(openNeeds[0]?.blocker?.category, "missing_asset");
      assert.equal(stAfter.runs[runId]?.lanes["lane-1"]?.status, "active");
      assert.equal(stAfter.runs[runId]?.lanes["lane-1"]?.workingPhase, "working");
      assert.equal(stAfter.runs[runId]?.blockedGoalIds, undefined);
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
