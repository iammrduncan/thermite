import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { CORE_ACTIONS, type DoorAuth } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSessionSpec,
  MAX_HOOK_EXTRA_PROMPT_BYTES,
  PluginHookTimeoutError,
  type PluginHookTimeoutRunner,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { utf8ByteLength } from "@thermite/core/telemetry";
import {
  type ApiCatalog,
  bootControlRuntime,
  createAdvisorRunner,
  createCampaignEngine,
  createControlServer,
  createKbBridge,
  createKnowledgeStore,
  createPluginSql,
  createSecretsStore,
  createWallToolsPlugin,
  createWebPlugin,
  createWorktreeManager,
  type HarnessModelConfig,
  migrateControlDb,
  registerDefaultJudge,
  STATISTICAL_JUDGE_ID,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const PUBLIC_IP = ["93", "184", "216", "34"].join(".");

const SAMPLE_GOAL_YAML = [
  "name: web-teacher-goal",
  "mode: goal",
  "repo: https://example.test/web-teacher-goal.git",
  "device: cpu",
  "editable_paths: [src/**]",
  'build: "echo build-ok"',
  'check: "echo check-ok"',
  "goals:",
  "  - id: g1",
  '    run: "echo pass"',
  "    metric: ok",
  "    value: 1",
  '    op: ">="',
].join("\n");

const TEST_MODEL_CFG: HarnessModelConfig = {
  model: { id: "mock-teacher-model" },
  provider: {
    id: "mock-prov",
    authKind: "api_key",
    apiShape: "openai_chat",
    baseUrl: "http://127.0.0.1/mock",
  },
  credentials: async () => ({ apiKey: "mock-key" }),
};

const TEST_AA_BLOCKS = [
  { a1: [10.0, 10.1, 9.9, 10.0], a2: [10.0, 10.05, 9.95, 10.0] },
  { a1: [10.0, 10.02, 9.98, 10.0], a2: [10.01, 9.99, 10.0, 10.0] },
  { a1: [10.0, 10.01, 9.99, 10.0], a2: [10.0, 10.0, 10.0, 10.0] },
] as const;

const timerHookTimeout: PluginHookTimeoutRunner = async <T>(
  fn: () => Promise<T>,
  timeoutMs: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PluginHookTimeoutError(timeoutMs)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

function makeOwnerAuth(nowMs = Date.now()): DoorAuth {
  return {
    principalId: "owner:test",
    grant: createGrantFromProfile({
      id: "grant-owner-test",
      label: "owner",
      principalKind: "owner_session",
      profile: "owner",
      grantedBy: "owner",
    }),
    nowMs,
  };
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function initTempRepo(root: string, files: Record<string, string>) {
  const srcDir = join(root, "origin-src");
  await writeFile(join(root, ".keep"), "", "utf8").catch(() => undefined);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(srcDir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(srcDir, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, body, "utf8");
  }
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: srcDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdio: "pipe",
    });
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "initial"]);
  const worktrees = createWorktreeManager({
    mirrorsDir: join(root, "mirrors"),
    worktreesDir: join(root, "worktrees"),
  });
  const mirrored = await worktrees.ensureBareMirror("goal-repo", srcDir);
  return { srcDir, worktrees, repoId: mirrored.repoId };
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("Teacher loop triggers, Core t.registerHook, and bundled web plugin integration (REQ-133, REQ-134)", () => {
  test("1. runs.trigger_teacher Door/REST/MCP/ThermiteClient parity, PolicyGrant scope, internal agent 403, and idempotent active lease", async () => {
    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      gitPreflightCache: createMockGitPreflightCache(),
      noAuthLoopback: false,
    });

    try {
      const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
        username: "owner",
        password: "super-strong-password-123",
      });
      assert.equal(boot.status, 201);
      const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const ownerClient = createThermiteClient({
        baseUrl: ctl.url,
        headers: { cookie: ownerCookie },
      });

      // Catalog & OpenAPI parity
      const catRes = await fetch(`${ctl.url}/v1/catalog.json`);
      assert.equal(catRes.status, 200);
      const cat = (await catRes.json()) as ApiCatalog;
      assert.equal(cat.actions.length, CORE_ACTIONS.length);
      const triggerEntry = cat.actions.find((a) => a.name === "runs.trigger_teacher");
      assert.ok(triggerEntry, "runs.trigger_teacher must appear in /v1/catalog.json");
      assert.equal(triggerEntry.http.method, "POST");
      assert.equal(triggerEntry.http.path, "/v1/runs/:runId/trigger-teacher");
      assert.equal(triggerEntry.capability, "runs:write");

      const cmp = await ownerClient.call("campaigns.create", {
        name: "teacher-trigger-camp",
        yaml: SAMPLE_GOAL_YAML,
      });
      const started = await ownerClient.call("runs.start", {
        campaignId: cmp.campaignId,
        live: false,
      });
      const { runId } = started;

      // Create tokens for viewer, operator (run-scoped), and operator (wrong-run-scoped)
      const viewerTok = await ownerClient.call("tokens.create", {
        label: "viewer-tok",
        principalKind: "operator_token",
        profile: "viewer",
      });
      const opTok = await ownerClient.call("tokens.create", {
        label: "op-tok",
        principalKind: "operator_token",
        profile: "operator",
        scope: { runIds: [runId] },
      });
      const wrongScopeOpTok = await ownerClient.call("tokens.create", {
        label: "op-other-run",
        principalKind: "operator_token",
        profile: "operator",
        scope: { runIds: ["run-other-999"] },
      });

      const viewerClient = createThermiteClient({
        baseUrl: ctl.url,
        headers: { authorization: `Bearer ${viewerTok.token}` },
      });
      const opClient = createThermiteClient({
        baseUrl: ctl.url,
        headers: { authorization: `Bearer ${opTok.token}` },
      });
      const wrongOpClient = createThermiteClient({
        baseUrl: ctl.url,
        headers: { authorization: `Bearer ${wrongScopeOpTok.token}` },
      });

      // MCP tools/list exposes runs_trigger_teacher to operator, hides from viewer
      const mcpOpList = await postJson(
        `${ctl.url}/mcp`,
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { authorization: `Bearer ${opTok.token}` },
      );
      assert.equal(mcpOpList.status, 200);
      const opTools = (mcpOpList.body.result as { tools: { name: string }[] }).tools;
      assert.ok(opTools.some((t) => t.name === "runs_trigger_teacher"));

      const mcpViewerList = await postJson(
        `${ctl.url}/mcp`,
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { authorization: `Bearer ${viewerTok.token}` },
      );
      const viewerTools = (mcpViewerList.body.result as { tools: { name: string }[] }).tools;
      assert.equal(
        viewerTools.some((t) => t.name === "runs_trigger_teacher"),
        false,
      );

      // Viewer, cross-run scoped operator, and internal run_worker/run_advisor are denied 403
      await assert.rejects(
        () => viewerClient.call("runs.trigger_teacher", { runId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => wrongOpClient.call("runs.trigger_teacher", { runId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      for (const callerKind of ["run_worker", "run_advisor"] as const) {
        await assert.rejects(
          () =>
            ctl.door.execute(
              "runs.trigger_teacher",
              { runId },
              {
                principalId: `${callerKind}:blocked`,
                grant: createGrantFromProfile({
                  id: `grant-${callerKind}`,
                  label: callerKind,
                  principalKind: "delegated_agent",
                  profile: "owner",
                  grantedBy: "owner",
                }),
                callerKind,
                nowMs: Date.now(),
              },
            ),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // Invalid laneId rejected 400
      await assert.rejects(
        () => opClient.call("runs.trigger_teacher", { runId, laneId: "epoch-baseline" }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // First trigger succeeds via ThermiteClient with topic + laneId
      const first = await opClient.call("runs.trigger_teacher", {
        runId,
        topic: "Verify cuBLASLt FP8 epilogue constraints",
        laneId: "lane-1",
      });
      assert.equal(first.triggered, true);
      assert.equal(first.runId, runId);
      assert.equal(first.reason, "manual_topic");
      assert.ok(first.token);

      const stateAfterFirst = ctl.record.getState().runs[runId];
      assert.equal(stateAfterFirst?.teacherRun?.token, first.token);
      assert.equal(
        stateAfterFirst?.teacherRun?.focusTopic,
        "Verify cuBLASLt FP8 epilogue constraints",
      );

      // Second trigger while lease active is idempotent via MCP tools/call
      const mcpSecond = await postJson(
        `${ctl.url}/mcp`,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "runs_trigger_teacher", arguments: { runId, topic: "Second topic" } },
        },
        { authorization: `Bearer ${opTok.token}` },
      );
      assert.equal(mcpSecond.status, 200);
      const mcpContent = (mcpSecond.body.result as { content: { type: string; text: string }[] })
        .content[0]?.text;
      const parsedSecond = JSON.parse(mcpContent ?? "{}") as {
        triggered: boolean;
        reason?: string;
        token?: string;
      };
      assert.equal(parsedSecond.triggered, false);
      assert.equal(parsedSecond.reason, "already_running");
      assert.equal(parsedSecond.token, first.token);

      // Complete active Teacher round, then trigger again via raw REST without topic
      await ctl.record.dispatch({
        type: "advisor.completed",
        runId,
        role: "teacher",
        directives: [],
      });
      const thirdRest = await postJson(
        `${ctl.url}/v1/runs/${encodeURIComponent(runId)}/trigger-teacher`,
        {},
        { authorization: `Bearer ${opTok.token}` },
      );
      assert.equal(thirdRest.status, 200);
      assert.equal(thirdRest.body.triggered, true);
      assert.equal(thirdRest.body.reason, "manual");
      assert.notEqual(thirdRest.body.token, first.token);

      // Paused run returns 409 CONFLICT
      await ownerClient.call("runs.pause", { runId, reason: "test-pause" });
      await assert.rejects(
        () => opClient.call("runs.trigger_teacher", { runId }),
        (err) => isThermiteError(err) && err.code === "CONFLICT",
      );
    } finally {
      await ctl.close();
      await sql.end();
    }
  });

  test("2. t.registerHook teacher.before_round / teacher.after_round: priority order, skip, timeout, fail-open, <= 4 KiB prompt cap, and web unload cleanup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-hooks-teacher-"));
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const secrets = await createSecretsStore(sql, join(dir, "secret.key"));

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      withHookTimeout: timerHookTimeout,
      isOfflineMode: () => false,
      callAction: async () => {
        throw new Error("unused");
      },
    });

    try {
      const webPlugin = createWebPlugin({
        resolveHost: async () => [PUBLIC_IP],
        fetch: async () =>
          new Response("<html><body><h1>Docs</h1><p>Spec text</p></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      });
      await host.load({
        manifest: webPlugin.manifest,
        setup: webPlugin.setup,
        sql: await createPluginSql(sql, "web"),
        secrets: secrets.forPlugin("web"),
      });

      assert.ok(
        host.getHooks("teacher.before_round").some((h) => h.pluginName === "web"),
        "bundled web plugin must register a teacher.before_round hook",
      );

      const hookCallOrder: string[] = [];
      const afterPayloads: Array<{
        runId: string;
        sessionId?: string;
        directiveCount: number;
        summary?: string;
      }> = [];
      let shouldSkipNext = false;

      await host.load({
        manifest: {
          name: "hook-observer",
          version: "1.0.0",
          description: "Test lifecycle hook plugin",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup: (t) => {
          t.registerHook(
            "teacher.before_round",
            () => {
              hookCallOrder.push("observer-p10");
              if (shouldSkipNext) {
                return { skip: true, skipReason: "maintenance_window" };
              }
              return {
                extraPrompt: `PRIORITY_10_NOTE ${"x".repeat(5_000)}`,
              };
            },
            { priority: 10 },
          );
          t.registerHook(
            "teacher.before_round",
            () => {
              hookCallOrder.push("throwing-p20");
              throw new Error("boom in plugin hook");
            },
            { priority: 20 },
          );
          t.registerHook(
            "teacher.before_round",
            async () => {
              hookCallOrder.push("slow-p30");
              await new Promise((r) => setTimeout(r, 300));
              return { extraPrompt: "NEVER_SHOULD_APPEAR" };
            },
            { priority: 30, timeoutMs: 30 },
          );
          t.registerHook(
            "teacher.after_round",
            (input) => {
              afterPayloads.push({
                runId: input.runId,
                sessionId: input.sessionId,
                directiveCount: input.directiveCount,
                summary: input.summary,
              });
            },
            { priority: 10 },
          );
        },
      });

      let seenPrompt = "";
      let seenInstructions = "";
      let openSessionCalls = 0;
      const mockHarness: HarnessPlugin = {
        id: "mock-teacher-hooks",
        name: "mock-teacher-hooks",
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
        async openSession(spec: HarnessSessionSpec) {
          openSessionCalls += 1;
          seenInstructions = spec.instructions;
          return {
            sessionId: spec.sessionId,
            async *runTurn(prompt: string): AsyncIterable<HarnessEvent> {
              seenPrompt = prompt;
              const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
              assert.ok(submit);
              await submit.execute(
                {
                  summary: "Synthesized primary-source guidance.",
                  directives: [
                    {
                      kind: "focus",
                      instruction: "Use verified spec layout from research/spec.md",
                    },
                  ],
                },
                { callId: "call-submit", signal: new AbortController().signal },
              );
              yield { type: "text_delta", delta: "Done." };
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

      const state0 = M.createInitialState();
      const created = M.reduce(
        state0,
        {
          type: "run.created",
          runId: "run-hooks-1",
          campaignId: "camp-hooks-1",
          mode: "goal",
          config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
          campaignYaml: SAMPLE_GOAL_YAML,
        },
        1_000,
      );
      const reqItem = M.buildWorkerResearchRequest({
        requestId: "rr_1",
        laneId: "lane-1",
        question: "What alignment does CUDA TMA require?",
        context: "Seeing misaligned address in kernel",
        urgency: "high",
        requestedAt: 1_500,
      });
      const triggered = M.reduce(
        created.state,
        {
          type: "teacher.triggered",
          runId: "run-hooks-1",
          token: "tch-1",
          leaseUntil: 61_000,
          reason: "worker_research_request",
          focusTopic: "CUDA TMA alignment",
          researchRequests: [reqItem],
        },
        2_000,
      );
      const triggerEf = triggered.effects.find(
        (e): e is Extract<M.Effect, { kind: "trigger_advisor" }> => e.kind === "trigger_advisor",
      );
      assert.ok(triggerEf);

      const runner = createAdvisorRunner({
        harness: mockHarness,
        resolveModel: async () => ({
          config: TEST_MODEL_CFG,
          provenance: { modelId: "mock-teacher-model", providerId: "mock-prov" },
        }),
        dispatch: async () => ({ state: triggered.state, effects: [] }),
        getState: () => triggered.state,
        pluginHost: host,
        now: () => 2_500,
      });

      const res = await runner.runTeacherRound(triggerEf, triggered.state);
      assert.equal(openSessionCalls, 1);
      assert.equal(res.skipped, undefined);
      assert.deepEqual(hookCallOrder, ["observer-p10", "throwing-p20", "slow-p30"]);
      assert.ok(seenPrompt.includes("CUDA TMA alignment"), "focusTopic must appear in prompt");
      assert.ok(
        seenPrompt.includes("What alignment does CUDA TMA require?"),
        "pending worker research request must appear in prompt",
      );
      assert.ok(seenPrompt.includes("PRIORITY_10_NOTE"), "hook extraPrompt must be injected");
      assert.equal(
        seenPrompt.includes("NEVER_SHOULD_APPEAR"),
        false,
        "timed-out hook output must be discarded",
      );
      const guidanceIdx = seenPrompt.indexOf("Plugin lifecycle guidance:\n");
      assert.ok(guidanceIdx >= 0);
      const afterGuidance = seenPrompt.slice(guidanceIdx + "Plugin lifecycle guidance:\n".length);
      const roleSuffixIdx = afterGuidance.indexOf("\n\nYou are Teacher #");
      const injectedExtra =
        roleSuffixIdx >= 0 ? afterGuidance.slice(0, roleSuffixIdx) : afterGuidance;
      assert.ok(
        utf8ByteLength(injectedExtra) <= MAX_HOOK_EXTRA_PROMPT_BYTES,
        `extraPrompt must be <= ${MAX_HOOK_EXTRA_PROMPT_BYTES} bytes, got ${utf8ByteLength(injectedExtra)}`,
      );
      assert.ok(
        seenInstructions.includes("External Web Research (web_fetch active)"),
        "conditional web research guidance must activate when web_* tools are present",
      );
      assert.ok(seenInstructions.includes("research/*.md"));
      assert.equal(afterPayloads.length, 1);
      assert.equal(afterPayloads[0]?.runId, "run-hooks-1");
      assert.equal(afterPayloads[0]?.directiveCount, 1);
      assert.ok(afterPayloads[0]?.sessionId);

      // Test skip: true short-circuits before opening any LLM session
      shouldSkipNext = true;
      const skippedRes = await runner.runTeacherRound(triggerEf, triggered.state);
      assert.equal(skippedRes.skipped, true);
      assert.equal(skippedRes.skipReason, "maintenance_window");
      assert.equal(openSessionCalls, 1, "skip: true must not open a harness session");

      // Unloading web plugin removes its registered lifecycle hook cleanly
      await host.unload("web");
      assert.equal(
        host.getHooks("teacher.before_round").some((h) => h.pluginName === "web"),
        false,
        "unloading web plugin must remove its teacher.before_round hook",
      );
    } finally {
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("3. Code-worker request_research tool: non-blocking, dedup, <= 5 cap, <= 1 KiB scrubbing, worker.research_requested hook override/suppress, and air-gap preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-req-research-"));
    const sql = await createTestPgSql();
    await migrateControlDb(sql);

    const { worktrees, repoId } = await initTempRepo(dir, {
      "src/app.txt": "hello\n",
    });

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      withHookTimeout: timerHookTimeout,
      isOfflineMode: () => false,
      callAction: async () => {
        throw new Error("unused");
      },
    });

    let suppressNext = false;
    let overrideTopic: string | undefined;
    const seenResearchHookEvents: string[] = [];

    await host.load({
      manifest: {
        name: "research-hook-test",
        version: "1.0.0",
        description: "Intercepts worker.research_requested",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup: (t) => {
        t.registerHook("worker.research_requested", (input) => {
          seenResearchHookEvents.push(input.request.question);
          return {
            ...(suppressNext ? { suppressTrigger: true } : {}),
            ...(overrideTopic ? { topicOverride: overrideTopic } : {}),
          };
        });
      },
    });

    let state = M.createInitialState();
    let fakeNow = 10_000;
    const record = {
      getState: () => state,
      async dispatch(ev: M.DomainEvent): Promise<M.ReduceResult> {
        fakeNow += 10;
        const res = M.reduce(state, ev, fakeNow);
        state = res.state;
        return res;
      },
    };

    const advisorCalls: M.Effect[] = [];
    let advisorCompleted = false;
    let workerFinishedBeforeAdvisor = false;
    const toolResults: Record<string, unknown>[] = [];
    let workerToolNames: string[] = [];

    const mockHarness: HarnessPlugin = {
      id: "mock-worker-research-req",
      name: "mock-worker-research-req",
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
      async openSession(spec: HarnessSessionSpec) {
        workerToolNames = spec.tools.map((t) => t.name);
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncIterable<HarnessEvent> {
            const reqTool = spec.tools.find((t) => t.name === "request_research");
            assert.ok(reqTool, "worker_code must expose request_research when Teacher is enabled");
            const ctx = { callId: "c1", signal: new AbortController().signal };

            // 1. First request with topicOverride -> triggers Teacher asynchronously
            overrideTopic = "Triton MXFP4 block scaling specification";
            const syntheticToken = ["Bearer", "testtok_1234567890abcdef"].join(" ");
            const r1 = (await reqTool.execute(
              {
                question: "How does Triton tl.dot_scaled handle MXFP4?",
                context: `Using ${syntheticToken} and need scale layout`,
                urgency: "high",
              },
              ctx,
            )) as Record<string, unknown>;
            toolResults.push(r1);
            overrideTopic = undefined;

            // 2. Duplicate question (different casing/whitespace) -> deduplicated
            const rDup = (await reqTool.execute(
              { question: "  how does  triton tl.dot_scaled handle mxfp4?  " },
              ctx,
            )) as Record<string, unknown>;
            toolResults.push(rDup);

            // 3. Fill up to 5 distinct requests (including one with huge > 1 KiB payload)
            const r2 = (await reqTool.execute(
              {
                question: `Q2 ${"a".repeat(900)}`,
                context: `CTX2 ${"b".repeat(900)}`,
                urgency: "normal",
              },
              ctx,
            )) as Record<string, unknown>;
            toolResults.push(r2);
            const r3 = (await reqTool.execute({ question: "Question 3?" }, ctx)) as Record<
              string,
              unknown
            >;
            const r4 = (await reqTool.execute({ question: "Question 4?" }, ctx)) as Record<
              string,
              unknown
            >;
            const r5 = (await reqTool.execute({ question: "Question 5?" }, ctx)) as Record<
              string,
              unknown
            >;
            toolResults.push(r3, r4, r5);

            // 4. 6th distinct request -> limit_reached (cap <= 5)
            const r6 = (await reqTool.execute({ question: "Question 6 over cap?" }, ctx)) as Record<
              string,
              unknown
            >;
            toolResults.push(r6);

            // Confirm worker finished BEFORE the slow 150ms Teacher advisor finished (non-blocking!)
            workerFinishedBeforeAdvisor = !advisorCompleted;
            yield { type: "text_delta", delta: "Worker kept moving without blocking." };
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

    try {
      await registerDefaultJudge(host, { aaBlocks: TEST_AA_BLOCKS });
      await record.dispatch({
        type: "run.created",
        runId: "run-rr-1",
        campaignId: "camp-rr-1",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        campaignYaml: SAMPLE_GOAL_YAML,
      });
      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m1",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m1",
        passed: true,
        proofDigest: "sha256:ok",
      });

      const engine = createCampaignEngine({
        record: record as never,
        pluginHost: host,
        harness: mockHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: TEST_MODEL_CFG,
        scratchRoot: join(dir, "scratch"),
        now: () => fakeNow,
        runJob: async () => ({ outcome: "ok", passed: true }),
        onAdvisor: async (ef) => {
          advisorCalls.push(ef);
          await new Promise((r) => setTimeout(r, 150));
          advisorCompleted = true;
          return { directives: [] };
        },
        judgeId: STATISTICAL_JUDGE_ID,
      });

      await engine.runGoalAttempt({
        runId: "run-rr-1",
        attemptId: "att-rr-1",
        laneId: "lane-1",
        repoId,
        machineId: "m1",
        deviceIds: ["cpu-0"],
        instructions: "Implement feature.",
        prompt: "Begin.",
        editablePaths: ["src/**"],
        goals: [{ id: "g1", run: "echo pass", metric: "ok", value: 1, op: ">=" }],
      });

      // Wait for async Teacher completion
      await waitFor(() => advisorCompleted, 2_000);

      // Worker remained air-gapped (zero web tools) and non-blocking
      assert.equal(workerToolNames.includes("web_search"), false);
      assert.equal(workerToolNames.includes("web_fetch"), false);
      assert.equal(workerToolNames.includes("web_research"), false);
      assert.equal(workerToolNames.includes("request_research"), true);
      assert.equal(workerFinishedBeforeAdvisor, true, "request_research must be non-blocking");

      // Tool result semantics
      assert.equal(toolResults[0]?.queued, true);
      assert.equal(toolResults[0]?.teacherTriggered, true);
      assert.equal(toolResults[1]?.queued, true);
      assert.equal(toolResults[1]?.deduplicated, true);
      assert.equal(toolResults[1]?.requestId, toolResults[0]?.requestId);
      assert.equal(toolResults[6]?.queued, false);
      assert.equal(toolResults[6]?.reason, "limit_reached");
      assert.equal(toolResults[6]?.maxPending, 5);

      // Verify secret scrubbing and <= 1 KiB bound on stored requests
      const firstAdvEf = advisorCalls[0];
      assert.ok(firstAdvEf && firstAdvEf.kind === "trigger_advisor");
      assert.equal(firstAdvEf.focusTopic, "Triton MXFP4 block scaling specification");
      assert.equal(
        firstAdvEf.researchRequests?.[0]?.context?.includes("testtok_1234567890abcdef"),
        false,
      );

      // Requests queued *after* Teacher started were preserved on RunState after advisor.completed
      const remaining = record.getState().runs["run-rr-1"]?.researchRequests ?? [];
      assert.equal(
        remaining.length,
        4,
        "requests arriving during active Teacher round must survive",
      );
      const bigReq = remaining.find((r) => r.question.startsWith("Q2 "));
      assert.ok(bigReq);
      assert.ok(
        utf8ByteLength(bigReq.question) + utf8ByteLength(bigReq.context ?? "") <=
          M.MAX_RESEARCH_REQUEST_BYTES,
        "research request must stay <= 1 KiB UTF-8",
      );

      // Clear remaining and test suppressTrigger: true
      await record.dispatch({
        type: "teacher.triggered",
        runId: "run-rr-1",
        token: "tch-drain",
        leaseUntil: fakeNow + 60_000,
        reason: "manual",
      });
      await record.dispatch({
        type: "advisor.completed",
        runId: "run-rr-1",
        role: "teacher",
        directives: [],
      });
      assert.equal(record.getState().runs["run-rr-1"]?.researchRequests, undefined);

      suppressNext = true;
      const beforeCount = advisorCalls.length;
      await engine.runGoalAttempt({
        runId: "run-rr-1",
        attemptId: "att-rr-2",
        laneId: "lane-1",
        repoId,
        machineId: "m1",
        deviceIds: ["cpu-0"],
        instructions: "Second turn.",
        prompt: "Continue.",
        editablePaths: ["src/**"],
        goals: [{ id: "g1", run: "echo pass", metric: "ok", value: 1, op: ">=" }],
      });
      assert.equal(
        advisorCalls.length,
        beforeCount,
        "suppressTrigger: true must prevent immediate Teacher trigger",
      );
      assert.ok(
        (record.getState().runs["run-rr-1"]?.researchRequests?.length ?? 0) > 0,
        "suppressed request is still recorded on RunState.researchRequests",
      );
      assert.ok(seenResearchHookEvents.length >= 2);
    } finally {
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("4. bootControlRuntime E2E: bundled web default-on & disable-across-restart, async t=0 kickoff -> web_fetch -> research/*.md KB -> worker brief, two-key break-glass, Judge air-gap, and offlineMode", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-web-e2e-"));
    const sql = await createTestPgSql();
    const bus1 = createTestBus();

    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === "https://docs.example.test/cuda-spec") {
        return new Response(
          "<html><head><title>CUDA Spec</title></head><body><main><h1>Alignment Rule</h1><p>TMA tensors require 128-byte aligned base addresses.</p></main></body></html>",
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    let teacherKickoffCompleted = false;
    let teacherSawWebFetch = false;
    const harness: HarnessPlugin = {
      id: "mock-e2e-web-teacher",
      name: "mock-e2e-web-teacher",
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
      async openSession(spec: HarnessSessionSpec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncIterable<HarnessEvent> {
            if (spec.role === "teacher") {
              const fetchTool = spec.tools.find((t) => t.name === "web_fetch");
              const kbWrite = spec.tools.find((t) => t.name === "kb_write");
              const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
              teacherSawWebFetch = Boolean(fetchTool);
              const ctx = { callId: "t-web-1", signal: new AbortController().signal };
              if (fetchTool && kbWrite) {
                const rawOut = (await fetchTool.execute(
                  { url: "https://docs.example.test/cuda-spec" },
                  ctx,
                )) as string;
                const parsed = JSON.parse(rawOut) as { markdown: string; finalUrl: string };
                assert.ok(parsed.markdown.includes("128-byte aligned"));
                const kbRes = (await kbWrite.execute(
                  {
                    path: "research/cuda-spec.md",
                    kind: "finding",
                    title: "CUDA TMA Alignment Verification",
                    content: `Verified from ${parsed.finalUrl}: TMA tensors require 128-byte aligned base addresses.`,
                  },
                  { callId: "t-kb-1", signal: new AbortController().signal },
                )) as { itemId?: number; error?: string };
                assert.equal(kbRes.error, undefined);
                assert.ok(kbRes.itemId, "kb_write must persist research/cuda-spec.md");
              }
              if (submit) {
                await submit.execute(
                  {
                    summary: "Verified CUDA alignment spec and saved research/cuda-spec.md.",
                    directives: [
                      {
                        kind: "constraint",
                        instruction:
                          "Align all TMA base addresses to 128 bytes per research/cuda-spec.md.",
                      },
                    ],
                  },
                  { callId: "t-sub-1", signal: new AbortController().signal },
                );
              }
              teacherKickoffCompleted = true;
            }
            yield { type: "text_delta", delta: "ok" };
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

    try {
      const rt1 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus1,
        port: 0,
        noAuthLoopback: false,
        harness,
        fetch: mockFetch,
        resolveHost: async () => [PUBLIC_IP],
        gitPreflightCache: createMockGitPreflightCache(),
        connectRetries: 1,
        retryDelayMs: 10,
      });

      try {
        // 1. Bootstrap owner session + verify bundled `web` plugin auto-loaded & seeded enabled
        const boot = await postJson(`${rt1.url}/v1/auth/bootstrap`, {
          username: "owner",
          password: "super-strong-password-123",
        });
        assert.equal(boot.status, 201);
        const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
        const ownerClient = createThermiteClient({
          baseUrl: rt1.url,
          headers: { cookie: ownerCookie },
        });
        const auth = makeOwnerAuth();

        assert.ok(rt1.pluginHost.getPlugin("web"), "bundled web plugin must auto-load on boot");
        const listed = await ownerClient.call("plugins.list", {});
        const webEntry = listed.plugins.find((p) => p.name === "web");
        assert.ok(webEntry, "plugins.list must include bundled web plugin");
        assert.equal(webEntry.enabled, true);
        assert.equal(webEntry.bundled, true);
        assert.equal(webEntry.core, false);
        assert.ok(rt1.server.door.getAction("web.status"));

        // Connect a model provider so async t=0 Teacher kickoff executes
        assert.ok(rt1.server.providerStore);
        await rt1.server.providerStore.connectProvider({
          kind: "ollama",
          name: "Local Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          config: { defaultModel: "llama3.1" },
        });

        // 2. Start a run -> async t=0 kickoff runs Teacher -> calls web_fetch -> writes research/cuda-spec.md
        const cmp = await ownerClient.call("campaigns.create", {
          name: "web-kickoff-camp",
          yaml: SAMPLE_GOAL_YAML,
        });
        const started = await ownerClient.call("runs.start", {
          campaignId: cmp.campaignId,
          live: false,
        });
        const { runId } = started;

        await waitFor(() => teacherKickoffCompleted, 8_000);
        await waitFor(() => {
          const r = rt1.server.record.getState().runs[runId];
          return r?.teacherLastCompletedAt !== undefined;
        }, 4_000);

        assert.equal(teacherSawWebFetch, true, "Teacher kickoff must receive web_fetch tool");
        assert.deepEqual(fetchedUrls, ["https://docs.example.test/cuda-spec"]);

        // Curated research/cuda-spec.md appears in worker KB brief (raw HTML NOT auto-dumped)
        const kb = createKnowledgeStore({ sql });
        const kbBridge = createKbBridge(kb);
        const runState = rt1.server.record.getState().runs[runId];
        assert.ok(runState);
        const workerBrief = await kbBridge.buildRoleBriefSection({
          runId,
          campaignId: cmp.campaignId,
          role: "worker",
          mode: "goal",
          laneId: "lane-1",
          run: runState,
        });
        assert.ok(
          workerBrief.includes("research/cuda-spec.md"),
          `worker KB brief must surface Teacher research/*.md note, got:\n${workerBrief}`,
        );
        assert.ok(workerBrief.includes("https://docs.example.test/cuda-spec"));
        assert.equal(workerBrief.includes("<html>"), false);

        // 3. Two-key worker_code break-glass + Judge-side air-gap + offlineMode E2E
        const campaignOptIn = {
          web: { enabled: true, roleOverrides: { worker_code: { web_fetch: true } } },
        };
        const baseCtx = {
          runId,
          campaignId: cmp.campaignId,
          mode: "goal" as const,
          stage: "turn" as const,
          nowMs: Date.now(),
        };

        // Key 1 OFF + Key 2 ON => 0 web tools for worker_code
        const workerBlocked1 = await rt1.pluginHost.resolveAgentExtensions(
          { ...baseCtx, role: "worker_code" },
          { campaignExtensions: campaignOptIn },
        );
        assert.equal(workerBlocked1.allSessionTools.length, 0);

        // Turn Key 1 ON via owner-session PATCH /v1/plugins/web/settings
        const patchRes = await fetch(`${rt1.url}/v1/plugins/web/settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: ownerCookie },
          body: JSON.stringify({ allowNonAirGappedWorkers: true }),
        });
        assert.equal(patchRes.status, 200);

        // Key 1 ON + Key 2 OFF => 0 web tools for worker_code
        const workerBlocked2 = await rt1.pluginHost.resolveAgentExtensions(
          { ...baseCtx, role: "worker_code" },
          {},
        );
        assert.equal(workerBlocked2.allSessionTools.length, 0);

        // Key 1 ON + Key 2 ON => worker_code gets web_fetch!
        const workerAllowed = await rt1.pluginHost.resolveAgentExtensions(
          { ...baseCtx, role: "worker_code" },
          { campaignExtensions: campaignOptIn },
        );
        assert.ok(workerAllowed.allSessionTools.some((t) => t.name === "web_fetch"));

        // Judge-side reviewer, auditor, combiner ALWAYS get 0 web tools even with both keys ON!
        for (const judgeRole of ["reviewer", "auditor", "combiner"] as const) {
          const judgeExt = await rt1.pluginHost.resolveAgentExtensions(
            { ...baseCtx, role: judgeRole, stage: "advisor" },
            {
              campaignExtensions: {
                web: {
                  enabled: true,
                  roleOverrides: { [judgeRole]: { web_fetch: true, web_search: true } },
                },
              },
            },
          );
          assert.equal(
            judgeExt.allSessionTools.length,
            0,
            `${judgeRole} must remain structurally air-gapped`,
          );
        }

        // Flip offlineMode = true => 0 web tools for Teacher AND worker_code, 0 extra fetches
        await ownerClient.call("settings.update", {
          patch: { registries: { offlineMode: true } },
        });
        const offlineTeacher = await rt1.pluginHost.resolveAgentExtensions(
          { ...baseCtx, role: "teacher", stage: "advisor" },
          {},
        );
        const offlineWorker = await rt1.pluginHost.resolveAgentExtensions(
          { ...baseCtx, role: "worker_code" },
          { campaignExtensions: campaignOptIn },
        );
        assert.equal(offlineTeacher.allSessionTools.length, 0);
        assert.equal(offlineWorker.allSessionTools.length, 0);
        assert.equal(fetchedUrls.length, 1);

        // 4. Disable bundled `web` plugin live -> unloads hooks & actions cleanly
        await rt1.server.door.execute("plugins.set_enabled", { name: "web", enabled: false }, auth);
        assert.equal(rt1.pluginHost.getPlugin("web"), null);
        assert.equal(rt1.server.door.getAction("web.status"), undefined);
        assert.equal(
          rt1.pluginHost.getHooks("teacher.before_round").some((h) => h.pluginName === "web"),
          false,
        );
      } finally {
        await rt1.close();
      }

      // 5. Reboot on the same DB -> `web` stays disabled (bundledSeededSlugs respects owner opt-out!)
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
        assert.equal(
          rt2.pluginHost.getPlugin("web"),
          null,
          "disabled bundled web plugin must stay disabled across restarts",
        );
        assert.equal(rt2.server.door.getAction("web.status"), undefined);
      } finally {
        await rt2.close();
      }
    } finally {
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("5. bootControlRuntime hook lifecycle edge cases: custom run.started topic + fail-open error isolation + teacher.before_round skip releases teacherRun lease cleanly", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-hook-edge-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const teacherPrompts: string[] = [];
    const harness: HarnessPlugin = {
      id: "mock-hook-edge",
      name: "mock-hook-edge",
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
      async openSession(spec: HarnessSessionSpec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt: string): AsyncIterable<HarnessEvent> {
            if (spec.role === "teacher") {
              teacherPrompts.push(prompt);
              const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
              if (submit) {
                await submit.execute(
                  { summary: "Kickoff complete.", directives: [] },
                  { callId: "s-1", signal: new AbortController().signal },
                );
              }
            }
            yield { type: "text_delta", delta: "ok" };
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

    try {
      const rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        port: 0,
        noAuthLoopback: true,
        harness,
        gitPreflightCache: createMockGitPreflightCache(),
        connectRetries: 1,
        retryDelayMs: 10,
      });

      try {
        const auth = makeOwnerAuth();
        assert.ok(rt.server.providerStore);
        await rt.server.providerStore.connectProvider({
          kind: "ollama",
          name: "Local Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          config: { defaultModel: "llama3.1" },
        });

        let skipNextTeacher = false;
        let runStartedCalls = 0;

        await rt.pluginHost.load({
          manifest: {
            name: "custom-hooks-edge",
            version: "1.0.0",
            description:
              "Tests run.started fail-open + topic + teacher.before_round skip lease release",
            extensions: { "com.usethermite": { minThermite: "1.0.0" } },
          },
          setup: (t) => {
            t.registerHook(
              "run.started",
              () => {
                runStartedCalls += 1;
                throw new Error("throwing run.started hook must fail open");
              },
              { priority: 10 },
            );
            t.registerHook(
              "run.started",
              () => ({
                triggerTeacher: {
                  reason: "kickoff",
                  topic: "Custom plugin kickoff research topic",
                },
              }),
              { priority: 50 },
            );
            t.registerHook(
              "teacher.before_round",
              () => (skipNextTeacher ? { skip: true, skipReason: "paused_by_plugin" } : undefined),
              { priority: 5 },
            );
          },
        });

        const cmp = await rt.server.door.execute(
          "campaigns.create",
          {
            name: "hook-edge-camp",
            yaml: [
              "name: hook-edge-research",
              "mode: research",
              "repo: https://example.test/hook-edge-research.git",
              'objective: "Verify hook lifecycle edge cases"',
              "questions:",
              "  - id: q1",
              '    text: "Does hook skip release Teacher lease cleanly?"',
            ].join("\n"),
          },
          auth,
        );
        const started = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId, live: false },
          auth,
        );
        const { runId } = started;

        await waitFor(() => teacherPrompts.length >= 1, 8_000);
        await waitFor(
          () => rt.server.record.getState().runs[runId]?.teacherRun === undefined,
          4_000,
        );
        assert.equal(runStartedCalls, 1);
        assert.ok(
          teacherPrompts[0]?.includes("Custom plugin kickoff research topic"),
          "priority-50 run.started hook topic must reach Teacher kickoff prompt even after priority-10 throw",
        );

        // Now enable skipNextTeacher and trigger manually -> lease releases cleanly with 0 extra LLM calls
        skipNextTeacher = true;
        const trig = await rt.server.door.execute(
          "runs.trigger_teacher",
          { runId, topic: "Should be skipped" },
          auth,
        );
        assert.equal(trig.triggered, true);
        await waitFor(
          () => rt.server.record.getState().runs[runId]?.teacherRun === undefined,
          4_000,
        );
        assert.equal(teacherPrompts.length, 1, "skipped round must not open a Teacher session");

        // Disable skip and trigger again -> immediately succeeds because lease was released cleanly!
        skipNextTeacher = false;
        const trig2 = await rt.server.door.execute(
          "runs.trigger_teacher",
          { runId, topic: "Post-skip manual topic" },
          auth,
        );
        assert.equal(trig2.triggered, true);
        await waitFor(() => teacherPrompts.length >= 2, 8_000);
        assert.ok(teacherPrompts[1]?.includes("Post-skip manual topic"));
      } finally {
        await rt.close();
      }
    } finally {
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
